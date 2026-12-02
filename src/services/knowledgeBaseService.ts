/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * MediAI Role-Based RAG Knowledge Base Service Layer
 *
 * Communicates strictly with Admin-protected MediAI Express endpoints
 * (/api/admin/rag/documents/*), backed by:
 * - Supabase Storage (private bucket: rag-documents)
 * - Supabase PostgreSQL + pgvector (public.rag_documents & public.rag_document_chunks)
 * - Existing Railway Advanced RAG API
 *
 * Never exposes Supabase service-role credentials or RAG API keys to the browser.
 */

import { HospitalRole } from '../types/auth';
import { authService } from './authService';

export type KnowledgeBaseCategoryId = 'patients' | 'doctors' | 'staff' | 'common' | 'admin';
export type SupportedDocumentFileType = 'PDF' | 'DOCX';
export type DocumentProcessingStatus = 'Pending' | 'Processing' | 'Active' | 'Failed';

export interface KnowledgeBaseFolder {
  id: KnowledgeBaseCategoryId;
  name: string;
  shortLabel: string;
  description: string;
  topics: string[];
  targetRoles: HospitalRole[];
  storagePrefix: string;
}

export interface KnowledgeBaseDocument {
  id: string;
  title: string;
  description: string;
  category: KnowledgeBaseCategoryId;
  fileName: string;
  fileType: SupportedDocumentFileType;
  mimeType: string;
  fileSizeBytes: number;
  uploadedAt: string;
  updatedAt: string;
  processedAt: string | null;
  uploadedBy: string;
  processingStatus: DocumentProcessingStatus;
  storageBucket: string;
  storagePath: string;
  chunkCount: number;
  embeddingModel: string | null;
  errorMessage: string | null;
}

export interface UploadDocumentInput {
  title: string;
  description: string;
  category: KnowledgeBaseCategoryId;
  file: File;
}

export interface DocumentValidationResult {
  valid: boolean;
  fileType?: SupportedDocumentFileType;
  error?: string;
}

export interface DocumentListResult {
  success: boolean;
  documents: KnowledgeBaseDocument[];
  counts: Record<KnowledgeBaseCategoryId, number>;
  schemaReady: boolean;
  message?: string;
}

export interface UploadDocumentResult {
  success: boolean;
  document?: KnowledgeBaseDocument;
  message: string;
}

export interface DocumentActionResult {
  success: boolean;
  document?: KnowledgeBaseDocument;
  message: string;
}

export const MAX_DOCUMENT_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB
export const SUPPORTED_DOCUMENT_EXTENSIONS = ['.pdf', '.docx'] as const;

export const KNOWLEDGE_BASE_FOLDERS: readonly KnowledgeBaseFolder[] = [
  {
    id: 'patients',
    name: 'Patients',
    shortLabel: 'Patients',
    description:
      'Patient guides, health education materials, insurance guidance, and patient FAQs. Retrieved for Patients and Admins.',
    topics: ['Patient guides', 'Health information', 'Insurance policies', 'Patient FAQs'],
    targetRoles: ['patient', 'admin'],
    storagePrefix: 'patients/',
  },
  {
    id: 'doctors',
    name: 'Doctors',
    shortLabel: 'Doctors',
    description:
      'Clinical guidelines, standardized medical protocols, and physician reference manuals. Retrieved for Doctors and Admins.',
    topics: ['Clinical guidelines', 'Medical protocols', 'Doctor documentation'],
    targetRoles: ['doctor', 'admin'],
    storagePrefix: 'doctors/',
  },
  {
    id: 'staff',
    name: 'Staff',
    shortLabel: 'Staff',
    description:
      'Operational procedures, shift SOPs, nursing checklists, and departmental staff responsibilities. Retrieved for Staff and Admins.',
    topics: ['Staff guidelines', 'Operational procedures', 'Staff responsibilities'],
    targetRoles: ['staff', 'admin'],
    storagePrefix: 'staff/',
  },
  {
    id: 'common',
    name: 'Common',
    shortLabel: 'Common',
    description:
      'Shared hospital information, appointment policies, visiting hours, and general guidelines accessible to all authenticated roles.',
    topics: ['Hospital information', 'Appointment policies', 'Consultation info', 'Shared policies'],
    targetRoles: ['patient', 'doctor', 'staff', 'admin'],
    storagePrefix: 'common/',
  },
  {
    id: 'admin',
    name: 'Admin',
    shortLabel: 'Admin',
    description:
      'Hospital governance policies, administrative scope, executive SOPs, RBAC documentation, and RAG management guides. Accessible exclusively to Admins.',
    topics: ['Admin scope & governance', 'Hospital policies', 'RBAC & compliance', 'Operations manuals'],
    targetRoles: ['admin'],
    storagePrefix: 'admin/',
  },
] as const;

const FOLDER_MAP = new Map<KnowledgeBaseCategoryId, KnowledgeBaseFolder>(
  KNOWLEDGE_BASE_FOLDERS.map((folder) => [folder.id, folder])
);

const ALLOWED_MIME_TYPES: Record<SupportedDocumentFileType, string[]> = {
  PDF: ['application/pdf', 'application/x-pdf'],
  DOCX: [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/msword',
    'application/octet-stream',
  ],
};

function mapServerDocument(row: any): KnowledgeBaseDocument {
  return {
    id: String(row.id),
    title: String(row.title || row.file_name || 'Untitled Document'),
    description: String(row.description || ''),
    category: (row.category || 'common') as KnowledgeBaseCategoryId,
    fileName: String(row.file_name || ''),
    fileType: (row.file_type === 'DOCX' ? 'DOCX' : 'PDF') as SupportedDocumentFileType,
    mimeType: String(row.mime_type || 'application/octet-stream'),
    fileSizeBytes: Number(row.file_size_bytes || 0),
    uploadedAt: String(row.created_at || new Date().toISOString()),
    updatedAt: String(row.updated_at || row.created_at || new Date().toISOString()),
    processedAt: row.processed_at ? String(row.processed_at) : null,
    uploadedBy: String(row.uploaded_by_name || 'Hospital Administrator'),
    processingStatus: (row.processing_status || 'Pending') as DocumentProcessingStatus,
    storageBucket: String(row.storage_bucket || 'rag-documents'),
    storagePath: String(row.storage_path || ''),
    chunkCount: Number(row.chunk_count || 0),
    embeddingModel: row.embedding_model ? String(row.embedding_model) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
  };
}

function getAdminAuthHeaders(): Record<string, string> {
  const token = authService.getAuthToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export function getFolderDefinition(
  category: KnowledgeBaseCategoryId
): KnowledgeBaseFolder {
  return FOLDER_MAP.get(category) ?? KNOWLEDGE_BASE_FOLDERS[0];
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(2)} MB`;
}

export function formatDocumentDate(isoString: string): string {
  try {
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return isoString;
    return date.toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
    });
  } catch {
    return isoString;
  }
}

export function validateDocumentFile(file: File | null): DocumentValidationResult {
  if (!file) {
    return { valid: false, error: 'Please select a PDF or DOCX document to upload.' };
  }

  const lowerName = file.name.trim().toLowerCase();
  let detectedType: SupportedDocumentFileType | undefined;

  if (lowerName.endsWith('.pdf')) {
    detectedType = 'PDF';
  } else if (lowerName.endsWith('.docx')) {
    detectedType = 'DOCX';
  }

  if (!detectedType) {
    return {
      valid: false,
      error: 'Unsupported file format. Only PDF and DOCX documents are accepted.',
    };
  }

  const normalizedMime = (file.type || '').toLowerCase();
  if (normalizedMime && !ALLOWED_MIME_TYPES[detectedType].includes(normalizedMime)) {
    return {
      valid: false,
      error: `File MIME type (${file.type}) does not match the .${detectedType.toLowerCase()} format.`,
    };
  }

  if (file.size === 0) {
    return {
      valid: false,
      error: 'The selected file is empty (0 bytes). Please choose a valid document.',
    };
  }

  if (file.size > MAX_DOCUMENT_SIZE_BYTES) {
    return {
      valid: false,
      error: `File size (${formatFileSize(file.size)}) exceeds the 25 MB limit.`,
    };
  }

  return { valid: true, fileType: detectedType };
}

/**
 * Retrieve documents and per-category counts from Supabase via Admin-only backend API.
 */
export async function getDocumentsByCategory(
  category?: KnowledgeBaseCategoryId,
  search?: string
): Promise<DocumentListResult> {
  const emptyCounts: Record<KnowledgeBaseCategoryId, number> = {
    patients: 0,
    doctors: 0,
    staff: 0,
    common: 0,
    admin: 0,
  };

  try {
    const params = new URLSearchParams();
    if (category) params.set('category', category);
    if (search && search.trim()) params.set('search', search.trim());

    const url = `/api/admin/rag/documents${params.toString() ? `?${params.toString()}` : ''}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...getAdminAuthHeaders(),
      },
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      return {
        success: false,
        documents: [],
        counts: data.counts || emptyCounts,
        schemaReady: data.schemaReady !== false,
        message: data.message || `Failed to load documents (HTTP ${res.status}).`,
      };
    }

    return {
      success: true,
      documents: Array.isArray(data.documents)
        ? data.documents.map(mapServerDocument)
        : [],
      counts: { ...emptyCounts, ...(data.counts || {}) },
      schemaReady: true,
    };
  } catch {
    return {
      success: false,
      documents: [],
      counts: emptyCounts,
      schemaReady: true,
      message: 'Unable to reach the MediAI document management server.',
    };
  }
}

