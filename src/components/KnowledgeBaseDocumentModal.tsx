/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect } from 'react';
import {
  X,
  FileText,
  Clock,
  Loader2,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  Trash2,
  Eye,
  Info,
} from 'lucide-react';
import {
  KnowledgeBaseDocument,
  DocumentProcessingStatus,
  formatDocumentDate,
  formatFileSize,
  getFolderDefinition,
  getDocumentPreviewUrl,
} from '../services/knowledgeBaseService';

interface KnowledgeBaseDocumentModalProps {
  document: KnowledgeBaseDocument | null;
  initialView?: 'details' | 'preview';
  isReprocessing?: boolean;
  onClose: () => void;
  onReprocess: (doc: KnowledgeBaseDocument) => void;
  onRequestDelete: (doc: KnowledgeBaseDocument) => void;
}

export function renderStatusIndicator(status: DocumentProcessingStatus) {
  switch (status) {
    case 'Active':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 whitespace-nowrap">
          <CheckCircle2 size={14} className="text-emerald-600 shrink-0" />
          <span>Active</span>
        </span>
      );
    case 'Processing':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-teal-700 whitespace-nowrap">
          <Loader2 size={14} className="text-teal-600 animate-spin shrink-0" />
          <span>Processing</span>
        </span>
      );
    case 'Failed':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-rose-700 whitespace-nowrap">
          <AlertCircle size={14} className="text-rose-600 shrink-0" />
          <span>Failed</span>
        </span>
      );
    case 'Pending':
    default:
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-700 whitespace-nowrap">
          <Clock size={14} className="text-amber-600 shrink-0" />
          <span>Pending</span>
        </span>
      );
  }
}

