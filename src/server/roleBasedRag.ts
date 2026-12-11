/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * MediAI Role-Based RAG Server Module
 *
 * Responsibilities:
 * - Authoritative server-side role -> authorized document category resolution
 *   (NEVER trusts role or category lists supplied by frontend clients).
 * - Strict PDF/DOCX validation (extension, MIME type, magic bytes, size limit).
 * - Supabase Storage persistence (private bucket 'rag-documents').
 * - Server-side text extraction (pdf-parse v2 for PDF, mammoth for DOCX).
 * - Overlapping semantic text chunking.
 * - Real embedding generation (existing Railway RAG embedding endpoint if available,
 *   or server-side Gemini gemini-embedding-2 when GEMINI_API_KEY is configured).
 * - Persistence in Supabase PostgreSQL (public.rag_documents + public.rag_document_chunks).
 * - Strict category-filtered retrieval (match_rag_documents pgvector RPC +
 *   search_rag_documents_by_role FTS RPC) ensuring unauthorized categories never
 *   enter LLM context.
 */

import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { PDFParse } from 'pdf-parse';
import mammoth from 'mammoth';
import { GoogleGenAI } from '@google/genai';

export const RAG_STORAGE_BUCKET = 'rag-documents';
export const MAX_RAG_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB

export const RAG_CATEGORIES = ['patients', 'doctors', 'staff', 'common', 'admin'] as const;
export type RagCategory = (typeof RAG_CATEGORIES)[number];

export type RagFileType = 'PDF' | 'DOCX';
export type RagProcessingStatus = 'Pending' | 'Processing' | 'Active' | 'Failed';

export interface RagDocumentRecord {
  id: string;
  title: string;
  description: string;
  category: RagCategory;
  file_name: string;
  file_type: RagFileType;
  mime_type: string;
  file_size_bytes: number;
  storage_bucket: string;
  storage_path: string;
  processing_status: RagProcessingStatus;
  chunk_count: number;
  embedding_model: string | null;
  error_message: string | null;
  uploaded_by: string | null;
  uploaded_by_name: string | null;
  created_at: string;
  updated_at: string;
  processed_at: string | null;
}

export interface RetrievedRagChunk {
  chunk_id: string;
  document_id: string;
  category: RagCategory;
  title: string;
  file_name: string;
  chunk_index: number;
  content: string;
  metadata: Record<string, unknown>;
  similarity: number;
}

export interface FileValidationOutcome {
  valid: boolean;
  fileType?: RagFileType;
  normalizedMime?: string;
  error?: string;
}

/**
 * Authoritative Role-Based Retrieval Rules:
 * - patient -> ['patients', 'common']
 * - doctor  -> ['doctors', 'common']
 * - staff   -> ['staff', 'common'] (includes 'nurse' staff alias)
 * - admin   -> ['patients', 'doctors', 'staff', 'common', 'admin']
 * - guest / unauthenticated / unknown -> ['common']
 */
export function resolveAuthorizedRagCategories(
  verifiedRole: string | null | undefined
): RagCategory[] {
  const normalized = (verifiedRole || '').toLowerCase().trim();
  switch (normalized) {
    case 'admin':
    case 'administrator':
    case 'super_admin':
      return ['patients', 'doctors', 'staff', 'common', 'admin'];
    case 'doctor':
      return ['doctors', 'common'];
    case 'staff':
    case 'nurse':
      return ['staff', 'common'];
    case 'patient':
      return ['patients', 'common'];
    default:
      return ['common'];
  }
}

export function isValidRagCategory(value: unknown): value is RagCategory {
  return (
    typeof value === 'string' &&
    (RAG_CATEGORIES as readonly string[]).includes(value.toLowerCase().trim())
  );
}

export function normalizeRagCategory(value: unknown): RagCategory | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.toLowerCase().trim();
  if ((RAG_CATEGORIES as readonly string[]).includes(cleaned)) {
    return cleaned as RagCategory;
  }
  return null;
}

/**
 * Defense-in-depth filter verifying no unauthorized category can ever pass through.
 */
export function filterChunksByAuthorizedCategories<T extends { category: string }>(
  chunks: T[],
  allowedCategories: RagCategory[]
): T[] {
  const allowedSet = new Set<string>(allowedCategories);
  return chunks.filter((chunk) => allowedSet.has(String(chunk.category || '').toLowerCase().trim()));
}

export function sanitizeStorageFileName(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() || 'document';
  const cleaned = base
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^\.+/, '');
  return cleaned.slice(0, 140) || 'document';
}

/**
 * Strict validation for uploaded PDF and DOCX files including magic-byte inspection.
 */
