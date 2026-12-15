/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * MediAI Conversation Session Memory, 5-Way Intent Router & Follow-Up Resolver
 *
 * Provides:
 * 1. Strictly session-isolated chronological conversation history (`human` / `ai` turns)
 *    supporting both authenticated owned conversations (Supabase / memory store) and
 *    `session_id`-keyed API sessions without adding external paid infrastructure.
 * 2. Deterministic + LLM-assisted 5-way intent routing:
 *    - GENERAL  : Greetings, thanks, pleasantries, assistant identity/capabilities (never triggers RAG)
 *    - HISTORY  : Questions about prior session turns/answers/topics (never triggers RAG)
 *    - LIVE_DB  : Real-time Supabase Silver operational counts & schedules
 *    - HYBRID   : Combined live Supabase Silver queries + authorized document knowledge
 *    - DOCUMENT : Strict document-grounded RAG retrieval (preserving strict unsupported rejection)
 * 3. Grounded history answering directly from actual stored chronological messages.
 * 4. Contextual follow-up resolution using session history before intent routing.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { GoogleGenAI } from '@google/genai';
import type { HospitalRole } from '../types/auth';
import {
  getUserConversationWithMessages,
  type StoredConversation,
  type VerifiedConversationOwner,
} from './aiConversations';
import {
  classifyChatIntent,
  type ChatIntentClassification,
} from './hybridRagQuery';

export type ConversationIntent = 'GENERAL' | 'HISTORY' | 'DOCUMENT' | 'LIVE_DB' | 'HYBRID';

export interface SessionChatMessage {
  role: 'human' | 'ai';
  content: string;
  intent?: ConversationIntent;
  createdAt: string;
}

export interface ConversationRoutingResult {
  intent: ConversationIntent;
  originalQuestion: string;
  resolvedQuestion: string;
  wasFollowUpResolved: boolean;
  liveClassification: ChatIntentClassification;
}

const MAX_MESSAGES_PER_SESSION = 60;
const MAX_TRACKED_SESSIONS = 1000;

// In-memory chronological history store keyed strictly by session_id (with LRU eviction)
const sessionHistoryStore = new Map<string, SessionChatMessage[]>();

function touchSessionBucket(sessionId: string, messages: SessionChatMessage[]): void {
  if (sessionHistoryStore.has(sessionId)) {
    sessionHistoryStore.delete(sessionId);
  } else if (sessionHistoryStore.size >= MAX_TRACKED_SESSIONS) {
    const oldestKey = sessionHistoryStore.keys().next().value;
    if (oldestKey) {
      sessionHistoryStore.delete(oldestKey);
    }
  }
  sessionHistoryStore.set(sessionId, messages.slice(-MAX_MESSAGES_PER_SESSION));
}

function mapQueryModeToIntent(queryMode?: string | null): ConversationIntent | undefined {
  const mode = (queryMode || '').toLowerCase().trim();
  if (mode === 'general') return 'GENERAL';
  if (mode === 'history') return 'HISTORY';
  if (mode === 'live_db') return 'LIVE_DB';
  if (mode === 'hybrid') return 'HYBRID';
  if (mode === 'static_rag' || mode === 'document') return 'DOCUMENT';
  return undefined;
}

/**
 * Loads prior chronological conversation history for the current session BEFORE
 * the current user turn is stored. Never mixes messages across session IDs.
 */
