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

test('Role-Based RAG Rules: Admin retrieves all four categories', () => {
  assert.deepEqual(resolveAuthorizedRagCategories('admin'), [
    'patients',
    'doctors',
    'staff',
    'common',
  ]);
});

test('Role-Based RAG Rules: Unauthenticated or unknown roles default strictly to Common', () => {
  assert.deepEqual(resolveAuthorizedRagCategories(null), ['common']);
  assert.deepEqual(resolveAuthorizedRagCategories(undefined), ['common']);
  assert.deepEqual(resolveAuthorizedRagCategories('unknown_role'), ['common']);
});

test('Role-Based Retrieval Filter: Blocks unauthorized categories from entering LLM context', () => {
  const mixedChunks = [
    { id: 'c1', category: 'patients', content: 'Patient discharge guide' },
    { id: 'c2', category: 'doctors', content: 'Doctor ICU sepsis protocol' },
    { id: 'c3', category: 'staff', content: 'Staff shift handover SOP' },
    { id: 'c4', category: 'common', content: 'Hospital visiting hours' },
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

  const adminAllowed = filterChunksByAuthorizedCategories(
    mixedChunks,
    resolveAuthorizedRagCategories('admin')
  );
  assert.equal(adminAllowed.length, 4);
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
  const res = await fetch(`${SERVER_URL}/api/admin/rag/documents`);
  assert.equal(res.status, 401);
});

test('RBAC Enforcement: Non-admin roles (Patient, Doctor, Staff) receive 403 on Admin RAG endpoints', async () => {
  for (const role of ['patient', 'doctor', 'staff']) {
    const payload = Buffer.from(
      JSON.stringify({ email: `${role}@mediai.test`, role, patient_id: 'P1001' })
    ).toString('base64');
    const token = `mediai_test_${payload}`;

    const listRes = await fetch(`${SERVER_URL}/api/admin/rag/documents`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(listRes.status, 403, `Expected 403 for role=${role}, got ${listRes.status}`);

    const delRes = await fetch(
      `${SERVER_URL}/api/admin/rag/documents/00000000-0000-4000-8000-000000000001`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    assert.equal(delRes.status, 403, `Expected 403 on DELETE for role=${role}`);
  }
});

test('Anti-Spoofing: POST /api/ai/chat ignores client-supplied role and allowed_categories', async () => {
  const patientPayload = Buffer.from(
    JSON.stringify({ email: 'patient@mediai.test', role: 'patient', patient_id: 'P1001' })
  ).toString('base64');
  const patientToken = `mediai_test_${patientPayload}`;

  const res = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${patientToken}`,
    },
    body: JSON.stringify({
      message: 'Hello',
      session_id: `mediai-rbac-spoof-test-${Date.now()}`,
      // Attempt to escalate privileges via request body
      role: 'admin',
      allowed_categories: ['doctors', 'staff'],
    }),
  });

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.userRole, 'patient');
  assert.deepEqual(data.authorizedCategories, ['patients', 'common']);
});

// --- TEST GROUP 4: Railway Embedding Endpoint & Diagnostics ---

test('Railway Embedding URL Normalization: Handles trailing slashes and /api/rag/* suffixes', () => {
  assert.equal(
    resolveRailwayEmbedEndpoint('https://advancerag-production.up.railway.app'),
    'https://advancerag-production.up.railway.app/api/rag/embed'
  );
  assert.equal(
    resolveRailwayEmbedEndpoint('https://advancerag-production.up.railway.app/'),
    'https://advancerag-production.up.railway.app/api/rag/embed'
  );
  assert.equal(
    resolveRailwayEmbedEndpoint('https://advancerag-production.up.railway.app/api/rag/chat'),
    'https://advancerag-production.up.railway.app/api/rag/embed'
  );
  assert.equal(
    resolveRailwayEmbedEndpoint('https://advancerag-production.up.railway.app/api/rag/embed'),
    'https://advancerag-production.up.railway.app/api/rag/embed'
  );
  assert.equal(
    resolveRailwayEmbedEndpoint('https://advancerag-production.up.railway.app/api/rag'),
    'https://advancerag-production.up.railway.app/api/rag/embed'
  );
});

test('Railway Embedding Service: Returns safe diagnostic error without leaking secrets when API key is missing or invalid', async () => {
  const missingKeyResult = await generateRealEmbeddings(['Patient guide chunk'], {
    baseUrl: 'https://advancerag-production.up.railway.app',
    apiKey: '',
  });
  assert.equal(missingKeyResult.success, false);
  assert.equal(missingKeyResult.statusCode, 401);
  assert.match(missingKeyResult.error || '', /RAG_API_KEY/i);

  const fakeSecret = 'super_invalid_secret_should_not_appear_in_error';
  const invalidKeyResult = await generateRealEmbeddings(['Patient guide chunk'], {
    baseUrl: 'https://advancerag-production.up.railway.app',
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
    process.env.RAG_API_BASE_URL?.trim() || 'https://advancerag-production.up.railway.app';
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

