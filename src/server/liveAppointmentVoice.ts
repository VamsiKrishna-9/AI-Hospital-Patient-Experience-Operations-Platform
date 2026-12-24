/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Server as HttpServer, IncomingMessage } from 'http';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  GoogleGenAI,
  Modality,
  type LiveServerMessage,
} from '@google/genai';
import {
  APPOINTMENT_AGENT_LIVE_TOOLS,
  buildAppointmentAgentSystemInstruction,
  executeAppointmentTool,
  redactSensitiveText,
  verifySupabaseUserAndPatient,
  type VerifiedAppointmentAuth,
} from './appointmentAgentTools';

const LIVE_WS_PATH = '/api/appointment-agent/live';
const LIVE_MODEL = 'gemini-4-live';
const LIVE_VOICE_NAME = 'Zephyr';
const AUTH_TIMEOUT_MS = 10000;
const HEARTBEAT_INTERVAL_MS = 30000;
const MAX_WS_PAYLOAD_BYTES = 256 * 1024;

const ALLOWED_LANGUAGES: Record<string, string> = {
  'en-US': 'English (United States)',
  'en-GB': 'English (United Kingdom)',
  'en-IN': 'English (India)',
};

// Single module-scope v1beta Live API client (SDK 3.x defaults to v1, which does not serve BidiGenerateContent).
let cachedLiveAi: GoogleGenAI | null = null;
let cachedLiveApiKey = '';

function getLiveAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim() || '';
  if (!apiKey) return null;
  if (!cachedLiveAi || cachedLiveApiKey !== apiKey) {
    cachedLiveAi = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    cachedLiveApiKey = apiKey;
  }
  return cachedLiveAi;
}

function sanitizeLanguage(raw: unknown): string {
  if (typeof raw === 'string' && Object.prototype.hasOwnProperty.call(ALLOWED_LANGUAGES, raw)) {
    return raw;
  }
  return 'en-US';
}

function sanitizeSessionId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (!/^[A-Za-z0-9._:-]+$/.test(trimmed)) return null;
  return trimmed;
}

function isAllowedOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const forwardedHost = String(req.headers['x-forwarded-host'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const hostHeader = String(req.headers.host || '').trim().toLowerCase();
    if (forwardedHost && originHost === forwardedHost) return true;
    if (hostHeader && originHost === hostHeader) return true;
    if (
      originHost.startsWith('localhost:') ||
      originHost === 'localhost' ||
      originHost.startsWith('127.0.0.1:')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore send failure on closing socket
    }
  }
}

