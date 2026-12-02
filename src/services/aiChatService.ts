/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { authService } from './authService';
import type { HospitalRole } from '../types/auth';

export interface AssistantSource {
  source: string;
  title: string;
  section: string;
  page?: number | null;
  chunkId?: string;
  snippet?: string;
  score?: number;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'model';
  content: string;
  timestamp: string;
  quickActions?: Array<{
    label: string;
    action:
      | 'book-appointment'
      | 'view-appointments'
      | 'view-labs'
      | 'view-prescriptions'
      | 'view-feedback'
      | 'contact-support';
  }>;
  sources?: AssistantSource[];
  isError?: boolean;
}

export interface ConversationSummary {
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

export interface AiChatResponse {
  success: boolean;
  reply: string;
  sessionId?: string;
  conversationId?: string;
  conversationTitle?: string;
  timestamp: string;
  quickActions?: Array<{
    label: string;
    action:
      | 'book-appointment'
      | 'view-appointments'
      | 'view-labs'
      | 'view-prescriptions'
      | 'view-feedback'
      | 'contact-support';
  }>;
  sources?: AssistantSource[];
  isConfigured?: boolean;
  message?: string;
  isError?: boolean;
  queryMode?: 'live_db' | 'static_rag' | 'hybrid';
  authorizedCategories?: string[];
  userRole?: HospitalRole;
}

const LEGACY_CHAT_HISTORY_KEY = 'mediai_ai_assistant_history';
const LEGACY_CHAT_SESSION_KEY = 'mediai_ai_assistant_session_id';
const CHATBOT_ENABLED_STORAGE_KEY = 'mediai_ai_assistant_enabled';
const SCOPED_KEY_PREFIX = 'mediai_ai_conv_';

function formatMessageTime(isoOrString?: string): string {
  if (!isoOrString) {
    return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  const parsed = new Date(isoOrString);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return isoOrString;
}

class AiChatService {
  /**
   * Check whether AI Hospital Assistant is enabled for this user.
   * Defaults to true if unconfigured.
   */
  public isChatbotEnabled(): boolean {
    try {
      const stored = localStorage.getItem(CHATBOT_ENABLED_STORAGE_KEY);
      if (stored === null) return true;
      return stored === 'true';
    } catch {
      return true;
    }
  }

  /**
   * Set user's chatbot preference locally and sync with backend API
   */
  public async setChatbotEnabled(enabled: boolean): Promise<{ success: boolean; message: string }> {
    try {
      localStorage.setItem(CHATBOT_ENABLED_STORAGE_KEY, enabled ? 'true' : 'false');

      const token = await this.getFreshAuthToken();
      if (token) {
        try {
          const res = await fetch('/api/user/preferences', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ chatbotEnabled: enabled }),
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok && data.success) {
            return {
              success: true,
              message: enabled
                ? 'AI Hospital Assistant has been enabled.'
                : 'AI Hospital Assistant has been removed from your interface.',
            };
          }
        } catch (err) {
          console.warn('[AI Assistant] Backend sync warning:', err);
        }
      }

      return {
        success: true,
        message: enabled
          ? 'AI Hospital Assistant has been enabled.'
          : 'AI Hospital Assistant has been removed from your interface.',
      };
    } catch (e: any) {
      return {
        success: false,
        message: e?.message || 'Failed to update chatbot preference.',
      };
    }
  }