export function validateUploadedRagFile(file: {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}): FileValidationOutcome {
  if (!file || !Buffer.isBuffer(file.buffer)) {
    return { valid: false, error: 'A valid file upload is required.' };
  }

  if (file.size <= 0 || file.buffer.length === 0) {
    return { valid: false, error: 'Uploaded file is empty (0 bytes).' };
  }

  if (file.size > MAX_RAG_FILE_SIZE_BYTES) {
    return { valid: false, error: 'Uploaded file exceeds the 25 MB maximum size limit.' };
  }

  const lowerName = (file.originalname || '').trim().toLowerCase();
  const hasPdfExt = lowerName.endsWith('.pdf');
  const hasDocxExt = lowerName.endsWith('.docx');

  if (!hasPdfExt && !hasDocxExt) {
    return {
      valid: false,
      error: 'Unsupported document format. Only PDF and DOCX files are accepted.',
    };
  }

  if (hasPdfExt) {
    // Verify PDF magic bytes: %PDF-
    const header = file.buffer.subarray(0, 5).toString('ascii');
    if (header !== '%PDF-') {
      return {
        valid: false,
        error: 'File content does not match a valid PDF header (%PDF-).',
      };
    }
    return {
      valid: true,
      fileType: 'PDF',
      normalizedMime: 'application/pdf',
    };
  }

  // Verify DOCX ZIP magic bytes: PK\x03\x04
  const isZipHeader =
    file.buffer.length >= 4 &&
    file.buffer[0] === 0x50 &&
    file.buffer[1] === 0x4b &&
    file.buffer[2] === 0x03 &&
    file.buffer[3] === 0x04;

  if (!isZipHeader) {
    return {
      valid: false,
      error: 'File content does not match a valid DOCX archive signature.',
    };
  }

  return {
    valid: true,
    fileType: 'DOCX',
    normalizedMime:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  };
}

/**
 * Extract plain text from PDF or DOCX binary buffers.
 */
export async function extractDocumentText(
  buffer: Buffer,
  fileType: RagFileType
): Promise<string> {
  if (fileType === 'PDF') {
    const parser = new PDFParse({ data: buffer });
    try {
      const result = await parser.getText();
      return (result?.text || '').trim();
    } finally {
      await parser.destroy().catch(() => {});
    }
  }

  const docxResult = await mammoth.extractRawText({ buffer });
  return (docxResult?.value || '').trim();
}

/**
 * Split extracted document text into clean overlapping chunks suitable for vector search.
 */
export function chunkDocumentText(
  rawText: string,
  chunkSize = 1000,
  chunkOverlap = 150
): string[] {
  const normalized = rawText
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!normalized) return [];

  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let current = '';

  const pushChunk = (text: string) => {
    const trimmed = text.trim();
    if (trimmed.length >= 10) {
      chunks.push(trimmed);
    }
  };

  for (const para of paragraphs) {
    if (para.length > chunkSize) {
      if (current) {
        pushChunk(current);
        current = '';
      }
      let start = 0;
      const step = Math.max(100, chunkSize - chunkOverlap);
      while (start < para.length) {
        const slice = para.slice(start, start + chunkSize);
        pushChunk(slice);
        if (start + chunkSize >= para.length) break;
        start += step;
      }
      continue;
    }

    const candidate = current ? `${current}\n\n${para}` : para;
    if (candidate.length <= chunkSize) {
      current = candidate;
    } else {
      pushChunk(current);
      const overlapTail = current.slice(-chunkOverlap).trim();
      current = overlapTail ? `${overlapTail}\n\n${para}` : para;
      if (current.length > chunkSize) {
        current = para;
      }
    }
  }

  if (current) {
    pushChunk(current);
  }

  return chunks;
}

export interface EmbeddingGenerationResult {
  success: boolean;
  embeddings?: number[][];
  model?: string;
  provider?: 'railway' | 'gemini';
  statusCode?: number;
  error?: string;
}

const RAILWAY_EMBED_BATCH_SIZE = 50; // Safely below Railway FastAPI maxItems: 200
const RAILWAY_EMBED_TIMEOUT_MS = 60000; // Accommodates SentenceTransformers CPU inference & cold starts

export function resolveRailwayEmbedEndpoint(baseUrl: string): string {
  const cleanedBase = (baseUrl || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/api\/rag(?:\/(?:chat|embed))?$/i, '');
  return `${cleanedBase}/api/rag/embed`;
}

function isValidEmbeddingVector(vec: unknown): vec is number[] {
  return (
    Array.isArray(vec) &&
    vec.length > 0 &&
    vec.every((v) => typeof v === 'number' && Number.isFinite(v))
  );
}

function sanitizeUpstreamErrorDetail(rawText: string): string {
  if (!rawText) return '';
  try {
    const parsed = JSON.parse(rawText);
    if (typeof parsed?.detail === 'string') return parsed.detail.slice(0, 240);
    if (Array.isArray(parsed?.detail)) {
      return parsed.detail
        .map((item: any) => item?.msg || item?.type)
        .filter(Boolean)
        .join('; ')
        .slice(0, 240);
    }
    if (typeof parsed?.message === 'string') return parsed.message.slice(0, 240);
  } catch {
    // Non-JSON upstream error body
  }
  return rawText.replace(/\s+/g, ' ').trim().slice(0, 240);
}

