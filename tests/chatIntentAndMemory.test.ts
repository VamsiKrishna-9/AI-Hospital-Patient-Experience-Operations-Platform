/**
 * Automated Test Suite: 5-Way Intent Routing, Session Memory, Greetings & Follow-Up Resolution
 *
 * Covers:
 * - Unit tests for `src/server/chatSessionMemory.ts` (all 5 intents, chronological history,
 *   empty-history messaging, penultimate/first/last queries, contextual follow-ups, isolation)
 * - Live POST /api/ai/chat integration tests matching Required Tests A through G:
 *   - Test A: Simple Greetings & General Conversational Prompts ("Hi", "How are you?", "Thank you.", "Who are you?", "What can you do?")
 *   - Test B: Conversation History ("How many patients?" -> "What is my last question?" -> "What was your last answer?")
 *   - Test C: Multiple Conversation Turns ("How many patients?" -> "How many doctors?" -> "What was my first question?" -> "What did I ask before that?")
 *   - Test D: Document Retrieval & Strict Rejection Non-Regression (MediAI docs grounded; "Python" / "Explain LangChain" strictly rejected)
 *   - Test E: Live Database Queries ("How many patients are registered?")
 *   - Test F: Contextual Follow-ups ("How many patients?" -> "What about doctors?"; "How many doctors?" -> "What about appointments?")
 *   - Test G: Session Isolation (Session A "Hi" vs Session B "Hello" never mix histories)
 *   - Error Handling: empty prompt -> 400, missing session_id -> auto-generated, empty session history -> graceful reply
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getSessionHistory,
  recordSessionTurn,
  clearSessionHistory,
  _clearAllSessionHistoriesForTests,
  isGeneralConversationQuestion,
  isHistoryIntentQuestion,
  answerHistoryQuestion,
  resolveContextualFollowUp,
  classifyConversationIntent,
  type SessionChatMessage,
} from '../src/server/chatSessionMemory';
import { STRICT_RAG_UNSUPPORTED_MESSAGE } from '../src/server/roleBasedRag';

const SERVER_URL = 'http://localhost:3000';

function makePreviewToken(payload: Record<string, any>): string {
  return `mediai_test_${Buffer.from(JSON.stringify(payload)).toString('base64')}`;
}

async function postChat(
  body: Record<string, any>,
  token?: string
): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return { status: res.status, data };
}

// ============================================================================
// UNIT TESTS: 5-Way Intent Router, Grounded History & Follow-Up Resolver
// ============================================================================

test('Unit: Deterministic GENERAL and HISTORY detectors never hijack domain or unsupported topics', () => {
  const generalSamples = [
    'Hi',
    'Hello!',
    'Good morning',
    'How are you?',
    'Thank you.',
    'Thanks so much!',
    'Who are you?',
    'What can you do?',
    'Goodbye',
  ];
  for (const sample of generalSamples) {
    assert.equal(isGeneralConversationQuestion(sample), true, `Expected GENERAL for "${sample}"`);
    assert.equal(isHistoryIntentQuestion(sample), false, `Must not be HISTORY: "${sample}"`);
  }

  const historySamples = [
    'What is my last question?',
    'What was my previous question?',
    'What was your last answer?',
    'What was my first question?',
    'What did I ask before that?',
    'What did we discuss?',
    'Can you repeat your previous answer?',
    'What was the topic of our conversation?',
  ];
  for (const sample of historySamples) {
    assert.equal(isHistoryIntentQuestion(sample), true, `Expected HISTORY for "${sample}"`);
    assert.equal(isGeneralConversationQuestion(sample), false, `Must not be GENERAL: "${sample}"`);
  }

  // Out-of-domain & hospital queries must NOT match GENERAL or HISTORY
  const nonConversationalSamples = [
    'Python',
    'Explain LangChain',
    'AI ML',
    'What services does MediAI provide?',
    'How can patients book appointments?',
    'How many patients are registered?',
    'How many doctors are available today?',
  ];
  for (const sample of nonConversationalSamples) {
    assert.equal(isGeneralConversationQuestion(sample), false, `Must not be GENERAL: "${sample}"`);
    assert.equal(isHistoryIntentQuestion(sample), false, `Must not be HISTORY: "${sample}"`);
  }
});

test('Unit: Grounded history answering handles empty, single-turn, multi-turn, and meta-history chains accurately', () => {
  // Empty session
  assert.match(
    answerHistoryQuestion('What is my last question?', []),
    /no previous conversation history available/i
  );

  // Single turn
  const oneTurn: SessionChatMessage[] = [
    { role: 'human', content: 'How many patients?', intent: 'LIVE_DB', createdAt: '2026-12-14T10:00:00Z' },
    { role: 'ai', content: 'There are 42 registered patients.', intent: 'LIVE_DB', createdAt: '2026-12-14T10:00:01Z' },
  ];
  assert.equal(
    answerHistoryQuestion('What is my last question?', oneTurn),
    'Your last question was: "How many patients?"'
  );
  assert.equal(
    answerHistoryQuestion('What was your last answer?', oneTurn),
    'Your last answer was: "There are 42 registered patients."'
  );

  // After a meta-history turn, "What was your last answer?" still surfaces the substantive conversation answer
  const afterMetaTurn: SessionChatMessage[] = [
    ...oneTurn,
    { role: 'human', content: 'What is my last question?', intent: 'HISTORY', createdAt: '2026-12-14T10:01:00Z' },
    { role: 'ai', content: 'Your last question was: "How many patients?"', intent: 'HISTORY', createdAt: '2026-12-14T10:01:01Z' },
  ];
  assert.equal(
    answerHistoryQuestion('What was your last answer?', afterMetaTurn),
    'Your last answer was: "There are 42 registered patients."'
  );

  // Multi-turn: first question & penultimate question
  const multiTurn: SessionChatMessage[] = [
    ...oneTurn,
    { role: 'human', content: 'How many doctors?', intent: 'LIVE_DB', createdAt: '2026-12-14T10:02:00Z' },
    { role: 'ai', content: 'There are 18 registered doctors.', intent: 'LIVE_DB', createdAt: '2026-12-14T10:02:01Z' },
  ];
  assert.equal(
    answerHistoryQuestion('What was my first question?', multiTurn),
    'Your first question was: "How many patients?"'
  );
  assert.equal(
    answerHistoryQuestion('What did I ask before that?', multiTurn),
    'The question you asked before your last one was: "How many patients?"'
  );
});

test('Unit: Contextual follow-ups resolve prior context BEFORE intent routing', async () => {
  const afterPatients: SessionChatMessage[] = [
    { role: 'human', content: 'How many patients?', intent: 'LIVE_DB', createdAt: '2026-12-14T10:00:00Z' },
    { role: 'ai', content: 'Total Registered Patients: 42', intent: 'LIVE_DB', createdAt: '2026-12-14T10:00:01Z' },
  ];
  const r1 = await classifyConversationIntent('What about doctors?', afterPatients);
  assert.equal(r1.intent, 'LIVE_DB');
  assert.equal(r1.wasFollowUpResolved, true);
  assert.ok(r1.liveClassification.metrics.includes('registered_doctors'));

  const afterDoctors: SessionChatMessage[] = [
    { role: 'human', content: 'How many doctors?', intent: 'LIVE_DB', createdAt: '2026-12-14T10:00:00Z' },
    { role: 'ai', content: 'Total Registered Doctors: 18', intent: 'LIVE_DB', createdAt: '2026-12-14T10:00:01Z' },
  ];
  const r2 = await classifyConversationIntent('What about appointments?', afterDoctors);
  assert.equal(r2.intent, 'LIVE_DB');
  assert.equal(r2.wasFollowUpResolved, true);
  assert.ok(r2.liveClassification.metrics.includes('todays_appointments'));

  const r3 = await resolveContextualFollowUp('Show their appointments.', afterDoctors);
  assert.equal(r3.wasResolved, true);
  assert.match(r3.resolvedQuestion, /appointments/i);

  const r4 = await classifyConversationIntent('Show the count.', afterDoctors);
  assert.equal(r4.intent, 'LIVE_DB');
  assert.ok(r4.liveClassification.metrics.includes('registered_doctors'));
});

test('Unit: In-memory session store preserves chronological order and strict session isolation', async () => {
  _clearAllSessionHistoriesForTests();

  recordSessionTurn('unit-sess-A', 'Hi', 'Hello! How can I help you today?', 'GENERAL');
  recordSessionTurn('unit-sess-B', 'Hello', 'Hello! How can I help you today?', 'GENERAL');

  const histA = await getSessionHistory(null, { sessionId: 'unit-sess-A' });
  const histB = await getSessionHistory(null, { sessionId: 'unit-sess-B' });

  assert.equal(histA.length, 2);
  assert.equal(histA[0].role, 'human');
  assert.equal(histA[0].content, 'Hi');
  assert.equal(histA[1].role, 'ai');

  assert.equal(histB.length, 2);
  assert.equal(histB[0].content, 'Hello');

  clearSessionHistory('unit-sess-A');
  const clearedA = await getSessionHistory(null, { sessionId: 'unit-sess-A' });
  const intactB = await getSessionHistory(null, { sessionId: 'unit-sess-B' });
  assert.equal(clearedA.length, 0);
  assert.equal(intactB.length, 2);
});

// ============================================================================
// LIVE INTEGRATION TESTS: POST /api/ai/chat (Required Tests A through G)
// ============================================================================

test('Test A (Live): Simple greetings & general prompts respond naturally without RAG retrieval', async () => {
  const sessionId = `test-a-greetings-${Date.now()}`;
  const prompts = ['Hi', 'How are you?', 'Thank you.', 'Who are you?', 'What can you do?'];

  for (const question of prompts) {
    const { status, data } = await postChat({ question, session_id: sessionId });
    assert.equal(status, 200, `Expected HTTP 200 for "${question}"`);
    assert.equal(data.success, true);
    assert.equal(data.intent, 'GENERAL', `Expected GENERAL intent for "${question}"`);
    assert.equal(data.queryMode, 'general', `Expected queryMode=general for "${question}"`);
    assert.ok(typeof data.reply === 'string' && data.reply.trim().length > 5);
    assert.notEqual(
      data.reply,
      STRICT_RAG_UNSUPPORTED_MESSAGE,
      `Greeting "${question}" must NEVER return the knowledge-base not-found message`
    );
    assert.equal(
      Array.isArray(data.sources) ? data.sources.length : 0,
      0,
      `GENERAL prompt "${question}" must NOT trigger document retrieval sources`
    );
  }
});

test('Test B (Live): Conversation history remembers last question and last answer accurately', async () => {
  const adminToken = makePreviewToken({
    role: 'admin',
    email: 'admin-hist-b@mediai.test',
    patient_id: 'ADM_HIST_B',
  });
  const sessionId = `test-b-history-${Date.now()}`;

  // Turn 1: Live DB question
  const turn1 = await postChat({ question: 'How many patients?', session_id: sessionId }, adminToken);
  assert.equal(turn1.status, 200);
  assert.equal(turn1.data.intent, 'LIVE_DB');
  assert.equal(turn1.data.queryMode, 'live_db');
  assert.match(turn1.data.reply, /Patients/i);

  // Turn 2: "What is my last question?" -> must answer "How many patients?" (NEVER RAG fallback)
  const turn2 = await postChat(
    { question: 'What is my last question?', session_id: sessionId },
    adminToken
  );
  assert.equal(turn2.status, 200);
  assert.equal(turn2.data.intent, 'HISTORY');
  assert.equal(turn2.data.queryMode, 'history');
  assert.notEqual(turn2.data.reply, STRICT_RAG_UNSUPPORTED_MESSAGE);
  assert.ok(
    turn2.data.reply.includes('How many patients?'),
    `Expected Turn 2 to quote "How many patients?", got: ${turn2.data.reply}`
  );
  assert.equal(Array.isArray(turn2.data.sources) ? turn2.data.sources.length : 0, 0);

  // Turn 3: "What was your last answer?" -> must reference Turn 1's patient count answer
  const turn3 = await postChat(
    { question: 'What was your last answer?', session_id: sessionId },
    adminToken
  );
  assert.equal(turn3.status, 200);
  assert.equal(turn3.data.intent, 'HISTORY');
  assert.equal(turn3.data.queryMode, 'history');
  assert.ok(
    turn3.data.reply.includes(turn1.data.reply),
    `Expected Turn 3 to reference Turn 1 answer, got: ${turn3.data.reply}`
  );
});

test('Test C (Live): Multiple turns track first question and penultimate question accurately', async () => {
  const adminToken = makePreviewToken({
    role: 'admin',
    email: 'admin-hist-c@mediai.test',
    patient_id: 'ADM_HIST_C',
  });
  const sessionId = `test-c-multiturn-${Date.now()}`;

  // Empty session history query first
  const emptySess = await postChat({
    question: 'What is my last question?',
    session_id: `test-c-empty-${Date.now()}`,
  });
  assert.equal(emptySess.status, 200);
  assert.equal(emptySess.data.intent, 'HISTORY');
  assert.match(emptySess.data.reply, /no previous conversation history available/i);

  // Turn 1
  const t1 = await postChat({ question: 'How many patients?', session_id: sessionId }, adminToken);
  assert.equal(t1.status, 200);
  assert.equal(t1.data.intent, 'LIVE_DB');

  // Turn 2
  const t2 = await postChat({ question: 'How many doctors?', session_id: sessionId }, adminToken);
  assert.equal(t2.status, 200);
  assert.equal(t2.data.intent, 'LIVE_DB');

  // Turn 3: First question
  const t3 = await postChat(
    { question: 'What was my first question?', session_id: sessionId },
    adminToken
  );
  assert.equal(t3.status, 200);
  assert.equal(t3.data.intent, 'HISTORY');
  assert.ok(
    t3.data.reply.includes('How many patients?'),
    `Expected first question "How many patients?", got: ${t3.data.reply}`
  );

  // Turn 4: Penultimate question
  const t4 = await postChat(
    { question: 'What did I ask before that?', session_id: sessionId },
    adminToken
  );
  assert.equal(t4.status, 200);
  assert.equal(t4.data.intent, 'HISTORY');
  assert.ok(
    t4.data.reply.includes('How many patients?'),
    `Expected question before last "How many patients?", got: ${t4.data.reply}`
  );
});

test('Test D (Live): Document retrieval stays grounded and unsupported topics remain strictly rejected', async () => {
  const staffToken = makePreviewToken({
    role: 'staff',
    email: 'staff-doc-d@mediai.test',
    staff_id: 'S_DOC_D',
  });

  // Grounded MediAI document question
  const docRes = await postChat(
    {
      question: 'What services does MediAI provide?',
      session_id: `test-d-doc-${Date.now()}`,
    },
    staffToken
  );
  assert.equal(docRes.status, 200);
  assert.equal(docRes.data.intent, 'DOCUMENT');
  assert.equal(docRes.data.queryMode, 'static_rag');
  assert.ok(
    typeof docRes.data.reply === 'string' &&
      docRes.data.reply.length > 20 &&
      docRes.data.reply !== STRICT_RAG_UNSUPPORTED_MESSAGE
  );

  // Out-of-domain questions must still be strictly rejected (no regression)
  for (const unsupported of ['Python', 'Explain LangChain']) {
    const rej = await postChat(
      {
        question: unsupported,
        session_id: `test-d-reject-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      },
      staffToken
    );
    assert.equal(rej.status, 200);
    assert.equal(rej.data.intent, 'DOCUMENT');
    assert.equal(rej.data.reply, STRICT_RAG_UNSUPPORTED_MESSAGE);
  }
});

test('Test E (Live): Live database question returns real-time Supabase Silver data', async () => {
  const adminToken = makePreviewToken({
    role: 'admin',
    email: 'admin-live-e@mediai.test',
    patient_id: 'ADM_LIVE_E',
  });

  const res = await postChat(
    {
      question: 'How many patients are registered?',
      session_id: `test-e-livedb-${Date.now()}`,
    },
    adminToken
  );
  assert.equal(res.status, 200);
  assert.equal(res.data.success, true);
  assert.equal(res.data.intent, 'LIVE_DB');
  assert.equal(res.data.queryMode, 'live_db');
  assert.match(res.data.reply, /Live Hospital Statistics/i);
  assert.match(res.data.reply, /Registered Patients/i);
  assert.match(res.data.reply, /\d+/);
  assert.ok(typeof res.data.asOf === 'string' && res.data.asOf.length > 0);
});

test('Test F (Live): Contextual follow-ups resolve from session history and route to LIVE_DB', async () => {
  const adminToken = makePreviewToken({
    role: 'admin',
    email: 'admin-followup-f@mediai.test',
    patient_id: 'ADM_FOLLOWUP_F',
  });
  const sessionId = `test-f-followup-${Date.now()}`;

  // Step 1: "How many doctors?"
  const t1 = await postChat({ question: 'How many doctors?', session_id: sessionId }, adminToken);
  assert.equal(t1.status, 200);
  assert.equal(t1.data.intent, 'LIVE_DB');
  assert.match(t1.data.reply, /Doctors/i);

  // Step 2: "What about appointments?" -> resolves to live appointments query
  const t2 = await postChat(
    { question: 'What about appointments?', session_id: sessionId },
    adminToken
  );
  assert.equal(t2.status, 200);
  assert.equal(t2.data.intent, 'LIVE_DB');
  assert.equal(t2.data.queryMode, 'live_db');
  assert.match(t2.data.reply, /Appointments/i);
  assert.ok(
    typeof t2.data.resolvedQuestion === 'string' && /appointments/i.test(t2.data.resolvedQuestion)
  );

  // Step 3: "What about patients?" -> resolves to live patients query
  const t3 = await postChat(
    { question: 'What about patients?', session_id: sessionId },
    adminToken
  );
  assert.equal(t3.status, 200);
  assert.equal(t3.data.intent, 'LIVE_DB');
  assert.match(t3.data.reply, /Patients/i);
});

test('Test G (Live): Strict session isolation prevents history leakage between sessions', async () => {
  const sessionA = `test-g-session-A-${Date.now()}`;
  const sessionB = `test-g-session-B-${Date.now()}`;

  // Interleave turns across Session A and Session B
  const a1 = await postChat({ question: 'Hi', session_id: sessionA });
  assert.equal(a1.status, 200);
  assert.equal(a1.data.intent, 'GENERAL');

  const b1 = await postChat({ question: 'Hello', session_id: sessionB });
  assert.equal(b1.status, 200);
  assert.equal(b1.data.intent, 'GENERAL');

  const a2 = await postChat({ question: 'What was my last question?', session_id: sessionA });
  assert.equal(a2.status, 200);
  assert.equal(a2.data.intent, 'HISTORY');
  assert.equal(a2.data.reply, 'Your last question was: "Hi"');

  const b2 = await postChat({ question: 'What was my last question?', session_id: sessionB });
  assert.equal(b2.status, 200);
  assert.equal(b2.data.intent, 'HISTORY');
  assert.equal(b2.data.reply, 'Your last question was: "Hello"');
});

test('Error Handling (Live): Empty question returns HTTP 400 and missing session_id auto-generates cleanly', async () => {
  const emptyRes = await postChat({ question: '   ', session_id: 'err-empty' });
  assert.equal(emptyRes.status, 400);
  assert.equal(emptyRes.data.success, false);

  const noSessRes = await postChat({ question: 'Hi' });
  assert.equal(noSessRes.status, 200);
  assert.equal(noSessRes.data.success, true);
  assert.equal(noSessRes.data.intent, 'GENERAL');
  assert.ok(typeof noSessRes.data.sessionId === 'string' && noSessRes.data.sessionId.length > 5);
});
