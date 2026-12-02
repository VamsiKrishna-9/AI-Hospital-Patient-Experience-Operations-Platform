-- ============================================================================
-- Migration: Add Admin-Only Category to Role-Based RAG Knowledge Base
-- File: /supabase/migrations/20261201000000_add_admin_rag_category.sql
--
-- Preserves all four existing categories ('patients', 'doctors', 'staff', 'common')
-- and adds a dedicated 'admin' category accessible exclusively to verified Admin users.
--
-- Exact Retrieval Access Matrix:
--   - patient -> ['patients', 'common']
--   - doctor  -> ['doctors', 'common']
--   - staff   -> ['staff', 'common']
--   - admin   -> ['patients', 'doctors', 'staff', 'common', 'admin']
-- ============================================================================

BEGIN;

-- 1. Expand category CHECK constraint on public.rag_documents
ALTER TABLE public.rag_documents
  DROP CONSTRAINT IF EXISTS rag_documents_category_check;

ALTER TABLE public.rag_documents
  ADD CONSTRAINT rag_documents_category_check
  CHECK (category IN ('patients', 'doctors', 'staff', 'common', 'admin'));

-- 2. Expand category CHECK constraint on public.rag_document_chunks
ALTER TABLE public.rag_document_chunks
  DROP CONSTRAINT IF EXISTS rag_document_chunks_category_check;

ALTER TABLE public.rag_document_chunks
  ADD CONSTRAINT rag_document_chunks_category_check
  CHECK (category IN ('patients', 'doctors', 'staff', 'common', 'admin'));

-- 3. Update role -> authorized categories helper (Admin gains 'admin'; other roles unchanged)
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
    RETURN ARRAY['patients', 'doctors', 'staff', 'common', 'admin'];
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

COMMIT;
