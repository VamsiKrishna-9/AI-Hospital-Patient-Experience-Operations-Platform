/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  FolderOpen,
  UploadCloud,
  Search,
  ArrowLeft,
  ChevronRight,
  Users,
  Stethoscope,
  ClipboardList,
  Globe,
  FileText,
  Eye,
  RefreshCw,
  Trash2,
  AlertCircle,
  CheckCircle2,
  Filter,
  ShieldCheck,
} from 'lucide-react';
import { AuthUser } from '../types/auth';
import {
  KNOWLEDGE_BASE_FOLDERS,
  KnowledgeBaseCategoryId,
  KnowledgeBaseDocument,
  DocumentProcessingStatus,
  SupportedDocumentFileType,
  formatDocumentDate,
  formatFileSize,
  getCategoryDocumentCounts,
  getDocumentsByCategory,
  getDocumentById,
  deleteDocument,
  retryDocumentProcessing,
  getFolderDefinition,
} from '../services/knowledgeBaseService';
import { KnowledgeBaseUploadModal } from './KnowledgeBaseUploadModal';
import {
  KnowledgeBaseDocumentModal,
  renderStatusIndicator,
} from './KnowledgeBaseDocumentModal';

interface KnowledgeBaseManagerProps {
  user?: AuthUser | null;
}

const FOLDER_ICONS: Record<KnowledgeBaseCategoryId, React.ReactNode> = {
  patients: <Users size={20} />,
  doctors: <Stethoscope size={20} />,
  staff: <ClipboardList size={20} />,
  common: <Globe size={20} />,
  admin: <ShieldCheck size={20} />,
};

const PROCESSING_STATUS_OPTIONS: Array<'All' | DocumentProcessingStatus> = [
  'All',
  'Active',
  'Processing',
  'Pending',
  'Failed',
];

const FILE_TYPE_OPTIONS: Array<'All' | SupportedDocumentFileType> = [
  'All',
  'PDF',
  'DOCX',
];

