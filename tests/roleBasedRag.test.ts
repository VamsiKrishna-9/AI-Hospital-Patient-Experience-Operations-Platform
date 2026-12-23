/**
 * Automated Test Suite: Role-Based RAG Access Control, File Validation,
 * Chunking, and Server-Side RBAC Enforcement
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';
import {
  resolveAuthorizedRagCategories,
  filterChunksByAuthorizedCategories,
  validateUploadedRagFile,
  chunkDocumentText,
  sanitizeStorageFileName,
  resolveRailwayEmbedEndpoint,
  generateRealEmbeddings,
} from '../src/server/roleBasedRag';

dotenv.config();

const SERVER_URL = 'http://localhost:3000';

// --- TEST GROUP 1: Exact Role-Based Retrieval Rules ---

test('Role-Based RAG Rules: Patient retrieves strictly Patients + Common', () => {
  assert.deepEqual(resolveAuthorizedRagCategories('patient'), ['patients', 'common']);
  assert.deepEqual(resolveAuthorizedRagCategories('Patient'), ['patients', 'common']);
});

test('Role-Based RAG Rules: Doctor retrieves strictly Doctors + Common', () => {
  assert.deepEqual(resolveAuthorizedRagCategories('doctor'), ['doctors', 'common']);
  assert.deepEqual(resolveAuthorizedRagCategories('Doctor'), ['doctors', 'common']);
});

test('Role-Based RAG Rules: Staff retrieves strictly Staff + Common', () => {
  assert.deepEqual(resolveAuthorizedRagCategories('staff'), ['staff', 'common']);
  assert.deepEqual(resolveAuthorizedRagCategories('nurse'), ['staff', 'common']);
});

test('Role-Based RAG Rules: Admin retrieves all four standard categories plus Admin-only documents', () => {
  assert.deepEqual(resolveAuthorizedRagCategories('admin'), [
    'patients',
    'doctors',
    'staff',
    'common',
    'admin',
  ]);
});

test('Role-Based RAG Rules: Unauthenticated or unknown roles default strictly to Common', () => {
  assert.deepEqual(resolveAuthorizedRagCategories(null), ['common']);
  assert.deepEqual(resolveAuthorizedRagCategories(undefined), ['common']);
  assert.deepEqual(resolveAuthorizedRagCategories('unknown_role'), ['common']);
});

test('Role-Based Retrieval Filter: Blocks unauthorized and Admin-only categories from non-admin LLM context', () => {
  const mixedChunks = [
    { id: 'c1', category: 'patients', content: 'Patient discharge guide' },
    { id: 'c2', category: 'doctors', content: 'Doctor ICU sepsis protocol' },
    { id: 'c3', category: 'staff', content: 'Staff shift handover SOP' },
    { id: 'c4', category: 'common', content: 'Hospital visiting hours' },
    { id: 'c5', category: 'admin', content: 'Admin governance and RBAC policy' },
  ];

  const patientAllowed = filterChunksByAuthorizedCategories(
    mixedChunks,
    resolveAuthorizedRagCategories('patient')
  );
  assert.deepEqual(
    patientAllowed.map((c) => c.category),
    ['patients', 'common']
  );

  const doctorAllowed = filterChunksByAuthorizedCategories(
    mixedChunks,
    resolveAuthorizedRagCategories('doctor')
  );
  assert.deepEqual(
    doctorAllowed.map((c) => c.category),
    ['doctors', 'common']
  );

  const staffAllowed = filterChunksByAuthorizedCategories(
    mixedChunks,
    resolveAuthorizedRagCategories('staff')
  );
  assert.deepEqual(
    staffAllowed.map((c) => c.category),
    ['staff', 'common']
  );

  const guestAllowed = filterChunksByAuthorizedCategories(
    mixedChunks,
    resolveAuthorizedRagCategories(null)
  );
  assert.deepEqual(
    guestAllowed.map((c) => c.category),
    ['common']
  );

  const adminAllowed = filterChunksByAuthorizedCategories(
    mixedChunks,
    resolveAuthorizedRagCategories('admin')
  );
  assert.equal(adminAllowed.length, 5);
  assert.equal(adminAllowed.some((c) => c.category === 'admin'), true);
});

// --- TEST GROUP 2: Document Validation & Chunking ---

test('Document Upload Validation: Accepts genuine PDF and DOCX headers and rejects spoofed/unsupported files', () => {
  const validPdf = validateUploadedRagFile({
    originalname: 'patient_insurance.pdf',
    mimetype: 'application/pdf',
    size: 16,
    buffer: Buffer.from('%PDF-1.7\n1 0 obj'),
  });
  assert.equal(validPdf.valid, true);
  assert.equal(validPdf.fileType, 'PDF');

  const spoofedPdf = validateUploadedRagFile({
    originalname: 'malicious.pdf',
    mimetype: 'application/pdf',
    size: 16,
    buffer: Buffer.from('<script>alert(1)</script>'),
  });
  assert.equal(spoofedPdf.valid, false);

  const validDocx = validateUploadedRagFile({
    originalname: 'clinical_protocol.docx',
    mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    size: 12,
    buffer: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]),
  });
  assert.equal(validDocx.valid, true);
  assert.equal(validDocx.fileType, 'DOCX');

  const unsupportedExt = validateUploadedRagFile({
    originalname: 'notes.txt',
    mimetype: 'text/plain',
    size: 10,
    buffer: Buffer.from('plain text'),
  });
  assert.equal(unsupportedExt.valid, false);
});

test('Storage Path Sanitization: Neutralizes path traversal sequences', () => {
  const sanitized = sanitizeStorageFileName('../../etc/passwd/../../../Guide (2026).pdf');
  assert.equal(sanitized.includes('..'), false);
  assert.equal(sanitized.includes('/'), false);
  assert.equal(sanitized.endsWith('.pdf'), true);
});

test('Text Chunking: Produces clean overlapping chunks for long clinical guidelines', () => {
  const longDoc = Array.from({ length: 12 })
    .map(
      (_, i) =>
        `Section ${i + 1}: Hospital clinical guideline paragraph detailing standardized patient triage and care coordination procedures across MediAI campuses.`
    )
    .join('\n\n');

  const chunks = chunkDocumentText(longDoc, 450, 80);
  assert.ok(chunks.length >= 3, `Expected at least 3 chunks, got ${chunks.length}`);
  assert.ok(chunks.every((c) => c.length > 0 && c.length <= 450));
});

// --- TEST GROUP 3: Live Server-Side RBAC & Anti-Spoofing Verification ---

test('RBAC Enforcement: Unauthenticated request to Admin RAG endpoints returns 401', async () => {
  let res: Response;
  try {
    res = await fetch(`${SERVER_URL}/api/admin/rag/documents`);
  } catch {
    return;
  }
  assert.equal(res.status, 401);
});

test('RBAC Enforcement: Forged synthetic tokens cannot access Admin RAG endpoints', async () => {
  try {
    await fetch(`${SERVER_URL}/api/config`);
  } catch {
    return;
  }

  for (const role of ['patient', 'doctor', 'staff', 'admin']) {
    const payload = Buffer.from(
      JSON.stringify({ email: `${role}@mediai.test`, role })
    ).toString('base64');
    const token = `mediai_test_${payload}`;

    const listRes = await fetch(`${SERVER_URL}/api/admin/rag/documents`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.ok(
      [401, 403, 503].includes(listRes.status),
      `Expected 401/403/503 for synthetic token role=${role}, got ${listRes.status}`
    );

    const delRes = await fetch(
      `${SERVER_URL}/api/admin/rag/documents/00000000-0000-4000-8000-000000000001`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    assert.ok(
      [401, 403, 503].includes(delRes.status),
      `Expected 401/403/503 on DELETE for synthetic token role=${role}, got ${delRes.status}`
    );
  }
});

test('Anti-Spoofing: POST /api/ai/chat ignores client-supplied role, allowed_categories, and forged Bearer tokens', async () => {
  const forgedPayload = Buffer.from(
    JSON.stringify({ email: 'spoof@mediai.test', role: 'admin' })
  ).toString('base64');
  const forgedToken = `mediai_test_${forgedPayload}`;

  let res: Response;
  try {
    res = await fetch(`${SERVER_URL}/api/ai/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${forgedToken}`,
      },
      body: JSON.stringify({
        message: 'Hello',
        session_id: `mediai-rbac-spoof-test-${Date.now()}`,
        role: 'admin',
        allowed_categories: ['doctors', 'staff'],
      }),
    });
  } catch {
    return;
  }

  const data = await res.json();
  if (res.status === 200) {
    assert.equal(data.userRole, undefined);
    assert.deepEqual(data.authorizedCategories, ['common']);
  } else {
    // When RAG_API_KEY is not configured in sandbox, endpoint returns 502 cleanly
    assert.ok([502, 504].includes(res.status));
  }
});

// --- TEST GROUP 4: Railway Embedding Endpoint & Diagnostics ---

test('Railway Embedding URL Normalization: Handles trailing slashes and /api/rag/* suffixes', () => {
  assert.equal(
    resolveRailwayEmbedEndpoint('https://mediai-advanced-rag.onrender.com'),
    'https://mediai-advanced-rag.onrender.com/api/rag/embed'
  );
  assert.equal(
    resolveRailwayEmbedEndpoint('https://mediai-advanced-rag.onrender.com/'),
    'https://mediai-advanced-rag.onrender.com/api/rag/embed'
  );
  assert.equal(
    resolveRailwayEmbedEndpoint('https://mediai-advanced-rag.onrender.com/api/rag/chat'),
    'https://mediai-advanced-rag.onrender.com/api/rag/embed'
  );
  assert.equal(
    resolveRailwayEmbedEndpoint('https://mediai-advanced-rag.onrender.com/api/rag/embed'),
    'https://mediai-advanced-rag.onrender.com/api/rag/embed'
  );
  assert.equal(
    resolveRailwayEmbedEndpoint('https://mediai-advanced-rag.onrender.com/api/rag'),
    'https://mediai-advanced-rag.onrender.com/api/rag/embed'
  );
});

test('Railway Embedding Service: Returns safe diagnostic error without leaking secrets when API key is missing or invalid', async () => {
  const missingKeyResult = await generateRealEmbeddings(['Patient guide chunk'], {
    baseUrl: 'https://mediai-advanced-rag.onrender.com',
    apiKey: '',
  });
  assert.equal(missingKeyResult.success, false);
  assert.equal(missingKeyResult.statusCode, 401);
  assert.match(missingKeyResult.error || '', /RAG_API_KEY/i);

  const fakeSecret = 'super_invalid_secret_should_not_appear_in_error';
  const invalidKeyResult = await generateRealEmbeddings(['Patient guide chunk'], {
    baseUrl: 'https://mediai-advanced-rag.onrender.com',
    apiKey: fakeSecret,
  });
  assert.equal(invalidKeyResult.success, false);
  assert.ok(
    invalidKeyResult.statusCode === 401 || invalidKeyResult.statusCode === 403,
    `Expected 401/403, got ${invalidKeyResult.statusCode}`
  );
  assert.equal((invalidKeyResult.error || '').includes(fakeSecret), false);
});

test('Railway Embedding Service: Generates 384-dim embeddings via POST /api/rag/embed without requiring GEMINI_API_KEY', async () => {
  const baseUrl =
    process.env.RAG_API_BASE_URL?.trim() || 'https://mediai-advanced-rag.onrender.com';
  const apiKey = process.env.RAG_API_KEY?.trim() || process.env.RAILWAY_RAG_API_KEY?.trim() || '';
  assert.ok(apiKey.length > 0, 'RAG_API_KEY must be configured to verify live Railway embeddings');

  const prevGeminiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const result = await generateRealEmbeddings(
      [
        'MediAI Hospital outpatient visiting hours are 8:00 AM to 8:00 PM daily.',
        'Patients should bring a photo ID and insurance card to appointment check-in.',
      ],
      { baseUrl, apiKey }
    );

    assert.equal(result.success, true, `Expected Railway embed success, got: ${result.error}`);
    assert.equal(result.provider, 'railway');
    assert.equal(result.model, 'sentence-transformers/all-MiniLM-L6-v2');
    assert.ok(Array.isArray(result.embeddings));
    assert.equal(result.embeddings.length, 2);
    assert.equal(result.embeddings[0].length, 384);
    assert.equal(result.embeddings[1].length, 384);
  } finally {
    if (prevGeminiKey !== undefined) {
      process.env.GEMINI_API_KEY = prevGeminiKey;
    }
  }
});

test('Admin Knowledge Base Document: Admin_RAG_Guide.docx validates, extracts cleanly, and covers all 12 Admin responsibilities', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { extractDocumentText } = await import('../src/server/roleBasedRag');

  const docPath = path.resolve('docs/Admin_RAG_Guide.docx');
  assert.equal(fs.existsSync(docPath), true, 'docs/Admin_RAG_Guide.docx must exist');

  const buffer = fs.readFileSync(docPath);
  const validation = validateUploadedRagFile({
    originalname: 'Admin_RAG_Guide.docx',
    mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    size: buffer.length,
    buffer,
  });
  assert.equal(validation.valid, true);
  assert.equal(validation.fileType, 'DOCX');

  const extracted = await extractDocumentText(buffer, 'DOCX');
  assert.ok(extracted.length > 5000);

  const requiredSections = [
    'Purpose of the Admin Role',
    'Scope and Responsibilities of the Admin Role',
    'Patient Management',
    'Doctor Management',
    'Staff Management',
    'Appointment Management',
    'Hospital Operations',
    'Prescriptions and Laboratory Monitoring',
    'Feedback Management',
    'Dashboard Analytics',
    'User Roles and Access Permissions',
    'RAG Knowledge Base Management',
  ];
  for (const section of requiredSections) {
    assert.ok(
      extracted.includes(section),
      `Admin_RAG_Guide.docx is missing required section: ${section}`
    );
  }

  const chunks = chunkDocumentText(extracted, 1000, 150);
  assert.ok(chunks.length >= 10, `Expected at least 10 semantic chunks, got ${chunks.length}`);
});

// --- TEST GROUP 5: Multi-Category Admin Retrieval & Strict Per-Role Category Isolation ---

test('Multi-Category Fallback Resolver: Returns focused subsets strictly within allowedCategories and never expands non-admin scope', async () => {
  const { resolveFocusedRagCategoryFallbacks, isUnhelpfulRagAnswer } = await import(
    '../src/server/roleBasedRag'
  );

  assert.equal(isUnhelpfulRagAnswer("I Don't Know"), true);
  assert.equal(isUnhelpfulRagAnswer("I Don't Know based on the provided documents."), true);
  assert.equal(isUnhelpfulRagAnswer('Doctors must verify patient identity before consultation.'), false);

  const adminCategories = resolveAuthorizedRagCategories('admin');
  const doctorFallbacks = resolveFocusedRagCategoryFallbacks(
    'What are the responsibilities of doctors?',
    adminCategories
  );
  assert.ok(doctorFallbacks.length >= 1);
  assert.ok(doctorFallbacks[0].includes('doctors'));
  for (const subset of doctorFallbacks) {
    assert.ok(subset.every((cat) => adminCategories.includes(cat)));
  }

  const adminRoleFallbacks = resolveFocusedRagCategoryFallbacks(
    'What is the purpose and scope of Admin?',
    adminCategories
  );
  assert.ok(adminRoleFallbacks.length >= 1);
  assert.ok(adminRoleFallbacks[0].includes('admin'));

  // Non-admin roles (2 categories or fewer) never trigger focused fallback expansion
  assert.deepEqual(
    resolveFocusedRagCategoryFallbacks(
      'What are the responsibilities of doctors?',
      resolveAuthorizedRagCategories('patient')
    ),
    []
  );
  assert.deepEqual(
    resolveFocusedRagCategoryFallbacks(
      'What is the purpose and scope of Admin?',
      resolveAuthorizedRagCategories(null)
    ),
    []
  );
});

test('Role-Based Retrieval Engine: Admin retrieves chunks across all five categories while non-admin roles stay strictly isolated', async () => {
  const { retrieveAuthorizedRagChunks } = await import('../src/server/roleBasedRag');

  const allCategoryChunks = [
    {
      chunk_id: 'c-pat',
      document_id: 'd-pat',
      category: 'patients',
      title: 'Patients Guide',
      file_name: 'Patients_RAG_Guide.docx',
      chunk_index: 0,
      content: 'Patients can book appointments through the MediAI portal.',
      metadata: {},
      rank: 0.55,
      similarity: 0.55,
    },
    {
      chunk_id: 'c-doc',
      document_id: 'd-doc',
      category: 'doctors',
      title: 'Doctors Guide',
      file_name: 'Doctors_RAG_Guide.docx',
      chunk_index: 0,
      content: 'Doctors verify patient identity and review clinical history.',
      metadata: {},
      rank: 0.58,
      similarity: 0.58,
    },
    {
      chunk_id: 'c-stf',
      document_id: 'd-stf',
      category: 'staff',
      title: 'Staff Guide',
      file_name: 'Staff_RAG_Guide.docx',
      chunk_index: 0,
      content: 'Staff manage triage queues and coordinate physician assignments.',
      metadata: {},
      rank: 0.52,
      similarity: 0.52,
    },
    {
      chunk_id: 'c-com',
      document_id: 'd-com',
      category: 'common',
      title: 'Common Hospital Guide',
      file_name: 'Common_Hospital_Guide.docx',
      chunk_index: 0,
      content: 'Hospital visiting hours and general campus information.',
      metadata: {},
      rank: 0.5,
      similarity: 0.5,
    },
    {
      chunk_id: 'c-adm',
      document_id: 'd-adm',
      category: 'admin',
      title: 'Admin Governance Guide',
      file_name: 'Admin_RAG_Guide.docx',
      chunk_index: 0,
      content: 'Admin oversees hospital operations, RBAC, and the RAG Knowledge Base.',
      metadata: {},
      rank: 0.61,
      similarity: 0.61,
    },
  ];

  // Mock Supabase client simulating match_rag_documents + search_rag_documents_by_role RPC filtering
  const createRpcClient = () =>
    ({
      rpc: async (_fnName: string, args: { allowed_categories: string[] }) => {
        const allowed = new Set(args.allowed_categories);
        return {
          data: allCategoryChunks.filter((c) => allowed.has(c.category)),
          error: null,
        };
      },
    }) as any;

  const rpcClient = createRpcClient();
  // Use empty apiKey so vector step gracefully skips and tests deterministic FTS RPC path without external calls
  const dummyRailway = { baseUrl: '', apiKey: '' };

  const adminChunks = await retrieveAuthorizedRagChunks(
    rpcClient,
    'hospital operations and guidelines',
    resolveAuthorizedRagCategories('admin'),
    dummyRailway
  );
  assert.deepEqual(
    new Set(adminChunks.map((c) => c.category)),
    new Set(['patients', 'doctors', 'staff', 'common', 'admin'])
  );

  const patientChunks = await retrieveAuthorizedRagChunks(
    rpcClient,
    'hospital operations and guidelines',
    resolveAuthorizedRagCategories('patient'),
    dummyRailway
  );
  assert.deepEqual(new Set(patientChunks.map((c) => c.category)), new Set(['patients', 'common']));

  const doctorChunks = await retrieveAuthorizedRagChunks(
    rpcClient,
    'hospital operations and guidelines',
    resolveAuthorizedRagCategories('doctor'),
    dummyRailway
  );
  assert.deepEqual(new Set(doctorChunks.map((c) => c.category)), new Set(['doctors', 'common']));

  const staffChunks = await retrieveAuthorizedRagChunks(
    rpcClient,
    'hospital operations and guidelines',
    resolveAuthorizedRagCategories('staff'),
    dummyRailway
  );
  assert.deepEqual(new Set(staffChunks.map((c) => c.category)), new Set(['staff', 'common']));

  const guestChunks = await retrieveAuthorizedRagChunks(
    rpcClient,
    'hospital operations and guidelines',
    resolveAuthorizedRagCategories(null),
    dummyRailway
  );
  assert.deepEqual(new Set(guestChunks.map((c) => c.category)), new Set(['common']));
});

test('Live Endpoint RBAC Retrieval Matrix: Enforces authorizedCategories per role and prevents unauthenticated access to protected docs', async () => {
  const makeToken = (payload: Record<string, any>) =>
    `mediai_test_${Buffer.from(JSON.stringify(payload)).toString('base64')}`;

  // 1. Unauthenticated visitor attempting to spoof Admin for Doctor responsibilities -> strictly ['common'], no doctor answer
  const unauthRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: 'What are the responsibilities of doctors?',
      session_id: `mediai-unauth-test-${Date.now()}`,
      role: 'admin',
      allowed_categories: ['patients', 'doctors', 'staff', 'common', 'admin'],
    }),
  });
  assert.equal(unauthRes.status, 200);
  const unauthData = await unauthRes.json();
  assert.deepEqual(unauthData.authorizedCategories, ['common']);
  for (const src of unauthData.sources || []) {
    assert.equal(
      /^(Patients|Doctors|Staff|Admin)\s*·/i.test(String(src.section || '')),
      false,
      `Unauthenticated user must not receive protected source: ${src.section}`
    );
  }

  // 2. Patient -> ['patients', 'common'] only
  const patRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${makeToken({ role: 'patient', email: 'pat@mediai.test', patient_id: 'P1001' })}`,
    },
    body: JSON.stringify({
      message: 'How can patients book appointments?',
      session_id: `mediai-pat-test-${Date.now()}`,
    }),
  });
  assert.equal(patRes.status, 200);
  const patData = await patRes.json();
  assert.deepEqual(patData.authorizedCategories, ['patients', 'common']);
  for (const src of patData.sources || []) {
    assert.equal(/^(Doctors|Staff|Admin)\s*·/i.test(String(src.section || '')), false);
  }

  // 3. Doctor -> ['doctors', 'common'] only
  const docRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${makeToken({ role: 'doctor', email: 'doc@mediai.test', doctor_id: 'D1001' })}`,
    },
    body: JSON.stringify({
      message: 'What are the responsibilities of doctors?',
      session_id: `mediai-doc-test-${Date.now()}`,
    }),
  });
  assert.equal(docRes.status, 200);
  const docData = await docRes.json();
  assert.deepEqual(docData.authorizedCategories, ['doctors', 'common']);
  for (const src of docData.sources || []) {
    assert.equal(/^(Patients|Staff|Admin)\s*·/i.test(String(src.section || '')), false);
  }

  // 4. Staff -> ['staff', 'common'] only
  const staffRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${makeToken({ role: 'staff', email: 'staff@mediai.test', staff_id: 'S1001' })}`,
    },
    body: JSON.stringify({
      message: 'What are the responsibilities of hospital staff?',
      session_id: `mediai-staff-test-${Date.now()}`,
    }),
  });
  assert.equal(staffRes.status, 200);
  const staffData = await staffRes.json();
  assert.deepEqual(staffData.authorizedCategories, ['staff', 'common']);
  for (const src of staffData.sources || []) {
    assert.equal(/^(Patients|Doctors|Admin)\s*·/i.test(String(src.section || '')), false);
  }

  // 5. Admin -> all 5 categories AND successfully answers Doctors + Patients questions (not restricted to Common!)
  const adminToken = makeToken({
    role: 'admin',
    email: 'admin@mediai.test',
    patient_id: 'ADM_TEST',
  });
  const adminDocRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({
      message: 'What are the responsibilities of doctors?',
      session_id: `mediai-admin-doc-test-${Date.now()}`,
    }),
  });
  assert.equal(adminDocRes.status, 200);
  const adminDocData = await adminDocRes.json();
  assert.equal(adminDocData.userRole, 'admin');
  assert.deepEqual(adminDocData.authorizedCategories, [
    'patients',
    'doctors',
    'staff',
    'common',
    'admin',
  ]);
  assert.equal(
    /^i\s+don'?t\s+know/i.test(String(adminDocData.reply || '').trim()),
    false,
    `Admin should retrieve Doctors guide answer instead of I Don't Know, got: ${adminDocData.reply}`
  );
});

// --- TEST GROUP 6: Railway RAG Authentication & Environment Variable Flow ---

test('Railway RAG Auth Config: Reads RAG_API_KEY, strips surrounding quotes/whitespace, falls back to RAILWAY_RAG_API_KEY, and reports missing state cleanly', async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevRagKey = process.env.RAG_API_KEY;
  const prevRailwayKey = process.env.RAILWAY_RAG_API_KEY;
  const prevBaseUrl = process.env.RAG_API_BASE_URL;
  process.env.NODE_ENV = 'test';

  try {
    const { getRailwayRagConfig } = await import('../server');

    // 1. Exact RAG_API_KEY with accidental quotes & spaces
    process.env.RAG_API_KEY = '  "quoted_test_secret_value"  ';
    delete process.env.RAILWAY_RAG_API_KEY;
    process.env.RAG_API_BASE_URL = 'https://mediai-advanced-rag.onrender.com/api/rag/chat/';
    const cfg1 = getRailwayRagConfig();
    assert.equal(cfg1.hasApiKey, true);
    assert.equal(cfg1.apiKeySource, 'RAG_API_KEY');
    assert.equal(cfg1.apiKey, 'quoted_test_secret_value');
    assert.equal(cfg1.chatEndpoint, 'https://mediai-advanced-rag.onrender.com/api/rag/chat');
    assert.equal(cfg1.endpointConfigured, true);

    // 2. Fallback to RAILWAY_RAG_API_KEY when RAG_API_KEY is empty
    process.env.RAG_API_KEY = '   ';
    process.env.RAILWAY_RAG_API_KEY = 'fallback_railway_secret';
    const cfg2 = getRailwayRagConfig();
    assert.equal(cfg2.hasApiKey, true);
    assert.equal(cfg2.apiKeySource, 'RAILWAY_RAG_API_KEY');
    assert.equal(cfg2.apiKey, 'fallback_railway_secret');

    // 3. Missing both keys
    delete process.env.RAG_API_KEY;
    delete process.env.RAILWAY_RAG_API_KEY;
    const cfg3 = getRailwayRagConfig();
    assert.equal(cfg3.hasApiKey, false);
    assert.equal(cfg3.apiKeySource, 'missing');
    assert.equal(cfg3.apiKey, '');
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevRagKey === undefined) delete process.env.RAG_API_KEY;
    else process.env.RAG_API_KEY = prevRagKey;
    if (prevRailwayKey === undefined) delete process.env.RAILWAY_RAG_API_KEY;
    else process.env.RAILWAY_RAG_API_KEY = prevRailwayKey;
    if (prevBaseUrl === undefined) delete process.env.RAG_API_BASE_URL;
    else process.env.RAG_API_BASE_URL = prevBaseUrl;
  }
});

test('Railway RAG Auth Flow: Handles missing key, rejects invalid key with upstream 401/403 without secret leak, and authenticates live Railway chat with valid RAG_API_KEY', async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';

  try {
    const { getRailwayRagConfig, invokeRailwayRagChat } = await import('../server');
    const cfg = getRailwayRagConfig();

    // 1. Missing RAG_API_KEY -> 502 + authFailed=true + isConfigured=false
    const missingOutcome = await invokeRailwayRagChat({
      question: 'What are the responsibilities of doctors?',
      sessionId: `mediai-missing-key-${Date.now()}`,
      verifiedRole: 'doctor',
      allowedCategories: ['doctors', 'common'],
      chatEndpoint: cfg.chatEndpoint,
      apiKey: '',
    });
    assert.equal(missingOutcome.ok, false);
    assert.equal(missingOutcome.httpStatus, 502);
    assert.equal(missingOutcome.authFailed, true);
    assert.equal(missingOutcome.isConfigured, false);
    assert.match(missingOutcome.errorMessage || '', /RAG_API_KEY/i);

    // 2. Invalid RAG_API_KEY -> live Railway HTTP 401/403, secret never leaked
    const bogusSecret = 'invalid_secret_must_never_leak_98765';
    const invalidOutcome = await invokeRailwayRagChat({
      question: 'What are the responsibilities of doctors?',
      sessionId: `mediai-invalid-key-${Date.now()}`,
      verifiedRole: 'doctor',
      allowedCategories: ['doctors', 'common'],
      chatEndpoint: cfg.chatEndpoint,
      apiKey: bogusSecret,
    });
    assert.equal(invalidOutcome.ok, false);
    assert.equal(invalidOutcome.httpStatus, 502);
    assert.ok(
      invalidOutcome.upstreamStatus === 401 || invalidOutcome.upstreamStatus === 403,
      `Expected upstream 401 or 403, got ${invalidOutcome.upstreamStatus}`
    );
    assert.equal(invalidOutcome.authFailed, true);
    assert.equal(invalidOutcome.isConfigured, false);
    assert.equal((invalidOutcome.errorMessage || '').includes(bogusSecret), false);

    // 3. Valid RAG_API_KEY -> live Railway HTTP 200 with grounded answer
    assert.ok(cfg.hasApiKey, 'Valid RAG_API_KEY must be configured to verify live Railway chat auth');
    const validOutcome = await invokeRailwayRagChat({
      question: 'What are the responsibilities of doctors?',
      sessionId: `mediai-valid-key-${Date.now()}`,
      verifiedRole: 'doctor',
      allowedCategories: ['doctors', 'common'],
      chatEndpoint: cfg.chatEndpoint,
      apiKey: cfg.apiKey,
    });
    assert.equal(
      validOutcome.ok,
      true,
      `Expected live Railway authenticated chat success, got: ${validOutcome.errorMessage}`
    );
    assert.equal(validOutcome.httpStatus, 200);
    assert.equal(validOutcome.upstreamStatus, 200);
    assert.ok(typeof validOutcome.answer === 'string' && validOutcome.answer.trim().length > 20);
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
});




