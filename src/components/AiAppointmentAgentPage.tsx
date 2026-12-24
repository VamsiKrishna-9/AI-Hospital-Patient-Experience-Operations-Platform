/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'motion/react';
import {
  ArrowLeft,
  Send,
  Mic,
  MicOff,
  Volume2,
  VolumeX,
  Square,
  Stethoscope,
  AlertCircle,
  X,
  RefreshCw,
  RotateCcw,
  Minus,
  Maximize2,
} from 'lucide-react';
import {
  useAppointmentVoice,
  AgentVoiceState,
  DEFAULT_VOICE_LANGUAGE,
  SUPPORTED_VOICE_LANGUAGES,
  type LangGraphVoiceTurn,
} from '../hooks/useAppointmentVoice';
import { VoiceAgentOrb } from './VoiceAgentOrb';
import { sendAppointmentAgentMessage } from '../services/appointmentAgentService';

export interface AppointmentAgentMessage {
  id: string;
  sender: 'ai' | 'patient';
  text: string;
  timestamp: string;
  inputMode?: 'text' | 'voice';
  isError?: boolean;
  retryText?: string;
  retryMode?: 'text' | 'voice';
}

interface AiAppointmentAgentPageProps {
  patientKey?: string;
  onBackToDashboard: () => void;
  onAppointmentBooked?: (appointment: Record<string, unknown>) => void;
  onAppointmentCancelled?: (appointment: Record<string, unknown>) => void;
}

const WELCOME_MESSAGE =
  "Hello! I'm MediAI, your intelligent appointment assistant. How can I help you book, reschedule, or check an appointment today?";

const QUICK_PROMPTS = [
  'Book a new appointment',
  'Reschedule an upcoming visit',
  'Check my scheduled appointments',
];

function formatMessageTime(date: Date = new Date()): string {
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function createInitialMessages(): AppointmentAgentMessage[] {
  return [
    {
      id: `agent-welcome-${Date.now()}`,
      sender: 'ai',
      text: WELCOME_MESSAGE,
      timestamp: formatMessageTime(),
    },
  ];
}

function createAgentSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `mediai-apt-agent-${crypto.randomUUID()}`;
  }
  return `mediai-apt-agent-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

interface MessageBubbleProps {
  message: AppointmentAgentMessage;
  onRetry?: (retryText: string, retryMode: 'text' | 'voice') => void;
  isBusy?: boolean;
  reducedMotion?: boolean;
}

const MessageBubble: React.FC<MessageBubbleProps> = React.memo(
  ({ message, onRetry, isBusy = false, reducedMotion = false }) => {
    const isPatient = message.sender === 'patient';

    return (
      <motion.div
        initial={reducedMotion ? false : { opacity: 0, y: 10, scale: 0.985 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ duration: 0.22, ease: 'easeOut' }}
        className={`flex items-end gap-2.5 ${isPatient ? 'justify-end' : 'justify-start'}`}
      >
        {!isPatient && (
          <div
            aria-hidden="true"
            className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 mb-5 border ${
              message.isError
                ? 'bg-rose-50 border-rose-200 text-rose-600'
                : 'bg-[#ECFDF5] border-teal-200/80 text-[#0D9488]'
            }`}
          >
            {message.isError ? <AlertCircle size={15} /> : <Stethoscope size={15} />}
          </div>
        )}

        <div className={`flex flex-col max-w-[84%] sm:max-w-[75%] ${isPatient ? 'items-end' : 'items-start'}`}>
          <div
            className={`px-4 py-3 text-[14.5px] leading-relaxed ${
              isPatient
                ? 'bg-gradient-to-br from-[#0D9488] to-[#059669] text-white rounded-2xl rounded-br-md shadow-sm shadow-teal-900/10'
                : message.isError
                ? 'bg-rose-50 text-rose-900 border border-rose-200 rounded-2xl rounded-bl-md'
                : 'bg-white text-[#172B4D] border border-[#DCE5EC] rounded-2xl rounded-bl-md shadow-[0_1px_3px_rgba(15,23,42,0.04)]'
            }`}
          >
            <p className="whitespace-pre-wrap break-words">{message.text}</p>

            {message.isError && message.retryText && onRetry && (
              <div className="mt-2.5 pt-2.5 border-t border-rose-200/70">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => onRetry(message.retryText!, message.retryMode || 'text')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[34px] rounded-lg bg-white hover:bg-rose-100/70 border border-rose-200 text-xs font-semibold text-rose-700 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
                >
                  <RotateCcw size={13} />
                  <span>Retry</span>
                </button>
              </div>
            )}
          </div>

          <span className="mt-1 px-1 text-[11.5px] text-[#64748B] tabular-nums flex items-center gap-1.5">
            {isPatient && message.inputMode === 'voice' && (
              <Mic size={10} className="text-[#059669]" aria-hidden="true" />
            )}
            <span>
              {isPatient ? 'You' : 'MediAI'} · {message.timestamp}
            </span>
          </span>
        </div>
      </motion.div>
    );
  }
);