async function fetchRailwayEmbeddingBatch(
  endpoint: string,
  apiKey: string,
  batch: string[],
  batchIndex: number,
  totalBatches: number
): Promise<{
  ok: boolean;
  embeddings?: number[][];
  model?: string;
  statusCode?: number;
  error?: string;
  retryable?: boolean;
}> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RAILWAY_EMBED_TIMEOUT_MS);

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ texts: batch }),
      signal: controller.signal,
    });

    const elapsedMs = Date.now() - startedAt;
    const rawBody = await res.text();

    if (!res.ok) {
      const detail = sanitizeUpstreamErrorDetail(rawBody);
      console.error(
        `[Role-Based RAG][Embed] Railway HTTP ${res.status} (${elapsedMs}ms) | endpoint=${endpoint} | batch=${batchIndex + 1}/${totalBatches} (size=${batch.length}) | detail=${detail || 'none'}`
      );

      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          statusCode: res.status,
          retryable: false,
          error: `Railway embedding authentication failed (HTTP ${res.status}). Verify RAG_API_KEY on the MediAI server matches the Railway Advanced RAG service.`,
        };
      }

      if (res.status === 422) {
        return {
          ok: false,
          statusCode: res.status,
          retryable: false,
          error: `Railway embedding request rejected (HTTP 422): ${detail || 'Invalid texts payload.'}`,
        };
      }

      return {
        ok: false,
        statusCode: res.status,
        retryable: res.status >= 500 || res.status === 429,
        error: `Railway embedding service returned HTTP ${res.status}${detail ? `: ${detail}` : '.'}`,
      };
    }

    let data: any = null;
    try {
      data = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      console.error(
        `[Role-Based RAG][Embed] Invalid JSON response from Railway (HTTP ${res.status}, ${elapsedMs}ms) | endpoint=${endpoint}`
      );
      return {
        ok: false,
        statusCode: res.status,
        retryable: true,
        error: 'Railway embedding service returned an invalid JSON payload.',
      };
    }

    const rawEmbeddings = data?.embeddings;
    if (
      !Array.isArray(rawEmbeddings) ||
      rawEmbeddings.length !== batch.length ||
      !rawEmbeddings.every(isValidEmbeddingVector)
    ) {
      console.error(
        `[Role-Based RAG][Embed] Unexpected embeddings payload shape (HTTP ${res.status}, ${elapsedMs}ms) | expected=${batch.length} | received=${Array.isArray(rawEmbeddings) ? rawEmbeddings.length : typeof rawEmbeddings}`
      );
      return {
        ok: false,
        statusCode: res.status,
        retryable: false,
        error: `Railway embedding response did not return ${batch.length} valid embedding vectors.`,
      };
    }

    const modelName =
      typeof data?.model === 'string' && data.model.trim()
        ? data.model.trim()
        : 'sentence-transformers/all-MiniLM-L6-v2';

    console.log(
      `[Role-Based RAG][Embed] Railway HTTP ${res.status} (${elapsedMs}ms) | batch=${batchIndex + 1}/${totalBatches} | vectors=${rawEmbeddings.length} | dims=${rawEmbeddings[0].length} | model=${modelName}`
    );

    return {
      ok: true,
      embeddings: rawEmbeddings,
      model: modelName,
      statusCode: res.status,
    };
  } catch (err: any) {
    const elapsedMs = Date.now() - startedAt;
    const isTimeout = err?.name === 'AbortError';
    const errMsg = isTimeout
      ? `Railway embedding request timed out after ${Math.round(RAILWAY_EMBED_TIMEOUT_MS / 1000)}s.`
      : `Unable to connect to Railway embedding endpoint: ${err?.message || 'Network error'}`;

    console.error(
      `[Role-Based RAG][Embed] Railway fetch error (${elapsedMs}ms) | endpoint=${endpoint} | batch=${batchIndex + 1}/${totalBatches} | timeout=${isTimeout} | error=${err?.message || err}`
    );

    return {
      ok: false,
      retryable: true,
      error: errMsg,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Generate real vector embeddings for text inputs.
 * Primary provider: Existing Railway Advanced RAG API (POST /api/rag/embed) with Bearer RAG_API_KEY.
 * - Batches requests (50 texts/batch) to stay safely under Railway's maxItems=200 limit.
 * - Does NOT require GEMINI_API_KEY when Railway embeddings succeed.
 * - Never generates random or dummy vectors.
 */
export async function generateRealEmbeddings(
  texts: string[],
  railwayConfig: { baseUrl: string; apiKey: string }
): Promise<EmbeddingGenerationResult> {
  const cleanedTexts = texts.map((t) => t.trim()).filter(Boolean);
  if (cleanedTexts.length === 0) {
    return {
      success: false,
      error: 'No non-empty text chunks available for embedding generation.',
    };
  }

  const baseUrl = (railwayConfig.baseUrl || '').trim();
  const apiKey = (railwayConfig.apiKey || '').trim();

  if (!baseUrl) {
    console.error('[Role-Based RAG][Embed] Missing RAG_API_BASE_URL configuration.');
    return {
      success: false,
      error: 'RAG_API_BASE_URL is not configured on the MediAI server.',
    };
  }

  if (!apiKey) {
    console.error(
      '[Role-Based RAG][Embed] Missing RAG_API_KEY on server; cannot authenticate with Railway /api/rag/embed.'
    );
    return {
      success: false,
      statusCode: 401,
      error:
        'RAG_API_KEY is not configured on the MediAI server. Configure RAG_API_KEY and retry Reprocess.',
    };
  }

  const endpoint = resolveRailwayEmbedEndpoint(baseUrl);
  const allEmbeddings: number[][] = [];
  let detectedModel = 'sentence-transformers/all-MiniLM-L6-v2';
  const totalBatches = Math.ceil(cleanedTexts.length / RAILWAY_EMBED_BATCH_SIZE);

  let railwayFailure: { statusCode?: number; error: string } | null = null;

  for (let b = 0; b < totalBatches; b++) {
    const start = b * RAILWAY_EMBED_BATCH_SIZE;
    const batch = cleanedTexts.slice(start, start + RAILWAY_EMBED_BATCH_SIZE);

    let outcome = await fetchRailwayEmbeddingBatch(endpoint, apiKey, batch, b, totalBatches);

    // One automatic retry on transient timeout / 5xx / network error
    if (!outcome.ok && outcome.retryable) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      outcome = await fetchRailwayEmbeddingBatch(endpoint, apiKey, batch, b, totalBatches);
    }

    if (!outcome.ok || !outcome.embeddings) {
      railwayFailure = {
        statusCode: outcome.statusCode,
        error: outcome.error || 'Railway embedding request failed.',
      };
      break;
    }

    allEmbeddings.push(...outcome.embeddings);
    if (outcome.model) {
      detectedModel = outcome.model;
    }
  }

  if (!railwayFailure && allEmbeddings.length === cleanedTexts.length) {
    return {
      success: true,
      embeddings: allEmbeddings,
      model: detectedModel,
      provider: 'railway',
      statusCode: 200,
    };
  }

  // Attempt server-side Gemini embedding fallback when Railway /api/rag/embed is absent (404) or offline (5xx/network),
  // never on authentication errors (401/403) so misconfigured secrets remain visible.
  const geminiApiKey = process.env.GEMINI_API_KEY?.trim();
  const isRailwayUnavailable =
    railwayFailure?.statusCode === 404 ||
    railwayFailure?.statusCode === undefined ||
    railwayFailure.statusCode >= 500;
  if (isRailwayUnavailable && geminiApiKey && geminiApiKey.length > 10) {
    try {
      const ai = new GoogleGenAI({
        apiKey: geminiApiKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });
      const embeddings: number[][] = [];
      const modelName = 'gemini-embedding-2';

      for (const text of cleanedTexts) {
        const response = await ai.models.embedContent({
          model: modelName,
          contents: text,
          config: {
            outputDimensionality: 384,
          },
        });
        const values = response?.embeddings?.[0]?.values;
        if (!Array.isArray(values) || values.length === 0) {
          return {
            success: false,
            error: 'Gemini embedding fallback returned empty vector values.',
          };
        }
        embeddings.push(values);
      }

      return {
        success: true,
        embeddings,
        model: modelName,
        provider: 'gemini',
        statusCode: 200,
      };
    } catch (err: any) {
      console.warn('[Role-Based RAG][Embed] Gemini fallback failed:', err?.message || err);
    }
  }

  return {
    success: false,
    statusCode: railwayFailure?.statusCode,
    error:
      railwayFailure?.error ||
      'Unable to generate document embeddings from the Railway Advanced RAG service.',
  };
}

export async function ensureRagStorageBucket(client: SupabaseClient): Promise<{
  ok: boolean;
  error?: string;
}> {
  try {
    const { data: buckets, error: listErr } = await client.storage.listBuckets();
    if (listErr) {
      return { ok: false, error: listErr.message };
    }

    const exists = (buckets || []).some((b) => b.id === RAG_STORAGE_BUCKET || b.name === RAG_STORAGE_BUCKET);
    if (exists) {
      return { ok: true };
    }

    const { error: createErr } = await client.storage.createBucket(RAG_STORAGE_BUCKET, {
      public: false,
      fileSizeLimit: MAX_RAG_FILE_SIZE_BYTES,
      allowedMimeTypes: [
        'application/pdf',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ],
    });

    if (createErr && !createErr.message.toLowerCase().includes('already exists')) {
      return { ok: false, error: createErr.message };
    }
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Unable to verify Supabase Storage bucket.' };
  }
}

function isMissingRagSchemaError(err: any): boolean {
  const code = String(err?.code || '');
  const msg = String(err?.message || '').toLowerCase();
  if (code === '23514' || msg.includes('violates check constraint')) {
    return false;
  }
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    msg.includes('could not find the table') ||
    msg.includes('relation "public.rag_documents" does not exist') ||
    msg.includes('relation "rag_documents" does not exist')
  );
}

