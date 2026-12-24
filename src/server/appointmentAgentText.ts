/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { GoogleGenAI } from '@google/genai';
import {
  APPOINTMENT_AGENT_INTERACTIONS_TOOLS,
  buildAppointmentAgentSystemInstruction,
  executeAppointmentTool,
  redactSensitiveText,
  type VerifiedAppointmentAuth,
} from './appointmentAgentTools';

// Ordered by speed and free-tier availability: gemini-3.5-flash-lite first to avoid
// exhausting gemini-helium's 20 req/day Free Tier quota and prevent multi-retry hangs.
export const TEXT_AGENT_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-helium',
  'gemini-4-hydrogen',
] as const;

const MODEL_REQUEST_TIMEOUT_MS = 20000;
const RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;
const OVERLOAD_COOLDOWN_MS = 60 * 1000;
const MAX_TOOL_ROUNDS = 6;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_CACHED_SESSIONS = 200;
const MAX_HISTORY_ITEMS = 40;

type HistoryItem = Record<string, any>;

interface StoredSession {
  items: HistoryItem[];
  updatedAt: number;
}

const sessionStore = new Map<string, StoredSession>();
const modelCooldownUntil = new Map<string, number>();

let cachedTextAi: GoogleGenAI | null = null;
let cachedTextApiKey = '';

function getTextAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim() || '';
  if (!apiKey) return null;
  if (!cachedTextAi || cachedTextApiKey !== apiKey) {
    cachedTextAi = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    cachedTextApiKey = apiKey;
  }
  return cachedTextAi;
}

function pruneSessions(now = Date.now()): void {
  for (const [key, value] of sessionStore.entries()) {
    if (now - value.updatedAt > SESSION_TTL_MS) {
      sessionStore.delete(key);
    }
  }
  if (sessionStore.size > MAX_CACHED_SESSIONS) {
    const entries = Array.from(sessionStore.entries()).sort(
      (a, b) => a[1].updatedAt - b[1].updatedAt
    );
    const removeCount = sessionStore.size - MAX_CACHED_SESSIONS;
    for (let i = 0; i < removeCount; i++) {
      sessionStore.delete(entries[i][0]);
    }
  }
}

function buildSessionKey(userId: string, sessionId: string): string {
  return `${userId}::${sessionId}`;
}

function extractHttpStatus(err: any): number {
  const explicit = Number(err?.status ?? err?.statusCode ?? err?.code);
  if (Number.isFinite(explicit) && explicit >= 400 && explicit <= 599) {
    return explicit;
  }
  const msg = String(err?.message || '');
  if (/\b429\b|rate limit|resource_exhausted|quota/i.test(msg)) return 429;
  if (/\b503\b|high demand|overloaded|unavailable/i.test(msg)) return 503;
  if (/\b504\b|timed out|timeout|aborted/i.test(msg)) return 504;
  return 500;
}

function getOrderedCandidateModels(): string[] {
  const now = Date.now();
  const ready: string[] = [];
  const cooling: Array<{ model: string; until: number }> = [];

  for (const model of TEXT_AGENT_MODELS) {
    const until = modelCooldownUntil.get(model) || 0;
    if (until <= now) {
      ready.push(model);
    } else {
      cooling.push({ model, until });
    }
  }

  // Prefer non-cooled models; if all are in cooldown, try the soonest-expiring one once
  if (ready.length > 0) return ready;
  cooling.sort((a, b) => a.until - b.until);
  return cooling.slice(0, 1).map((c) => c.model);
}

async function createInteractionWithFailover(
  ai: GoogleGenAI,
  payload: Record<string, unknown>,
  preferredModel?: string
): Promise<{ interaction: any; model: string }> {
  const ordered = getOrderedCandidateModels();
  const candidates =
    preferredModel && ordered.includes(preferredModel)
      ? [preferredModel, ...ordered.filter((m) => m !== preferredModel)]
      : ordered;

  let lastErr: any = null;
  let lastStatus = 500;

  for (const model of candidates) {
    try {
      const interaction = await (ai.interactions as any).create(
        {
          ...payload,
          model,
        },
        {
          // Disable SDK internal backoff loops that cause 33s–70s hangs on 429/503;
          // failover immediately across candidate models instead.
          maxRetries: 0,
          timeout: MODEL_REQUEST_TIMEOUT_MS,
        }
      );
      modelCooldownUntil.delete(model);
      return { interaction, model };
    } catch (err: any) {
      const status = extractHttpStatus(err);
      lastErr = err;
      lastStatus = status;

      if (status === 429) {
        modelCooldownUntil.set(model, Date.now() + RATE_LIMIT_COOLDOWN_MS);
        console.warn('[MediAI][AppointmentAgentText] model_rate_limited', {
          model,
          status,
          cooldownSec: RATE_LIMIT_COOLDOWN_MS / 1000,
        });
        continue;
      }

      if (status === 503 || status === 504) {
        modelCooldownUntil.set(model, Date.now() + OVERLOAD_COOLDOWN_MS);
        console.warn('[MediAI][AppointmentAgentText] model_unavailable', {
          model,
          status,
          cooldownSec: OVERLOAD_COOLDOWN_MS / 1000,
        });
        continue;
      }

      // Non-transient error (e.g., 400 invalid input or 403 invalid key): fail fast
      throw err;
    }
  }

  if (lastErr) {
    (lastErr as any).__resolvedStatus = lastStatus;
    throw lastErr;
  }
  const fallbackErr = new Error('No Gemini text model is currently available.');
  (fallbackErr as any).__resolvedStatus = 503;
  throw fallbackErr;
}

export interface TextAgentTurnResult {
  ok: boolean;
  statusCode: number;
  reply?: string;
  sessionId?: string;
  bookedAppointment?: Record<string, unknown>;
  cancelledAppointment?: Record<string, unknown>;
  error?: string;
}