export async function getCategoryDocumentCounts(): Promise<{
  counts: Record<KnowledgeBaseCategoryId, number>;
  schemaReady: boolean;
  message?: string;
}> {
  const result = await getDocumentsByCategory();
  return {
    counts: result.counts,
    schemaReady: result.schemaReady,
    message: result.message,
  };
}

export async function getDocumentById(
  id: string
): Promise<KnowledgeBaseDocument | null> {
  try {
    const res = await fetch(`/api/admin/rag/documents/${encodeURIComponent(id)}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...getAdminAuthHeaders(),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success || !data.document) return null;
    return mapServerDocument(data.document);
  } catch {
    return null;
  }
}

export async function getDocumentPreviewUrl(
  id: string
): Promise<{ success: boolean; signedUrl?: string; message?: string }> {
  try {
    const res = await fetch(
      `/api/admin/rag/documents/${encodeURIComponent(id)}/preview-url`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...getAdminAuthHeaders(),
        },
      }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success || typeof data.signedUrl !== 'string') {
      return {
        success: false,
        message: data.message || 'Unable to generate preview URL.',
      };
    }
    return { success: true, signedUrl: data.signedUrl };
  } catch {
    return { success: false, message: 'Network error fetching document preview URL.' };
  }
}

/**
 * Upload a PDF or DOCX file via multipart/form-data to Express -> Supabase Storage ->
 * text extraction -> chunking -> embeddings -> Supabase pgvector.
 */
export function uploadDocument(
  input: UploadDocumentInput,
  onProgress?: (percent: number) => void
): Promise<UploadDocumentResult> {
  const title = input.title.trim();
  const description = input.description.trim();

  if (!title) {
    return Promise.resolve({ success: false, message: 'Document title is required.' });
  }

  const validation = validateDocumentFile(input.file);
  if (!validation.valid) {
    return Promise.resolve({
      success: false,
      message: validation.error || 'Invalid document file.',
    });
  }

  return new Promise((resolve) => {
    const formData = new FormData();
    formData.append('title', title);
    formData.append('description', description);
    formData.append('category', input.category);
    formData.append('file', input.file);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/admin/rag/documents/upload', true);

    const token = authService.getAuthToken();
    if (token) {
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    }

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        // Reserve 85-100% for server-side extraction/embedding completion
        const pct = Math.min(85, Math.round((event.loaded / event.total) * 85));
        onProgress?.(pct);
      }
    };

    xhr.onload = () => {
      onProgress?.(100);
      let data: any = {};
      try {
        data = xhr.responseText ? JSON.parse(xhr.responseText) : {};
      } catch {
        data = {};
      }

      const mappedDoc = data.document ? mapServerDocument(data.document) : undefined;
      if (xhr.status >= 200 && xhr.status < 300 && data.success && mappedDoc) {
        resolve({
          success: true,
          document: mappedDoc,
          message: data.message || 'Document uploaded and processed successfully.',
        });
      } else {
        resolve({
          success: false,
          document: mappedDoc,
          message:
            data.message ||
            `Document upload failed with status ${xhr.status}.`,
        });
      }
    };

    xhr.onerror = () => {
      resolve({
        success: false,
        message: 'Network error while uploading document. Please try again.',
      });
    };

    xhr.send(formData);
  });
}

/**
 * Reprocess an existing document (re-download from Supabase Storage, re-chunk, re-embed).
 */
export async function retryDocumentProcessing(
  id: string
): Promise<DocumentActionResult> {
  try {
    const res = await fetch(
      `/api/admin/rag/documents/${encodeURIComponent(id)}/reprocess`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          ...getAdminAuthHeaders(),
        },
      }
    );

    const data = await res.json().catch(() => ({}));
    const mappedDoc = data.document ? mapServerDocument(data.document) : undefined;

    return {
      success: Boolean(res.ok && data.success),
      document: mappedDoc,
      message:
        data.message ||
        (res.ok ? 'Document reprocessed.' : `Reprocessing failed (HTTP ${res.status}).`),
    };
  } catch {
    return {
      success: false,
      message: 'Network error while attempting to reprocess document.',
    };
  }
}

/**
 * Delete a document, its Supabase Storage file, and all associated vector chunks.
 */
export async function deleteDocument(id: string): Promise<DocumentActionResult> {
  try {
    const res = await fetch(`/api/admin/rag/documents/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: {
        Accept: 'application/json',
        ...getAdminAuthHeaders(),
      },
    });

    const data = await res.json().catch(() => ({}));
    return {
      success: Boolean(res.ok && data.success),
      message:
        data.message ||
        (res.ok ? 'Document deleted.' : `Delete failed (HTTP ${res.status}).`),
    };
  } catch {
    return {
      success: false,
      message: 'Network error while deleting document.',
    };
  }
}

export const knowledgeBaseService = {
  uploadDocument,
  getDocumentsByCategory,
  getDocumentById,
  getDocumentPreviewUrl,
  deleteDocument,
  retryDocumentProcessing,
  reprocessDocument: retryDocumentProcessing,
  getCategoryDocumentCounts,
  validateDocumentFile,
  getFolderDefinition,
};