export async function getSessionHistory(
  supabaseAdmin: SupabaseClient | null,
  params: {
    sessionId: string;
    activeConversation?: StoredConversation | null;
    owner?: VerifiedConversationOwner | null;
  }
): Promise<SessionChatMessage[]> {
  const { sessionId, activeConversation, owner } = params;

  // 1. Prefer verified owned conversation messages when an authenticated conversation is active
  if (activeConversation && owner) {
    try {
      const convResult = await getUserConversationWithMessages(
        supabaseAdmin,
        activeConversation.id,
        owner
      );
      if (convResult.status === 'ok' && Array.isArray(convResult.messages) && convResult.messages.length > 0) {
        const mapped: SessionChatMessage[] = convResult.messages.map((m) => ({
          role: m.sender === 'user' ? 'human' : 'ai',
          content: m.content,
          intent: mapQueryModeToIntent(m.query_mode),
          createdAt: m.created_at,
        }));
        touchSessionBucket(sessionId, mapped);
        return mapped;
      }
    } catch (err: any) {
      console.log('[Session Memory] Owned conversation read notice:', err?.message || err);
    }
  }

  // 2. Fall back to in-memory session_id history (used for stateless session_id API callers & guests)
  const existing = sessionHistoryStore.get(sessionId);
  return existing ? existing.map((m) => ({ ...m })) : [];
}

/**
 * Appends a completed (human, ai) exchange in strict chronological order for `sessionId`.
 * Guards against duplicating the exact same turn twice.
 */
export function recordSessionTurn(
  sessionId: string,
  userContent: string,
  assistantContent: string,
  intent: ConversationIntent
): void {
  if (!sessionId || !userContent.trim() || !assistantContent.trim()) {
    return;
  }

  const existing = sessionHistoryStore.get(sessionId) || [];
  const nowMs = Date.now();
  const next: SessionChatMessage[] = [
    ...existing,
    {
      role: 'human',
      content: userContent.trim(),
      intent,
      createdAt: new Date(nowMs).toISOString(),
    },
    {
      role: 'ai',
      content: assistantContent.trim(),
      intent,
      createdAt: new Date(nowMs + 1).toISOString(),
    },
  ];
  touchSessionBucket(sessionId, next);
}

/**
 * Clears session history for a deleted conversation or session reset.
 */
export function clearSessionHistory(sessionId: string): void {
  if (sessionId) {
    sessionHistoryStore.delete(sessionId);
  }
}

/**
 * Test helper to clear all in-memory session histories cleanly.
 */
export function _clearAllSessionHistoriesForTests(): void {
  sessionHistoryStore.clear();
}

// ============================================================================
// DETERMINISTIC INTENT DETECTORS (GENERAL & HISTORY)
// ============================================================================

const HISTORY_INTENT_PATTERNS: RegExp[] = [
  /\bwhat\s+(?:is|was)\s+my\s+(?:last|previous|prior|most\s+recent|earlier)\s+(?:question|message|prompt|query)\b/i,
  /\bwhat\s+(?:is|was)\s+my\s+(?:first|initial|original)\s+(?:question|message|prompt|query)\b/i,
  /\bwhat\s+(?:is|was)\s+(?:the\s+)?(?:first|last|previous)\s+thing\s+i\s+(?:asked|said|sent)\b/i,
  /\bwhat\s+(?:is|was)\s+(?:your|the)\s+(?:last|previous|prior|most\s+recent)\s+(?:answer|response|reply|message)\b/i,
  /\bwhat\s+did\s+i\s+(?:just\s+)?(?:ask|say|send)(?:\s+(?:before\s+that|earlier|previously|first|last))?\b/i,
  /\bwhat\s+(?:question\s+)?did\s+i\s+ask\s+before\s+(?:that|my\s+last(?:\s+question)?)\b/i,
  /\bwhat\s+(?:is|was)\s+(?:the\s+)?question\s+before\s+(?:that|my\s+last(?:\s+question)?|the\s+previous(?:\s+one)?)\b/i,
  /\bwhat\s+did\s+(?:you|we)\s+(?:just\s+)?(?:say|reply|answer|discuss|talk\s+about)\b/i,
  /\b(?:can\s+you\s+|could\s+you\s+|please\s+)?repeat\s+(?:your\s+)?(?:last|previous|prior)\s+(?:answer|response|reply|message)\b/i,
  /\bwhat\s+(?:is|was)\s+(?:the\s+)?(?:main\s+)?topic\s+of\s+our\s+(?:conversation|chat|discussion)\b/i,
  /\b(?:summarize|recap|review|show)\s+(?:our\s+)?(?:conversation|chat|discussion|session)(?:\s+history)?\b/i,
  /\bwhat\s+have\s+we\s+(?:discussed|talked\s+about)\b/i,
  /\b(?:show|what\s+was)\s+(?:our\s+|my\s+)?last\s+(?:complete\s+)?(?:conversation|exchange|turn)\b/i,
];