export const KnowledgeBaseDocumentModal: React.FC<KnowledgeBaseDocumentModalProps> = ({
  document,
  initialView = 'details',
  isReprocessing = false,
  onClose,
  onReprocess,
  onRequestDelete,
}) => {
  const [activeView, setActiveView] = useState<'details' | 'preview'>(initialView);
  const [signedPreviewUrl, setSignedPreviewUrl] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);

  useEffect(() => {
    setActiveView(initialView);
    setSignedPreviewUrl(null);
    setPreviewError(null);
  }, [document?.id, initialView]);

  useEffect(() => {
    let cancelled = false;
    if (!document || activeView !== 'preview' || document.fileType !== 'PDF') {
      return;
    }

    setIsLoadingPreview(true);
    setPreviewError(null);
    getDocumentPreviewUrl(document.id)
      .then((res) => {
        if (cancelled) return;
        if (res.success && res.signedUrl && res.signedUrl.startsWith('https://')) {
          setSignedPreviewUrl(res.signedUrl);
        } else {
          setPreviewError(res.message || 'Unable to load temporary PDF preview.');
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingPreview(false);
      });

    return () => {
      cancelled = true;
    };
  }, [document?.id, document?.fileType, activeView]);

  if (!document) return null;

  const folder = getFolderDefinition(document.category);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="kb-doc-detail-title"
    >
      <div className="w-full max-w-3xl rounded-2xl bg-white text-[#172B4D] border border-[#DCE5EC] shadow-2xl overflow-hidden flex flex-col max-h-[88vh] animate-in fade-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="bg-gradient-to-r from-[#ECFDF5] via-[#F0FDFA] to-white px-6 py-4 border-b border-[#DCE5EC] flex items-start justify-between gap-4 shrink-0">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-white border border-emerald-200 text-[#059669] flex items-center justify-center shrink-0">
              <FileText size={19} />
            </div>
            <div className="min-w-0">
              <h2
                id="kb-doc-detail-title"
                className="text-base font-bold text-[#172B4D] truncate"
              >
                {document.title}
              </h2>
              <p className="text-xs text-[#526581] mt-0.5 truncate tabular-nums">
                {folder.name} · {document.fileType} · {formatFileSize(document.fileSizeBytes)} · Added{' '}
                {formatDocumentDate(document.uploadedAt)}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close document details"
            className="w-9 h-9 rounded-xl flex items-center justify-center text-[#526581] hover:text-[#172B4D] hover:bg-emerald-100/60 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#059669]"
          >
            <X size={18} />
          </button>
        </div>

        {/* Mode Switcher */}
        <div className="px-6 py-3 bg-[#F8FAFC] border-b border-[#DCE5EC] flex items-center justify-between gap-3 shrink-0">
          <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-200/70">
            <button
              type="button"
              onClick={() => setActiveView('details')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer whitespace-nowrap ${
                activeView === 'details'
                  ? 'bg-white text-[#172B4D] shadow-xs'
                  : 'text-[#526581] hover:text-[#172B4D]'
              }`}
            >
              <Info size={13} />
              <span>Document Details</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveView('preview')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer whitespace-nowrap ${
                activeView === 'preview'
                  ? 'bg-white text-[#172B4D] shadow-xs'
                  : 'text-[#526581] hover:text-[#172B4D]'
              }`}
            >
              <Eye size={13} />
              <span>Document Preview</span>
            </button>
          </div>

          <div>{renderStatusIndicator(document.processingStatus)}</div>
        </div>

        {/* Body Content */}
        <div className="flex-1 overflow-y-auto p-6">
          {activeView === 'details' ? (
            <div className="space-y-6">
              <div>
                <h3 className="text-xs font-semibold text-[#526581] mb-1.5">
                  Description
                </h3>
                <p className="text-sm text-[#172B4D] leading-relaxed">
                  {document.description || 'No description provided.'}
                </p>
              </div>

              {/* Pipeline Status Callout */}
              <div
                className={`rounded-xl px-4 py-3.5 border text-xs leading-relaxed ${
                  document.processingStatus === 'Failed'
                    ? 'bg-rose-50 border-rose-200 text-rose-900'
                    : document.processingStatus === 'Active'
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                    : 'bg-[#F5F8FA] border-[#DCE5EC] text-[#526581]'
                }`}
              >
                <p className="font-semibold text-[#172B4D] mb-1">
                  RAG Indexing Status: {document.processingStatus}
                </p>
                <p>
                  {document.errorMessage ||
                    (document.processingStatus === 'Active'
                      ? `Indexed ${document.chunkCount} vector chunks into Supabase PostgreSQL (${document.embeddingModel || 'configured embedding model'}). Authorized roles can now retrieve this document.`
                      : 'Document is queued or currently processing into vector chunks.')}
                </p>
              </div>

              {/* Structured Metadata Grid */}
              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-4 pt-2 border-t border-[#DCE5EC] text-xs">
                <div>
                  <dt className="text-[#64748B] font-medium">Original File Name</dt>
                  <dd className="text-[#172B4D] font-semibold mt-0.5 break-all">
                    {document.fileName}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#64748B] font-medium">Format & Size</dt>
                  <dd className="text-[#172B4D] font-semibold mt-0.5 tabular-nums">
                    {document.fileType} · {formatFileSize(document.fileSizeBytes)}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#64748B] font-medium">Category Folder</dt>
                  <dd className="text-[#172B4D] font-semibold mt-0.5">
                    {folder.name}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#64748B] font-medium">Authorized Retrieval Roles</dt>
                  <dd className="text-[#172B4D] font-semibold mt-0.5 capitalize">
                    {folder.targetRoles.join(', ')}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#64748B] font-medium">Vector Chunks Indexed</dt>
                  <dd className="text-[#172B4D] font-mono font-semibold mt-0.5 tabular-nums">
                    {document.chunkCount}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#64748B] font-medium">Embedding Model</dt>
                  <dd className="text-[#172B4D] font-mono text-[11px] font-semibold mt-0.5">
                    {document.embeddingModel || 'Pending processing'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#64748B] font-medium">Uploaded By</dt>
                  <dd className="text-[#172B4D] font-semibold mt-0.5">
                    {document.uploadedBy}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#64748B] font-medium">Upload Date</dt>
                  <dd className="text-[#172B4D] font-semibold mt-0.5 tabular-nums">
                    {formatDocumentDate(document.uploadedAt)}
                  </dd>
                </div>
                <div className="sm:col-span-2">
                  <dt className="text-[#64748B] font-medium">Supabase Storage Path</dt>
                  <dd className="text-[#172B4D] font-mono text-[11px] mt-0.5 break-all">
                    {document.storageBucket}/{document.storagePath}
                  </dd>
                </div>
              </dl>
            </div>
          ) : (
            <div className="space-y-4">
              {document.fileType === 'PDF' ? (
                isLoadingPreview ? (
                  <div className="rounded-xl border border-[#DCE5EC] bg-[#F8FAFC] p-12 text-center text-xs text-[#526581] flex flex-col items-center gap-2">
                    <Loader2 size={20} className="animate-spin text-[#059669]" />
                    <span>Generating temporary signed PDF preview...</span>
                  </div>
                ) : signedPreviewUrl ? (
                  <div className="rounded-xl border border-[#DCE5EC] overflow-hidden bg-slate-100 h-[52vh]">
                    <iframe
                      src={signedPreviewUrl}
                      title={`Preview of ${document.title}`}
                      className="w-full h-full border-0"
                    />
                  </div>
                ) : (
                  <div className="rounded-xl border border-rose-200 bg-rose-50 p-6 text-center text-xs text-rose-800">
                    {previewError || 'Unable to preview PDF document.'}
                  </div>
                )
              ) : (
                <div className="rounded-xl border border-[#DCE5EC] bg-[#F8FAFC] p-8 text-center space-y-2.5">
                  <div className="w-11 h-11 rounded-xl bg-white border border-[#DCE5EC] text-[#0D9488] flex items-center justify-center mx-auto">
                    <FileText size={20} />
                  </div>
                  <h4 className="text-sm font-semibold text-[#172B4D]">
                    DOCX Text Extracted Server-Side
                  </h4>
                  <p className="text-xs text-[#526581] max-w-md mx-auto leading-relaxed">
                    Browsers do not natively render binary .docx files inline. The original file is safely stored in Supabase Storage and its text is extracted and indexed as {document.chunkCount} vector chunks.
                  </p>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-6 py-4 bg-[#F8FAFC] border-t border-[#DCE5EC] flex flex-wrap items-center justify-between gap-3 shrink-0">
          <button
            type="button"
            onClick={() => onRequestDelete(document)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold text-rose-700 hover:bg-rose-50 border border-transparent hover:border-rose-200 transition-colors cursor-pointer whitespace-nowrap"
          >
            <Trash2 size={14} />
            <span>Delete Document & Chunks</span>
          </button>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => onReprocess(document)}
              disabled={isReprocessing}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold text-[#047857] bg-[#ECFDF5] hover:bg-emerald-100 border border-emerald-200 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
            >
              <RefreshCw size={14} className={isReprocessing ? 'animate-spin' : ''} />
              <span>{isReprocessing ? 'Reprocessing...' : 'Reprocess Document'}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl text-xs font-semibold text-[#172B4D] bg-white border border-[#DCE5EC] hover:bg-slate-50 transition-colors cursor-pointer whitespace-nowrap"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
