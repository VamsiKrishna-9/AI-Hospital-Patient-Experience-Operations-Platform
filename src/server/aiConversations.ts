/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * MediAI Server-Side Role-Specific AI Conversations Store
 *
 * Security & Isolation Guarantees:
 * - Every conversation is strictly owned by a verified `userId` (Supabase `auth.users.id`)
 *   and a verified hospital `role` ('patient' | 'doctor' | 'staff' | 'admin').
 * - Every conversation receives a globally unique `session_id` (`mediai-<role>-<uuid>`)
 *   so Railway RAG sessions are NEVER shared or reused across accounts or roles.
 * - Ownership (`conversation.user_id === caller.userId && conversation.role === caller.role`)
 *   is verified server-side on EVERY read, append, and delete operation.
 * - Cross-account or cross-role access attempts fail closed with HTTP 403 Forbidden.
 * - Persists directly to Supabase PostgreSQL (`public.ai_conversations` &
 *   `public.ai_conversation_messages`) when the migration is active and `userId` is a UUID,
 *   with a strictly isolated server-side fallback store if the SQL migration has not yet
 *   been executed or in non-production preview/test sessions.
 */

import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { HospitalRole } from '../types/auth';

export interface StoredConversationMessage {
  id: string;
  conversation_id: string;
  user_id: string;
  role: HospitalRole;
  sender: 'user' | 'model';
  content: string;
  sources?: any[] | null;
  quick_actions?: any[] | null;
  query_mode?: string | null;
  as_of?: string | null;
  is_error?: boolean;
  created_at: string;
}

export interface StoredConversation {
  id: string;
  user_id: string;
  role: HospitalRole;
  session_id: string;
  title: string;
  created_at: string;
  updated_at: string;
  last_message_at: string;
  message_count?: number;
}

