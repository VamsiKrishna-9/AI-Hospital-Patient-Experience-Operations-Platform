/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  X,
  Minus,
  SendHorizontal,
  ChevronRight,
  AlertCircle,
  MessageSquarePlus,
  History,
  Trash2,
  Loader2,
  Sparkles,
} from 'lucide-react';
import { motion } from 'motion/react';
import { MediAiRobotAvatar } from './AiHospitalAssistantLogo';
import {
  aiChatService,
  ChatMessage,
  ConversationSummary,
} from '../services/aiChatService';
import { AuthUser } from '../types/auth';
import { AssistantRoleKey, getRoleChatbotProfile } from '../config/roleChatbots';

export interface AiHospitalAssistantProps {
  user?: AuthUser | null;
  assistantRole?: AssistantRoleKey;
  mode?: 'floating' | 'fullpage';
  isOpen?: boolean;
  onClose?: () => void;
  onMinimize?: () => void;
  onOpenBookingWizard?: () => void;
  onNavigateTab?: (tab: string) => void;
  onRemoveChatbot?: () => void;
}

function formatShortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export const AiHospitalAssistant: React.FC<AiHospitalAssistantProps> = ({
  user,
  assistantRole,
  mode = 'floating',
  isOpen = false,
  onClose,
  onMinimize,
  onOpenBookingWizard,
  onNavigateTab,
}) => {
  const resolvedRole: AssistantRoleKey = assistantRole || (user?.role ? user.role : 'guest');
  const profile = getRoleChatbotProfile(resolvedRole);
  const isAuthenticatedRole = Boolean(user?.id && resolvedRole !== 'guest');
  const accountScopeKey = `${resolvedRole}:${user?.id || 'guest'}`;

  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string>(() =>
    aiChatService.createGuestSessionId()
  );
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [inputMessage, setInputMessage] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [isLoadingConversations, setIsLoadingConversations] = useState(false);
  const [isLoadingMessages, setIsLoadingMessages] = useState(false);
  const [deletingConvId, setDeletingConvId] = useState<string | null>(null);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  const refreshConversations = useCallback(async () => {
    if (!isAuthenticatedRole) {
      setConversations([]);
      return;
    }
    setIsLoadingConversations(true);
    try {
      const res = await aiChatService.listConversations();
      if (res.success) {
        setConversations(res.conversations);
      }
    } finally {
      setIsLoadingConversations(false);
    }
  }, [isAuthenticatedRole]);

  // Strict account/role boundary reset whenever authenticated user or role changes
  useEffect(() => {
    setMessages([]);
    setConversations([]);
    setActiveConversationId(null);
    setActiveSessionId(aiChatService.createGuestSessionId());
    setIsHistoryOpen(false);
    setInputMessage('');

    if (isAuthenticatedRole && (isOpen || mode === 'fullpage')) {
      refreshConversations();
    }
  }, [accountScopeKey, isAuthenticatedRole, isOpen, mode, refreshConversations]);

  useEffect(() => {
    if (isOpen || mode === 'fullpage') {
      scrollToBottom();
    }
  }, [messages, isLoading, isOpen, mode]);

  useEffect(() => {
    if ((isOpen || mode === 'fullpage') && !isHistoryOpen) {
      const timer = setTimeout(() => textareaRef.current?.focus(), 180);
      return () => clearTimeout(timer);
    }
  }, [isOpen, mode, isHistoryOpen]);

  // Auto-resize composer textarea cleanly up to ~112px
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 112)}px`;
  }, [inputMessage]);

  const handleStartNewConversation = () => {
    setActiveConversationId(null);
    setActiveSessionId(aiChatService.createGuestSessionId());
    setMessages([]);
    setIsHistoryOpen(false);
    setTimeout(() => textareaRef.current?.focus(), 120);
  };

  const handleSelectConversation = async (conv: ConversationSummary) => {
    setIsHistoryOpen(false);
    setIsLoadingMessages(true);
    try {
      const res = await aiChatService.getConversation(conv.id);
      if (res.success && res.conversation) {
        setActiveConversationId(res.conversation.id);
        setActiveSessionId(res.conversation.session_id);
        setMessages(res.messages);
      }
    } finally {
      setIsLoadingMessages(false);
    }
  };

  const handleDeleteConversation = async (
    e: React.MouseEvent,
    convId: string
  ) => {
    e.stopPropagation();
    if (deletingConvId) return;
    setDeletingConvId(convId);
    try {
      const res = await aiChatService.deleteConversation(convId);
      if (res.success) {
        setConversations((prev) => prev.filter((c) => c.id !== convId));
        if (activeConversationId === convId) {
          setActiveConversationId(null);
          setActiveSessionId(aiChatService.createGuestSessionId());
          setMessages([]);
        }
      }
    } finally {
      setDeletingConvId(null);
    }
  };

  const handleSendMessage = async (textToSend?: string) => {
    const text = (textToSend ?? inputMessage).trim();
    if (!text || isLoading) return;

    setIsHistoryOpen(false);

    const userMsg: ChatMessage = {
      id: `usr-${Date.now()}`,
      role: 'user',
      content: text,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };

    setMessages((prev) => [...prev, userMsg]);
    setInputMessage('');
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
    setIsLoading(true);

    try {
      const response = await aiChatService.sendMessage(text, {
        conversationId: isAuthenticatedRole ? activeConversationId : null,
        sessionId: activeConversationId ? activeSessionId : isAuthenticatedRole ? null : activeSessionId,
        autoCreateConversation: isAuthenticatedRole && !activeConversationId,
      });

      if (response.success) {
        if (response.conversationId && isAuthenticatedRole) {
          setActiveConversationId(response.conversationId);
          if (response.sessionId) {
            setActiveSessionId(response.sessionId);
          }
          refreshConversations();
        } else if (response.sessionId) {
          setActiveSessionId(response.sessionId);
        }

        const assistantMsg: ChatMessage = {
          id: `ai-${Date.now()}`,
          role: 'model',
          content: response.reply,
          timestamp: response.timestamp,
          quickActions: response.quickActions,
          sources: response.sources,
        };
        setMessages((prev) => [...prev, assistantMsg]);
      } else {
        const errorMsg: ChatMessage = {
          id: `ai-err-${Date.now()}`,
          role: 'model',
          content: response.reply,
          timestamp: response.timestamp,
          isError: true,
        };
        setMessages((prev) => [...prev, errorMsg]);
      }
    } catch {
      setMessages((prev) => [
        ...prev,
        {
          id: `ai-err-${Date.now()}`,
          role: 'model',
          content: `Unable to reach ${profile.name} right now. Please try again.`,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          isError: true,
        },
      ]);
    } finally {
      setIsLoading(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSendMessage();
    }
  };

  const handleQuickAction = (action: string) => {
    if (action === 'book-appointment' && onOpenBookingWizard) {
      onOpenBookingWizard();
      if (mode === 'floating' && onClose) onClose();
    } else if (action === 'view-appointments' && onNavigateTab) {
      onNavigateTab('appointments');
      if (mode === 'floating' && onClose) onClose();
    } else if (action === 'view-labs' && onNavigateTab) {
      onNavigateTab('labs');
      if (mode === 'floating' && onClose) onClose();
    } else if (action === 'view-prescriptions' && onNavigateTab) {
      onNavigateTab('prescriptions');
      if (mode === 'floating' && onClose) onClose();
    } else if (action === 'view-feedback' && onNavigateTab) {
      onNavigateTab('feedback');
      if (mode === 'floating' && onClose) onClose();
    } else if (action === 'contact-support') {
      handleSendMessage('What are the hospital main contact details and campus locations?');
    }
  };

  const renderInlineFormatting = (text: string) => {
    const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
    return parts.map((part, i) => {
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
        return (
          <strong key={i} className="font-semibold text-[#F8FAFC]">
            {part.slice(2, -2)}
          </strong>
        );
      }
      if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
        return (
          <code
            key={i}
            className="px-1.5 py-0.5 rounded bg-[#0B1220]/70 text-[#00D4FF] text-[12px] font-mono"
          >
            {part.slice(1, -1)}
          </code>
        );
      }
      return <React.Fragment key={i}>{part}</React.Fragment>;
    });
  };

  const renderMessageContent = (content: string) => {
    const lines = content.split('\n');
    return lines.map((line, idx) => {
      const trimmed = line.trim();
      if (!trimmed) {
        return <div key={idx} className="h-2" />;
      }
      const isBullet = /^([•*-])\s+/.test(trimmed);
      if (isBullet) {
        const bulletBody = trimmed.replace(/^([•*-])\s+/, '');
        return (
          <div key={idx} className="flex items-start gap-2 leading-relaxed">
            <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[#00C9A7]" aria-hidden="true" />
            <span className="flex-1 break-words">{renderInlineFormatting(bulletBody)}</span>
          </div>
        );
      }
      return (
        <p key={idx} className="leading-relaxed break-words">
          {renderInlineFormatting(trimmed)}
        </p>
      );
    });
  };

  if (mode === 'floating' && !isOpen) {
    return null;
  }

  const hasConversation = messages.length > 0;
  const activeConversationObj = conversations.find((c) => c.id === activeConversationId);

  const chatShell = (
    <div
      className={`relative flex h-full w-full flex-col overflow-hidden overflow-x-hidden bg-[#0B1220] text-[#F8FAFC] sm:rounded-[28px] sm:border ${profile.accentBorderClass} sm:shadow-[0_24px_64px_rgba(2,8,23,0.7)]`}
    >
      {/* Role-Specific Header */}
      <header
        className={`shrink-0 bg-gradient-to-r ${profile.headerGradientClass} border-b border-[#00D4FF]/20 px-4 pt-[max(0.875rem,env(safe-area-inset-top))] pb-3 sm:pt-3.5`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="relative shrink-0 p-[2px] rounded-full bg-gradient-to-br from-[#00C9A7] to-[#00D4FF] shadow-[0_0_16px_rgba(0,201,167,0.35)]">
              <MediAiRobotAvatar
                size={34}
                alt={profile.name}
                className="border-0 bg-[#0B1220]"
              />
              <span
                className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-emerald-400 ring-2 ring-[#0A3D4C]"
                aria-label="Online"
                title="Online"
              />
            </div>

            <div className="min-w-0">
              <h2 className="truncate text-[14.5px] font-semibold tracking-tight text-[#F8FAFC]">
                {profile.name}
              </h2>
              <p className="truncate text-[11px] text-[#E2E8F0]/80 leading-tight">
                {profile.subtitle}
              </p>
            </div>
          </div>

          {/* Conversation & Window Controls */}
          <div className="flex items-center gap-0.5 shrink-0">
            {isAuthenticatedRole && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    const next = !isHistoryOpen;
                    setIsHistoryOpen(next);
                    if (next) refreshConversations();
                  }}
                  aria-label={`View ${profile.name} conversations`}
                  title={`Conversations (${conversations.length})`}
                  className={`flex h-9 w-9 sm:h-8 sm:w-8 items-center justify-center rounded-full transition-all duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00D4FF] ${
                    isHistoryOpen
                      ? 'bg-white/25 text-white'
                      : 'text-[#F8FAFC]/85 hover:bg-white/15 hover:text-white'
                  }`}
                >
                  <History size={16} strokeWidth={2.2} />
                </button>
                <button
                  type="button"
                  onClick={handleStartNewConversation}
                  aria-label="Start new conversation"
                  title="New conversation"
                  className="flex h-9 w-9 sm:h-8 sm:w-8 items-center justify-center rounded-full text-[#F8FAFC]/85 hover:bg-white/15 hover:text-white active:scale-95 transition-all duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00D4FF]"
                >
                  <MessageSquarePlus size={16} strokeWidth={2.2} />
                </button>
              </>
            )}

            {(onMinimize || (mode === 'floating' && onClose)) && (
              <button
                type="button"
                onClick={onMinimize || onClose}
                aria-label={`Minimize ${profile.name}`}
                title="Minimize"
                className="flex h-9 w-9 sm:h-8 sm:w-8 items-center justify-center rounded-full text-[#F8FAFC]/85 hover:bg-white/15 hover:text-white active:scale-95 transition-all duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00D4FF]"
              >
                <Minus size={16} strokeWidth={2.4} />
              </button>
            )}
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                aria-label={`Close ${profile.name}`}
                title="Close"
                className="flex h-9 w-9 sm:h-8 sm:w-8 items-center justify-center rounded-full text-[#F8FAFC]/85 hover:bg-white/15 hover:text-white active:scale-95 transition-all duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00D4FF]"
              >
                <X size={16} strokeWidth={2.4} />
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Main Content Area (Message Thread or Role-Isolated Conversation History Drawer) */}
      <div className="relative flex-1 min-h-0 flex flex-col">
        {isHistoryOpen && isAuthenticatedRole ? (
          <div className="mediai-chat-scroll flex-1 overflow-y-auto px-4 py-4 space-y-3 bg-[#0B1220]">
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-[#00C9A7]/15">
              <div className="min-w-0">
                <h3 className="text-[13px] font-semibold text-[#F8FAFC] truncate">
                  {profile.shortLabel} Conversations
                </h3>
                <p className="text-[11px] text-[#94A3B8] truncate">
                  Private history for {user?.name || user?.email}
                </p>
              </div>
              <button
                type="button"
                onClick={handleStartNewConversation}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#111C30] hover:bg-[#1A2940] border border-[#00C9A7]/25 px-3 py-1.5 text-[11.5px] font-medium text-[#00D4FF] transition-colors cursor-pointer shrink-0"
              >
                <MessageSquarePlus size={13} />
                <span>New Chat</span>
              </button>
            </div>

            {isLoadingConversations ? (
              <div className="flex items-center justify-center py-10 text-[#94A3B8] gap-2 text-xs">
                <Loader2 size={15} className="animate-spin text-[#00C9A7]" />
                <span>Loading your conversations...</span>
              </div>
            ) : conversations.length === 0 ? (
              <div className="rounded-2xl bg-[#111C30]/80 border border-[#00C9A7]/15 p-5 text-center space-y-2">
                <p className="text-[13px] font-medium text-[#F8FAFC]">No saved conversations yet</p>
                <p className="text-[11.5px] text-[#94A3B8]">
                  Start chatting with {profile.name} and your conversations will appear here, isolated to your account.
                </p>
              </div>
            ) : (
              <ul className="space-y-2">
                {conversations.map((conv) => {
                  const isActive = conv.id === activeConversationId;
                  return (
                    <li key={conv.id}>
                      <div
                        role="button"
                        tabIndex={0}
                        onClick={() => handleSelectConversation(conv)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            handleSelectConversation(conv);
                          }
                        }}
                        className={`group flex items-center justify-between gap-2 rounded-2xl px-3.5 py-2.5 border transition-all cursor-pointer ${
                          isActive
                            ? 'bg-[#15253E] border-[#00D4FF]/45 text-[#F8FAFC]'
                            : 'bg-[#111C30] border-[#00C9A7]/15 text-[#E2E8F0] hover:bg-[#172640] hover:border-[#00C9A7]/30'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[12.5px] font-medium text-[#F8FAFC]">
                            {conv.title || 'New Conversation'}
                          </p>
                          <p className="text-[10.5px] text-[#94A3B8] mt-0.5">
                            {formatShortDate(conv.last_message_at || conv.updated_at)}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => handleDeleteConversation(e, conv.id)}
                          disabled={deletingConvId === conv.id}
                          aria-label={`Delete conversation ${conv.title}`}
                          title="Delete conversation"
                          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[#94A3B8] hover:text-rose-300 hover:bg-rose-950/50 transition-colors cursor-pointer disabled:opacity-40"
                        >
                          {deletingConvId === conv.id ? (
                            <Loader2 size={13} className="animate-spin" />
                          ) : (
                            <Trash2 size={13} />
                          )}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ) : (
          <div className="mediai-chat-scroll flex-1 overflow-y-auto overflow-x-hidden px-4 py-4 scroll-smooth">
            {isLoadingMessages ? (
              <div className="flex h-full min-h-[240px] items-center justify-center gap-2 text-xs text-[#94A3B8]">
                <Loader2 size={16} className="animate-spin text-[#00C9A7]" />
                <span>Loading conversation...</span>
              </div>
            ) : !hasConversation && !isLoading ? (
              <div className="flex flex-col items-center justify-center px-2 py-4 text-center">
                <div className="mb-3.5 p-[2.5px] rounded-full bg-gradient-to-br from-[#00C9A7] to-[#00D4FF] shadow-[0_0_28px_rgba(0,201,167,0.25)]">
                  <div className="rounded-full bg-[#111C30] p-1">
                    <MediAiRobotAvatar
                      size={48}
                      alt={profile.name}
                      className="border-0 bg-[#0B1220]"
                    />
                  </div>
                </div>

                <h3 className="text-[18px] font-semibold tracking-tight text-[#F8FAFC] text-balance">
                  {profile.welcomeHeading}
                </h3>
                <p className="mt-1.5 text-[12.5px] leading-relaxed text-[#94A3B8] max-w-[310px]">
                  {profile.welcomeMessage}
                </p>

                <div className="mt-2.5 text-[11px] text-[#00C9A7]/90 font-medium">
                  {profile.knowledgeScopeNote}
                </div>

                {/* Role-Specific Suggested Questions */}
                <div className="mt-5 w-full space-y-2 text-left">
                  <div className="flex items-center gap-1.5 px-1 text-[11px] font-medium text-[#94A3B8]">
                    <Sparkles size={12} className="text-[#00D4FF]" />
                    <span>Suggested for {profile.shortLabel}</span>
                  </div>
                  <div className="space-y-1.5">
                    {profile.suggestedQuestions.map((q, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => handleSendMessage(q)}
                        className="w-full flex items-center justify-between gap-2 rounded-2xl bg-[#111C30] hover:bg-[#172640] border border-[#00C9A7]/15 hover:border-[#00D4FF]/35 px-3.5 py-2.5 text-left text-[12.5px] text-[#E2E8F0] hover:text-white transition-all cursor-pointer group"
                      >
                        <span className="leading-snug">{q}</span>
                        <ChevronRight
                          size={14}
                          className="shrink-0 text-[#00C9A7] opacity-70 group-hover:opacity-100 group-hover:translate-x-0.5 transition-all"
                        />
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex flex-col space-y-4">
                {activeConversationObj && (
                  <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-[#00C9A7]/10 text-[11px] text-[#94A3B8]">
                    <span className="truncate font-medium text-[#CBD5E1]">
                      {activeConversationObj.title}
                    </span>
                    <button
                      type="button"
                      onClick={handleStartNewConversation}
                      className="shrink-0 text-[#00D4FF] hover:text-white font-medium cursor-pointer"
                    >
                      + New
                    </button>
                  </div>
                )}

                {messages.map((msg) => {
                  const isUser = msg.role === 'user';
                  return (
                    <div
                      key={msg.id}
                      className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
                    >
                      <div
                        className={`flex items-end gap-2 max-w-[88%] ${
                          isUser ? 'flex-row-reverse' : 'flex-row'
                        }`}
                      >
                        {!isUser && (
                          <div className="mb-1 shrink-0 p-[1.5px] rounded-full bg-gradient-to-br from-[#00C9A7]/80 to-[#00D4FF]/80">
                            <MediAiRobotAvatar
                              size={24}
                              alt={profile.shortLabel}
                              className="border-0 bg-[#0B1220]"
                            />
                          </div>
                        )}

                        <div
                          className={`px-4 py-3 text-[13.5px] leading-relaxed break-words ${
                            isUser
                              ? `rounded-[20px] rounded-br-[6px] bg-gradient-to-br ${profile.userBubbleGradientClass} text-[#F8FAFC] shadow-md shadow-[#00C9A7]/10`
                              : msg.isError
                              ? 'rounded-[20px] rounded-bl-[6px] bg-rose-950/60 border border-rose-500/30 text-rose-100'
                              : 'rounded-[20px] rounded-bl-[6px] bg-[#111C30] border border-[#00C9A7]/15 text-[#F8FAFC]'
                          }`}
                        >
                          {msg.isError && (
                            <div className="mb-1.5 flex items-center gap-1.5 text-[12px] font-medium text-rose-300">
                              <AlertCircle size={13} />
                              <span>Connection Notice</span>
                            </div>
                          )}

                          <div className="space-y-1">{renderMessageContent(msg.content)}</div>

                          {/* Preserved Quick Actions compatibility for assistant replies */}
                          {!isUser && !msg.isError && msg.quickActions && msg.quickActions.length > 0 && (
                            <div className="mt-3 pt-2.5 border-t border-[#00C9A7]/15 flex flex-wrap gap-1.5">
                              {msg.quickActions.map((qa, qidx) => (
                                <button
                                  key={qidx}
                                  type="button"
                                  onClick={() => handleQuickAction(qa.action)}
                                  className="inline-flex items-center gap-1 rounded-xl bg-[#1A2940] px-3 py-1.5 text-[11.5px] font-medium text-[#00D4FF] hover:bg-[#223654] hover:text-white border border-[#00C9A7]/20 transition-colors cursor-pointer whitespace-nowrap"
                                >
                                  <span>{qa.label}</span>
                                  <ChevronRight size={12} className="text-[#00C9A7]" />
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Subtle Timestamp */}
                      <span
                        className={`mt-1 text-[10.5px] text-[#94A3B8] ${
                          isUser ? 'pr-1' : 'pl-9'
                        }`}
                      >
                        {msg.timestamp}
                      </span>
                    </div>
                  );
                })}

                {/* Subtle Typing / Loading Animation */}
                {isLoading && (
                  <div className="flex items-end gap-2">
                    <div className="mb-1 shrink-0 p-[1.5px] rounded-full bg-gradient-to-br from-[#00C9A7]/80 to-[#00D4FF]/80">
                      <MediAiRobotAvatar
                        size={24}
                        alt={profile.shortLabel}
                        className="border-0 bg-[#0B1220]"
                      />
                    </div>
                    <div
                      className="rounded-[20px] rounded-bl-[6px] bg-[#111C30] border border-[#00C9A7]/15 px-4 py-3 flex items-center gap-1.5"
                      aria-label={`${profile.name} is typing`}
                    >
                      <span className="h-2 w-2 rounded-full bg-[#00C9A7] animate-bounce [animation-delay:-0.3s]" />
                      <span className="h-2 w-2 rounded-full bg-[#00D4FF] animate-bounce [animation-delay:-0.15s]" />
                      <span className="h-2 w-2 rounded-full bg-[#00C9A7] animate-bounce" />
                    </div>
                  </div>
                )}

                <div ref={messagesEndRef} />
              </div>
            )}
          </div>
        )}
      </div>

      {/* Fixed Bottom Chat Input Composer */}
      <div className="shrink-0 bg-[#0B1220] border-t border-[#00C9A7]/15 px-3.5 pt-3 pb-[max(0.875rem,env(safe-area-inset-bottom))]">
        <div className="flex items-end gap-2 rounded-[26px] bg-[#111C30] border border-[#00C9A7]/20 pl-4 pr-1.5 py-1.5 transition-all duration-150 hover:border-[#00C9A7]/40 focus-within:border-[#00D4FF]/70 focus-within:ring-2 focus-within:ring-[#00D4FF]/20">
          <textarea
            ref={textareaRef}
            rows={1}
            value={inputMessage}
            onChange={(e) => setInputMessage(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={isLoading}
            placeholder={profile.placeholder}
            aria-label={`Message ${profile.name}`}
            className="flex-1 resize-none bg-transparent py-2 text-[14px] leading-snug text-[#F8FAFC] placeholder-[#94A3B8] focus:outline-none max-h-28 overflow-y-auto disabled:opacity-60"
          />

          <button
            type="button"
            onClick={() => handleSendMessage()}
            disabled={!inputMessage.trim() || isLoading}
            aria-label="Send message"
            title="Send message"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#00C9A7] to-[#00D4FF] text-[#06131F] shadow-[0_4px_14px_rgba(0,201,167,0.35)] hover:brightness-110 active:scale-95 transition-all duration-150 disabled:opacity-35 disabled:shadow-none disabled:cursor-not-allowed cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00D4FF] focus-visible:ring-offset-2 focus-visible:ring-offset-[#111C30]"
          >
            <SendHorizontal size={18} strokeWidth={2.4} />
          </button>
        </div>
      </div>
    </div>
  );

  if (mode === 'fullpage') {
    return (
      <div className="w-full flex items-center justify-center py-6 px-3 sm:py-8 bg-[#0B1220]/95 rounded-3xl min-h-[680px]">
        <div className="w-full max-w-[440px] h-[660px]">{chatShell}</div>
      </div>
    );
  }

  return (
    <motion.div
      key={`mediai-chat-window-${accountScopeKey}`}
      initial={{ opacity: 0, y: 24, scale: 0.96 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 20, scale: 0.96 }}
      transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
      className="fixed inset-0 z-50 h-[100dvh] w-full sm:inset-auto sm:bottom-6 sm:right-6 sm:h-[680px] sm:max-h-[calc(100vh-48px)] sm:w-[400px] sm:max-w-[calc(100vw-32px)]"
      role="dialog"
      aria-label={profile.name}
    >
      {chatShell}
    </motion.div>
  );
};
