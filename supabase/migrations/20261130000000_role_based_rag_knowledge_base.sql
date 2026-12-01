-- ============================================================================
-- Migration: Role-Based RAG Knowledge Base, Vector Chunks & Strict RLS
-- File: /supabase/migrations/20261130000000_role_based_rag_knowledge_base.sql
--
-- Supports four role-based document categories:
--   - patients : Patient guides, health info, insurance, FAQs
--   - doctors  : Clinical guidelines, medical protocols, doctor docs
--   - staff    : Staff guidelines, operational procedures, responsibilities
--   - common   : Shared hospital policies accessible to all authenticated roles
--
-- Exact Retrieval Access Matrix:
--   - patient -> ['patients', 'common']
--   - doctor  -> ['doctors', 'common']
--   - staff   -> ['staff', 'common']
--   - admin   -> ['patients', 'doctors', 'staff', 'common']
-- ============================================================================

BEGIN;

-- 1. Enable pgvector extension (idempotent)
CREATE EXTENSION IF NOT EXISTS vector;

-- 2. Role Verification & Category Resolution Helper Functions (Server/DB-enforced)
CREATE OR REPLACE FUNCTION public.is_mediai_admin(user_uid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.app_users
    WHERE id = user_uid
      AND lower(trim(role)) = 'admin'
      AND COALESCE(is_active, true) = true
  );
$$;