export async function runAppointmentAgentTextTurn(params: {
  auth: VerifiedAppointmentAuth;
  sessionId: string;
  message: string;
}): Promise<TextAgentTurnResult> {
  const ai = getTextAiClient();
  if (!ai) {
    return {
      ok: false,
      statusCode: 503,
      error: 'Appointment Agent AI service is not configured (GEMINI_API_KEY is missing).',
    };
  }

  if (!params.auth.valid || !params.auth.userId) {
    return {
      ok: false,
      statusCode: 401,
      error: 'Authentication required. Please sign in again.',
    };
  }

  pruneSessions();
  const sessionKey = buildSessionKey(params.auth.userId, params.sessionId);
  const existing = sessionStore.get(sessionKey);
  const baseHistory: HistoryItem[] = existing ? [...existing.items] : [];

  const userTurn: HistoryItem = {
    type: 'user_input',
    content: [{ type: 'text', text: params.message }],
  };

  let conversationItems: HistoryItem[] = [...baseHistory, userTurn];
  let bookedAppointment: Record<string, unknown> | undefined;
  let cancelledAppointment: Record<string, unknown> | undefined;
  let stickyModel: string | undefined;

  const systemInstruction = buildAppointmentAgentSystemInstruction({
    mode: 'text',
    auth: params.auth,
  });

  try {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const { interaction, model } = await createInteractionWithFailover(
        ai,
        {
          system_instruction: systemInstruction,
          input: conversationItems,
          tools: APPOINTMENT_AGENT_INTERACTIONS_TOOLS,
          store: false,
        },
        stickyModel
      );
      stickyModel = model;

      const steps: HistoryItem[] = Array.isArray(interaction?.steps) ? interaction.steps : [];
      const functionCalls = steps.filter(
        (step) => step && step.type === 'function_call' && typeof step.name === 'string'
      );

      conversationItems = [...conversationItems, ...steps];

      if (functionCalls.length === 0) {
        const replyText =
          typeof interaction?.output_text === 'string' ? interaction.output_text.trim() : '';

        if (!replyText) {
          console.error('[MediAI][AppointmentAgentText] Empty output_text returned from model', {
            sessionId: params.sessionId,
            model,
            round,
            stepTypes: steps.map((s) => s?.type),
          });
          return {
            ok: false,
            statusCode: 502,
            error: 'The appointment agent returned an empty response. Please try again.',
          };
        }

        // Persist bounded clean history for multi-turn continuity isolated to (userId, sessionId)
        const trimmedHistory = conversationItems.slice(-MAX_HISTORY_ITEMS);
        const firstUserIdx = trimmedHistory.findIndex((item) => item?.type === 'user_input');
        sessionStore.set(sessionKey, {
          items: firstUserIdx >= 0 ? trimmedHistory.slice(firstUserIdx) : [userTurn],
          updatedAt: Date.now(),
        });

        return {
          ok: true,
          statusCode: 200,
          reply: replyText,
          sessionId: params.sessionId,
          ...(bookedAppointment ? { bookedAppointment } : {}),
          ...(cancelledAppointment ? { cancelledAppointment } : {}),
        };
      }

      const resultSteps: HistoryItem[] = await Promise.all(
        functionCalls.map(async (call) => {
          const parsedArgs =
            call.arguments && typeof call.arguments === 'object'
              ? (call.arguments as Record<string, unknown>)
              : typeof call.arguments === 'string'
              ? (() => {
                  try {
                    return JSON.parse(call.arguments);
                  } catch {
                    return {};
                  }
                })()
              : {};

          const toolResult = await executeAppointmentTool(call.name, parsedArgs, params.auth);
          console.info('[MediAI][AppointmentAgentText] tool_executed', {
            model,
            tool: call.name,
            ok: toolResult.ok,
            statusCode: toolResult.statusCode,
          });

          if (toolResult.ok && toolResult.bookedAppointment) {
            bookedAppointment = toolResult.bookedAppointment;
          }
          if (toolResult.ok && toolResult.cancelledAppointment) {
            cancelledAppointment = toolResult.cancelledAppointment;
          }

          return {
            type: 'function_result',
            call_id: call.id,
            name: call.name,
            result: JSON.stringify(
              toolResult.ok
                ? toolResult.data || { ok: true }
                : { ok: false, status_code: toolResult.statusCode, error: toolResult.error }
            ),
          };
        })
      );

      conversationItems = [...conversationItems, ...resultSteps];
    }

    return {
      ok: false,
      statusCode: 500,
      error:
        'The appointment agent needed too many steps to complete this request. Please simplify your message and try again.',
    };
  } catch (err: any) {
    const resolvedStatus = Number(err?.__resolvedStatus) || extractHttpStatus(err);
    console.error('[MediAI][AppointmentAgentText] Unhandled error:', {
      sessionId: params.sessionId,
      statusCode: resolvedStatus,
      message: redactSensitiveText(err, 400),
    });

    if (resolvedStatus === 429) {
      return {
        ok: false,
        statusCode: 429,
        error:
          'The AI appointment assistant has reached its temporary rate limit. Please wait a moment and try again, or use Voice Chat / the Book New Appointment button.',
      };
    }
    if (resolvedStatus === 503 || resolvedStatus === 504) {
      return {
        ok: false,
        statusCode: resolvedStatus,
        error:
          'The AI appointment assistant is temporarily busy or timed out. Please try again in a few seconds.',
      };
    }

    return {
      ok: false,
      statusCode: resolvedStatus >= 400 && resolvedStatus <= 599 ? resolvedStatus : 500,
      error: `Appointment agent error: ${redactSensitiveText(err, 220)}`,
    };
  }
}