/**
 * Deterministically detects conversation-history meta-questions so they never
 * trigger document/FAISS retrieval or depend solely on LLM classification.
 */
export function isHistoryIntentQuestion(rawQuestion: string): boolean {
  const cleaned = (rawQuestion || '').trim();
  if (!cleaned) return false;
  return HISTORY_INTENT_PATTERNS.some((pattern) => pattern.test(cleaned));
}

const GENERAL_GREETING_ONLY_REGEX =
  /^(?:hi|hello|hey|heya|hiya|howdy|greetings|yo|good\s+(?:morning|afternoon|evening|day)|morning|afternoon|evening)(?:\s+(?:there|everyone|assistant|mediai|bot|ai))?[!.,?\s]*$/i;

const GENERAL_WELLBEING_REGEX =
  /^(?:(?:hi|hello|hey)[,!.\s]+)?(?:how\s+are\s+you(?:\s+doing|\s+today)?|how(?:'s|\s+is)\s+it\s+going|how\s+do\s+you\s+do|what(?:'s|\s+is)\s+up)[!.,?\s]*$/i;

const GENERAL_GRATITUDE_OR_FAREWELL_REGEX =
  /^(?:thank\s+you(?:\s+(?:so\s+much|very\s+much|again))?|thanks(?:\s+(?:a\s+lot|so\s+much|again))?|thx|ty|appreciate\s+it|bye|goodbye|good\s+bye|see\s+you(?:\s+(?:later|soon))?|take\s+care|have\s+a\s+(?:good|great|nice)\s+(?:day|one|evening))[!.,?\s]*$/i;

const GENERAL_IDENTITY_OR_CAPABILITY_REGEX =
  /^(?:(?:hi|hello|hey)[,!.\s]+)?(?:who\s+are\s+you|what\s+are\s+you|what\s+is\s+your\s+name|what\s+can\s+you\s+do(?:\s+for\s+me)?|how\s+can\s+you\s+help(?:\s+me)?|introduce\s+yourself)[!.,?\s]*$/i;

/**
 * Deterministically detects simple conversational greetings, pleasantries, thanks,
 * farewells, and assistant identity/capability questions.
 * Strictly avoids catching out-of-domain topics (e.g. "Python", "Explain LangChain",
 * "AI ML") or hospital knowledge queries ("What services does MediAI provide?"),
 * ensuring strict document-grounded RAG rejection stays 100% intact.
 */
export function isGeneralConversationQuestion(rawQuestion: string): boolean {
  const cleaned = (rawQuestion || '').trim();
  if (!cleaned || cleaned.length > 140) return false;

  return (
    GENERAL_GREETING_ONLY_REGEX.test(cleaned) ||
    GENERAL_WELLBEING_REGEX.test(cleaned) ||
    GENERAL_GRATITUDE_OR_FAREWELL_REGEX.test(cleaned) ||
    GENERAL_IDENTITY_OR_CAPABILITY_REGEX.test(cleaned)
  );
}

// ============================================================================
// GENERAL CONVERSATIONAL RESPONSE GENERATOR
// ============================================================================