  /**
   * Fetch user preferences from server
   */
  public async fetchServerPreferences(): Promise<{ chatbotEnabled: boolean }> {
    const token = await this.getFreshAuthToken();
    if (!token) {
      return { chatbotEnabled: this.isChatbotEnabled() };
    }

    try {
      const res = await fetch('/api/user/preferences', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      if (res.ok) {
        const data = await res.json();
        if (data.success && typeof data.preferences?.chatbot_enabled === 'boolean') {
          const enabled = data.preferences.chatbot_enabled;
          localStorage.setItem(CHATBOT_ENABLED_STORAGE_KEY, enabled ? 'true' : 'false');
          return { chatbotEnabled: enabled };
        }
      }
    } catch (err) {
      console.warn('[AI Assistant] Preferences fetch warning:', err);
    }

    return { chatbotEnabled: this.isChatbotEnabled() };
  }

  /**
   * Generates a brand-new unique session ID for unauthenticated guest chat.
   * Never reused across authenticated accounts or roles.
   */
  public createGuestSessionId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `mediai-guest-${crypto.randomUUID()}`;
    }
    return `mediai-guest-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  /**
   * Wipes all browser-side chat state (legacy shared keys + scoped keys) on logout
   * or account switch so no previous account or role conversation is ever exposed.
   */
  public clearAllClientChatState(): void {
    try {
      sessionStorage.removeItem(LEGACY_CHAT_HISTORY_KEY);
      sessionStorage.removeItem(LEGACY_CHAT_SESSION_KEY);
      const keysToDelete: string[] = [];
      for (let i = 0; i < sessionStorage.length; i++) {
        const key = sessionStorage.key(i);
        if (key && (key.startsWith(SCOPED_KEY_PREFIX) || key.startsWith('mediai_ai_'))) {
          keysToDelete.push(key);
        }
      }
      for (const key of keysToDelete) {
        sessionStorage.removeItem(key);
      }
    } catch {
      // Ignore storage unavailable errors
    }
  }

  /**
   * Lists server-verified conversations strictly owned by the currently authenticated user & role.
   */
  public async listConversations(): Promise<{
    success: boolean;
    conversations: ConversationSummary[];
    message?: string;
  }> {
    const token = await this.getFreshAuthToken();
    if (!token) {
      return { success: true, conversations: [] };
    }

    try {
      const res = await fetch('/api/ai/conversations', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        return {
          success: false,
          conversations: [],
          message: data.message || 'Unable to load conversations.',
        };
      }
      return {
        success: true,
        conversations: Array.isArray(data.conversations) ? data.conversations : [],
      };
    } catch {
      return {
        success: false,
        conversations: [],
        message: 'Unable to reach conversation service.',
      };
    }
  }

  /**
   * Creates a new server-owned conversation with a freshly minted unique session_id.
   */
  public async createConversation(title?: string): Promise<{
    success: boolean;
    conversation?: ConversationSummary;
    message?: string;
  }> {
    const token = await this.getFreshAuthToken();
    if (!token) {
      return { success: false, message: 'Sign in to save conversations.' };
    }

    try {
      const res = await fetch('/api/ai/conversations', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(title ? { title } : {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success || !data.conversation) {
        return {
          success: false,
          message: data.message || 'Unable to create a new conversation.',
        };
      }
      return {
        success: true,
        conversation: data.conversation as ConversationSummary,
      };
    } catch {
      return {
        success: false,
        message: 'Unable to reach conversation service.',
      };
    }
  }

  /**
   * Loads a single owned conversation and its chronological messages from the server.
   */
  public async getConversation(conversationId: string): Promise<{
    success: boolean;
    conversation?: ConversationSummary;
    messages: ChatMessage[];
    message?: string;
  }> {
    const token = await this.getFreshAuthToken();
    if (!token) {
      return { success: false, messages: [], message: 'Authentication required.' };
    }

    try {
      const res = await fetch(`/api/ai/conversations/${encodeURIComponent(conversationId)}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        return {
          success: false,
          messages: [],
          message: data.message || 'Unable to load conversation.',
        };
      }

      const rawMessages = Array.isArray(data.messages) ? data.messages : [];
      const mappedMessages: ChatMessage[] = rawMessages.map((m: any) => ({
        id: m.id || `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        role: m.sender === 'user' ? 'user' : 'model',
        content: String(m.content || ''),
        timestamp: formatMessageTime(m.created_at),
        sources: Array.isArray(m.sources) ? m.sources : undefined,
        quickActions: Array.isArray(m.quick_actions) ? m.quick_actions : undefined,
        isError: Boolean(m.is_error),
      }));

      return {
        success: true,
        conversation: data.conversation as ConversationSummary,
        messages: mappedMessages,
      };
    } catch {
      return {
        success: false,
        messages: [],
        message: 'Unable to load conversation messages.',
      };
    }
  }

  /**
   * Deletes an owned conversation on the server (and clears its remote Railway session).
   */
  public async deleteConversation(conversationId: string): Promise<{
    success: boolean;
    message?: string;
  }> {
    const token = await this.getFreshAuthToken();
    if (!token) {
      return { success: false, message: 'Authentication required.' };
    }

    try {
      const res = await fetch(`/api/ai/conversations/${encodeURIComponent(conversationId)}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        return {
          success: false,
          message: data.message || 'Unable to delete conversation.',
        };
      }
      return { success: true };
    } catch {
      return { success: false, message: 'Unable to delete conversation.' };
    }
  }

  /**
   * Send message to MediAI backend proxy -> Hybrid Live DB / Railway Advanced RAG API.
   * Role and authorized categories are NEVER supplied by the client; they are strictly
   * resolved server-side from the verified Bearer JWT.
   */
  public async sendMessage(
    message: string,
    options?: {
      conversationId?: string | null;
      sessionId?: string | null;
      autoCreateConversation?: boolean;
    }
  ): Promise<AiChatResponse> {
    const token = await this.getFreshAuthToken();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const payload: Record<string, unknown> = {
      message,
    };
    if (options?.conversationId) {
      payload.conversation_id = options.conversationId;
    } else if (options?.autoCreateConversation && token) {
      payload.auto_create_conversation = true;
    }
    if (options?.sessionId) {
      payload.session_id = options.sessionId;
    }

    try {
      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        return {
          success: false,
          reply: data.message || `Hospital assistant service error (${res.status}). Please try again.`,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          isConfigured: data.isConfigured,
          isError: true,
        };
      }

      if (typeof data.reply !== 'string' || !data.reply.trim()) {
        return {
          success: false,
          reply: 'Received an empty or invalid response from the MediAI assistant service. Please try again.',
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          isError: true,
        };
      }

      return {
        success: true,
        reply: data.reply,
        sessionId: typeof data.sessionId === 'string' ? data.sessionId : options?.sessionId || undefined,
        conversationId: typeof data.conversationId === 'string' ? data.conversationId : options?.conversationId || undefined,
        conversationTitle: typeof data.conversationTitle === 'string' ? data.conversationTitle : undefined,
        timestamp:
          data.timestamp || new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        quickActions: data.quickActions,
        sources: Array.isArray(data.sources) ? data.sources : undefined,
        isConfigured: data.isConfigured !== false,
        queryMode: data.queryMode,
        authorizedCategories: Array.isArray(data.authorizedCategories)
          ? data.authorizedCategories
          : undefined,
        userRole: data.userRole,
      };
    } catch {
      return {
        success: false,
        reply:
          'Network connection error: Unable to reach the MediAI assistant service. Please check your connectivity and try again.',
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        isError: true,
      };
    }
  }

  private getAuthToken(): string | null {
    return authService.getAuthToken();
  }

  /**
   * Ensures an authenticated user's JWT is refreshed if expired before calling
   * /api/ai/* so server-side role resolution never silently degrades to guest/common-only.
   */
  private async getFreshAuthToken(): Promise<string | null> {
    let token = this.getAuthToken();
    if (token && authService.isTokenExpired()) {
      try {
        const refreshed = await authService.refreshToken();
        if (refreshed) {
          token = this.getAuthToken();
        }
      } catch {
        // Proceed with existing token if refresh fails transiently
      }
    }
    return token;
  }
}

export const aiChatService = new AiChatService();