MessageBubble.displayName = 'MessageBubble';

interface TypingIndicatorProps {
  label: string;
  reducedMotion?: boolean;
}

const TypingIndicator: React.FC<TypingIndicatorProps> = ({ label, reducedMotion = false }) => (
  <motion.div
    initial={reducedMotion ? false : { opacity: 0, y: 8 }}
    animate={{ opacity: 1, y: 0 }}
    exit={reducedMotion ? undefined : { opacity: 0, y: 4 }}
    transition={{ duration: 0.18 }}
    className="flex items-end gap-2.5 justify-start"
    role="status"
    aria-live="polite"
  >
    <div
      aria-hidden="true"
      className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 bg-[#ECFDF5] border border-teal-200/80 text-[#0D9488]"
    >
      <Stethoscope size={15} />
    </div>
    <div className="px-4 py-3 bg-white border border-[#DCE5EC] rounded-2xl rounded-bl-md shadow-[0_1px_3px_rgba(15,23,42,0.04)] flex items-center gap-2.5">
      <div className="flex items-center gap-1" aria-hidden="true">
        {[0, 1, 2].map((dot) => (
          <motion.span
            key={dot}
            className="w-1.5 h-1.5 rounded-full bg-[#0D9488]"
            animate={
              reducedMotion
                ? { opacity: 0.65 }
                : { opacity: [0.3, 1, 0.3], y: [0, -3, 0] }
            }
            transition={{
              duration: 0.9,
              repeat: Infinity,
              delay: dot * 0.16,
              ease: 'easeInOut',
            }}
          />
        ))}
      </div>
      <span className="text-xs font-medium text-[#526581]">{label}</span>
    </div>
  </motion.div>
);

export const AiAppointmentAgentPage: React.FC<AiAppointmentAgentPageProps> = ({
  patientKey,
  onBackToDashboard,
  onAppointmentBooked,
  onAppointmentCancelled,
}) => {
  const prefersReducedMotion = Boolean(useReducedMotion());
  const scopeId = patientKey || 'patient';
  const historyStorageKey = `mediai_appointment_agent_history_${scopeId}`;
  const sessionStorageKey = `mediai_appointment_agent_session_${scopeId}`;

  const [language, setLanguage] = useState<string>(DEFAULT_VOICE_LANGUAGE);

  const [sessionId, setSessionId] = useState<string>(() => {
    try {
      const existing = sessionStorage.getItem(sessionStorageKey);
      if (existing) return existing;
    } catch {
      // Ignore storage read failure
    }
    return createAgentSessionId();
  });

  const [messages, setMessages] = useState<AppointmentAgentMessage[]>(() => {
    try {
      const saved = sessionStorage.getItem(historyStorageKey);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      }
    } catch {
      // Fallback to fresh welcome greeting
    }
    return createInitialMessages();
  });

  const [inputValue, setInputValue] = useState('');
  const [isThinking, setIsThinking] = useState(false);
  const [isSlowResponse, setIsSlowResponse] = useState(false);
  const [isMinimized, setIsMinimized] = useState(false);
  const [showNewChatConfirm, setShowNewChatConfirm] = useState(false);

  const isSendingRef = useRef(false);
  const activeRequestEpochRef = useRef(0);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const speakRef = useRef<(text: string) => void>(() => {});
  const stopSpeakingRef = useRef<() => void>(() => {});

  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  const languageRef = useRef(language);
  languageRef.current = language;

  const onAppointmentBookedRef = useRef(onAppointmentBooked);
  onAppointmentBookedRef.current = onAppointmentBooked;

  const onAppointmentCancelledRef = useRef(onAppointmentCancelled);
  onAppointmentCancelledRef.current = onAppointmentCancelled;

  useEffect(() => {
    try {
      sessionStorage.setItem(historyStorageKey, JSON.stringify(messages));
    } catch {
      // Ignore storage quota errors
    }
  }, [messages, historyStorageKey]);

  useEffect(() => {
    try {
      sessionStorage.setItem(sessionStorageKey, sessionId);
    } catch {
      // Ignore storage quota errors
    }
  }, [sessionId, sessionStorageKey]);

  // Auto-resize composer textarea cleanly
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
  }, [inputValue, isMinimized]);

  // Show a gentle waking-up hint when Render's free-tier service takes longer to respond
  useEffect(() => {
    if (!isThinking) {
      setIsSlowResponse(false);
      return;
    }
    const timerId = window.setTimeout(() => {
      setIsSlowResponse(true);
    }, 4500);
    return () => {
      window.clearTimeout(timerId);
    };
  }, [isThinking]);

  const submitToAgent = useCallback(
    async (rawText: string, mode: 'text' | 'voice', isRetry = false) => {
      const trimmed = rawText.trim();
      if (!trimmed || isSendingRef.current) return;

      // Cancel any ongoing AI speech before starting a new turn
      stopSpeakingRef.current();
      isSendingRef.current = true;
      setIsThinking(true);
      const requestEpoch = activeRequestEpochRef.current;
      const activeSessionId = sessionIdRef.current;

      if (!isRetry) {
        const now = new Date();
        const patientMsg: AppointmentAgentMessage = {
          id: `patient-${now.getTime()}-${Math.random().toString(36).slice(2, 6)}`,
          sender: 'patient',
          text: trimmed,
          timestamp: formatMessageTime(now),
          inputMode: mode,
        };
        setMessages((prev) => [...prev, patientMsg]);
        if (mode === 'text') {
          setInputValue('');
        }
      }

      try {
        const response = await sendAppointmentAgentMessage({
          message: trimmed,
          sessionId: activeSessionId,
          language: languageRef.current,
          mode,
        });

        // Ignore stale response if the user started a new chat while waiting
        if (activeRequestEpochRef.current !== requestEpoch) return;

        if (response.sessionId && response.sessionId !== sessionIdRef.current) {
          sessionIdRef.current = response.sessionId;
          setSessionId(response.sessionId);
        }

        if (response.success && response.reply) {
          const aiMsg: AppointmentAgentMessage = {
            id: `ai-${Date.now()}`,
            sender: 'ai',
            text: response.reply,
            timestamp: formatMessageTime(),
          };
          setMessages((prev) => [...prev, aiMsg]);
          speakRef.current(response.reply);
          if (
            response.appointment &&
            typeof response.appointment.appointment_id === 'string'
          ) {
            onAppointmentBookedRef.current?.(response.appointment);
          }
          if (
            response.cancelledAppointment &&
            typeof response.cancelledAppointment.appointment_id === 'string'
          ) {
            onAppointmentCancelledRef.current?.(response.cancelledAppointment);
          }
        } else {
          const errorText =
            response.error ||
            "I couldn't reach the appointment assistant right now. Please try again.";
          const errMsg: AppointmentAgentMessage = {
            id: `ai-err-${Date.now()}`,
            sender: 'ai',
            text: errorText,
            timestamp: formatMessageTime(),
            isError: true,
            retryText: trimmed,
            retryMode: mode,
          };
          setMessages((prev) => [...prev, errMsg]);
        }
      } catch {
        if (activeRequestEpochRef.current !== requestEpoch) return;
        const errMsg: AppointmentAgentMessage = {
          id: `ai-err-${Date.now()}`,
          sender: 'ai',
          text: 'Something went wrong while contacting the appointment assistant. Please retry.',
          timestamp: formatMessageTime(),
          isError: true,
          retryText: trimmed,
          retryMode: mode,
        };
        setMessages((prev) => [...prev, errMsg]);
      } finally {
        if (activeRequestEpochRef.current === requestEpoch) {
          isSendingRef.current = false;
          setIsThinking(false);
        }
      }
    },
    []
  );

  const handleVoiceTranscript = useCallback(
    (transcript: string) => {
      submitToAgent(transcript, 'voice');
    },
    [submitToAgent]
  );

  const handleUserSpeechFinal = useCallback((transcript: string) => {
    const clean = transcript.trim();
    if (!clean) return;
    const now = new Date();
    const timeLabel = formatMessageTime(now);
    setMessages((prev) => {
      const last = prev[prev.length - 1];
      if (
        last &&
        last.sender === 'patient' &&
        last.text.trim().toLowerCase() === clean.toLowerCase()
      ) {
        return prev;
      }
      const patientMsg: AppointmentAgentMessage = {
        id: `patient-voice-${now.getTime()}-${Math.random().toString(36).slice(2, 6)}`,
        sender: 'patient',
        text: clean,
        timestamp: timeLabel,
        inputMode: 'voice',
      };
      return [...prev, patientMsg];
    });
  }, []);

  const handleAssistantSpeechFinal = useCallback((replyText: string) => {
    const clean = replyText.trim();
    if (!clean) return;
    const now = new Date();
    const timeLabel = formatMessageTime(now);
    setMessages((prev) => {
      const last = prev[prev.length - 1];
      if (
        last &&
        last.sender === 'ai' &&
        last.text.trim().toLowerCase() === clean.toLowerCase()
      ) {
        return prev;
      }
      const aiMsg: AppointmentAgentMessage = {
        id: `ai-voice-${now.getTime()}-${Math.random().toString(36).slice(2, 6)}`,
        sender: 'ai',
        text: clean,
        timestamp: timeLabel,
      };
      return [...prev, aiMsg];
    });
  }, []);

  const handleLangGraphVoiceTurn = useCallback(
    (turn: LangGraphVoiceTurn) => {
      if (turn.sessionId && turn.sessionId !== sessionIdRef.current) {
        sessionIdRef.current = turn.sessionId;
        setSessionId(turn.sessionId);
      }
      if (turn.userMessage) {
        handleUserSpeechFinal(turn.userMessage);
      }
      if (turn.agentReply) {
        handleAssistantSpeechFinal(turn.agentReply);
      }
    },
    [handleAssistantSpeechFinal, handleUserSpeechFinal]
  );

  const {
    isListening,
    isSpeechDetected,
    isTranscribing,
    isSpeaking,
    isConnecting,
    isConnected,
    isMuted,
    interimTranscript,
    liveAssistantTranscript,
    voiceError,
    isRecognitionSupported,
    startListening,
    stopListening,
    speak,
    stopSpeaking,
    toggleMute,
    clearVoiceError,
    sendTextContext,
  } = useAppointmentVoice({
    language,
    sessionId,
    onTranscriptReady: handleVoiceTranscript,
    onUserSpeechFinal: handleUserSpeechFinal,
    onAssistantSpeechFinal: handleAssistantSpeechFinal,
    onLangGraphTurn: handleLangGraphVoiceTurn,
    onAppointmentBooked: (apt) => {
      onAppointmentBookedRef.current?.(apt);
    },
    onAppointmentCancelled: (apt) => {
      onAppointmentCancelledRef.current?.(apt);
    },
  });

  speakRef.current = speak;
  stopSpeakingRef.current = stopSpeaking;

  const isBusy = isThinking || isTranscribing || isConnecting;
  const hasConversationMessages = messages.some((m) => m.sender === 'patient');

  const voiceState: AgentVoiceState = isBusy
    ? 'thinking'
    : isSpeaking
    ? 'speaking'
    : isListening
    ? 'listening'
    : 'idle';

  useEffect(() => {
    if (!isMinimized) {
      messagesEndRef.current?.scrollIntoView({ behavior: prefersReducedMotion ? 'auto' : 'smooth' });
    }
  }, [
    messages,
    interimTranscript,
    liveAssistantTranscript,
    isThinking,
    isTranscribing,
    isConnecting,
    isMinimized,
    prefersReducedMotion,
  ]);

  const sendTypedMessage = () => {
    const trimmed = inputValue.trim();
    if (!trimmed || isThinking || isTranscribing) return;
    if (isConnected) {
      sendTextContext(trimmed);
    }
    submitToAgent(trimmed, 'text');
    textareaRef.current?.focus();
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    sendTypedMessage();
  };

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      sendTypedMessage();
    }
  };

  const handleRetryMessage = useCallback(
    (retryText: string, retryMode: 'text' | 'voice') => {
      if (isBusy) return;
      submitToAgent(retryText, retryMode, true);
    },
    [isBusy, submitToAgent]
  );

  const handleQuickPrompt = (prompt: string) => {
    if (isBusy) return;
    if (isListening) {
      stopListening(true);
    }
    submitToAgent(prompt, 'text');
  };

  const executeStartNewChat = useCallback(() => {
    activeRequestEpochRef.current += 1;
    isSendingRef.current = false;
    setIsThinking(false);
    stopListening(true);
    stopSpeaking();
    clearVoiceError();

    const freshSessionId = createAgentSessionId();
    sessionIdRef.current = freshSessionId;
    setSessionId(freshSessionId);
    setMessages(createInitialMessages());
    setInputValue('');
    setShowNewChatConfirm(false);
    setIsMinimized(false);

    try {
      sessionStorage.setItem(sessionStorageKey, freshSessionId);
    } catch {
      // Ignore storage errors
    }

    requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }, [clearVoiceError, sessionStorageKey, stopListening, stopSpeaking]);

  const handleNewChatClick = () => {
    if (hasConversationMessages) {
      setShowNewChatConfirm(true);
      return;
    }
    executeStartNewChat();
  };

  // Close confirmation modal cleanly on Escape
  useEffect(() => {
    if (!showNewChatConfirm) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowNewChatConfirm(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showNewChatConfirm]);

  const handleMicClick = () => {
    if (isBusy) return;
    if (isMinimized) setIsMinimized(false);
    if (isListening) {
      stopListening(false);
    } else {
      startListening();
    }
  };

  const handleOrbClick = () => {
    if (voiceState === 'thinking') return;
    if (voiceState === 'speaking') {
      stopSpeaking();
      return;
    }
    if (voiceState === 'listening') {
      stopListening(false);
      return;
    }
    startListening();
  };

  const handleBackNavigation = () => {
    activeRequestEpochRef.current += 1;
    stopListening(true);
    stopSpeaking();
    onBackToDashboard();
  };

  return (
    <section
      aria-label="MediAI Appointment Assistant"
      className="w-full max-w-4xl mx-auto flex flex-col"
    >
      {/* Top Back Navigation */}
      <div className="mb-3.5 flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={handleBackNavigation}
          className="inline-flex items-center gap-2 px-3.5 py-2 min-h-[40px] rounded-xl bg-white border border-[#DCE5EC] text-sm font-medium text-[#172B4D] hover:bg-[#ECFDF5] hover:text-[#047857] hover:border-emerald-300 transition-colors cursor-pointer whitespace-nowrap shrink-0 shadow-[0_1px_2px_rgba(15,23,42,0.04)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#059669]"
        >
          <ArrowLeft size={16} />
          <span>Back to Dashboard</span>
        </button>
      </div>

      {/* Main Healthcare AI Chat Window */}
      <div
        className={`bg-white border border-[#DCE5EC] rounded-3xl shadow-[0_12px_40px_rgba(15,23,42,0.08)] flex flex-col overflow-hidden relative transition-all ${
          isMinimized ? 'h-auto' : 'h-[calc(100vh-12rem)] min-h-[580px] max-h-[820px]'
        }`}
      >
        {/* Clean Modern Header */}
        <header className="px-4 sm:px-6 py-3.5 bg-white border-b border-[#DCE5EC] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#0D9488] to-[#059669] flex items-center justify-center text-white shadow-sm shrink-0">
              <Stethoscope size={19} />
            </div>
            <div className="min-w-0">
              <h1 className="text-[15.5px] sm:text-base font-semibold text-[#172B4D] tracking-tight truncate">
                MediAI Appointment Assistant
              </h1>
              <p className="flex items-center gap-1.5 text-xs font-medium text-[#0F766E]">
                <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                <span>AI Assistant Online</span>
              </p>
            </div>
          </div>

          {/* Functional Header Controls */}
          <div className="flex items-center gap-1.5 shrink-0">
            <label htmlFor="voice-language-select" className="sr-only">
              Voice language
            </label>
            <select
              id="voice-language-select"
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
              title="Voice conversation language"
              aria-label="Voice conversation language"
              className="hidden sm:block h-10 px-2.5 rounded-xl border border-[#DCE5EC] bg-white hover:bg-[#F8FAFC] text-xs font-medium text-[#172B4D] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D9488]"
            >
              {SUPPORTED_VOICE_LANGUAGES.map((opt) => (
                <option key={opt.code} value={opt.code}>
                  {opt.label}
                </option>
              ))}
            </select>

            {isSpeaking && (
              <button
                type="button"
                onClick={stopSpeaking}
                aria-label="Stop speaking"
                title="Stop speaking"
                className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] rounded-xl bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
              >
                <Square size={11} className="fill-current" />
                <span className="hidden sm:inline">Stop</span>
              </button>
            )}

            <button
              type="button"
              onClick={toggleMute}
              aria-pressed={isMuted}
              aria-label={isMuted ? 'Unmute AI voice responses' : 'Mute AI voice responses'}
              title={isMuted ? 'Unmute voice responses' : 'Mute voice responses'}
              className={`inline-flex items-center justify-center gap-1.5 w-10 sm:w-auto sm:px-3 py-2 min-h-[40px] rounded-xl border text-xs font-medium transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D9488] ${
                isMuted
                  ? 'bg-[#F8FAFC] border-[#DCE5EC] text-[#526581] hover:bg-slate-100'
                  : 'bg-[#ECFDF5] border-emerald-200/80 text-[#047857] hover:bg-emerald-100/70'
              }`}
            >
              {isMuted ? <VolumeX size={15} /> : <Volume2 size={15} />}
              <span className="hidden sm:inline">{isMuted ? 'Muted' : 'Voice On'}</span>
            </button>

            <button
              type="button"
              onClick={handleNewChatClick}
              aria-label="Start New Chat"
              title="Start New Chat"
              className="w-10 h-10 rounded-xl border border-[#DCE5EC] bg-white hover:bg-[#F0FDFA] hover:border-teal-300 text-[#526581] hover:text-[#0F766E] flex items-center justify-center transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D9488]"
            >
              <RefreshCw size={16} />
            </button>

            <button
              type="button"
              onClick={() => setIsMinimized((prev) => !prev)}
              aria-expanded={!isMinimized}
              aria-label={isMinimized ? 'Expand chat window' : 'Minimize chat window'}
              title={isMinimized ? 'Expand chat window' : 'Minimize chat window'}
              className="w-10 h-10 rounded-xl border border-[#DCE5EC] bg-white hover:bg-[#F8FAFC] text-[#526581] hover:text-[#172B4D] flex items-center justify-center transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D9488]"
            >
              {isMinimized ? <Maximize2 size={15} /> : <Minus size={16} />}
            </button>

            <button
              type="button"
              onClick={handleBackNavigation}
              aria-label="Close appointment assistant"
              title="Close appointment assistant"
              className="w-10 h-10 rounded-xl border border-[#DCE5EC] bg-white hover:bg-rose-50 hover:border-rose-200 text-[#526581] hover:text-rose-700 flex items-center justify-center transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
            >
              <X size={16} />
            </button>
          </div>
        </header>

        {!isMinimized && (
          <>
            {/* Compact Voice Assistant Strip */}
            <div className="border-b border-[#E6EDF2] bg-gradient-to-r from-[#F0FDFA] via-[#F8FAFC] to-[#F0F9FF] shrink-0">
              <VoiceAgentOrb
                voiceState={voiceState}
                isSpeechDetected={isSpeechDetected}
                interimTranscript={interimTranscript}
                statusHint={
                  isConnecting
                    ? 'Connecting to MediAI real-time voice...'
                    : isTranscribing
                    ? 'Syncing with appointment workflow...'
                    : isThinking && isSlowResponse
                    ? 'Waking up the appointment assistant — first reply may take up to a minute...'
                    : isConnected
                    ? 'Live voice active — speak naturally or interrupt anytime'
                    : undefined
                }
                onOrbClick={handleOrbClick}
                onStopSpeaking={stopSpeaking}
              />
            </div>

            {/* Scrollable Conversation Area */}
            <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-5 space-y-4 bg-[#F5F8FA]">
              <AnimatePresence initial={false}>
                {messages.map((msg) => (
                  <MessageBubble
                    key={msg.id}
                    message={msg}
                    onRetry={handleRetryMessage}
                    isBusy={isBusy}
                    reducedMotion={prefersReducedMotion}
                  />
                ))}

                {interimTranscript && (
                  <motion.div
                    key="interim-transcript"
                    initial={prefersReducedMotion ? false : { opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="flex flex-col items-end"
                  >
                    <div className="max-w-[84%] sm:max-w-[75%] px-4 py-2.5 text-sm leading-relaxed rounded-2xl rounded-br-md border border-dashed border-emerald-400 bg-[#ECFDF5] text-[#065F46]">
                      <p className="italic break-words">{interimTranscript}</p>
                    </div>
                    <span className="mt-1 px-1 text-[11px] text-[#059669] flex items-center gap-1">
                      <Mic size={10} aria-hidden="true" />
                      <span>Listening...</span>
                    </span>
                  </motion.div>
                )}

                {liveAssistantTranscript && (
                  <motion.div
                    key="live-assistant-transcript"
                    initial={prefersReducedMotion ? false : { opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="flex items-end gap-2.5 justify-start"
                    aria-live="polite"
                  >
                    <div
                      aria-hidden="true"
                      className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 mb-5 border bg-[#ECFDF5] border-teal-200/80 text-[#0D9488]"
                    >
                      <Stethoscope size={15} />
                    </div>
                    <div className="flex flex-col max-w-[84%] sm:max-w-[75%] items-start">
                      <div className="px-4 py-3 text-[14.5px] leading-relaxed bg-white text-[#172B4D] border border-dashed border-teal-300 rounded-2xl rounded-bl-md shadow-[0_1px_3px_rgba(15,23,42,0.04)]">
                        <p className="whitespace-pre-wrap break-words">{liveAssistantTranscript}</p>
                      </div>
                      <span className="mt-1 px-1 text-[11px] text-[#0F766E] flex items-center gap-1.5">
                        <Volume2 size={10} aria-hidden="true" />
                        <span>MediAI is speaking...</span>
                      </span>
                    </div>
                  </motion.div>
                )}

                {isBusy && !liveAssistantTranscript && (
                  <TypingIndicator
                    key="typing-indicator"
                    label={
                      isConnecting
                        ? 'Connecting live voice...'
                        : isTranscribing
                        ? 'Updating appointment workflow...'
                        : isSlowResponse
                        ? 'Waking up the appointment assistant — this may take up to a minute on first load...'
                        : 'MediAI is thinking...'
                    }
                    reducedMotion={prefersReducedMotion}
                  />
                )}
              </AnimatePresence>

              {/* Helpful Quick Prompts on Fresh Conversation */}
              {!hasConversationMessages && !isBusy && (
                <div className="pt-2 pl-10 flex flex-wrap gap-2">
                  {QUICK_PROMPTS.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => handleQuickPrompt(prompt)}
                      className="px-3.5 py-2 min-h-[38px] rounded-xl bg-white hover:bg-[#ECFDF5] border border-[#DCE5EC] hover:border-teal-300 text-xs font-medium text-[#172B4D] hover:text-[#047857] transition-colors cursor-pointer shadow-[0_1px_2px_rgba(15,23,42,0.03)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D9488]"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              )}

              <div ref={messagesEndRef} />
            </div>

            {/* Voice Error / Permission Notice */}
            <AnimatePresence>
              {voiceError && (
                <motion.div
                  initial={prefersReducedMotion ? false : { opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={prefersReducedMotion ? undefined : { opacity: 0, y: 4 }}
                  role="alert"
                  className="mx-4 sm:mx-6 mt-2.5 px-3.5 py-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-center justify-between gap-2 shrink-0"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <AlertCircle size={15} className="text-amber-600 shrink-0" />
                    <span className="leading-snug">{voiceError}</span>
                  </div>
                  <button
                    type="button"
                    onClick={clearVoiceError}
                    aria-label="Dismiss voice notice"
                    className="p-1 rounded-md text-amber-700 hover:text-amber-900 hover:bg-amber-100 transition-colors cursor-pointer shrink-0"
                  >
                    <X size={14} />
                  </button>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Modern Rounded Composer */}
            <div className="px-4 sm:px-6 pt-3 pb-3.5 border-t border-[#DCE5EC] bg-white shrink-0 space-y-2">
              <form
                onSubmit={handleFormSubmit}
                className="flex items-end gap-2 p-1.5 rounded-2xl bg-[#F8FAFC] border border-[#DCE5EC] focus-within:border-[#0D9488] focus-within:ring-2 focus-within:ring-teal-500/15 transition-all"
              >
                <button
                  type="button"
                  onClick={handleMicClick}
                  disabled={isBusy}
                  aria-pressed={isListening}
                  aria-label={
                    !isRecognitionSupported
                      ? 'Microphone unavailable in this browser'
                      : isListening
                      ? 'Stop listening'
                      : 'Speak to MediAI Appointment Assistant'
                  }
                  title={
                    !isRecognitionSupported
                      ? 'Voice input not supported in this browser'
                      : isListening
                      ? 'Stop listening'
                      : 'Speak your message'
                  }
                  className={`w-10 h-10 rounded-xl flex items-center justify-center border transition-all cursor-pointer shrink-0 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#059669] ${
                    isListening
                      ? 'bg-[#059669] text-white border-[#047857] shadow-sm shadow-emerald-600/30'
                      : !isRecognitionSupported
                      ? 'bg-slate-100 text-slate-400 border-slate-200'
                      : 'bg-white text-[#0F766E] border-[#DCE5EC] hover:bg-[#ECFDF5] hover:border-teal-300'
                  }`}
                >
                  {!isRecognitionSupported ? (
                    <MicOff size={18} />
                  ) : isListening ? (
                    <Square size={14} className="fill-current" />
                  ) : (
                    <Mic size={18} />
                  )}
                </button>

                <label htmlFor="appointment-agent-input" className="sr-only">
                  Message MediAI Appointment Assistant
                </label>
                <textarea
                  ref={textareaRef}
                  id="appointment-agent-input"
                  rows={1}
                  value={inputValue}
                  onChange={(e) => setInputValue(e.target.value)}
                  onKeyDown={handleTextareaKeyDown}
                  disabled={isBusy}
                  placeholder={
                    isTranscribing
                      ? 'Transcribing your voice...'
                      : isListening
                      ? 'Listening to your voice...'
                      : 'Describe your appointment needs...'
                  }
                  className="flex-1 min-h-[40px] max-h-[128px] px-2.5 py-2 bg-transparent text-sm text-[#172B4D] placeholder-[#64748B] resize-none focus:outline-none leading-relaxed disabled:opacity-60"
                />

                <button
                  type="submit"
                  disabled={!inputValue.trim() || isBusy}
                  aria-label="Send message"
                  title="Send message (Enter)"
                  className="inline-flex items-center justify-center gap-1.5 px-4 h-10 rounded-xl bg-gradient-to-r from-[#0D9488] to-[#059669] hover:from-[#0F766E] hover:to-[#047857] disabled:from-slate-200 disabled:to-slate-200 disabled:text-slate-400 text-white text-sm font-semibold transition-all cursor-pointer disabled:cursor-not-allowed whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#059669]"
                >
                  <span className="hidden sm:inline">Send</span>
                  <Send size={15} />
                </button>
              </form>

              <p className="text-[11px] text-[#64748B] text-center">
                Enter to send · Shift + Enter for new line · For emergencies, please contact emergency services immediately.
              </p>
            </div>
          </>
        )}

        {/* Confirmation Dialog for Starting a New Chat */}
        <AnimatePresence>
          {showNewChatConfirm && (
            <motion.div
              initial={prefersReducedMotion ? false : { opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={prefersReducedMotion ? undefined : { opacity: 0 }}
              className="absolute inset-0 z-30 bg-slate-900/35 backdrop-blur-[2px] flex items-center justify-center p-4"
              role="dialog"
              aria-modal="true"
              aria-labelledby="new-chat-dialog-title"
              onClick={() => setShowNewChatConfirm(false)}
            >
              <motion.div
                initial={prefersReducedMotion ? false : { opacity: 0, scale: 0.96, y: 6 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={prefersReducedMotion ? undefined : { opacity: 0, scale: 0.96 }}
                transition={{ duration: 0.16 }}
                className="w-full max-w-sm bg-white border border-[#DCE5EC] rounded-2xl p-6 shadow-xl"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="w-10 h-10 rounded-xl bg-[#F0FDFA] border border-teal-200/80 text-[#0F766E] flex items-center justify-center mb-3.5">
                  <RefreshCw size={18} />
                </div>
                <h2
                  id="new-chat-dialog-title"
                  className="text-base font-semibold text-[#172B4D]"
                >
                  Start a new conversation?
                </h2>
                <p className="mt-1.5 text-sm text-[#526581] leading-relaxed">
                  This clears the current messages and opens a fresh session with the appointment assistant.
                </p>
                <div className="mt-5 flex items-center justify-end gap-2.5">
                  <button
                    type="button"
                    onClick={() => setShowNewChatConfirm(false)}
                    className="px-4 py-2 min-h-[40px] rounded-xl bg-white hover:bg-[#F8FAFC] border border-[#DCE5EC] text-sm font-medium text-[#172B4D] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D9488]"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={executeStartNewChat}
                    className="px-4 py-2 min-h-[40px] rounded-xl bg-gradient-to-r from-[#0D9488] to-[#059669] hover:from-[#0F766E] hover:to-[#047857] text-white text-sm font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#059669]"
                  >
                    Start New Chat
                  </button>
                </div>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </section>
  );
};