function buildDeterministicGeneralReply(
  question: string,
  verifiedRole: HospitalRole | null
): string {
  const cleaned = question.trim();

  if (GENERAL_GREETING_ONLY_REGEX.test(cleaned)) {
    return 'Hello! How can I help you today?';
  }

  if (GENERAL_WELLBEING_REGEX.test(cleaned)) {
    return "I'm doing well, thank you for asking! How can I help you with MediAI today?";
  }

  if (/^(?:thank|thanks|thx|ty|appreciate)/i.test(cleaned)) {
    return "You're welcome! Let me know if there's anything else I can help you with.";
  }

  if (/^(?:bye|goodbye|good\s+bye|see\s+you|take\s+care|have\s+a\s+)/i.test(cleaned)) {
    return 'Goodbye! Feel free to reach out anytime if you need help with MediAI.';
  }

  const roleCapabilitySummary: Record<HospitalRole | 'guest', string> = {
    patient:
      'check your appointment status, see available doctors, and answer questions from authorized MediAI patient and general hospital guides.',
    doctor:
      'check your schedule, doctor availability, assigned staff counts, and answer questions from authorized MediAI clinical and hospital guides.',
    staff:
      'check live hospital appointment totals, doctor availability, staff assignments, and answer questions from authorized MediAI staff and hospital guides.',
    admin:
      'retrieve live hospital-wide patient, doctor, staff, and appointment statistics, and answer questions across all authorized MediAI knowledge-base documents.',
    guest:
      'check doctor availability and answer general hospital questions from authorized MediAI guides.',
  };

  const roleKey = verifiedRole || 'guest';
  return `I'm the MediAI Hospital Assistant. I can help you ${roleCapabilitySummary[roleKey]} What would you like to ask?`;
}

/**
 * Generates a natural conversational reply for GENERAL intents using the existing
 * server-side LLM when available, with a crisp deterministic fallback so greetings
 * never fail or trigger document retrieval.
 */