export function formatRagSchemaHint(err: any): string {
  const code = String(err?.code || '');
  const msg = String(err?.message || '').toLowerCase();
  if (code === '23514' || msg.includes('rag_documents_category_check') || msg.includes('rag_document_chunks_category_check')) {
    return 'The Supabase rag_documents category constraint does not yet allow the "admin" category. Apply migration supabase/migrations/20261201000000_add_admin_rag_category.sql in Supabase SQL Editor.';
  }
  if (isMissingRagSchemaError(err)) {
    return 'Role-Based RAG database tables are not yet initialized in Supabase. Apply migration supabase/migrations/20261130000000_role_based_rag_knowledge_base.sql in Supabase SQL Editor.';
  }
  return err?.message || 'Unexpected Supabase database error.';
}

/**
 * List documents with optional category & filename/title search, plus per-folder counts.
 */
export async function listRagDocuments(
  client: SupabaseClient,
  filters: { category?: RagCategory | null; search?: string }
): Promise<{
  success: boolean;
  documents: RagDocumentRecord[];
  counts: Record<RagCategory, number>;
  schemaReady: boolean;
  message?: string;
}> {
  const emptyCounts: Record<RagCategory, number> = {
    patients: 0,
    doctors: 0,
    staff: 0,
    common: 0,
    admin: 0,
  };

  try {
    const { data: allRows, error: countErr } = await client
      .from('rag_documents')
      .select('category');

    if (countErr) {
      return {
        success: false,
        documents: [],
        counts: emptyCounts,
        schemaReady: !isMissingRagSchemaError(countErr),
        message: formatRagSchemaHint(countErr),
      };
    }

    for (const row of allRows || []) {
      const cat = normalizeRagCategory((row as any).category);
      if (cat) {
        emptyCounts[cat] += 1;
      }
    }

    let query = client
      .from('rag_documents')
      .select('*')
      .order('created_at', { ascending: false });

    if (filters.category) {
      query = query.eq('category', filters.category);
    }

    const { data, error } = await query;
    if (error) {
      return {
        success: false,
        documents: [],
        counts: emptyCounts,
        schemaReady: !isMissingRagSchemaError(error),
        message: formatRagSchemaHint(error),
      };
    }

    let docs = (data || []) as RagDocumentRecord[];
    const searchTerm = (filters.search || '').trim().toLowerCase();
    if (searchTerm) {
      docs = docs.filter(
        (d) =>
          d.file_name.toLowerCase().includes(searchTerm) ||
          d.title.toLowerCase().includes(searchTerm) ||
          (d.description || '').toLowerCase().includes(searchTerm)
      );
    }

    return {
      success: true,
      documents: docs,
      counts: emptyCounts,
      schemaReady: true,
    };
  } catch (err: any) {
    return {
      success: false,
      documents: [],
      counts: emptyCounts,
      schemaReady: false,
      message: formatRagSchemaHint(err),
    };
  }
}

