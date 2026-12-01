/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useRef, useEffect } from 'react';
import {
  UploadCloud,
  X,
  FileText,
  AlertCircle,
  CheckCircle2,
  Loader2,
  Trash2,
} from 'lucide-react';
import {
  KNOWLEDGE_BASE_FOLDERS,
  KnowledgeBaseCategoryId,
  KnowledgeBaseDocument,
  formatFileSize,
  validateDocumentFile,
  uploadDocument,
} from '../services/knowledgeBaseService';

interface KnowledgeBaseUploadModalProps {
  isOpen: boolean;
  defaultCategory: KnowledgeBaseCategoryId;
  onClose: () => void;
  onDocumentUploaded: (document: KnowledgeBaseDocument, succeeded: boolean) => void;
}

export const KnowledgeBaseUploadModal: React.FC<KnowledgeBaseUploadModalProps> = ({
  isOpen,
  defaultCategory,
  onClose,
  onDocumentUploaded,
}) => {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState<KnowledgeBaseCategoryId>(defaultCategory);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [detectedFormat, setDetectedFormat] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successBanner, setSuccessBanner] = useState<{
    message: string;
    document: KnowledgeBaseDocument;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isOpen) {
      setCategory(defaultCategory);
    }
  }, [isOpen, defaultCategory]);

  if (!isOpen) return null;

  const resetForm = () => {
    setTitle('');
    setDescription('');
    setSelectedFile(null);
    setDetectedFormat(null);
    setUploadProgress(0);
    setErrorMessage(null);
    setSuccessBanner(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleClose = () => {
    if (isSubmitting) return;
    resetForm();
    onClose();
  };

  const applySelectedFile = (file: File | null) => {
    setErrorMessage(null);
    setSuccessBanner(null);
    setUploadProgress(0);

    if (!file) {
      setSelectedFile(null);
      setDetectedFormat(null);
      return;
    }

    const validation = validateDocumentFile(file);
    if (!validation.valid) {
      setSelectedFile(null);
      setDetectedFormat(null);
      setErrorMessage(validation.error || 'Unsupported file.');
      return;
    }

    setSelectedFile(file);
    setDetectedFormat(validation.fileType || null);

    if (!title.trim()) {
      const derivedTitle = file.name
        .replace(/\.(pdf|docx)$/i, '')
        .replace(/[_-]+/g, ' ')
        .trim();
      if (derivedTitle) {
        setTitle(derivedTitle.slice(0, 160));
      }
    }
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isSubmitting) setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (isSubmitting) return;

    const droppedFile = e.dataTransfer.files?.[0] ?? null;
    applySelectedFile(droppedFile);
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    applySelectedFile(file);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setSuccessBanner(null);

    if (!title.trim()) {
      setErrorMessage('Please enter a document title before uploading.');
      return;
    }

    if (!selectedFile) {
      setErrorMessage('Please attach a PDF or DOCX file.');
      return;
    }

    setIsSubmitting(true);
    setUploadProgress(5);

    try {
      const result = await uploadDocument(
        {
          title,
          description,
          category,
          file: selectedFile,
        },
        (percent) => setUploadProgress(percent)
      );

      if (result.document) {
        onDocumentUploaded(result.document, result.success);
      }

      if (!result.success) {
        setErrorMessage(
          result.message ||
            'Upload completed with processing errors. You can retry reprocessing from the document list.'
        );
        return;
      }

      if (result.document) {
        setSuccessBanner({
          message: result.message,
          document: result.document,
        });
      }
    } catch (err: any) {
      setErrorMessage(err?.message || 'Unexpected error while uploading document.');
      setUploadProgress(0);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="kb-upload-modal-title"
    >
      <div className="w-full max-w-xl rounded-2xl bg-white text-[#172B4D] border border-[#DCE5EC] shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="bg-gradient-to-r from-[#ECFDF5] via-[#F0FDFA] to-white px-6 py-5 border-b border-[#DCE5EC] flex items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#059669] to-[#0D9488] text-white flex items-center justify-center shrink-0 shadow-sm">
              <UploadCloud size={20} />
            </div>
            <div>
              <h2
                id="kb-upload-modal-title"
                className="text-base font-bold text-[#172B4D] tracking-tight"
              >
                Upload Knowledge Base Document
              </h2>
              <p className="text-xs text-[#526581] mt-0.5">
                Stores original file in Supabase Storage, extracts & chunks text, generates embeddings, and marks Active upon indexing.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleClose}
            disabled={isSubmitting}
            aria-label="Close upload dialog"
            className="w-9 h-9 rounded-xl flex items-center justify-center text-[#526581] hover:text-[#172B4D] hover:bg-emerald-100/60 transition-colors cursor-pointer disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#059669]"
          >
            <X size={18} />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="p-6 space-y-5 max-h-[80vh] overflow-y-auto">
          {/* Drag-and-Drop File Zone */}
          <div>
            <label className="block text-xs font-semibold text-[#172B4D] mb-2">
              Document File <span className="text-rose-600">*</span>
            </label>

            {!selectedFile ? (
              <div
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                onClick={() => !isSubmitting && fileInputRef.current?.click()}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if ((e.key === 'Enter' || e.key === ' ') && !isSubmitting) {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                className={`rounded-2xl border-2 border-dashed px-5 py-7 text-center transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#059669] ${
                  isDragging
                    ? 'border-[#059669] bg-[#ECFDF5] scale-[1.01]'
                    : 'border-[#CBD5E1] bg-[#F8FAFC] hover:border-[#0D9488] hover:bg-[#ECFDF5]/50'
                }`}
              >
                <div className="w-11 h-11 rounded-xl bg-white border border-emerald-200 text-[#059669] flex items-center justify-center mx-auto mb-3 shadow-xs">
                  <UploadCloud size={22} />
                </div>
                <p className="text-sm font-semibold text-[#172B4D]">
                  Drag and drop your document here, or{' '}
                  <span className="text-[#059669] underline underline-offset-2">
                    browse files
                  </span>
                </p>
                <p className="text-xs text-[#64748B] mt-1.5">
                  PDF · DOCX — Maximum file size 25 MB
                </p>
              </div>
            ) : (
              <div className="rounded-2xl border border-emerald-200 bg-[#ECFDF5]/60 px-4 py-3.5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl bg-white border border-emerald-200 text-[#059669] flex items-center justify-center shrink-0">
                    <FileText size={19} />
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-[#172B4D] truncate">
                      {selectedFile.name}
                    </p>
                    <p className="text-xs text-[#526581] tabular-nums">
                      {detectedFormat || 'Document'} · {formatFileSize(selectedFile.size)}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => applySelectedFile(null)}
                  disabled={isSubmitting}
                  aria-label="Remove selected file"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-rose-700 hover:bg-rose-50 transition-colors cursor-pointer disabled:opacity-40 whitespace-nowrap shrink-0"
                >
                  <Trash2 size={14} />
                  <span>Remove</span>
                </button>
              </div>
            )}

            <input
              ref={fileInputRef}
              type="file"
              accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
              onChange={handleFileInputChange}
              className="hidden"
            />
          </div>

          {/* Document Title */}
          <div>
            <label
              htmlFor="kb-doc-title"
              className="block text-xs font-semibold text-[#172B4D] mb-1.5"
            >
              Document Title <span className="text-rose-600">*</span>
            </label>
            <input
              id="kb-doc-title"
              type="text"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                setErrorMessage(null);
              }}
              disabled={isSubmitting}
              maxLength={160}
              placeholder="e.g. Inpatient Cashless Insurance Policy Guide"
              className="w-full px-3.5 py-2.5 rounded-xl bg-white border border-[#DCE5EC] text-sm text-[#172B4D] placeholder-[#94A3B8] focus:outline-none focus:border-[#059669] focus:ring-2 focus:ring-[#059669]/20 disabled:bg-slate-50 transition-all"
              required
            />
          </div>

          {/* Category Folder Selection */}
          <div>
            <label
              htmlFor="kb-doc-category"
              className="block text-xs font-semibold text-[#172B4D] mb-1.5"
            >
              Role Category Folder <span className="text-rose-600">*</span>
            </label>
            <select
              id="kb-doc-category"
              value={category}
              onChange={(e) => setCategory(e.target.value as KnowledgeBaseCategoryId)}
              disabled={isSubmitting}
              className="w-full px-3.5 py-2.5 rounded-xl bg-white border border-[#DCE5EC] text-sm text-[#172B4D] focus:outline-none focus:border-[#059669] focus:ring-2 focus:ring-[#059669]/20 disabled:bg-slate-50 transition-all cursor-pointer"
            >
              {KNOWLEDGE_BASE_FOLDERS.map((folder) => (
                <option key={folder.id} value={folder.id}>
                  {folder.name} ({folder.targetRoles.join(', ')})
                </option>
              ))}
            </select>
          </div>

          {/* Description */}
          <div>
            <label
              htmlFor="kb-doc-description"
              className="block text-xs font-semibold text-[#172B4D] mb-1.5"
            >
              Description
            </label>
            <textarea
              id="kb-doc-description"
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              disabled={isSubmitting}
              maxLength={600}
              placeholder="Describe the scope, clinical protocol, or operational policy covered by this document..."
              className="w-full px-3.5 py-2.5 rounded-xl bg-white border border-[#DCE5EC] text-sm text-[#172B4D] placeholder-[#94A3B8] focus:outline-none focus:border-[#059669] focus:ring-2 focus:ring-[#059669]/20 disabled:bg-slate-50 transition-all resize-none"
            />
          </div>

          {/* Real Upload & Processing Progress */}
          {(isSubmitting || uploadProgress > 0) && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-[#172B4D]">
                  {isSubmitting
                    ? uploadProgress < 85
                      ? 'Uploading file to Supabase Storage...'
                      : 'Extracting text, chunking, and generating embeddings...'
                    : successBanner
                    ? 'Processing complete — Document Active'
                    : 'Upload completed'}
                </span>
                <span className="font-mono tabular-nums text-[#059669] font-semibold">
                  {uploadProgress}%
                </span>
              </div>
              <div className="w-full h-2 rounded-full bg-slate-100 overflow-hidden">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-[#059669] to-[#0D9488] transition-all duration-200"
                  style={{ width: `${uploadProgress}%` }}
                />
              </div>
            </div>
          )}

          {/* Error State */}
          {errorMessage && (
            <div
              role="alert"
              className="rounded-xl bg-rose-50 border border-rose-200 px-4 py-3 flex items-start gap-2.5 text-xs text-rose-800"
            >
              <AlertCircle size={16} className="text-rose-600 shrink-0 mt-0.5" />
              <span className="leading-relaxed">{errorMessage}</span>
            </div>
          )}

          {/* Success State */}
          {successBanner && (
            <div
              role="status"
              className="rounded-xl px-4 py-3.5 border bg-emerald-50 border-emerald-200 text-emerald-900 flex items-start gap-2.5 text-xs"
            >
              <CheckCircle2 size={16} className="text-emerald-600 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-semibold">Document Indexed & Marked Active</p>
                <p className="leading-relaxed">{successBanner.message}</p>
              </div>
            </div>
          )}

          {/* Footer Actions */}
          <div className="pt-2 border-t border-[#DCE5EC] flex flex-wrap items-center justify-end gap-2.5">
            {successBanner ? (
              <>
                <button
                  type="button"
                  onClick={resetForm}
                  className="px-4 py-2.5 rounded-xl text-xs font-semibold text-[#172B4D] bg-white border border-[#DCE5EC] hover:bg-[#F5F8FA] transition-colors cursor-pointer whitespace-nowrap"
                >
                  Upload Another
                </button>
                <button
                  type="button"
                  onClick={handleClose}
                  className="px-5 py-2.5 rounded-xl text-xs font-semibold text-white bg-gradient-to-r from-[#059669] to-[#0D9488] hover:from-[#047857] hover:to-[#0F766E] transition-all shadow-sm cursor-pointer whitespace-nowrap"
                >
                  Done
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={handleClose}
                  disabled={isSubmitting}
                  className="px-4 py-2.5 rounded-xl text-xs font-semibold text-[#526581] hover:text-[#172B4D] hover:bg-slate-100 transition-colors cursor-pointer disabled:opacity-40 whitespace-nowrap"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting || !selectedFile || !title.trim()}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-semibold text-white bg-gradient-to-r from-[#059669] to-[#0D9488] hover:from-[#047857] hover:to-[#0F766E] transition-all shadow-sm cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                >
                  {isSubmitting ? (
                    <>
                      <Loader2 size={14} className="animate-spin" />
                      <span>Uploading & Indexing...</span>
                    </>
                  ) : (
                    <>
                      <UploadCloud size={15} />
                      <span>Upload Document</span>
                    </>
                  )}
                </button>
              </>
            )}
          </div>
        </form>
      </div>
    </div>
  );
};
