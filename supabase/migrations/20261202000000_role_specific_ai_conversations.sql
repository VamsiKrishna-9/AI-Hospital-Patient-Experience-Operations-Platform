-- ============================================================================
-- Migration: Role-Specific AI Conversations & Strict Per-User Isolation
-- File: /supabase/migrations/20261202000000_role_specific_ai_conversations.sql
--
-- Goals:
--   1. Preserve any existing conversation records (additive, non-destructive DDL).
--   2. Associate every AI conversation and message with a verified Supabase
--      auth.users(id) owner and an explicit hospital role
--      ('patient' | 'doctor' | 'staff' | 'admin').
--   3. Guarantee unique session_id per conversation so sessions are never reused
--      across accounts or roles.
--   4. Add performant composite indexes and strict Row Level Security (RLS)
--      policies enforcing per-user and per-role isolation.
-- ============================================================================

BEGIN;

-- 1. Conversations registry (owned strictly by auth.users(id) + hospital role)
CREATE TABLE IF NOT EXISTS public.ai_conversations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    role            TEXT NOT NULL CHECK (role IN ('patient', 'doctor', 'staff', 'admin')),
    session_id      TEXT NOT NULL UNIQUE,
    title           TEXT NOT NULL DEFAULT 'New Conversation',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_message_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Additive column safety if table pre-existed with partial columns
ALTER TABLE public.ai_conversations
    ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS role TEXT,
    ADD COLUMN IF NOT EXISTS session_id TEXT,
    ADD COLUMN IF NOT EXISTS title TEXT NOT NULL DEFAULT 'New Conversation',
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS last_message_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 2. Messages belonging strictly to an owned conversation + owner user_id + role
CREATE TABLE IF NOT EXISTS public.ai_conversation_messages (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id UUID NOT NULL REFERENCES public.ai_conversations(id) ON DELETE CASCADE,
    user_id         UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    role            TEXT NOT NULL CHECK (role IN ('patient', 'doctor', 'staff', 'admin')),
    sender          TEXT NOT NULL CHECK (sender IN ('user', 'model')),
    content         TEXT NOT NULL,
    sources         JSONB,
    quick_actions   JSONB,
    query_mode      TEXT,
    as_of           TEXT,
    is_error        BOOLEAN NOT NULL DEFAULT FALSE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.ai_conversation_messages
    ADD COLUMN IF NOT EXISTS conversation_id UUID REFERENCES public.ai_conversations(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS role TEXT,
    ADD COLUMN IF NOT EXISTS sender TEXT,
    ADD COLUMN IF NOT EXISTS content TEXT,
    ADD COLUMN IF NOT EXISTS sources JSONB,
    ADD COLUMN IF NOT EXISTS quick_actions JSONB,
    ADD COLUMN IF NOT EXISTS query_mode TEXT,
    ADD COLUMN IF NOT EXISTS as_of TEXT,
    ADD COLUMN IF NOT EXISTS is_error BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 3. Indexes for fast owner + role history queries and chronological message loading
CREATE INDEX IF NOT EXISTS idx_ai_conversations_user_role_recent
    ON public.ai_conversations (user_id, role, last_message_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_conversations_session_id
    ON public.ai_conversations (session_id);

CREATE INDEX IF NOT EXISTS idx_ai_conversation_messages_conv_created
    ON public.ai_conversation_messages (conversation_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_ai_conversation_messages_user_role
    ON public.ai_conversation_messages (user_id, role);

-- 4. Enable Row Level Security (RLS) on both tables
ALTER TABLE public.ai_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_conversation_messages ENABLE ROW LEVEL SECURITY;

-- 5. Strict RLS policies: users may ONLY access conversations & messages they own
--    matching their verified auth.uid() and app_users.role.
DROP POLICY IF EXISTS "Users select own role ai conversations" ON public.ai_conversations;
CREATE POLICY "Users select own role ai conversations"
    ON public.ai_conversations
    FOR SELECT
    TO authenticated
    USING (
        auth.uid() = user_id
        AND EXISTS (
            SELECT 1 FROM public.app_users u
            WHERE u.id = auth.uid()
              AND LOWER(u.role) = public.ai_conversations.role
              AND COALESCE(u.is_active, TRUE) = TRUE
        )
    );

DROP POLICY IF EXISTS "Users insert own role ai conversations" ON public.ai_conversations;
CREATE POLICY "Users insert own role ai conversations"
    ON public.ai_conversations
    FOR INSERT
    TO authenticated
    WITH CHECK (
        auth.uid() = user_id
        AND EXISTS (
            SELECT 1 FROM public.app_users u
            WHERE u.id = auth.uid()
              AND LOWER(u.role) = public.ai_conversations.role
              AND COALESCE(u.is_active, TRUE) = TRUE
        )
    );

DROP POLICY IF EXISTS "Users update own role ai conversations" ON public.ai_conversations;
CREATE POLICY "Users update own role ai conversations"
    ON public.ai_conversations
    FOR UPDATE
    TO authenticated
    USING (auth.uid() = user_id)
    WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users delete own role ai conversations" ON public.ai_conversations;
CREATE POLICY "Users delete own role ai conversations"
    ON public.ai_conversations
    FOR DELETE
    TO authenticated
    USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users select own role ai messages" ON public.ai_conversation_messages;
CREATE POLICY "Users select own role ai messages"
    ON public.ai_conversation_messages
    FOR SELECT
    TO authenticated
    USING (
        auth.uid() = user_id
        AND EXISTS (
            SELECT 1 FROM public.ai_conversations c
            WHERE c.id = public.ai_conversation_messages.conversation_id
              AND c.user_id = auth.uid()
              AND c.role = public.ai_conversation_messages.role
        )
    );

DROP POLICY IF EXISTS "Users insert own role ai messages" ON public.ai_conversation_messages;
CREATE POLICY "Users insert own role ai messages"
    ON public.ai_conversation_messages
    FOR INSERT
    TO authenticated
    WITH CHECK (
        auth.uid() = user_id
        AND EXISTS (
            SELECT 1 FROM public.ai_conversations c
            WHERE c.id = public.ai_conversation_messages.conversation_id
              AND c.user_id = auth.uid()
              AND c.role = public.ai_conversation_messages.role
        )
    );

DROP POLICY IF EXISTS "Users delete own role ai messages" ON public.ai_conversation_messages;
CREATE POLICY "Users delete own role ai messages"
    ON public.ai_conversation_messages
    FOR DELETE
    TO authenticated
    USING (auth.uid() = user_id);

COMMIT;
