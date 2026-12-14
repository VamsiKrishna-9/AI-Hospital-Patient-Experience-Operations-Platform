/**
 * Automated Test Suite: Strict Document-Grounded RAG & Hybrid Live DB Verification
 *
 * Verifies:
 * 1. Calibrated configurable similarity threshold (DEFAULT_RAG_SIMILARITY_THRESHOLD = 0.38)
 * 2. Strict retrieval validation (empty, weak, irrelevant, cross-role, and conflicting multi-doc)
 * 3. Hard removal of unrestricted general-purpose LLM fallback on empty/weak retrieval
 * 4. Exact strict document-grounded system prompt and standardized rejection message
 * 5. Live Supabase Silver DB routing for "What is my appointment status?" and
 *    "Which doctors are available today?" without fabricating missing DB fields
 * 6. Live POST /api/ai/chat integration across all required test prompts and all 4 roles
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  DEFAULT_RAG_SIMILARITY_THRESHOLD,
  STRICT_RAG_GROUNDED_SYSTEM_PROMPT,
  STRICT_RAG_UNSUPPORTED_MESSAGE,
  getRagSimilarityThreshold,
  validateRetrievedRagChunks,
  isUnhelpfulRagAnswer,
  retrieveAuthorizedRagChunks,
  resolveAuthorizedRagCategories,
  type RetrievedRagChunk,
} from '../src/server/roleBasedRag';
import {
  classifyChatIntent,
  authorizeLiveMetric,
  executeLiveHospitalQueries,
  combineHybridResponses,
  type VerifiedChatUserContext,
} from '../src/server/hybridRagQuery';

const SERVER_URL = 'http://localhost:3000';

function makeChunk(overrides: Partial<RetrievedRagChunk> = {}): RetrievedRagChunk {
  return {
    chunk_id: 'chunk-1',
    document_id: 'doc-1',
    category: 'common',
    title: 'MediAI Hospital Overview',
    file_name: 'MediAI_Overview.pdf',
    chunk_index: 0,
    content: 'MediAI provides outpatient scheduling, specialist consultations, and digital patient portals.',
    metadata: {},
    similarity: 0.68,
    ...overrides,
  };
}

function makePreviewToken(payload: Record<string, any>): string {
  return `mediai_test_${Buffer.from(JSON.stringify(payload)).toString('base64')}`;
}

interface MockCall {
  table: string;
  selectCols: string;
  options?: any;
  filters: Array<{ op: string; col: string; val: any }>;
  range?: [number, number];
}

function createMockSupabase(
  handler: (call: MockCall) => { data?: any[] | null; count?: number | null; error?: any }
): { client: SupabaseClient; calls: MockCall[] } {
  const calls: MockCall[] = [];
  const client = {
    from(table: string) {
      const call: MockCall = { table, selectCols: '', filters: [] };
      const builder: any = {
        select(cols: string, options?: any) {
          call.selectCols = cols;
          call.options = options;
          return builder;
        },
        eq(col: string, val: any) {
          call.filters.push({ op: 'eq', col, val });
          return builder;
        },
        neq(col: string, val: any) {
          call.filters.push({ op: 'neq', col, val });
          return builder;
        },
        in(col: string, val: any) {
          call.filters.push({ op: 'in', col, val });
          return builder;
        },
        not(col: string, op: string, val: any) {
          call.filters.push({ op: `not:${op}`, col, val });
          return builder;
        },
        range(from: number, to: number) {
          call.range = [from, to];
          return builder;
        },
        then(resolve: any, reject: any) {
          calls.push(call);
          try {
            const res = handler(call);
            return Promise.resolve({
              data: res.data ?? null,
              count: res.count ?? null,
              error: res.error ?? null,
            }).then(resolve, reject);
          } catch (err) {
            return Promise.reject(err).then(resolve, reject);
          }
        },
      };
      return builder;
    },
  } as unknown as SupabaseClient;

  return { client, calls };
}

// --- TEST GROUP 1: Threshold Calibration & Strict Grounding Constants ---

test('Strict RAG Constants: Enforces exact prompt, exact rejection message, and calibrated configurable threshold', () => {
  assert.equal(
    STRICT_RAG_UNSUPPORTED_MESSAGE,
    "I couldn't find information about this topic in the authorized MediAI knowledge base. Please ask a MediAI-related question."
  );
  assert.equal(
    STRICT_RAG_GROUNDED_SYSTEM_PROMPT,
    'You are the MediAI Hospital Assistant. Answer exclusively using the supplied authorized MediAI knowledge-base context. Do not use general knowledge, pretrained knowledge, assumptions, or external information to fill gaps. If the context does not explicitly support the answer, respond that the information is unavailable in the authorized MediAI knowledge base.'
  );
  assert.equal(DEFAULT_RAG_SIMILARITY_THRESHOLD, 0.38);

  const prev = process.env.RAG_SIMILARITY_THRESHOLD;
  try {
    delete process.env.RAG_SIMILARITY_THRESHOLD;
    assert.equal(getRagSimilarityThreshold(), 0.38);

    process.env.RAG_SIMILARITY_THRESHOLD = '0.45';
    assert.equal(getRagSimilarityThreshold(), 0.45);

    // Clamping bounds prevent accidentally disabling strict validation with 0 or > 1
    process.env.RAG_SIMILARITY_THRESHOLD = '0.01';
    assert.equal(getRagSimilarityThreshold(), 0.2);

    process.env.RAG_SIMILARITY_THRESHOLD = '0.99';
    assert.equal(getRagSimilarityThreshold(), 0.85);
  } finally {
    if (prev === undefined) delete process.env.RAG_SIMILARITY_THRESHOLD;
    else process.env.RAG_SIMILARITY_THRESHOLD = prev;
  }
});

// --- TEST GROUP 2: Strict Retrieval Validation (Empty, Weak, Irrelevant, Cross-Role, Multi-Doc) ---

test('Retrieval Validation: Rejects empty, weakly relevant, and irrelevant chunks below 0.38 threshold', () => {
  const allowed = resolveAuthorizedRagCategories('patient'); // ['patients', 'common']

  // 1. Empty retrieval result
  const emptyRes = validateRetrievedRagChunks([], allowed);
  assert.equal(emptyRes.hasRelevantContext, false);
  assert.equal(emptyRes.relevantChunks.length, 0);

  // 2. Weakly relevant hospital topic (e.g., "hospital parking fee rules" ~ 0.3339)
  const weakRes = validateRetrievedRagChunks(
    [
      makeChunk({ chunk_id: 'w-1', similarity: 0.3339, category: 'common' }),
      makeChunk({ chunk_id: 'w-2', similarity: 0.25, category: 'patients' }),
    ],
    allowed
  );
  assert.equal(weakRes.hasRelevantContext, false);
  assert.equal(weakRes.relevantChunks.length, 0);
  assert.equal(weakRes.rejectedWeakCount, 2);

  // 3. Irrelevant queries ("Python" ~ 0.052, "Explain LangChain" ~ 0.043, "AI ML" ~ 0.157, cryosurgery ~ 0.093)
  const irrelevantRes = validateRetrievedRagChunks(
    [
      makeChunk({ chunk_id: 'ir-1', similarity: 0.1568, category: 'common' }),
      makeChunk({ chunk_id: 'ir-2', similarity: 0.093, category: 'common' }),
      makeChunk({ chunk_id: 'ir-3', similarity: 0.0524, category: 'common' }),
      makeChunk({ chunk_id: 'ir-4', similarity: 0.0434, category: 'common' }),
    ],
    allowed
  );
  assert.equal(irrelevantRes.hasRelevantContext, false);
  assert.equal(irrelevantRes.rejectedWeakCount, 4);

  // 4. Supported MediAI document chunks (0.545 - 0.763) pass cleanly
  const validRes = validateRetrievedRagChunks(
    [
      makeChunk({ chunk_id: 'ok-1', similarity: 0.6578, category: 'common' }),
      makeChunk({ chunk_id: 'weak-noise', similarity: 0.29, category: 'common' }),
    ],
    allowed
  );
  assert.equal(validRes.hasRelevantContext, true);
  assert.equal(validRes.relevantChunks.length, 1);
  assert.equal(validRes.relevantChunks[0].chunk_id, 'ok-1');
  assert.equal(validRes.rejectedWeakCount, 1);
});

test('Retrieval Validation: Blocks cross-role document access even with high similarity scores', () => {
  const crossRoleChunks: RetrievedRagChunk[] = [
    makeChunk({
      chunk_id: 'adm-1',
      document_id: 'doc-adm',
      category: 'admin',
      title: 'Admin Governance Guide',
      similarity: 0.94,
    }),
    makeChunk({
      chunk_id: 'doc-1',
      document_id: 'doc-clin',
      category: 'doctors',
      title: 'Clinical Doctor Protocol',
      similarity: 0.89,
    }),
    makeChunk({
      chunk_id: 'stf-1',
      document_id: 'doc-stf',
      category: 'staff',
      title: 'Staff Operations SOP',
      similarity: 0.86,
    }),
  ];

  // Patient is restricted to ['patients', 'common'] -> ALL 3 high-similarity chunks must be rejected
  const patientCheck = validateRetrievedRagChunks(
    crossRoleChunks,
    resolveAuthorizedRagCategories('patient')
  );
  assert.equal(patientCheck.hasRelevantContext, false);
  assert.equal(patientCheck.relevantChunks.length, 0);
  assert.equal(patientCheck.rejectedUnauthorizedCount, 3);

  // Unauthenticated guest is restricted to ['common'] -> ALL 3 rejected
  const guestCheck = validateRetrievedRagChunks(
    crossRoleChunks,
    resolveAuthorizedRagCategories(null)
  );
  assert.equal(guestCheck.hasRelevantContext, false);
  assert.equal(guestCheck.rejectedUnauthorizedCount, 3);

  // Doctor is restricted to ['doctors', 'common'] -> receives ONLY doctors chunk
  const doctorCheck = validateRetrievedRagChunks(
    crossRoleChunks,
    resolveAuthorizedRagCategories('doctor')
  );
  assert.equal(doctorCheck.hasRelevantContext, true);
  assert.deepEqual(
    doctorCheck.relevantChunks.map((c) => c.category),
    ['doctors']
  );
  assert.equal(doctorCheck.rejectedUnauthorizedCount, 2);
});

test('Retrieval Validation & Prompting: Detects multiple documents with conflicting info and instructs faithful reporting', async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  try {
    const { buildStrictGroundedRagSystemPrompt } = await import('../server');

    const conflictingChunks: RetrievedRagChunk[] = [
      makeChunk({
        chunk_id: 'v-1',
        document_id: 'doc-policy-2025',
        category: 'common',
        title: 'MediAI Visitor Policy 2025',
        content: 'General ward visiting hours are 9:00 AM to 7:00 PM daily.',
        similarity: 0.72,
      }),
      makeChunk({
        chunk_id: 'v-2',
        document_id: 'doc-policy-2026',
        category: 'common',
        title: 'MediAI Visitor Policy 2026 Addendum',
        content: 'General ward visiting hours are 10:00 AM to 8:00 PM daily.',
        similarity: 0.71,
      }),
    ];

    const validation = validateRetrievedRagChunks(conflictingChunks, ['common']);
    assert.equal(validation.hasRelevantContext, true);
    assert.equal(validation.hasMultipleDocuments, true);
    assert.deepEqual(validation.documentTitles, [
      'MediAI Visitor Policy 2025',
      'MediAI Visitor Policy 2026 Addendum',
    ]);

    const prompt = buildStrictGroundedRagSystemPrompt({
      verifiedRole: 'patient',
      allowedCategories: ['patients', 'common'],
      hasMultipleDocuments: validation.hasMultipleDocuments,
    });
    assert.ok(prompt.includes(STRICT_RAG_GROUNDED_SYSTEM_PROMPT));
    assert.match(prompt, /conflicting statements/i);
    assert.match(prompt, /do not guess or invent a resolution/i);
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
});

test('Unhelpful & Deflection Detector: Catches "I don\'t know" and general-LLM deflections while keeping grounded answers', () => {
  const shouldReject = [
    '',
    "I don't know.",
    "I Don't Know based on the provided documents.",
    'I’m not sure which hospital you’re asking about. Could you let me know the name or location?',
    'That falls outside my scope as a hospital assistant.',
    'The information is unavailable in the authorized MediAI knowledge base.',
    'The provided documents do not mention experimental quantum cryosurgery.',
    STRICT_RAG_UNSUPPORTED_MESSAGE,
  ];

  for (const sample of shouldReject) {
    assert.equal(
      isUnhelpfulRagAnswer(sample),
      true,
      `Expected unhelpful/deflection detection for: "${sample}"`
    );
  }

  const validGroundedAnswers = [
    'MediAI provides outpatient appointment booking, doctor directory search, and role-based hospital operations support based on approved MediAI documentation.',
    'Doctors in MediAI are responsible for reviewing patient encounters, clinical assessments, and managing scheduled consultations.',
  ];
  for (const sample of validGroundedAnswers) {
    assert.equal(
      isUnhelpfulRagAnswer(sample),
      false,
      `Valid grounded answer must not be flagged unhelpful: "${sample}"`
    );
  }
});

// --- TEST GROUP 3: Hard Gate Preventing General LLM Fallback ---

test('General LLM Fallback Removed: invokeGeminiRoleBasedRagFallback refuses empty, weak, and unauthorized chunks without calling LLM', async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  try {
    const { invokeGeminiRoleBasedRagFallback } = await import('../server');

    // 1. Empty retrieval -> must strictly reject immediately
    const emptyOutcome = await invokeGeminiRoleBasedRagFallback({
      question: 'Python',
      sessionId: 'strict-empty-1',
      verifiedRole: 'patient',
      allowedCategories: ['patients', 'common'],
      authorizedChunks: [],
    });
    assert.equal(emptyOutcome.ok, false);
    assert.equal(emptyOutcome.strictRejected, true);
    assert.equal(emptyOutcome.answer, undefined);

    // 2. Weak chunks below threshold -> must strictly reject immediately
    const weakOutcome = await invokeGeminiRoleBasedRagFallback({
      question: 'Explain LangChain',
      sessionId: 'strict-weak-1',
      verifiedRole: 'admin',
      allowedCategories: ['patients', 'doctors', 'staff', 'common', 'admin'],
      authorizedChunks: [makeChunk({ similarity: 0.21, category: 'common' })],
    });
    assert.equal(weakOutcome.ok, false);
    assert.equal(weakOutcome.strictRejected, true);

    // 3. Cross-role unauthorized high-similarity chunk -> must strictly reject immediately
    const crossRoleOutcome = await invokeGeminiRoleBasedRagFallback({
      question: 'What is the admin governance policy?',
      sessionId: 'strict-rbac-1',
      verifiedRole: 'patient',
      allowedCategories: ['patients', 'common'],
      authorizedChunks: [makeChunk({ similarity: 0.91, category: 'admin' })],
    });
    assert.equal(crossRoleOutcome.ok, false);
    assert.equal(crossRoleOutcome.strictRejected, true);
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
});

test('Supabase Retrieval Engine: Passes calibrated threshold to match_rag_documents and filters weak FTS noise', async () => {
  const rpcMock = {
    rpc: async (fnName: string, _args: any) => {
      if (fnName === 'search_rag_documents_by_role') {
        return {
          data: [
            {
              chunk_id: 'fts-strong',
              document_id: 'doc-1',
              category: 'common',
              title: 'MediAI Services Guide',
              file_name: 'Services.pdf',
              chunk_index: 0,
              content: 'MediAI provides digital hospital scheduling and specialist care.',
              metadata: {},
              rank: 0.56,
            },
            {
              chunk_id: 'fts-weak',
              document_id: 'doc-2',
              category: 'common',
              title: 'Unrelated Noise',
              file_name: 'Noise.pdf',
              chunk_index: 0,
              content: 'Minor mention.',
              metadata: {},
              rank: 0.14,
            },
          ],
          error: null,
        };
      }
      return { data: [], error: null };
    },
  } as any;

  const chunks = await retrieveAuthorizedRagChunks(
    rpcMock,
    'What services does MediAI provide?',
    ['common'],
    { baseUrl: '', apiKey: '' }
  );
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].chunk_id, 'fts-strong');
});

// --- TEST GROUP 4: Hybrid & Live DB Queries (Appointment Status, Available Today, Missing DB Fields) ---

test('Live DB Intent & Auth: Routes "What is my appointment status?" and "Which doctors are available today?" strictly to live_db', () => {
  const aptIntent = classifyChatIntent('What is my appointment status?');
  assert.equal(aptIntent.mode, 'live_db');
  assert.deepEqual(aptIntent.metrics, ['my_appointments']);

  const availIntent = classifyChatIntent('Which doctors are available today?');
  assert.equal(availIntent.mode, 'live_db');
  assert.deepEqual(availIntent.metrics, ['available_doctors']);

  // Procedural booking / policy questions remain static_rag
  assert.equal(classifyChatIntent('How can patients book appointments?').mode, 'static_rag');
  assert.equal(classifyChatIntent('What are the hospital visiting hours?').mode, 'static_rag');

  // Strict RBAC for my_appointments
  assert.equal(
    authorizeLiveMetric('my_appointments', { authenticated: false, role: null }).allowed,
    false
  );
  assert.deepEqual(
    authorizeLiveMetric('my_appointments', {
      authenticated: true,
      role: 'patient',
      patientId: 'P1001',
    }),
    { allowed: true, scope: 'self' }
  );
  assert.equal(
    authorizeLiveMetric('my_appointments', {
      authenticated: true,
      role: 'patient',
      patientId: null,
    }).allowed,
    false
  );
  assert.equal(
    authorizeLiveMetric('my_appointments', {
      authenticated: true,
      role: 'staff',
      staffId: 'S1001',
    }).allowed,
    false
  );
});

test('Hybrid & Live DB Missing Fields: Never fabricates null appointment time/branch or doctor specialty', async () => {
  const { client, calls } = createMockSupabase((call) => {
    if (call.table === 'silver_appointments') {
      return {
        data: [
          {
            appointment_id: 'APT-7721',
            appointment_date: '2026-12-18',
            appointment_time: null, // missing field in DB
            status: 'Confirmed',
            doctor_id: 'D104',
            patient_id: 'P1001',
            reason: null,
            branch_name: null, // missing field in DB
          },
        ],
      };
    }
    if (call.table === 'silver_doctors') {
      if (call.options?.head) {
        return { count: 2 };
      }
      return {
        data: [
          {
            doctor_id: 'D101',
            doctor_name: 'Dr. Priya Nair',
            specialty: null, // missing specialty — must NOT fabricate
            availability: 'Mon-Fri 9AM-5PM',
            availability_schedule: 'Mon-Fri 9AM-5PM',
          },
          {
            doctor_id: 'D102',
            doctor_name: 'Dr. Marcus Vance',
            specialty: 'Cardiology',
            availability: '24x7 On Call',
            availability_schedule: '24x7 On Call',
          },
        ],
      };
    }
    return { data: [], count: 0 };
  });

  const patientUser: VerifiedChatUserContext = {
    authenticated: true,
    role: 'patient',
    patientId: 'P1001',
  };

  // 1. Personal appointment status with missing fields
  const aptBundle = await executeLiveHospitalQueries(client, ['my_appointments'], patientUser, {
    timezone: 'America/Los_Angeles',
    referenceDate: new Date('2026-12-15T18:00:00Z'), // Tue 10:00 AM PST
  });
  assert.equal(aptBundle.hasAnySuccess, true);
  assert.match(aptBundle.formattedReply, /APT-7721/);
  assert.match(aptBundle.formattedReply, /Confirmed/);
  assert.match(aptBundle.formattedReply, /2026-12-18/);
  assert.match(aptBundle.formattedReply, /not recorded/i);
  assert.ok(
    calls.some((c) =>
      c.filters.some((f) => f.op === 'eq' && f.col === 'patient_id' && f.val === 'P1001')
    ),
    'Patient appointment status query must strictly filter by authenticated patient_id'
  );

  // 2. Available doctors today with one null specialty
  const docBundle = await executeLiveHospitalQueries(client, ['available_doctors'], patientUser, {
    timezone: 'America/Los_Angeles',
    referenceDate: new Date('2026-12-15T18:00:00Z'),
  });
  assert.equal(docBundle.hasAnySuccess, true);
  assert.match(docBundle.formattedReply, /Dr\. Priya Nair/);
  assert.match(docBundle.formattedReply, /Dr\. Marcus Vance \(Cardiology\)/);
  assert.equal(docBundle.formattedReply.includes('Dr. Priya Nair ('), false);

  // 3. Hybrid combination with unhelpful/unsupported knowledge clause
  const combined = combineHybridResponses(
    aptBundle,
    "I don't know based on the provided documents.",
    STRICT_RAG_UNSUPPORTED_MESSAGE
  );
  assert.match(combined, /APT-7721/);
  assert.ok(combined.includes(STRICT_RAG_UNSUPPORTED_MESSAGE));
});

// --- TEST GROUP 5: Live POST /api/ai/chat Integration Verification ---

test('Live /api/ai/chat Strict Grounding: Rejects Python, Explain LangChain, AI ML, and unsupported procedures without general LLM fallback', async () => {
  const adminToken = makePreviewToken({
    role: 'admin',
    email: 'admin@mediai.test',
    patient_id: 'ADM_STRICT',
  });

  const unsupportedQuestions = [
    'Python',
    'Explain LangChain',
    'AI ML',
    'How do you perform experimental quantum cryosurgery?',
  ];

  for (const question of unsupportedQuestions) {
    const res = await fetch(`${SERVER_URL}/api/ai/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        question,
        session_id: `strict-reject-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      }),
    });

    assert.equal(res.status, 200, `Expected HTTP 200 strict rejection for "${question}"`);
    const data = await res.json();
    assert.equal(data.success, true);
    assert.equal(
      data.reply,
      STRICT_RAG_UNSUPPORTED_MESSAGE,
      `Expected exact strict unsupported message for "${question}", got: "${data.reply}"`
    );
    assert.equal(
      Array.isArray(data.sources) ? data.sources.length : 0,
      0,
      `Unsupported question "${question}" must not return fabricated citations`
    );
  }
});

test('Live /api/ai/chat Grounded & Hybrid Queries: Answers MediAI services from docs, handles visiting hours strictly, and routes live DB queries', async () => {
  const patientToken = makePreviewToken({
    role: 'patient',
    email: 'patient@mediai.test',
    patient_id: 'P1001',
  });
  const staffToken = makePreviewToken({
    role: 'staff',
    email: 'staff@mediai.test',
    staff_id: 'S1001',
  });

  // 1. "What services does MediAI provide?" -> answered strictly from retrieved MediAI docs
  const servicesRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${staffToken}`,
    },
    body: JSON.stringify({
      question: 'What services does MediAI provide?',
      session_id: `strict-services-${Date.now()}`,
    }),
  });
  assert.equal(servicesRes.status, 200);
  const servicesData = await servicesRes.json();
  assert.equal(servicesData.success, true);
  assert.equal(servicesData.queryMode, 'static_rag');
  assert.ok(
    typeof servicesData.reply === 'string' &&
      servicesData.reply.length > 20 &&
      servicesData.reply !== STRICT_RAG_UNSUPPORTED_MESSAGE,
    `Expected grounded MediAI services response, got: ${servicesData.reply}`
  );

  // 2. "What are the hospital visiting hours?" -> NEVER general-LLM deflection ("not sure which hospital")
  const hoursRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${patientToken}`,
    },
    body: JSON.stringify({
      question: 'What are the hospital visiting hours?',
      session_id: `strict-hours-${Date.now()}`,
    }),
  });
  assert.equal(hoursRes.status, 200);
  const hoursData = await hoursRes.json();
  assert.equal(hoursData.success, true);
  assert.equal(
    /not sure which hospital|let me know the name or location/i.test(String(hoursData.reply || '')),
    false,
    `Visiting hours must never return a general-LLM deflection, got: ${hoursData.reply}`
  );

  // 3. "What is my appointment status?" -> routes to live_db (unauthenticated denied; patient authorized)
  const unauthAptRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      question: 'What is my appointment status?',
      session_id: `strict-apt-unauth-${Date.now()}`,
    }),
  });
  assert.equal(unauthAptRes.status, 200);
  const unauthAptData = await unauthAptRes.json();
  assert.equal(unauthAptData.queryMode, 'live_db');
  assert.match(unauthAptData.reply, /Access Restricted/i);

  const patAptRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${patientToken}`,
    },
    body: JSON.stringify({
      question: 'What is my appointment status?',
      session_id: `strict-apt-pat-${Date.now()}`,
    }),
  });
  assert.equal(patAptRes.status, 200);
  const patAptData = await patAptRes.json();
  assert.equal(patAptData.queryMode, 'live_db');
  assert.equal(patAptData.userRole, 'patient');

  // 4. "Which doctors are available today?" -> routes to live_db
  const availRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${patientToken}`,
    },
    body: JSON.stringify({
      question: 'Which doctors are available today?',
      session_id: `strict-avail-${Date.now()}`,
    }),
  });
  assert.equal(availRes.status, 200);
  const availData = await availRes.json();
  assert.equal(availData.queryMode, 'live_db');
});