export const KnowledgeBaseManager: React.FC<KnowledgeBaseManagerProps> = ({
  user,
}) => {
  const isAdmin = (user?.role || '').toLowerCase() === 'admin';

  const [selectedFolderId, setSelectedFolderId] =
    useState<KnowledgeBaseCategoryId | null>(null);
  const [folderCounts, setFolderCounts] = useState<
    Record<KnowledgeBaseCategoryId, number>
  >({
    patients: 0,
    doctors: 0,
    staff: 0,
    common: 0,
    admin: 0,
  });

  const [documents, setDocuments] = useState<KnowledgeBaseDocument[]>([]);
  const [isLoadingDocs, setIsLoadingDocs] = useState(false);
  const [schemaNotice, setSchemaNotice] = useState<string | null>(null);

  // Search & filter state inside folder view
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<
    'All' | DocumentProcessingStatus
  >('All');
  const [fileTypeFilter, setFileTypeFilter] = useState<
    'All' | SupportedDocumentFileType
  >('All');

  // Modals & action state
  const [isUploadModalOpen, setIsUploadModalOpen] = useState(false);
  const [uploadDefaultCategory, setUploadDefaultCategory] =
    useState<KnowledgeBaseCategoryId>('patients');

  const [inspectedDoc, setInspectedDoc] = useState<KnowledgeBaseDocument | null>(
    null
  );
  const [inspectedDocView, setInspectedDocView] = useState<'details' | 'preview'>(
    'details'
  );
  const [reprocessingDocId, setReprocessingDocId] = useState<string | null>(null);
  const [docPendingDelete, setDocPendingDelete] =
    useState<KnowledgeBaseDocument | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const [feedbackBanner, setFeedbackBanner] = useState<{
    tone: 'info' | 'error' | 'success';
    text: string;
  } | null>(null);

  const refreshCounts = useCallback(async () => {
    const res = await getCategoryDocumentCounts();
    setFolderCounts(res.counts);
    if (!res.schemaReady && res.message) {
      setSchemaNotice(res.message);
    } else {
      setSchemaNotice(null);
    }
  }, []);

  const loadFolderDocuments = useCallback(
    async (category: KnowledgeBaseCategoryId) => {
      setIsLoadingDocs(true);
      try {
        const res = await getDocumentsByCategory(category);
        setDocuments(res.documents);
        setFolderCounts(res.counts);
        if (!res.schemaReady && res.message) {
          setSchemaNotice(res.message);
        } else if (!res.success && res.message) {
          setFeedbackBanner({ tone: 'error', text: res.message });
        } else {
          setSchemaNotice(null);
        }
      } finally {
        setIsLoadingDocs(false);
      }
    },
    []
  );

  useEffect(() => {
    if (isAdmin) {
      refreshCounts();
    }
  }, [isAdmin, refreshCounts]);

  useEffect(() => {
    if (selectedFolderId && isAdmin) {
      loadFolderDocuments(selectedFolderId);
      setSearchQuery('');
      setStatusFilter('All');
      setFileTypeFilter('All');
    }
  }, [selectedFolderId, isAdmin, loadFolderDocuments]);

  const totalDocuments = useMemo(
    () => Object.values(folderCounts).reduce((sum, count) => sum + count, 0),
    [folderCounts]
  );

  const filteredDocuments = useMemo(() => {
    const term = searchQuery.trim().toLowerCase();
    return documents.filter((doc) => {
      const matchesSearch =
        !term ||
        doc.fileName.toLowerCase().includes(term) ||
        doc.title.toLowerCase().includes(term) ||
        doc.description.toLowerCase().includes(term);
      const matchesStatus =
        statusFilter === 'All' || doc.processingStatus === statusFilter;
      const matchesType =
        fileTypeFilter === 'All' || doc.fileType === fileTypeFilter;
      return matchesSearch && matchesStatus && matchesType;
    });
  }, [documents, searchQuery, statusFilter, fileTypeFilter]);

  if (!isAdmin) {
    return (
      <section className="rounded-2xl bg-white border border-[#DCE5EC] p-8 text-center text-[#172B4D] shadow-sm">
        <div className="w-12 h-12 rounded-2xl bg-rose-50 border border-rose-200 text-rose-600 flex items-center justify-center mx-auto mb-3">
          <ShieldCheck size={22} />
        </div>
        <h2 className="text-base font-bold text-[#172B4D]">
          Administrator Authorization Required
        </h2>
        <p className="text-xs text-[#526581] mt-1 max-w-md mx-auto">
          Role-Based RAG Knowledge Base management is restricted exclusively to verified MediAI hospital administrators.
        </p>
      </section>
    );
  }

  const openUploadForCategory = (category: KnowledgeBaseCategoryId) => {
    setUploadDefaultCategory(category);
    setIsUploadModalOpen(true);
  };

  const handleDocumentUploaded = async (
    doc: KnowledgeBaseDocument,
    succeeded: boolean
  ) => {
    await refreshCounts();
    if (selectedFolderId === doc.category) {
      await loadFolderDocuments(doc.category);
    }
    setFeedbackBanner({
      tone: succeeded ? 'success' : 'error',
      text: succeeded
        ? `"${doc.title}" uploaded to ${getFolderDefinition(doc.category).name} and marked Active (${doc.chunkCount} vector chunks).`
        : `"${doc.title}" was saved to Supabase Storage with status Failed. Inspect details or click Reprocess once embedding service is ready.`,
    });
  };

  const handleInspectDocument = async (
    docId: string,
    view: 'details' | 'preview'
  ) => {
    const freshDoc = await getDocumentById(docId);
    if (!freshDoc) {
      setFeedbackBanner({
        tone: 'error',
        text: 'Selected document could not be found.',
      });
      return;
    }
    setInspectedDocView(view);
    setInspectedDoc(freshDoc);
  };

  const handleReprocess = async (doc: KnowledgeBaseDocument) => {
    setReprocessingDocId(doc.id);
    setFeedbackBanner(null);

    setDocuments((prev) =>
      prev.map((item) =>
        item.id === doc.id ? { ...item, processingStatus: 'Processing' } : item
      )
    );
    if (inspectedDoc?.id === doc.id) {
      setInspectedDoc((prev) =>
        prev ? { ...prev, processingStatus: 'Processing' } : prev
      );
    }

    try {
      const result = await retryDocumentProcessing(doc.id);
      if (selectedFolderId) {
        await loadFolderDocuments(selectedFolderId);
      }
      if (result.document && inspectedDoc?.id === doc.id) {
        setInspectedDoc(result.document);
      }
      setFeedbackBanner({
        tone: result.success ? 'success' : 'error',
        text: result.message,
      });
    } finally {
      setReprocessingDocId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!docPendingDelete) return;
    setIsDeleting(true);
    try {
      const result = await deleteDocument(docPendingDelete.id);
      if (inspectedDoc?.id === docPendingDelete.id) {
        setInspectedDoc(null);
      }
      await refreshCounts();
      if (selectedFolderId) {
        await loadFolderDocuments(selectedFolderId);
      }
      setFeedbackBanner({
        tone: result.success ? 'info' : 'error',
        text: result.message,
      });
    } finally {
      setIsDeleting(false);
      setDocPendingDelete(null);
    }
  };

  const activeFolder = selectedFolderId
    ? getFolderDefinition(selectedFolderId)
    : null;

  return (
    <div className="rounded-2xl bg-[#F5F8FA] text-[#172B4D] border border-emerald-200/60 shadow-lg overflow-hidden">
      {/* Top Workspace Header */}
      <div className="bg-gradient-to-br from-[#ECFDF5] via-[#F0FDFA] to-white border-b border-[#DCE5EC] px-6 py-6 sm:px-8">
        {!activeFolder ? (
          <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-5">
            <div className="space-y-1.5 max-w-2xl">
              <div className="flex items-center gap-2 text-xs font-medium text-[#047857]">
                <FolderOpen size={15} />
                <span>Admin Governance · Role-Based RAG Knowledge Base</span>
              </div>
              <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-[#172B4D] text-balance">
                Knowledge Base (RAG)
              </h1>
              <p className="text-sm text-[#526581] leading-relaxed">
                Manage PDF and DOCX documents across role-scoped folders (Patients, Doctors, Staff, Common, and Admin). The MediAI Assistant automatically filters vector retrieval by each user's verified server-side role.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-4 shrink-0">
              <div className="text-left lg:text-right">
                <div className="text-xs text-[#64748B]">Total Documents</div>
                <div className="text-xl font-bold font-mono tabular-nums text-[#172B4D]">
                  {totalDocuments}
                </div>
              </div>
              <button
                type="button"
                onClick={() => openUploadForCategory('common')}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-semibold text-white bg-gradient-to-r from-[#059669] to-[#0D9488] hover:from-[#047857] hover:to-[#0F766E] transition-all shadow-sm cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#059669] focus-visible:ring-offset-2"
              >
                <UploadCloud size={16} />
                <span>Upload Document</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {/* Breadcrumb & Quick Folder Switcher */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <nav
                aria-label="Knowledge Base breadcrumb"
                className="flex items-center gap-2 text-xs text-[#526581]"
              >
                <button
                  type="button"
                  onClick={() => {
                    setSelectedFolderId(null);
                    setFeedbackBanner(null);
                  }}
                  className="inline-flex items-center gap-1.5 font-semibold text-[#047857] hover:text-[#065F46] transition-colors cursor-pointer whitespace-nowrap"
                >
                  <ArrowLeft size={14} />
                  <span>Knowledge Base (RAG)</span>
                </button>
                <ChevronRight size={14} className="text-[#94A3B8]" />
                <span className="font-semibold text-[#172B4D]">
                  {activeFolder.name}
                </span>
              </nav>

              <div className="flex flex-wrap items-center gap-1 bg-white/80 p-1 rounded-xl border border-[#DCE5EC]">
                {KNOWLEDGE_BASE_FOLDERS.map((folder) => (
                  <button
                    key={folder.id}
                    type="button"
                    onClick={() => setSelectedFolderId(folder.id)}
                    className={`px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      folder.id === activeFolder.id
                        ? 'bg-[#ECFDF5] text-[#047857] font-semibold'
                        : 'text-[#526581] hover:text-[#172B4D] hover:bg-slate-50'
                    }`}
                  >
                    {folder.shortLabel} ({folderCounts[folder.id] ?? 0})
                  </button>
                ))}
              </div>
            </div>

            {/* Active Folder Header */}
            <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 pt-1">
              <div className="flex items-start gap-3.5 max-w-2xl">
                <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-[#059669] to-[#0D9488] text-white flex items-center justify-center shrink-0 shadow-sm">
                  {FOLDER_ICONS[activeFolder.id]}
                </div>
                <div>
                  <h1 className="text-xl font-bold tracking-tight text-[#172B4D]">
                    {activeFolder.name}
                  </h1>
                  <p className="text-sm text-[#526581] mt-1 leading-relaxed">
                    {activeFolder.description}
                  </p>
                  <p className="text-xs text-[#64748B] mt-2">
                    {activeFolder.topics.join(' · ')}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-4 shrink-0">
                <div className="text-left lg:text-right">
                  <div className="text-xs text-[#64748B]">Folder Documents</div>
                  <div className="text-xl font-bold font-mono tabular-nums text-[#172B4D]">
                    {documents.length}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => openUploadForCategory(activeFolder.id)}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-semibold text-white bg-gradient-to-r from-[#059669] to-[#0D9488] hover:from-[#047857] hover:to-[#0F766E] transition-all shadow-sm cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#059669] focus-visible:ring-offset-2"
                >
                  <UploadCloud size={16} />
                  <span>Upload Document</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Main Content Area */}
      <div className="p-6 sm:p-8 space-y-6">
        {/* Schema Migration Required Notice (only shown if SQL migration has not yet been applied in Supabase) */}
        {schemaNotice && (
          <div className="rounded-xl bg-amber-50 border border-amber-200 px-4 py-3.5 flex items-start justify-between gap-3 text-xs text-amber-900">
            <div className="flex items-start gap-2.5">
              <AlertCircle size={16} className="text-amber-600 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-semibold">Supabase RAG Migration Required</p>
                <p className="leading-relaxed">{schemaNotice}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={refreshCounts}
              className="px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-900 font-semibold hover:bg-amber-100 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              Recheck
            </button>
          </div>
        )}

        {/* Action Feedback Banner */}
        {feedbackBanner && (
          <div
            role="status"
            className={`rounded-xl px-4 py-3 border flex items-center justify-between gap-3 text-xs ${
              feedbackBanner.tone === 'error'
                ? 'bg-rose-50 border-rose-200 text-rose-800'
                : feedbackBanner.tone === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : 'bg-[#ECFDF5] border-emerald-200 text-[#065F46]'
            }`}
          >
            <div className="flex items-center gap-2">
              {feedbackBanner.tone === 'error' ? (
                <AlertCircle size={15} className="text-rose-600 shrink-0" />
              ) : (
                <CheckCircle2 size={15} className="text-[#059669] shrink-0" />
              )}
              <span>{feedbackBanner.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setFeedbackBanner(null)}
              className="text-xs font-semibold opacity-75 hover:opacity-100 cursor-pointer whitespace-nowrap"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* VIEW 1: Four Role-Based Document Category Folders */}
        {!activeFolder ? (
          <div className="space-y-6">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              {KNOWLEDGE_BASE_FOLDERS.map((folder) => {
                const count = folderCounts[folder.id] ?? 0;
                return (
                  <article
                    key={folder.id}
                    onClick={() => setSelectedFolderId(folder.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedFolderId(folder.id);
                      }
                    }}
                    role="button"
                    tabIndex={0}
                    className="group rounded-2xl bg-white border border-[#DCE5EC] hover:border-[#059669]/50 hover:shadow-md transition-all duration-200 p-6 flex flex-col justify-between cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#059669]"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-3 mb-4">
                        <div className="w-11 h-11 rounded-xl bg-gradient-to-br from-[#ECFDF5] to-[#CCFBF1] border border-emerald-200/70 text-[#059669] flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                          {FOLDER_ICONS[folder.id]}
                        </div>
                        <span className="text-xs font-mono tabular-nums text-[#526581]">
                          {count} {count === 1 ? 'document' : 'documents'}
                        </span>
                      </div>

                      <h2 className="text-base font-bold text-[#172B4D] group-hover:text-[#047857] transition-colors">
                        {folder.name}
                      </h2>
                      <p className="text-xs text-[#526581] mt-1.5 leading-relaxed">
                        {folder.description}
                      </p>

                      <div className="mt-4 pt-3.5 border-t border-[#EDF2F7] text-xs text-[#64748B] leading-relaxed">
                        {folder.topics.join(' · ')}
                      </div>
                    </div>

                    <div className="mt-5 pt-3 flex items-center justify-between text-xs font-semibold text-[#059669]">
                      <span>Open Folder</span>
                      <ChevronRight
                        size={15}
                        className="transition-transform group-hover:translate-x-0.5"
                      />
                    </div>
                  </article>
                );
              })}
            </div>

            {/* Clean Role-Based Retrieval Policy Reference */}
            <div className="rounded-2xl bg-white border border-[#DCE5EC] px-6 py-4">
              <div className="text-xs font-semibold text-[#172B4D] mb-2">
                Server-Enforced Role Retrieval Matrix
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs text-[#526581]">
                <div>
                  <span className="font-semibold text-[#172B4D]">Patient:</span> Patients + Common
                </div>
                <div>
                  <span className="font-semibold text-[#172B4D]">Doctor:</span> Doctors + Common
                </div>
                <div>
                  <span className="font-semibold text-[#172B4D]">Staff:</span> Staff + Common
                </div>
                <div>
                  <span className="font-semibold text-[#172B4D]">Admin:</span> All Categories (incl. Admin)
                </div>
              </div>
            </div>
          </div>
        ) : (
          /* VIEW 2: Dedicated Folder Document Management Table */
          <div className="space-y-5">
            {/* Search & Filter Toolbar */}
            <div className="rounded-2xl bg-white border border-[#DCE5EC] p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div className="relative flex-1 max-w-md">
                <Search
                  size={15}
                  className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#94A3B8] pointer-events-none"
                />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={`Search by filename or title in ${activeFolder.name}...`}
                  aria-label={`Search documents in ${activeFolder.name}`}
                  className="w-full pl-9 pr-3.5 py-2 rounded-xl bg-[#F8FAFC] border border-[#DCE5EC] text-xs text-[#172B4D] placeholder-[#94A3B8] focus:outline-none focus:bg-white focus:border-[#059669] focus:ring-2 focus:ring-[#059669]/20 transition-all"
                />
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-[#F1F5F9]">
                  {PROCESSING_STATUS_OPTIONS.map((status) => (
                    <button
                      key={status}
                      type="button"
                      onClick={() => setStatusFilter(status)}
                      className={`px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                        statusFilter === status
                          ? 'bg-white text-[#172B4D] font-semibold shadow-xs'
                          : 'text-[#526581] hover:text-[#172B4D]'
                      }`}
                    >
                      {status}
                    </button>
                  ))}
                </div>

                <div className="inline-flex items-center gap-1.5">
                  <Filter size={13} className="text-[#64748B]" />
                  <select
                    value={fileTypeFilter}
                    onChange={(e) =>
                      setFileTypeFilter(
                        e.target.value as 'All' | SupportedDocumentFileType
                      )
                    }
                    aria-label="Filter by file type"
                    className="px-3 py-1.5 rounded-xl bg-[#F8FAFC] border border-[#DCE5EC] text-xs font-medium text-[#172B4D] focus:outline-none focus:border-[#059669] cursor-pointer"
                  >
                    {FILE_TYPE_OPTIONS.map((type) => (
                      <option key={type} value={type}>
                        {type === 'All' ? 'All Formats' : type}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>

            {/* Document Table Container */}
            <div className="rounded-2xl bg-white border border-[#DCE5EC] overflow-hidden">
              {isLoadingDocs ? (
                <div className="p-8 space-y-3">
                  {[1, 2, 3].map((row) => (
                    <div
                      key={row}
                      className="h-11 rounded-xl bg-slate-100 animate-pulse"
                    />
                  ))}
                </div>
              ) : filteredDocuments.length === 0 ? (
                <div className="px-6 py-14 text-center">
                  <div className="w-12 h-12 rounded-2xl bg-[#ECFDF5] border border-emerald-200 text-[#059669] flex items-center justify-center mx-auto mb-3.5">
                    <FolderOpen size={22} />
                  </div>
                  <h3 className="text-sm font-bold text-[#172B4D]">
                    {documents.length === 0
                      ? `No documents in ${activeFolder.name} yet`
                      : 'No documents match your current filters'}
                  </h3>
                  <p className="text-xs text-[#526581] mt-1 max-w-md mx-auto leading-relaxed">
                    {documents.length === 0
                      ? `Upload PDF or DOCX documents covering ${activeFolder.topics.join(', ').toLowerCase()} to index them into Supabase pgvector.`
                      : 'Try clearing your search query or switching the status and format filters.'}
                  </p>
                  <div className="mt-5 flex items-center justify-center gap-2.5">
                    {documents.length === 0 ? (
                      <button
                        type="button"
                        onClick={() => openUploadForCategory(activeFolder.id)}
                        className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs font-semibold text-white bg-gradient-to-r from-[#059669] to-[#0D9488] hover:from-[#047857] hover:to-[#0F766E] transition-all shadow-sm cursor-pointer whitespace-nowrap"
                      >
                        <UploadCloud size={15} />
                        <span>Upload First Document</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setSearchQuery('');
                          setStatusFilter('All');
                          setFileTypeFilter('All');
                        }}
                        className="px-4 py-2 rounded-xl text-xs font-semibold text-[#047857] bg-[#ECFDF5] hover:bg-emerald-100 border border-emerald-200 transition-colors cursor-pointer"
                      >
                        Reset Filters
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="bg-[#F8FAFC] border-b border-[#DCE5EC] text-[11px] font-semibold text-[#526581]">
                        <th className="py-3.5 px-5">Document</th>
                        <th className="py-3.5 px-4 whitespace-nowrap">File Type</th>
                        <th className="py-3.5 px-4 whitespace-nowrap">Chunks</th>
                        <th className="py-3.5 px-4 whitespace-nowrap">Upload Date</th>
                        <th className="py-3.5 px-4 whitespace-nowrap">Status</th>
                        <th className="py-3.5 px-5 text-right whitespace-nowrap">
                          Actions
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#EDF2F7] text-xs">
                      {filteredDocuments.map((doc) => {
                        const isReprocessingThis = reprocessingDocId === doc.id;
                        return (
                          <tr
                            key={doc.id}
                            className="hover:bg-[#F8FCFB] transition-colors"
                          >
                            <td className="py-3.5 px-5 max-w-md">
                              <div className="flex items-start gap-3">
                                <div className="w-9 h-9 rounded-xl bg-[#ECFDF5] border border-emerald-200/70 text-[#059669] flex items-center justify-center shrink-0 mt-0.5">
                                  <FileText size={16} />
                                </div>
                                <div className="min-w-0">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleInspectDocument(doc.id, 'details')
                                    }
                                    className="font-semibold text-[#172B4D] hover:text-[#047857] transition-colors text-left truncate block max-w-xs sm:max-w-sm cursor-pointer"
                                  >
                                    {doc.title}
                                  </button>
                                  <p className="text-[11px] text-[#64748B] truncate mt-0.5 tabular-nums">
                                    {doc.fileName} · {formatFileSize(doc.fileSizeBytes)}
                                  </p>
                                </div>
                              </div>
                            </td>

                            <td className="py-3.5 px-4 font-mono text-xs font-semibold text-[#172B4D] whitespace-nowrap">
                              {doc.fileType}
                            </td>

                            <td className="py-3.5 px-4 font-mono text-xs text-[#526581] tabular-nums whitespace-nowrap">
                              {doc.chunkCount}
                            </td>

                            <td className="py-3.5 px-4 text-[#526581] tabular-nums whitespace-nowrap">
                              {formatDocumentDate(doc.uploadedAt)}
                            </td>

                            <td className="py-3.5 px-4 whitespace-nowrap">
                              {renderStatusIndicator(doc.processingStatus)}
                            </td>

                            <td className="py-3.5 px-5 text-right whitespace-nowrap">
                              <div className="inline-flex items-center justify-end gap-1">
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleInspectDocument(doc.id, 'details')
                                  }
                                  title="View document details"
                                  className="px-2.5 py-1.5 rounded-lg text-xs font-medium text-[#526581] hover:text-[#172B4D] hover:bg-slate-100 transition-colors cursor-pointer"
                                >
                                  Details
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleInspectDocument(doc.id, 'preview')
                                  }
                                  title="Preview document"
                                  aria-label={`Preview ${doc.title}`}
                                  className="p-2 rounded-lg text-[#526581] hover:text-[#047857] hover:bg-[#ECFDF5] transition-colors cursor-pointer"
                                >
                                  <Eye size={15} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleReprocess(doc)}
                                  disabled={isReprocessingThis}
                                  title="Reprocess document"
                                  aria-label={`Reprocess ${doc.title}`}
                                  className="p-2 rounded-lg text-[#526581] hover:text-[#0D9488] hover:bg-[#ECFDF5] transition-colors cursor-pointer disabled:opacity-40"
                                >
                                  <RefreshCw
                                    size={15}
                                    className={
                                      isReprocessingThis ? 'animate-spin' : ''
                                    }
                                  />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setDocPendingDelete(doc)}
                                  title="Delete document and chunks"
                                  aria-label={`Delete ${doc.title}`}
                                  className="p-2 rounded-lg text-[#526581] hover:text-rose-600 hover:bg-rose-50 transition-colors cursor-pointer"
                                >
                                  <Trash2 size={15} />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Drag-and-Drop Upload Modal */}
      <KnowledgeBaseUploadModal
        isOpen={isUploadModalOpen}
        defaultCategory={uploadDefaultCategory}
        onClose={() => setIsUploadModalOpen(false)}
        onDocumentUploaded={handleDocumentUploaded}
      />

      {/* Document Details & Preview Modal */}
      <KnowledgeBaseDocumentModal
        document={inspectedDoc}
        initialView={inspectedDocView}
        isReprocessing={inspectedDoc ? reprocessingDocId === inspectedDoc.id : false}
        onClose={() => setInspectedDoc(null)}
        onReprocess={handleReprocess}
        onRequestDelete={(doc) => setDocPendingDelete(doc)}
      />

      {/* Delete Confirmation Dialog */}
      {docPendingDelete && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="kb-delete-confirm-title"
        >
          <div className="w-full max-w-md rounded-2xl bg-white text-[#172B4D] border border-[#DCE5EC] shadow-2xl p-6 space-y-4 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-rose-50 border border-rose-200 text-rose-600 flex items-center justify-center shrink-0">
                <Trash2 size={18} />
              </div>
              <div>
                <h3
                  id="kb-delete-confirm-title"
                  className="text-base font-bold text-[#172B4D]"
                >
                  Delete Document & Vector Chunks?
                </h3>
                <p className="text-xs text-[#526581] mt-1 leading-relaxed">
                  Are you sure you want to permanently remove{' '}
                  <span className="font-semibold text-[#172B4D]">
                    {docPendingDelete.title}
                  </span>{' '}
                  ({docPendingDelete.chunkCount} vector chunks) from{' '}
                  <span className="font-semibold text-[#172B4D]">
                    {getFolderDefinition(docPendingDelete.category).name}
                  </span>{' '}
                  and Supabase Storage?
                </p>
              </div>
            </div>

            <div className="pt-2 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setDocPendingDelete(null)}
                disabled={isDeleting}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-[#526581] hover:text-[#172B4D] hover:bg-slate-100 transition-colors cursor-pointer disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                disabled={isDeleting}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 transition-colors cursor-pointer disabled:opacity-50"
              >
                {isDeleting ? 'Deleting...' : 'Delete Document'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