CREATE OR REPLACE FUNCTION public.get_authorized_rag_categories(user_uid uuid)
RETURNS text[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role text;
BEGIN
  IF user_uid IS NULL THEN
    RETURN ARRAY[]::text[];
  END IF;

  SELECT lower(trim(role))
  INTO v_role
  FROM public.app_users
  WHERE id = user_uid
    AND COALESCE(is_active, true) = true
  LIMIT 1;

  IF v_role = 'admin' THEN
    RETURN ARRAY['patients', 'doctors', 'staff', 'common'];
  ELSIF v_role = 'doctor' THEN
    RETURN ARRAY['doctors', 'common'];
  ELSIF v_role IN ('staff', 'nurse') THEN
    RETURN ARRAY['staff', 'common'];
  ELSIF v_role = 'patient' THEN
    RETURN ARRAY['patients', 'common'];
  END IF;

  RETURN ARRAY[]::text[];
END;
$$;

-- 3. Knowledge Base Document Registry Table
CREATE TABLE IF NOT EXISTS public.rag_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  category text NOT NULL CHECK (category IN ('patients', 'doctors', 'staff', 'common')),
  file_name text NOT NULL,
  file_type text NOT NULL CHECK (file_type IN ('PDF', 'DOCX')),
  mime_type text NOT NULL,
  file_size_bytes bigint NOT NULL CHECK (file_size_bytes > 0),
  storage_bucket text NOT NULL DEFAULT 'rag-documents',
  storage_path text NOT NULL UNIQUE,
  processing_status text NOT NULL DEFAULT 'Pending' CHECK (
    processing_status IN ('Pending', 'Processing', 'Active', 'Failed')
  ),
  chunk_count integer NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
  embedding_model text,
  error_message text,
  uploaded_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  uploaded_by_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_rag_documents_category_status
  ON public.rag_documents (category, processing_status);
CREATE INDEX IF NOT EXISTS idx_rag_documents_file_name
  ON public.rag_documents (lower(file_name));
CREATE INDEX IF NOT EXISTS idx_rag_documents_created_at
  ON public.rag_documents (created_at DESC);

-- 4. Role-Tagged Vector Chunks Table (CASCADE deletes when parent document is deleted)
CREATE TABLE IF NOT EXISTS public.rag_document_chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL REFERENCES public.rag_documents(id) ON DELETE CASCADE,
  category text NOT NULL CHECK (category IN ('patients', 'doctors', 'staff', 'common')),
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  content text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  embedding vector,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_rag_document_chunks_category
  ON public.rag_document_chunks (category);
CREATE INDEX IF NOT EXISTS idx_rag_document_chunks_document_id
  ON public.rag_document_chunks (document_id);
CREATE INDEX IF NOT EXISTS idx_rag_document_chunks_metadata
  ON public.rag_document_chunks USING gin (metadata);
CREATE INDEX IF NOT EXISTS idx_rag_document_chunks_fts
  ON public.rag_document_chunks USING gin (to_tsvector('english', content));

-- 5. Role-Filtered Vector Similarity Search RPC
-- Strictly enforces category filtering + Active document status BEFORE returning rows
CREATE OR REPLACE FUNCTION public.match_rag_documents(
  query_embedding vector,
  allowed_categories text[],
  match_count integer DEFAULT 6,
  match_threshold double precision DEFAULT 0.2
)
RETURNS TABLE (
  chunk_id uuid,
  document_id uuid,
  category text,
  title text,
  file_name text,
  chunk_index integer,
  content text,
  metadata jsonb,
  similarity double precision
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    c.id AS chunk_id,
    c.document_id,
    c.category,
    d.title,
    d.file_name,
    c.chunk_index,
    c.content,
    c.metadata,
    (1 - (c.embedding <=> query_embedding))::double precision AS similarity
  FROM public.rag_document_chunks c
  INNER JOIN public.rag_documents d
    ON d.id = c.document_id
  WHERE c.category = ANY(allowed_categories)
    AND d.category = ANY(allowed_categories)
    AND d.processing_status = 'Active'
    AND c.embedding IS NOT NULL
    AND vector_dims(c.embedding) = vector_dims(query_embedding)
    AND (1 - (c.embedding <=> query_embedding)) >= match_threshold
  ORDER BY c.embedding <=> query_embedding ASC
  LIMIT GREATEST(1, LEAST(COALESCE(match_count, 6), 20));
$$;

-- 6. Role-Filtered Full-Text Retrieval RPC (Hybrid / Fallback strictly filtered by role)
CREATE OR REPLACE FUNCTION public.search_rag_documents_by_role(
  query_text text,
  allowed_categories text[],
  match_count integer DEFAULT 6
)
RETURNS TABLE (
  chunk_id uuid,
  document_id uuid,
  category text,
  title text,
  file_name text,
  chunk_index integer,
  content text,
  metadata jsonb,
  rank double precision
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    c.id AS chunk_id,
    c.document_id,
    c.category,
    d.title,
    d.file_name,
    c.chunk_index,
    c.content,
    c.metadata,
    ts_rank_cd(to_tsvector('english', c.content), websearch_to_tsquery('english', query_text))::double precision AS rank
  FROM public.rag_document_chunks c
  INNER JOIN public.rag_documents d
    ON d.id = c.document_id
  WHERE c.category = ANY(allowed_categories)
    AND d.category = ANY(allowed_categories)
    AND d.processing_status = 'Active'
    AND to_tsvector('english', c.content) @@ websearch_to_tsquery('english', query_text)
  ORDER BY rank DESC
  LIMIT GREATEST(1, LEAST(COALESCE(match_count, 6), 20));
$$;

-- 7. Row-Level Security (RLS) on public.rag_documents & public.rag_document_chunks
ALTER TABLE public.rag_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rag_document_chunks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rag_documents_select_by_role ON public.rag_documents;
CREATE POLICY rag_documents_select_by_role
  ON public.rag_documents
  FOR SELECT
  TO authenticated
  USING (
    public.is_mediai_admin(auth.uid())
    OR (
      processing_status = 'Active'
      AND category = ANY(public.get_authorized_rag_categories(auth.uid()))
    )
  );

DROP POLICY IF EXISTS rag_documents_admin_insert ON public.rag_documents;
CREATE POLICY rag_documents_admin_insert
  ON public.rag_documents
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_mediai_admin(auth.uid()));

DROP POLICY IF EXISTS rag_documents_admin_update ON public.rag_documents;
CREATE POLICY rag_documents_admin_update
  ON public.rag_documents
  FOR UPDATE
  TO authenticated
  USING (public.is_mediai_admin(auth.uid()))
  WITH CHECK (public.is_mediai_admin(auth.uid()));

DROP POLICY IF EXISTS rag_documents_admin_delete ON public.rag_documents;
CREATE POLICY rag_documents_admin_delete
  ON public.rag_documents
  FOR DELETE
  TO authenticated
  USING (public.is_mediai_admin(auth.uid()));

DROP POLICY IF EXISTS rag_chunks_select_by_role ON public.rag_document_chunks;
CREATE POLICY rag_chunks_select_by_role
  ON public.rag_document_chunks
  FOR SELECT
  TO authenticated
  USING (
    public.is_mediai_admin(auth.uid())
    OR (
      category = ANY(public.get_authorized_rag_categories(auth.uid()))
      AND EXISTS (
        SELECT 1
        FROM public.rag_documents d
        WHERE d.id = rag_document_chunks.document_id
          AND d.processing_status = 'Active'
      )
    )
  );

DROP POLICY IF EXISTS rag_chunks_admin_insert ON public.rag_document_chunks;
CREATE POLICY rag_chunks_admin_insert
  ON public.rag_document_chunks
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_mediai_admin(auth.uid()));

DROP POLICY IF EXISTS rag_chunks_admin_update ON public.rag_document_chunks;
CREATE POLICY rag_chunks_admin_update
  ON public.rag_document_chunks
  FOR UPDATE
  TO authenticated
  USING (public.is_mediai_admin(auth.uid()))
  WITH CHECK (public.is_mediai_admin(auth.uid()));

DROP POLICY IF EXISTS rag_chunks_admin_delete ON public.rag_document_chunks;
CREATE POLICY rag_chunks_admin_delete
  ON public.rag_document_chunks
  FOR DELETE
  TO authenticated
  USING (public.is_mediai_admin(auth.uid()));

-- 8. Private Supabase Storage Bucket & Role-Scoped Storage RLS Policies
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'rag-documents',
  'rag-documents',
  false,
  26214400,
  ARRAY[
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ]
)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS rag_storage_select_by_role ON storage.objects;
CREATE POLICY rag_storage_select_by_role
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'rag-documents'
    AND (
      public.is_mediai_admin(auth.uid())
      OR (storage.foldername(name))[1] = ANY(public.get_authorized_rag_categories(auth.uid()))
    )
  );

DROP POLICY IF EXISTS rag_storage_admin_insert ON storage.objects;
CREATE POLICY rag_storage_admin_insert
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'rag-documents'
    AND public.is_mediai_admin(auth.uid())
  );

DROP POLICY IF EXISTS rag_storage_admin_update ON storage.objects;
CREATE POLICY rag_storage_admin_update
  ON storage.objects
  FOR UPDATE
  TO authenticated
  USING (
    bucket_id = 'rag-documents'
    AND public.is_mediai_admin(auth.uid())
  )
  WITH CHECK (
    bucket_id = 'rag-documents'
    AND public.is_mediai_admin(auth.uid())
  );

DROP POLICY IF EXISTS rag_storage_admin_delete ON storage.objects;
CREATE POLICY rag_storage_admin_delete
  ON storage.objects
  FOR DELETE
  TO authenticated
  USING (
    bucket_id = 'rag-documents'
    AND public.is_mediai_admin(auth.uid())
  );

COMMIT;