export interface VerifiedConversationOwner {
  userId: string;
  role: HospitalRole;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

/**
 * Generates a cryptographically unique session ID scoped to a role and conversation.
 * Prevents session reuse across accounts, roles, or logout/login cycles.
 */
export function generateUniqueRoleSessionId(role: HospitalRole | 'guest'): string {
  return `mediai-${role}-${crypto.randomUUID()}`;
}

/**
 * Generates a clean, safe conversation title from the first user prompt.
 */
export function deriveConversationTitle(firstMessage: string, fallback = 'New Conversation'): string {
  const cleaned = (firstMessage || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  if (cleaned.length <= 60) return cleaned;
  return `${cleaned.slice(0, 57).trimEnd()}...`;
}

function isMissingConversationTableError(err: any): boolean {
  const code = String(err?.code || '');
  const msg = String(err?.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    msg.includes('could not find the table') ||
    msg.includes('ai_conversations') && msg.includes('does not exist')
  );
}

// Strictly isolated server-side fallback store (used only when Supabase conversation tables
// are not yet migrated or when running non-production preview/test accounts with non-UUID IDs).
const memoryConversations = new Map<string, StoredConversation>();
const memoryMessagesByConvId = new Map<string, StoredConversationMessage[]>();

function canUseSupabasePersistence(
  client: SupabaseClient | null,
  owner: VerifiedConversationOwner
): client is SupabaseClient {
  return Boolean(client && isValidUuid(owner.userId));
}

/**
 * Lists all conversations belonging EXCLUSIVELY to `owner.userId` AND `owner.role`,
 * ordered newest-active first.
 */
export async function listUserConversations(
  client: SupabaseClient | null,
  owner: VerifiedConversationOwner
): Promise<{
  success: boolean;
  conversations: StoredConversation[];
  storage: 'supabase' | 'server_memory';
  error?: string;
}> {
  if (canUseSupabasePersistence(client, owner)) {
    const { data, error } = await client
      .from('ai_conversations')
      .select('id, user_id, role, session_id, title, created_at, updated_at, last_message_at')
      .eq('user_id', owner.userId)
      .eq('role', owner.role)
      .order('last_message_at', { ascending: false })
      .limit(50);

    if (!error) {
      return {
        success: true,
        conversations: (data || []) as StoredConversation[],
        storage: 'supabase',
      };
    }

    if (!isMissingConversationTableError(error)) {
      console.warn('[AI Conversations] Supabase list error:', error.message);
      return {
        success: false,
        conversations: [],
        storage: 'supabase',
        error: 'Unable to load conversations from the database.',
      };
    }
  }

  const owned = Array.from(memoryConversations.values())
    .filter((c) => c.user_id === owner.userId && c.role === owner.role)
    .sort((a, b) => b.last_message_at.localeCompare(a.last_message_at))
    .map((c) => ({
      ...c,
      message_count: (memoryMessagesByConvId.get(c.id) || []).length,
    }));

  return {
    success: true,
    conversations: owned,
    storage: 'server_memory',
  };
}

/**
 * Creates a brand-new isolated conversation owned by `owner.userId` + `owner.role`
 * with a newly minted globally unique `session_id`.
 */
export async function createUserConversation(
  client: SupabaseClient | null,
  owner: VerifiedConversationOwner,
  title?: string
): Promise<{
  success: boolean;
  conversation?: StoredConversation;
  storage: 'supabase' | 'server_memory';
  error?: string;
}> {
  const id = crypto.randomUUID();
  const sessionId = generateUniqueRoleSessionId(owner.role);
  const nowIso = new Date().toISOString();
  const safeTitle = deriveConversationTitle(title || '', 'New Conversation');

  if (canUseSupabasePersistence(client, owner)) {
    const { data, error } = await client
      .from('ai_conversations')
      .insert({
        id,
        user_id: owner.userId,
        role: owner.role,
        session_id: sessionId,
        title: safeTitle,
        created_at: nowIso,
        updated_at: nowIso,
        last_message_at: nowIso,
      })
      .select('id, user_id, role, session_id, title, created_at, updated_at, last_message_at')
      .single();

    if (!error && data) {
      return {
        success: true,
        conversation: data as StoredConversation,
        storage: 'supabase',
      };
    }

    if (error && !isMissingConversationTableError(error)) {
      console.warn('[AI Conversations] Supabase create error:', error.message);
      return {
        success: false,
        storage: 'supabase',
        error: 'Unable to create a new conversation in the database.',
      };
    }
  }

  const record: StoredConversation = {
    id,
    user_id: owner.userId,
    role: owner.role,
    session_id: sessionId,
    title: safeTitle,
    created_at: nowIso,
    updated_at: nowIso,
    last_message_at: nowIso,
    message_count: 0,
  };
  memoryConversations.set(id, record);
  memoryMessagesByConvId.set(id, []);

  return {
    success: true,
    conversation: record,
    storage: 'server_memory',
  };
}

/**
 * Strictly verifies ownership of `conversationId` for `owner`.
 * Returns:
 * - `status: 'ok'` with conversation record if owned by `owner.userId` AND `owner.role`
 * - `status: 'forbidden'` (HTTP 403) if the conversation belongs to a DIFFERENT user or role
 * - `status: 'not_found'` (HTTP 404) if no conversation with that ID exists
 */
export async function verifyConversationOwnership(
  client: SupabaseClient | null,
  conversationId: string,
  owner: VerifiedConversationOwner
): Promise<{
  status: 'ok' | 'forbidden' | 'not_found' | 'error';
  conversation?: StoredConversation;
  storage?: 'supabase' | 'server_memory';
  error?: string;
}> {
  if (!isValidUuid(conversationId)) {
    return { status: 'not_found' };
  }

  // Check Supabase first whenever connected and conversationId is UUID
  if (client && isValidUuid(owner.userId)) {
    const { data, error } = await client
      .from('ai_conversations')
      .select('id, user_id, role, session_id, title, created_at, updated_at, last_message_at')
      .eq('id', conversationId)
      .maybeSingle();

    if (!error) {
      if (data) {
        if (data.user_id !== owner.userId || data.role !== owner.role) {
          return { status: 'forbidden' };
        }
        return {
          status: 'ok',
          conversation: data as StoredConversation,
          storage: 'supabase',
        };
      }
      // Fall through to check memory store only if not found in Supabase (e.g. non-UUID preview user created it)
    } else if (!isMissingConversationTableError(error)) {
      console.warn('[AI Conversations] Supabase ownership check error:', error.message);
      return { status: 'error', error: 'Unable to verify conversation ownership.' };
    }
  }

  // Check server-side memory store (also detects cross-account access attempts cleanly!)
  const memConv = memoryConversations.get(conversationId);
  if (!memConv) {
    // Also if caller has non-UUID id but conversation exists in Supabase owned by a real UUID user -> forbidden
    if (client && !isValidUuid(owner.userId)) {
      const { data: sbRow, error: sbErr } = await client
        .from('ai_conversations')
        .select('id, user_id, role')
        .eq('id', conversationId)
        .maybeSingle();
      if (!sbErr && sbRow) {
        return { status: 'forbidden' };
      }
    }
    return { status: 'not_found' };
  }

  if (memConv.user_id !== owner.userId || memConv.role !== owner.role) {
    return { status: 'forbidden' };
  }

  return {
    status: 'ok',
    conversation: memConv,
    storage: 'server_memory',
  };
}

/**
 * Fetches a single conversation and its ordered message history after verifying strict ownership.
 */
export async function getUserConversationWithMessages(
  client: SupabaseClient | null,
  conversationId: string,
  owner: VerifiedConversationOwner
): Promise<{
  status: 'ok' | 'forbidden' | 'not_found' | 'error';
  conversation?: StoredConversation;
  messages?: StoredConversationMessage[];
  error?: string;
}> {
  const check = await verifyConversationOwnership(client, conversationId, owner);
  if (check.status !== 'ok' || !check.conversation) {
    return { status: check.status, error: check.error };
  }

  if (check.storage === 'supabase' && client) {
    const { data, error } = await client
      .from('ai_conversation_messages')
      .select(
        'id, conversation_id, user_id, role, sender, content, sources, quick_actions, query_mode, as_of, is_error, created_at'
      )
      .eq('conversation_id', conversationId)
      .eq('user_id', owner.userId)
      .eq('role', owner.role)
      .order('created_at', { ascending: true });

    if (error) {
      console.warn('[AI Conversations] Supabase messages read error:', error.message);
      return { status: 'error', error: 'Unable to load conversation messages.' };
    }

    return {
      status: 'ok',
      conversation: check.conversation,
      messages: (data || []) as StoredConversationMessage[],
    };
  }

  const msgs = (memoryMessagesByConvId.get(conversationId) || []).filter(
    (m) => m.user_id === owner.userId && m.role === owner.role
  );

  return {
    status: 'ok',
    conversation: check.conversation,
    messages: msgs,
  };
}

/**
 * Appends a user prompt + assistant reply pair to an already ownership-verified conversation
 * and updates its title (if still default) and `last_message_at`.
 */
export async function appendConversationTurn(
  client: SupabaseClient | null,
  conversation: StoredConversation,
  owner: VerifiedConversationOwner,
  turn: {
    userContent: string;
    assistantContent: string;
    sources?: any[] | null;
    quickActions?: any[] | null;
    queryMode?: string | null;
    asOf?: string | null;
    isError?: boolean;
  }
): Promise<{
  success: boolean;
  updatedTitle: string;
  userMessage?: StoredConversationMessage;
  assistantMessage?: StoredConversationMessage;
}> {
  if (conversation.user_id !== owner.userId || conversation.role !== owner.role) {
    return { success: false, updatedTitle: conversation.title };
  }

  const userNow = new Date().toISOString();
  const assistantNow = new Date(Date.now() + 1).toISOString();
  const nextTitle =
    !conversation.title || conversation.title === 'New Conversation'
      ? deriveConversationTitle(turn.userContent)
      : conversation.title;

  const userRow: StoredConversationMessage = {
    id: crypto.randomUUID(),
    conversation_id: conversation.id,
    user_id: owner.userId,
    role: owner.role,
    sender: 'user',
    content: turn.userContent,
    sources: null,
    quick_actions: null,
    query_mode: turn.queryMode || null,
    as_of: null,
    is_error: false,
    created_at: userNow,
  };

  const assistantRow: StoredConversationMessage = {
    id: crypto.randomUUID(),
    conversation_id: conversation.id,
    user_id: owner.userId,
    role: owner.role,
    sender: 'model',
    content: turn.assistantContent,
    sources: turn.sources && turn.sources.length > 0 ? turn.sources : null,
    quick_actions: turn.quickActions && turn.quickActions.length > 0 ? turn.quickActions : null,
    query_mode: turn.queryMode || null,
    as_of: turn.asOf || null,
    is_error: Boolean(turn.isError),
    created_at: assistantNow,
  };

  if (canUseSupabasePersistence(client, owner) && !memoryConversations.has(conversation.id)) {
    const { error: msgErr } = await client
      .from('ai_conversation_messages')
      .insert([userRow, assistantRow]);

    if (!msgErr) {
      await client
        .from('ai_conversations')
        .update({
          title: nextTitle,
          updated_at: assistantNow,
          last_message_at: assistantNow,
        })
        .eq('id', conversation.id)
        .eq('user_id', owner.userId)
        .eq('role', owner.role);

      return {
        success: true,
        updatedTitle: nextTitle,
        userMessage: userRow,
        assistantMessage: assistantRow,
      };
    }

    if (!isMissingConversationTableError(msgErr)) {
      console.warn('[AI Conversations] Supabase append error:', msgErr.message);
      return { success: false, updatedTitle: conversation.title };
    }
  }

  const list = memoryMessagesByConvId.get(conversation.id) || [];
  list.push(userRow, assistantRow);
  memoryMessagesByConvId.set(conversation.id, list);

  const existing = memoryConversations.get(conversation.id) || conversation;
  memoryConversations.set(conversation.id, {
    ...existing,
    title: nextTitle,
    updated_at: assistantNow,
    last_message_at: assistantNow,
    message_count: list.length,
  });

  return {
    success: true,
    updatedTitle: nextTitle,
    userMessage: userRow,
    assistantMessage: assistantRow,
  };
}

/**
 * Deletes an owned conversation and its messages after verifying strict server-side ownership.
 */
export async function deleteUserConversation(
  client: SupabaseClient | null,
  conversationId: string,
  owner: VerifiedConversationOwner
): Promise<{
  status: 'ok' | 'forbidden' | 'not_found' | 'error';
  deletedSessionId?: string;
  error?: string;
}> {
  const check = await verifyConversationOwnership(client, conversationId, owner);
  if (check.status !== 'ok' || !check.conversation) {
    return { status: check.status, error: check.error };
  }

  const deletedSessionId = check.conversation.session_id;

  if (check.storage === 'supabase' && client) {
    const { error } = await client
      .from('ai_conversations')
      .delete()
      .eq('id', conversationId)
      .eq('user_id', owner.userId)
      .eq('role', owner.role);

    if (error) {
      console.warn('[AI Conversations] Supabase delete error:', error.message);
      return { status: 'error', error: 'Unable to delete conversation.' };
    }

    return { status: 'ok', deletedSessionId };
  }

  memoryConversations.delete(conversationId);
  memoryMessagesByConvId.delete(conversationId);

  return { status: 'ok', deletedSessionId };
}

/**
 * Checks whether a given `sessionId` is owned by a different user/role than the caller.
 * Prevents one account from deleting or hijacking another account's Railway session.
 */
export async function isSessionOwnedByAnotherUser(
  client: SupabaseClient | null,
  sessionId: string,
  caller: { authenticated: boolean; userId?: string | null; role?: HospitalRole | null }
): Promise<boolean> {
  if (!sessionId) return false;

  if (client) {
    const { data, error } = await client
      .from('ai_conversations')
      .select('user_id, role')
      .eq('session_id', sessionId)
      .maybeSingle();

    if (!error && data) {
      if (!caller.authenticated || !caller.userId || !caller.role) return true;
      return data.user_id !== caller.userId || data.role !== caller.role;
    }
  }

  for (const conv of memoryConversations.values()) {
    if (conv.session_id === sessionId) {
      if (!caller.authenticated || !caller.userId || !caller.role) return true;
      return conv.user_id !== caller.userId || conv.role !== caller.role;
    }
  }

  return false;
}

/**
 * Test-only helper to clear the in-memory fallback store cleanly.
 */
export function _clearInMemoryConversationStoreForTests(): void {
  memoryConversations.clear();
  memoryMessagesByConvId.clear();
}