export async function getRagDocumentById(
  client: SupabaseClient,
  documentId: string
): Promise<{ success: boolean; document: RagDocumentRecord | null; message?: string }> {
  try {
    const { data, error } = await client
      .from('rag_documents')
      .select('*')
      .eq('id', documentId)
      .maybeSingle();

    if (error) {
      return { success: false, document: null, message: formatRagSchemaHint(error) };
    }

    return { success: true, document: (data as RagDocumentRecord) || null };
  } catch (err: any) {
    return { success: false, document: null, message: formatRagSchemaHint(err) };
  }
}

async function processBufferIntoChunksAndEmbeddings(
  client: SupabaseClient,
  doc: RagDocumentRecord,
  buffer: Buffer,
  railwayConfig: { baseUrl: string; apiKey: string }
): Promise<{ success: boolean; document: RagDocumentRecord; message: string }> {
  try {
    // Step 2: Extract document text
    const extractedText = await extractDocumentText(buffer, doc.file_type);
    if (!extractedText || extractedText.length < 15) {
      throw new Error(
        `No readable text could be extracted from ${doc.file_name}. Scanned image-only PDFs require OCR before indexing.`
      );
    }

    // Step 3: Split into overlapping semantic chunks
    const chunks = chunkDocumentText(extractedText, 1000, 150);
    if (chunks.length === 0) {
      throw new Error('Document did not produce any indexable text chunks.');
    }

    // Step 4: Generate real embeddings via Railway Advanced RAG POST /api/rag/embed
    const embeddingResult = await generateRealEmbeddings(chunks, railwayConfig);
    if (
      !embeddingResult.success ||
      !embeddingResult.embeddings ||
      embeddingResult.embeddings.length !== chunks.length
    ) {
      throw new Error(
        embeddingResult.error ||
          'Failed to generate document embeddings from the Railway Advanced RAG API. Please check server logs and click Reprocess.'
      );
    }

    const resolvedEmbeddings = embeddingResult.embeddings;
    const resolvedEmbeddingModel =
      embeddingResult.model || 'sentence-transformers/all-MiniLM-L6-v2';

    // Step 5 & 6: Replace chunks & embeddings in Supabase PostgreSQL with category + document_id metadata
    const { error: clearErr } = await client
      .from('rag_document_chunks')
      .delete()
      .eq('document_id', doc.id);

    if (clearErr) {
      throw new Error(`Failed clearing prior chunks: ${clearErr.message}`);
    }

    const chunkRows = chunks.map((content, idx) => ({
      document_id: doc.id,
      category: doc.category,
      chunk_index: idx,
      content,
      metadata: {
        document_id: doc.id,
        category: doc.category,
        title: doc.title,
        file_name: doc.file_name,
        file_type: doc.file_type,
        chunk_index: idx,
        total_chunks: chunks.length,
      },
      embedding: `[${resolvedEmbeddings[idx].join(',')}]`,
    }));

    // Insert chunks in batches of 50 to avoid payload limits
    for (let i = 0; i < chunkRows.length; i += 50) {
      const batch = chunkRows.slice(i, i + 50);
      const { error: insertErr } = await client.from('rag_document_chunks').insert(batch);
      if (insertErr) {
        throw new Error(`Failed storing vector chunks: ${insertErr.message}`);
      }
    }

    // Step 7: Mark document Active ONLY after successful processing & chunk persistence
    const nowIso = new Date().toISOString();
    const { data: updatedDoc, error: updateErr } = await client
      .from('rag_documents')
      .update({
        processing_status: 'Active',
        chunk_count: chunkRows.length,
        embedding_model: resolvedEmbeddingModel,
        error_message: null,
        processed_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', doc.id)
      .select('*')
      .single();

    if (updateErr) {
      throw new Error(`Failed marking document Active: ${updateErr.message}`);
    }

    return {
      success: true,
      document: updatedDoc as RagDocumentRecord,
      message: `Document processed and marked Active (${chunkRows.length} vector chunks indexed in ${doc.category}).`,
    };
  } catch (err: any) {
    const errorMsg = err?.message || 'Document processing failed.';
    const nowIso = new Date().toISOString();
    const { data: failedDoc } = await client
      .from('rag_documents')
      .update({
        processing_status: 'Failed',
        error_message: errorMsg,
        updated_at: nowIso,
      })
      .eq('id', doc.id)
      .select('*')
      .maybeSingle();

    return {
      success: false,
      document: (failedDoc as RagDocumentRecord) || {
        ...doc,
        processing_status: 'Failed',
        error_message: errorMsg,
        updated_at: nowIso,
      },
      message: errorMsg,
    };
  }
}

/**
 * Full Admin Document Upload & Processing Pipeline:
 * 1. Validate PDF/DOCX + magic bytes
 * 2. Store original file in Supabase Storage (rag-documents/<category>/...)
 * 3. Create rag_documents record (Processing)
 * 4. Extract text -> Chunk -> Embed -> Persist in rag_document_chunks -> Mark Active (or Failed)
 */
export async function uploadAndProcessRagDocument(
  client: SupabaseClient,
  params: {
    title: string;
    description: string;
    category: RagCategory;
    file: {
      originalname: string;
      mimetype: string;
      size: number;
      buffer: Buffer;
    };
    uploadedById: string | null;
    uploadedByName: string;
    railwayConfig: { baseUrl: string; apiKey: string };
  }
): Promise<{
  success: boolean;
  statusCode: number;
  document?: RagDocumentRecord;
  message: string;
}> {
  const title = params.title.trim();
  const description = params.description.trim();

  if (!title || title.length > 160) {
    return {
      success: false,
      statusCode: 400,
      message: 'Document title is required and must be 160 characters or fewer.',
    };
  }

  const validation = validateUploadedRagFile(params.file);
  if (!validation.valid || !validation.fileType || !validation.normalizedMime) {
    return {
      success: false,
      statusCode: 400,
      message: validation.error || 'Invalid document file.',
    };
  }

  // Ensure private Supabase Storage bucket exists
  const bucketCheck = await ensureRagStorageBucket(client);
  if (!bucketCheck.ok) {
    return {
      success: false,
      statusCode: 502,
      message: `Supabase Storage initialization failed: ${bucketCheck.error}`,
    };
  }

  const documentId = crypto.randomUUID();
  const safeName = sanitizeStorageFileName(params.file.originalname);
  const storagePath = `${params.category}/${documentId}_${safeName}`;

  // 1. Store original file in Supabase Storage
  const { error: uploadErr } = await client.storage
    .from(RAG_STORAGE_BUCKET)
    .upload(storagePath, params.file.buffer, {
      contentType: validation.normalizedMime,
      upsert: false,
    });

  if (uploadErr) {
    return {
      success: false,
      statusCode: 502,
      message: `Failed uploading file to Supabase Storage: ${uploadErr.message}`,
    };
  }

  // 2. Insert document metadata row in Supabase PostgreSQL (Processing)
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const uploadedByUuid =
    params.uploadedById && uuidRegex.test(params.uploadedById) ? params.uploadedById : null;

  const { data: insertedDoc, error: insertErr } = await client
    .from('rag_documents')
    .insert({
      id: documentId,
      title,
      description,
      category: params.category,
      file_name: params.file.originalname,
      file_type: validation.fileType,
      mime_type: validation.normalizedMime,
      file_size_bytes: params.file.size,
      storage_bucket: RAG_STORAGE_BUCKET,
      storage_path: storagePath,
      processing_status: 'Processing',
      chunk_count: 0,
      uploaded_by: uploadedByUuid,
      uploaded_by_name: params.uploadedByName,
    })
    .select('*')
    .single();

  if (insertErr || !insertedDoc) {
    // Roll back uploaded storage blob if DB insert failed
    await client.storage.from(RAG_STORAGE_BUCKET).remove([storagePath]).catch(() => {});
    return {
      success: false,
      statusCode: isMissingRagSchemaError(insertErr) ? 503 : 500,
      message: formatRagSchemaHint(insertErr),
    };
  }

  // 3-7. Extract text, chunk, generate embeddings, store chunks, mark Active or Failed
  const processed = await processBufferIntoChunksAndEmbeddings(
    client,
    insertedDoc as RagDocumentRecord,
    params.file.buffer,
    params.railwayConfig
  );

  return {
    success: processed.success,
    statusCode: processed.success ? 201 : 200,
    document: processed.document,
    message: processed.message,
  };
}

/**
 * Reprocess an existing document from Supabase Storage (re-extract, re-chunk, re-embed).
 */
export async function reprocessRagDocument(
  client: SupabaseClient,
  documentId: string,
  railwayConfig: { baseUrl: string; apiKey: string }
): Promise<{
  success: boolean;
  statusCode: number;
  document?: RagDocumentRecord;
  message: string;
}> {
  const existing = await getRagDocumentById(client, documentId);
  if (!existing.success) {
    return { success: false, statusCode: 500, message: existing.message || 'Lookup failed.' };
  }
  if (!existing.document) {
    return { success: false, statusCode: 404, message: 'Document not found.' };
  }

  const doc = existing.document;

  await client
    .from('rag_documents')
    .update({
      processing_status: 'Processing',
      error_message: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', doc.id);

  const { data: blob, error: downloadErr } = await client.storage
    .from(doc.storage_bucket || RAG_STORAGE_BUCKET)
    .download(doc.storage_path);

  if (downloadErr || !blob) {
    const errMsg = `Unable to download original file from Supabase Storage: ${downloadErr?.message || 'File missing'}`;
    const { data: failedDoc } = await client
      .from('rag_documents')
      .update({
        processing_status: 'Failed',
        error_message: errMsg,
        updated_at: new Date().toISOString(),
      })
      .eq('id', doc.id)
      .select('*')
      .maybeSingle();

    return {
      success: false,
      statusCode: 502,
      document: (failedDoc as RagDocumentRecord) || doc,
      message: errMsg,
    };
  }

  const arrayBuffer = await blob.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  const processed = await processBufferIntoChunksAndEmbeddings(
    client,
    doc,
    buffer,
    railwayConfig
  );

  return {
    success: processed.success,
    statusCode: 200,
    document: processed.document,
    message: processed.message,
  };
}

/**
 * Delete a document, its associated vector chunks, and its Supabase Storage object.
 */
export async function deleteRagDocument(
  client: SupabaseClient,
  documentId: string
): Promise<{ success: boolean; statusCode: number; message: string }> {
  const existing = await getRagDocumentById(client, documentId);
  if (!existing.success) {
    return { success: false, statusCode: 500, message: existing.message || 'Lookup failed.' };
  }
  if (!existing.document) {
    return { success: false, statusCode: 404, message: 'Document not found.' };
  }

  const doc = existing.document;

  // 1. Delete associated vector chunks explicitly (in addition to ON DELETE CASCADE)
  const { error: chunkDelErr } = await client
    .from('rag_document_chunks')
    .delete()
    .eq('document_id', doc.id);

  if (chunkDelErr) {
    return {
      success: false,
      statusCode: 500,
      message: `Failed deleting document vector chunks: ${chunkDelErr.message}`,
    };
  }

  // 2. Delete original binary from Supabase Storage
  if (doc.storage_path) {
    const { error: storageErr } = await client.storage
      .from(doc.storage_bucket || RAG_STORAGE_BUCKET)
      .remove([doc.storage_path]);
    if (storageErr) {
      console.warn('[Role-Based RAG] Storage deletion notice:', storageErr.message);
    }
  }

  // 3. Delete document registry row
  const { error: docDelErr } = await client
    .from('rag_documents')
    .delete()
    .eq('id', doc.id);

  if (docDelErr) {
    return {
      success: false,
      statusCode: 500,
      message: `Failed deleting document record: ${docDelErr.message}`,
    };
  }

  return {
    success: true,
    statusCode: 200,
    message: `"${doc.title}" and all associated vector chunks were deleted.`,
  };
}

/**
 * Detects whether a Railway RAG reply is an ungrounded "I Don't Know" fallback.
 */
export function isUnhelpfulRagAnswer(answer: string | null | undefined): boolean {
  const cleaned = (answer || '').trim();
  if (!cleaned) return true;
  return /^i\s+(?:don'?t|do\s+not)\s+know(?:\b|\s+based\s+on\s+the\s+provided\s+documents)?[\s.!]*$/i.test(
    cleaned
  );
}

/**
 * Selects up to 2 focused category subsets strictly within `allowedCategories` when
 * a multi-category Admin query (all 5 categories) suffers top-k crowding on Railway.
 * NEVER introduces any category outside `allowedCategories`.
 */
export function resolveFocusedRagCategoryFallbacks(
  question: string,
  allowedCategories: RagCategory[],
  retrievedChunks: RetrievedRagChunk[] = []
): RagCategory[][] {
  if (allowedCategories.length <= 2) {
    return [];
  }

  const allowedSet = new Set<RagCategory>(allowedCategories);
  const lower = (question || '').toLowerCase();
  const scores = new Map<RagCategory, number>();
  const bump = (cat: RagCategory, weight: number) => {
    if (allowedSet.has(cat)) {
      scores.set(cat, (scores.get(cat) || 0) + weight);
    }
  };

  // 1. Domain cues from the question itself (strictly intersected with allowedCategories)
  if (/\b(admin|administrator|governance|knowledge base|rag\b|role permissions|access permissions|dashboard analytics)\b/i.test(lower)) {
    bump('admin', 3.0);
  }
  if (/\b(doctors?|physicians?|clinicians?|practitioners?|prescrib(?:e|ing)|clinical review)\b/i.test(lower)) {
    bump('doctors', 2.5);
  }
  if (/\b(staff|nurses?|nursing|ward|shift|receptionist|care coordinator|triage desk)\b/i.test(lower)) {
    bump('staff', 2.5);
  }
  if (/\b(patients?|appointments?|book(?:ing)?|portal|billing|copay|discharge|outpatient)\b/i.test(lower)) {
    bump('patients', 2.0);
  }
  if (/\b(insurance|visiting hours|hospital guide|campus|parking|emergency|cafeteria|pharmacy|facilities|general hospital)\b/i.test(lower)) {
    bump('common', 2.0);
    if (/\b(insurance|billing|facilities)\b/i.test(lower)) {
      bump('patients', 1.2);
    }
  }

  // 2. Signals from our Supabase role-filtered hybrid retrieval chunks
  for (const chunk of retrievedChunks.slice(0, 12)) {
    const cat = normalizeRagCategory(chunk.category);
    if (cat && allowedSet.has(cat)) {
      bump(cat, Math.max(0.25, Number(chunk.similarity) || 0.25));
    }
  }

  const ranked = Array.from(scores.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([cat]) => cat)
    .filter((cat) => allowedSet.has(cat));

  const fallbacks: RagCategory[][] = [];
  const seenKeys = new Set<string>();
  const pushSubset = (subset: RagCategory[]) => {
    const filtered = subset.filter((c) => allowedSet.has(c));
    if (filtered.length === 0 || filtered.length >= allowedCategories.length) return;
    const key = [...filtered].sort().join(',');
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      fallbacks.push(filtered);
    }
  };

  for (const primary of ranked) {
    if (fallbacks.length >= 2) break;
    if (primary === 'common') {
      pushSubset(['common']);
    } else if (allowedSet.has('common')) {
      pushSubset([primary, 'common']);
    } else {
      pushSubset([primary]);
    }
  }

  return fallbacks;
}

/**
 * Role-Filtered Retrieval Engine:
 * Queries Supabase pgvector (match_rag_documents) AND role-filtered FTS (search_rag_documents_by_role)
 * strictly restricted to `allowedCategories` and `Active` documents BEFORE results are returned.
 * Multi-category roles (e.g. Admin across 5 categories) use a wider candidate pool + hybrid vector/FTS
 * merging so relevant chunks from any authorized category are not crowded out.
 */
export async function retrieveAuthorizedRagChunks(
  client: SupabaseClient | null,
  question: string,
  allowedCategories: RagCategory[],
  railwayConfig: { baseUrl: string; apiKey: string },
  matchCount = 5
): Promise<RetrievedRagChunk[]> {
  if (!client || allowedCategories.length === 0 || !question.trim()) {
    return [];
  }

  const effectiveMatchCount =
    allowedCategories.length > 2 ? Math.max(matchCount, allowedCategories.length * 3) : matchCount;

  try {
    // Run pgvector cosine similarity search and role-filtered FTS in parallel
    const [vecChunks, ftsChunks] = await Promise.all([
      (async (): Promise<RetrievedRagChunk[]> => {
        try {
          const queryEmb = await generateRealEmbeddings([question], railwayConfig);
          if (queryEmb.success && queryEmb.embeddings && queryEmb.embeddings[0]) {
            const { data: vecMatches, error: vecErr } = await client.rpc('match_rag_documents', {
              query_embedding: `[${queryEmb.embeddings[0].join(',')}]`,
              allowed_categories: allowedCategories,
              match_count: effectiveMatchCount,
              match_threshold: 0.2,
            });

            if (!vecErr && Array.isArray(vecMatches) && vecMatches.length > 0) {
              return filterChunksByAuthorizedCategories(
                vecMatches as RetrievedRagChunk[],
                allowedCategories
              );
            }
          }
        } catch (err: any) {
          console.warn('[Role-Based RAG] Vector retrieval notice:', err?.message || err);
        }
        return [];
      })(),
      (async (): Promise<RetrievedRagChunk[]> => {
        try {
          const { data: ftsMatches, error: ftsErr } = await client.rpc(
            'search_rag_documents_by_role',
            {
              query_text: question,
              allowed_categories: allowedCategories,
              match_count: effectiveMatchCount,
            }
          );

          if (!ftsErr && Array.isArray(ftsMatches) && ftsMatches.length > 0) {
            const normalized = ftsMatches.map((row: any) => ({
              chunk_id: row.chunk_id,
              document_id: row.document_id,
              category: row.category as RagCategory,
              title: row.title,
              file_name: row.file_name,
              chunk_index: row.chunk_index,
              content: row.content,
              metadata: row.metadata || {},
              similarity: Number(row.rank || 0),
            }));
            return filterChunksByAuthorizedCategories(normalized, allowedCategories);
          }
        } catch (err: any) {
          console.warn('[Role-Based RAG] FTS retrieval notice:', err?.message || err);
        }
        return [];
      })(),
    ]);

    if (vecChunks.length === 0 && ftsChunks.length === 0) {
      return [];
    }

    if (vecChunks.length === 0) {
      return ftsChunks.slice(0, effectiveMatchCount);
    }

    // Merge pgvector + FTS matches by chunk_id, giving a small bounded lexical boost for exact keyword hits
    const mergedById = new Map<string, RetrievedRagChunk>();
    for (const chunk of vecChunks) {
      mergedById.set(chunk.chunk_id, { ...chunk });
    }
    for (const fts of ftsChunks) {
      const existing = mergedById.get(fts.chunk_id);
      const lexicalBoost = Math.min(0.15, Math.max(0.03, Number(fts.similarity) * 0.25));
      if (existing) {
        existing.similarity = Number((existing.similarity + lexicalBoost).toFixed(4));
      } else {
        mergedById.set(fts.chunk_id, {
          ...fts,
          similarity: Number(Math.min(0.65, Math.max(0.22, Number(fts.similarity) + 0.2)).toFixed(4)),
        });
      }
    }

    const merged = filterChunksByAuthorizedCategories(
      Array.from(mergedById.values()),
      allowedCategories
    ).sort((a, b) => b.similarity - a.similarity);

    return merged.slice(0, effectiveMatchCount);
  } catch (err: any) {
    console.warn('[Role-Based RAG] Role-filtered retrieval check notice:', err?.message || err);
  }

  return [];
}