export function attachAppointmentLiveVoiceServer(httpServer: HttpServer): WebSocketServer {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });

  httpServer.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }

    if (pathname !== LIVE_WS_PATH) {
      return;
    }

    if (!isAllowedOrigin(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (clientWs: WebSocket) => {
    let authenticated = false;
    let closed = false;
    let authContext: VerifiedAppointmentAuth | null = null;
    let sessionId = '';
    let languageCode = 'en-US';
    let liveSession: Awaited<ReturnType<GoogleGenAI['live']['connect']>> | null = null;
    let isAlive = true;

    const authTimer = setTimeout(() => {
      if (!authenticated && !closed) {
        sendJson(clientWs, {
          type: 'error',
          code: 'AUTH_TIMEOUT',
          message: 'Voice authentication timed out. Please try again.',
        });
        try {
          clientWs.close(4001, 'Auth timeout');
        } catch {
          // Ignore close failure
        }
      }
    }, AUTH_TIMEOUT_MS);

    const heartbeatTimer = setInterval(() => {
      if (closed) return;
      if (!isAlive) {
        cleanup();
        try {
          clientWs.terminate();
        } catch {
          // Ignore terminate error
        }
        return;
      }
      isAlive = false;
      try {
        clientWs.ping();
      } catch {
        // Ignore ping error
      }
    }, HEARTBEAT_INTERVAL_MS);

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearTimeout(authTimer);
      clearInterval(heartbeatTimer);

      if (liveSession) {
        try {
          liveSession.close();
        } catch {
          // Ignore Live API close error
        }
        liveSession = null;
      }
    };

    clientWs.on('pong', () => {
      isAlive = true;
    });

    clientWs.on('close', () => {
      cleanup();
    });

    clientWs.on('error', () => {
      cleanup();
    });

    const handleToolCalls = async (message: LiveServerMessage) => {
      const calls = message.toolCall?.functionCalls;
      if (!calls?.length || !liveSession || closed) return;

      for (const call of calls) {
        const toolName = typeof call.name === 'string' ? call.name : '';
        if (!authContext?.valid) {
          try {
            liveSession.sendToolResponse({
              functionResponses: [
                {
                  id: call.id,
                  name: toolName,
                  response: {
                    ok: false,
                    error: 'Authentication required. Please sign in again.',
                  },
                },
              ],
            });
          } catch {
            // Ignore closed session
          }
          continue;
        }

        sendJson(clientWs, { type: 'tool_start', tool: toolName });

        const toolArgs =
          call.args && typeof call.args === 'object'
            ? (call.args as Record<string, unknown>)
            : {};

        const result = await executeAppointmentTool(toolName, toolArgs, authContext);

        console.info('[MediAI][LiveVoice] tool_executed', {
          tool: toolName,
          ok: result.ok,
          statusCode: result.statusCode,
        });

        if (closed || !liveSession) return;

        sendJson(clientWs, { type: 'tool_end', tool: toolName, ok: result.ok });

        if (result.ok && result.bookedAppointment) {
          sendJson(clientWs, {
            type: 'appointment_booked',
            appointment: result.bookedAppointment,
          });
        }

        if (result.ok && result.cancelledAppointment) {
          sendJson(clientWs, {
            type: 'appointment_cancelled',
            appointment: result.cancelledAppointment,
          });
        }

        if (!result.ok && (result.statusCode === 401 || result.statusCode === 403)) {
          sendJson(clientWs, {
            type: 'error',
            code: 'AUTH_EXPIRED',
            message:
              result.error ||
              'Your session expired while talking with the appointment assistant. Please sign in again.',
          });
        }

        try {
          liveSession.sendToolResponse({
            functionResponses: [
              {
                id: call.id,
                name: toolName,
                response: result.ok
                  ? { ok: true, ...(result.data || {}) }
                  : {
                      ok: false,
                      status_code: result.statusCode,
                      error: result.error || 'Tool execution failed.',
                    },
              },
            ],
          });
        } catch {
          // Ignore send failure on closed session
        }
      }
    };

    const startGeminiLiveSession = async () => {
      const liveAi = getLiveAiClient();
      if (!liveAi) {
        sendJson(clientWs, {
          type: 'error',
          code: 'GEMINI_NOT_CONFIGURED',
          message:
            'Real-time voice is not configured on the server (GEMINI_API_KEY is missing).',
        });
        try {
          clientWs.close(4003, 'Gemini API key missing');
        } catch {
          // Ignore close error
        }
        return;
      }

      if (!authContext?.valid) {
        sendJson(clientWs, {
          type: 'error',
          code: 'AUTH_FAILED',
          message: 'Authentication failed. Please sign in again.',
        });
        try {
          clientWs.close(4001, 'Auth failed');
        } catch {
          // Ignore close error
        }
        return;
      }

      const systemInstruction = buildAppointmentAgentSystemInstruction({
        mode: 'voice',
        languageLabel: ALLOWED_LANGUAGES[languageCode] || 'English (United States)',
        auth: authContext,
      });

      try {
        const session = await liveAi.live.connect({
          model: LIVE_MODEL,
          config: {
            responseModalities: [Modality.AUDIO],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: LIVE_VOICE_NAME,
                },
              },
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            tools: [{ functionDeclarations: APPOINTMENT_AGENT_LIVE_TOOLS }],
            systemInstruction,
          },
          callbacks: {
            onopen: () => {
              if (!closed) {
                console.info('[MediAI][LiveVoice] Gemini Live session opened', {
                  model: LIVE_MODEL,
                  language: languageCode,
                  hasPatientRecord: Boolean(authContext?.patientId),
                });
              }
            },
            onmessage: (message: LiveServerMessage) => {
              if (closed) return;

              const content = message.serverContent;
              if (content?.inputTranscription?.text) {
                sendJson(clientWs, {
                  type: 'input_transcript',
                  text: content.inputTranscription.text,
                });
              }
              if (content?.outputTranscription?.text) {
                sendJson(clientWs, {
                  type: 'output_transcript',
                  text: content.outputTranscription.text,
                });
              }

              for (const part of content?.modelTurn?.parts ?? []) {
                if (part.inlineData?.data) {
                  sendJson(clientWs, {
                    type: 'audio',
                    data: part.inlineData.data,
                  });
                }
              }

              if (content?.interrupted) {
                sendJson(clientWs, { type: 'interrupted' });
              }

              if (content?.turnComplete) {
                sendJson(clientWs, { type: 'turn_complete' });
              }

              if (message.toolCall?.functionCalls?.length) {
                void handleToolCalls(message);
              }
            },
            onerror: (err: any) => {
              if (closed) return;
              const safeMsg = redactSensitiveText(err?.message || err, 260);
              console.warn('[MediAI][LiveVoice] Gemini Live error:', safeMsg);
              sendJson(clientWs, {
                type: 'error',
                code: 'GEMINI_LIVE_ERROR',
                message: `Real-time voice connection error: ${safeMsg}`,
              });
            },
            onclose: (event: any) => {
              if (closed) return;
              const reason =
                typeof event?.reason === 'string' ? redactSensitiveText(event.reason, 260) : '';
              const code = typeof event?.code === 'number' ? event.code : 1000;
              console.info('[MediAI][LiveVoice] Gemini Live session closed', { code });
              if (code !== 1000 && code !== 1005) {
                sendJson(clientWs, {
                  type: 'error',
                  code: 'GEMINI_CLOSED',
                  message: reason
                    ? `Voice session closed: ${reason}`
                    : 'Real-time voice session ended unexpectedly. Tap the mic to reconnect.',
                });
              }
              cleanup();
              try {
                clientWs.close(1000, 'Gemini session closed');
              } catch {
                // Ignore close error
              }
            },
          },
        });

        if (closed) {
          try {
            session.close();
          } catch {
            // Ignore close error
          }
          return;
        }

        liveSession = session;
        sendJson(clientWs, {
          type: 'ready',
          model: LIVE_MODEL,
          sessionId,
          language: languageCode,
        });
      } catch (err: any) {
        const safeMsg = redactSensitiveText(err?.message || err, 260);
        console.error('[MediAI][LiveVoice] Failed to connect to Gemini Live:', safeMsg);
        sendJson(clientWs, {
          type: 'error',
          code: 'GEMINI_CONNECT_FAILED',
          message: `Unable to start Gemini Live voice session: ${safeMsg}`,
        });
        cleanup();
        try {
          clientWs.close(1011, 'Gemini connect failed');
        } catch {
          // Ignore close error
        }
      }
    };

    clientWs.on('message', async (rawData: RawData) => {
      if (closed) return;
      let msg: any;
      try {
        msg = JSON.parse(rawData.toString('utf8'));
      } catch {
        sendJson(clientWs, {
          type: 'error',
          code: 'INVALID_MESSAGE',
          message: 'Malformed WebSocket message.',
        });
        return;
      }

      if (!msg || typeof msg !== 'object') return;

      if (!authenticated) {
        if (msg.type !== 'auth') {
          sendJson(clientWs, {
            type: 'error',
            code: 'AUTH_REQUIRED',
            message: 'Authentication is required before starting voice streaming.',
          });
          cleanup();
          try {
            clientWs.close(4001, 'Auth required');
          } catch {
            // Ignore close error
          }
          return;
        }

        const parsedSessionId = sanitizeSessionId(msg.sessionId);
        if (!parsedSessionId) {
          sendJson(clientWs, {
            type: 'error',
            code: 'INVALID_SESSION',
            message: 'A valid chat session ID is required for voice chat.',
          });
          cleanup();
          try {
            clientWs.close(4002, 'Invalid session ID');
          } catch {
            // Ignore close error
          }
          return;
        }

        const verification = await verifySupabaseUserAndPatient(
          typeof msg.token === 'string' ? msg.token : ''
        );
        if (!verification.valid) {
          sendJson(clientWs, {
            type: 'error',
            code: 'AUTH_FAILED',
            message: verification.error || 'Authentication failed. Please sign in again.',
          });
          cleanup();
          try {
            clientWs.close(4001, 'Auth failed');
          } catch {
            // Ignore close error
          }
          return;
        }

        clearTimeout(authTimer);
        authenticated = true;
        authContext = verification;
        sessionId = parsedSessionId;
        languageCode = sanitizeLanguage(msg.language);
        await startGeminiLiveSession();
        return;
      }

      // Authenticated message handling
      if (msg.type === 'audio' && typeof msg.data === 'string' && msg.data.length > 0) {
        if (!liveSession) return;
        try {
          liveSession.sendRealtimeInput({
            audio: {
              data: msg.data,
              mimeType: 'audio/pcm;rate=16000',
            },
          });
        } catch {
          // Ignore transient write errors on closing session
        }
        return;
      }

      if (msg.type === 'update_token' && typeof msg.token === 'string') {
        const verification = await verifySupabaseUserAndPatient(msg.token);
        if (verification.valid) {
          authContext = verification;
        } else {
          sendJson(clientWs, {
            type: 'error',
            code: 'AUTH_EXPIRED',
            message: verification.error || 'Your session expired. Please sign in again.',
          });
        }
        return;
      }

      if (msg.type === 'user_text' && typeof msg.text === 'string' && msg.text.trim()) {
        if (!liveSession) return;
        try {
          liveSession.sendClientContent({
            turns: [
              {
                role: 'user',
                parts: [
                  {
                    text: `[Context sync — already handled via text chat, do not duplicate tool bookings or cancellations for this message]: ${msg.text
                      .trim()
                      .slice(0, 2000)}`,
                  },
                ],
              },
            ],
            turnComplete: false,
          });
        } catch {
          // Ignore write errors on closing session
        }
        return;
      }

      if (msg.type === 'interrupt') {
        sendJson(clientWs, { type: 'interrupted' });
        return;
      }

      if (msg.type === 'close') {
        cleanup();
        try {
          clientWs.close(1000, 'Client closed');
        } catch {
          // Ignore close error
        }
      }
    });
  });

  console.info(`[MediAI][LiveVoice] WebSocket bridge mounted on ${LIVE_WS_PATH}`);
  return wss;
}