export async function generateGeneralConversationReply(params: {
  question: string;
  verifiedRole: HospitalRole | null;
  priorHistory: SessionChatMessage[];
}): Promise<string> {
  const deterministicFallback = buildDeterministicGeneralReply(
    params.question,
    params.verifiedRole
  );

  // For ultra-simple single-phrase greetings like "Hi" / "Hello", return immediately for snappy UX
  if (GENERAL_GREETING_ONLY_REGEX.test(params.question.trim())) {
    return deterministicFallback;
  }

  const geminiApiKey = process.env.GEMINI_API_KEY?.trim();
  if (!geminiApiKey || geminiApiKey.length <= 10) {
    return deterministicFallback;
  }

  try {
    const ai = new GoogleGenAI({
      apiKey: geminiApiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const roleLabel = params.verifiedRole || 'guest';
    const recentHistoryText = params.priorHistory
      .slice(-4)
      .map((m) => `${m.role === 'human' ? 'User' : 'Assistant'}: ${m.content.slice(0, 240)}`)
      .join('\n');

    const systemInstruction = [
      'You are the MediAI Hospital Assistant responding to a brief general conversational message (such as a greeting, well-being check, thank-you, farewell, or question about who you are / what you can do).',
      `Caller role: ${roleLabel}.`,
      'Respond naturally, warmly, and concisely in 1-2 sentences.',
      'Do NOT claim information is missing from a knowledge base.',
      'Do NOT fabricate any live hospital counts, schedules, policies, or patient data.',
    ].join('\n');

    const prompt = recentHistoryText
      ? `Recent conversation:\n${recentHistoryText}\n\nCurrent user message: ${params.question}`
      : `Current user message: ${params.question}`;

    for (const modelName of ['gemini-3.5-flash-lite', 'gemini-4-hydrogen']) {
      try {
        const response = await ai.models.generateContent({
          model: modelName,
          contents: prompt,
          config: { systemInstruction },
        });
        const text = (response.text || '').trim();
        if (text) {
          return text;
        }
      } catch {
        // Try next model or deterministic fallback
      }
    }
  } catch {
    // Non-fatal; return crisp deterministic greeting/acknowledgement
  }

  return deterministicFallback;
}

// ============================================================================
// GROUNDED HISTORY ANSWER GENERATOR (ZERO HALLUCINATION)
// ============================================================================

/**
 * Answers conversation-history questions strictly from actual stored chronological
 * `HumanMessage` / `AIMessage` history in the current session.
 * Never fabricates prior turns and never confuses the current question with prior turns.
 */
export function answerHistoryQuestion(
  question: string,
  priorHistory: SessionChatMessage[]
): string {
  const humanMessages = priorHistory.filter((m) => m.role === 'human');
  const aiMessages = priorHistory.filter((m) => m.role === 'ai');

  if (humanMessages.length === 0 && aiMessages.length === 0) {
    return 'There is no previous conversation history available in this session yet.';
  }

  const lower = question.toLowerCase();

  // 1. First user question
  if (/\b(?:first|initial|original)\s+(?:question|message|prompt|query|thing\s+i\s+(?:asked|said|sent))\b/i.test(lower) || /\bask\s+first\b/i.test(lower)) {
    if (humanMessages.length === 0) {
      return 'There is no previous user question recorded in this session yet.';
    }
    return `Your first question was: "${humanMessages[0].content}"`;
  }

  // 2. Question before the previous question (penultimate)
  if (
    /\bbefore\s+(?:that|my\s+last(?:\s+question)?|the\s+previous(?:\s+one)?)\b/i.test(lower) ||
    /\bsecond\s+to\s+last\b/i.test(lower)
  ) {
    // Prefer non-history questions if user is asking a chain of history questions
    const nonHistoryHumans = humanMessages.filter((m) => m.intent !== 'HISTORY');
    const sourceList = nonHistoryHumans.length >= 2 ? nonHistoryHumans : humanMessages;
    if (sourceList.length < 2) {
      return sourceList.length === 1
        ? `There is only one previous question in this session: "${sourceList[0].content}"`
        : 'There are not enough previous questions in this session yet.';
    }
    return `The question you asked before your last one was: "${sourceList[sourceList.length - 2].content}"`;
  }

  // 3. Last / previous assistant answer (or repeat previous answer)
  if (
    /\b(?:your|the)\s+(?:last|previous|prior|most\s+recent)\s+(?:answer|response|reply|message)\b/i.test(
      lower
    ) ||
    /\brepeat\s+(?:your\s+)?(?:last|previous|prior)\s+(?:answer|response|reply|message)\b/i.test(
      lower
    ) ||
    /\bwhat\s+did\s+you\s+(?:just\s+)?(?:say|reply|answer)\b/i.test(lower)
  ) {
    if (aiMessages.length === 0) {
      return 'I have not provided a previous answer in this session yet.';
    }
    // If the immediately previous turn was a meta-history query (e.g. "What is my last question?"),
    // return the most recent substantive answer so Test B ("What was your last answer?" after
    // "What is my last question?") returns the actual answer from the conversation.
    const lastAi = aiMessages[aiMessages.length - 1];
    const substantiveAis = aiMessages.filter((m) => m.intent !== 'HISTORY');
    const targetAi =
      lastAi.intent === 'HISTORY' && substantiveAis.length > 0
        ? substantiveAis[substantiveAis.length - 1]
        : lastAi;
    return `Your last answer was: "${targetAi.content}"`;
  }

  // 4. Last complete exchange / conversation turn
  if (/\blast\s+(?:complete\s+)?(?:conversation|exchange|turn)\b/i.test(lower)) {
    const lastHuman = humanMessages[humanMessages.length - 1];
    const lastAi = aiMessages[aiMessages.length - 1];
    if (!lastHuman && !lastAi) {
      return 'There is no previous conversation history available in this session yet.';
    }
    return [
      lastHuman ? `Last question: "${lastHuman.content}"` : null,
      lastAi ? `Last answer: "${lastAi.content}"` : null,
    ]
      .filter(Boolean)
      .join('\n');
  }

  // 5. Conversation summary / topic / what did we discuss
  if (
    /\b(?:what\s+did\s+we\s+(?:discuss|talk\s+about)|topic\s+of\s+our\s+(?:conversation|chat|discussion)|summarize|recap|review|what\s+have\s+we\s+(?:discussed|talked\s+about))\b/i.test(
      lower
    )
  ) {
    const substantiveHumans = humanMessages.filter((m) => m.intent !== 'HISTORY');
    const list = (substantiveHumans.length > 0 ? substantiveHumans : humanMessages).slice(-6);
    const bulletList = list.map((m, i) => `${i + 1}. "${m.content}"`).join('\n');
    return `Here is what we have discussed so far in this session (${list.length} previous message${list.length === 1 ? '' : 's'}):\n${bulletList}`;
  }

  // 6. Default history query: previous / last user question
  if (humanMessages.length === 0) {
    return 'There is no previous user question recorded in this session yet.';
  }
  const lastHuman = humanMessages[humanMessages.length - 1];
  const nonHistoryHumans = humanMessages.filter((m) => m.intent !== 'HISTORY');
  const targetHuman =
    lastHuman.intent === 'HISTORY' && nonHistoryHumans.length > 0
      ? nonHistoryHumans[nonHistoryHumans.length - 1]
      : lastHuman;
  return `Your last question was: "${targetHuman.content}"`;
}

// ============================================================================
// CONTEXTUAL FOLLOW-UP RESOLUTION
// ============================================================================

const FOLLOW_UP_TRIGGER_REGEX =
  /^(?:what\s+about|how\s+about|and\s+what\s+about|and\s+(?:the\s+)?(?:doctors?|patients?|appointments?|staff|nurses?)|show\s+(?:their|its|the\s+count)|explain\s+(?:that|it)\s+again|give\s+me\s+more\s+details|tell\s+me\s+more(?:\s+about\s+(?:it|that|them))?|more\s+details|compare\s+both|what\s+about\s+the\s+previous\s+one)\b/i;

const SHORT_ANAPHORA_REGEX =
  /\b(?:that|it|them|their|those|previous\s+one|both)\b/i;

function looksLikeContextualFollowUp(question: string): boolean {
  const cleaned = question.trim();
  if (!cleaned) return false;
  if (FOLLOW_UP_TRIGGER_REGEX.test(cleaned)) return true;
  // Very short questions (<= 7 words) containing anaphoric pronouns like "Explain that again" or "Show their appointments"
  const wordCount = cleaned.split(/\s+/).length;
  if (wordCount <= 7 && SHORT_ANAPHORA_REGEX.test(cleaned)) {
    // Avoid hijacking standalone queries that already specify an explicit domain noun with full phrasing
    if (/\b(?:how\s+many|what\s+is\s+my\s+appointment|which\s+doctors\s+are\s+available|visiting\s+hours)\b/i.test(cleaned)) {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * Resolves contextual follow-up references using prior session turns BEFORE
 * selecting the execution route (LIVE_DB / HYBRID / DOCUMENT).
 * Uses fast deterministic rules for crisp operational follow-ups and falls back to
 * the existing server-side LLM for nuanced follow-ups.
 */
export async function resolveContextualFollowUp(
  question: string,
  priorHistory: SessionChatMessage[]
): Promise<{ resolvedQuestion: string; wasResolved: boolean }> {
  const cleaned = question.trim();
  if (!cleaned || priorHistory.length === 0 || !looksLikeContextualFollowUp(cleaned)) {
    return { resolvedQuestion: cleaned, wasResolved: false };
  }

  const substantiveHumans = priorHistory.filter(
    (m) => m.role === 'human' && m.intent !== 'HISTORY' && m.intent !== 'GENERAL'
  );
  const lastHuman =
    substantiveHumans.length > 0
      ? substantiveHumans[substantiveHumans.length - 1]
      : priorHistory.filter((m) => m.role === 'human').slice(-1)[0];

  if (!lastHuman) {
    return { resolvedQuestion: cleaned, wasResolved: false };
  }

  const lower = cleaned.toLowerCase();
  const prevLower = lastHuman.content.toLowerCase();
  const prevWasLiveOrCount =
    lastHuman.intent === 'LIVE_DB' ||
    lastHuman.intent === 'HYBRID' ||
    /\b(how many|total|count|number of|available|scheduled|registered)\b/i.test(prevLower);

  // 1. Deterministic high-precision operational follow-ups
  if (/^(?:what\s+about|how\s+about|and)\s+(?:the\s+)?(?:doctors?|physicians?)[?!.\s]*$/i.test(lower)) {
    if (/\bavailable\b/i.test(prevLower)) {
      return { resolvedQuestion: 'How many doctors are available today?', wasResolved: true };
    }
    if (prevWasLiveOrCount) {
      return { resolvedQuestion: 'How many doctors are registered?', wasResolved: true };
    }
    return {
      resolvedQuestion: `${lastHuman.content} (specifically regarding doctors)`,
      wasResolved: true,
    };
  }

  if (/^(?:what\s+about|how\s+about|and)\s+(?:the\s+)?patients?[?!.\s]*$/i.test(lower)) {
    if (prevWasLiveOrCount) {
      return { resolvedQuestion: 'How many patients are registered in the hospital?', wasResolved: true };
    }
    return {
      resolvedQuestion: `${lastHuman.content} (specifically regarding patients)`,
      wasResolved: true,
    };
  }

  if (
    /^(?:what\s+about|how\s+about|and)\s+(?:the\s+)?appointments?[?!.\s]*$/i.test(lower) ||
    /^(?:show|check|get)\s+(?:their|the)\s+appointments?[?!.\s]*$/i.test(lower)
  ) {
    if (/\bmy\s+appointment/i.test(prevLower)) {
      return { resolvedQuestion: 'What is my appointment status?', wasResolved: true };
    }
    return {
      resolvedQuestion: 'How many appointments are scheduled today?',
      wasResolved: true,
    };
  }

  if (/^(?:what\s+about|how\s+about|and)\s+(?:the\s+)?(?:staff|staff\s+members?|nurses?)[?!.\s]*$/i.test(lower)) {
    if (/\bassigned\b/i.test(prevLower)) {
      return { resolvedQuestion: 'How many staff members are assigned to doctors?', wasResolved: true };
    }
    if (prevWasLiveOrCount) {
      return { resolvedQuestion: 'How many staff members are registered?', wasResolved: true };
    }
    return {
      resolvedQuestion: `${lastHuman.content} (specifically regarding hospital staff)`,
      wasResolved: true,
    };
  }

  if (/^(?:show|give\s+me|what\s+is)\s+the\s+count[?!.\s]*$/i.test(lower)) {
    if (/\bdoctors?|physicians?\b/i.test(prevLower)) {
      return {
        resolvedQuestion: /\bavailable\b/i.test(prevLower)
          ? 'How many doctors are available today?'
          : 'How many doctors are registered?',
        wasResolved: true,
      };
    }
    if (/\bpatients?\b/i.test(prevLower)) {
      return { resolvedQuestion: 'How many patients are registered?', wasResolved: true };
    }
    if (/\bappointments?\b/i.test(prevLower)) {
      return { resolvedQuestion: 'How many appointments are scheduled today?', wasResolved: true };
    }
    if (/\bstaff\b/i.test(prevLower)) {
      return { resolvedQuestion: 'How many staff members are registered?', wasResolved: true };
    }
  }

  if (/^(?:explain\s+(?:that|it)\s+again|tell\s+me\s+more(?:\s+about\s+(?:it|that|them))?|give\s+me\s+more\s+details|more\s+details)[?!.\s]*$/i.test(lower)) {
    return {
      resolvedQuestion: `Provide more details about: ${lastHuman.content}`,
      wasResolved: true,
    };
  }

  // 2. LLM-assisted contextual rewrite for nuanced follow-ups (e.g. "Compare both", "What about the previous one?")
  const geminiApiKey = process.env.GEMINI_API_KEY?.trim();
  if (geminiApiKey && geminiApiKey.length > 10) {
    try {
      const ai = new GoogleGenAI({
        apiKey: geminiApiKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });

      const historyExcerpt = priorHistory
        .slice(-6)
        .map((m) => `${m.role === 'human' ? 'Human' : 'AI'}: ${m.content.slice(0, 300)}`)
        .join('\n');

      const systemInstruction =
        'Rewrite the user follow-up message into a single self-contained standalone question using ONLY the provided conversation history. Preserve quantitative intent (e.g. "How many ...") when the prior turn asked for a live count. Return ONLY the rewritten standalone question with no commentary.';

      for (const modelName of ['gemini-3.5-flash-lite', 'gemini-4-hydrogen']) {
        try {
          const response = await ai.models.generateContent({
            model: modelName,
            contents: `Conversation History:\n${historyExcerpt}\n\nFollow-up message: ${cleaned}`,
            config: { systemInstruction },
          });
          const rewritten = (response.text || '').trim().replace(/^["']|["']$/g, '');
          if (rewritten && rewritten.length > 3 && rewritten.length < 400) {
            return { resolvedQuestion: rewritten, wasResolved: rewritten !== cleaned };
          }
        } catch {
          // Try next candidate model
        }
      }
    } catch {
      // Fall back to deterministic context append below
    }
  }

  return {
    resolvedQuestion: `${cleaned} (in context of: ${lastHuman.content})`,
    wasResolved: true,
  };
}

// ============================================================================
// UNIFIED 5-WAY CONVERSATION INTENT ROUTER
// ============================================================================

/**
 * Classifies a user turn into one of 5 routes:
 *   1. HISTORY  (deterministic — never invokes RAG or live DB)
 *   2. GENERAL  (deterministic — never invokes RAG or live DB)
 *   3. Follow-up context resolution (when session history exists & message is anaphoric)
 *   4. LIVE_DB / HYBRID / DOCUMENT (via existing `classifyChatIntent`)
 */
export async function classifyConversationIntent(
  rawQuestion: string,
  priorHistory: SessionChatMessage[] = []
): Promise<ConversationRoutingResult> {
  const question = (rawQuestion || '').trim();
  const emptyLive: ChatIntentClassification = {
    mode: 'static_rag',
    metrics: [],
    ragQuestion: question,
  };

  if (!question) {
    return {
      intent: 'DOCUMENT',
      originalQuestion: '',
      resolvedQuestion: '',
      wasFollowUpResolved: false,
      liveClassification: emptyLive,
    };
  }

  // 1. HISTORY intent (highest priority for meta-conversation queries)
  if (isHistoryIntentQuestion(question)) {
    return {
      intent: 'HISTORY',
      originalQuestion: question,
      resolvedQuestion: question,
      wasFollowUpResolved: false,
      liveClassification: emptyLive,
    };
  }

  // 2. GENERAL conversational intent (greetings, thanks, farewells, assistant identity)
  if (isGeneralConversationQuestion(question)) {
    return {
      intent: 'GENERAL',
      originalQuestion: question,
      resolvedQuestion: question,
      wasFollowUpResolved: false,
      liveClassification: emptyLive,
    };
  }

  // 3. Resolve contextual follow-ups using session history BEFORE routing
  const { resolvedQuestion, wasResolved } = await resolveContextualFollowUp(
    question,
    priorHistory
  );

  // 4. Route through existing authoritative Live DB / Hybrid / Document classifier
  const liveClassification = classifyChatIntent(resolvedQuestion);

  if (liveClassification.mode === 'live_db') {
    return {
      intent: 'LIVE_DB',
      originalQuestion: question,
      resolvedQuestion,
      wasFollowUpResolved: wasResolved,
      liveClassification,
    };
  }

  if (liveClassification.mode === 'hybrid') {
    return {
      intent: 'HYBRID',
      originalQuestion: question,
      resolvedQuestion,
      wasFollowUpResolved: wasResolved,
      liveClassification,
    };
  }

  return {
    intent: 'DOCUMENT',
    originalQuestion: question,
    resolvedQuestion,
    wasFollowUpResolved: wasResolved,
    liveClassification,
  };
}
