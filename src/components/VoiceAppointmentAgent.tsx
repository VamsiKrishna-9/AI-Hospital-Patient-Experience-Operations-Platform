/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Mic,
  MicOff,
  Volume2,
  VolumeX,
  Send,
  X,
  Calendar,
  Clock,
  Stethoscope,
  Star,
  CheckCircle2,
  AlertCircle,
  RotateCcw,
  Loader2,
  Building2,
  MessageSquare,
  AudioLines,
  Hand,
  Globe,
} from 'lucide-react';
import { voiceBookingService } from '../services/voiceBookingService';
import type {
  RankedDoctorCandidate,
  VoiceBookingConfirmationSummary,
  VoiceBookingMessage,
  VoiceBookingRequirements,
  VoiceBookingTurnResponse,
} from '../types/voiceBooking';
import type { AppointmentRecord, NotificationItem } from '../types/patient';

interface VoiceAppointmentAgentProps {
  isOpen: boolean;
  onClose: () => void;
  onBookingConfirmed: (appointment: AppointmentRecord, notification?: NotificationItem | null) => void;
  patientName?: string;
}

type VoiceEngineState = 'idle' | 'listening' | 'processing' | 'speaking' | 'error';

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: {
      isFinal: boolean;
      [altIndex: number]: { transcript: string };
    };
  };
}

interface SpeechRecognitionErrorEventLike {
  error: string;
  message?: string;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

const SUPPORTED_LANGUAGES = [
  { code: 'en-US', label: 'English (US)' },
  { code: 'en-GB', label: 'English (UK)' },
  { code: 'en-IN', label: 'English (IN)' },
];

const EMPTY_REQUIREMENTS: VoiceBookingRequirements = {
  specialty: null,
  department: null,
  appointmentDate: null,
  dateLabel: null,
  timePeriod: null,
  preferredTime: null,
  preferredTimeWindowStart: null,
  preferredTimeWindowEnd: null,
  preferredDoctorName: null,
  genderPreference: null,
  reason: null,
  consultationType: 'In-Person',
};

const WAVEFORM_BAR_COUNT = 18;

function getSpeechRecognitionConstructor(): (new () => SpeechRecognitionLike) | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as Record<string, unknown>;
  return (w.SpeechRecognition || w.webkitSpeechRecognition || null) as
    | (new () => SpeechRecognitionLike)
    | null;
}

function formatSlot12Hour(slot: string | null | undefined): string {
  if (!slot) return '';
  const match = slot.match(/^(\d{1,2}):(\d{2})/);
  if (!match) return slot;
  const h = Number(match[1]);
  const m = Number(match[2]);
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

export const VoiceAppointmentAgent: React.FC<VoiceAppointmentAgentProps> = ({
  isOpen,
  onClose,
  onBookingConfirmed,
  patientName,
}) => {
  // Session & conversation state
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [language, setLanguage] = useState<string>('en-US');
  const [messages, setMessages] = useState<VoiceBookingMessage[]>([]);
  const [stage, setStage] = useState<VoiceBookingTurnResponse['stage']>('collecting_requirements');
  const [requirements, setRequirements] = useState<VoiceBookingRequirements>(EMPTY_REQUIREMENTS);
  const [recommendedDoctor, setRecommendedDoctor] = useState<RankedDoctorCandidate | null>(null);
  const [pendingConfirmation, setPendingConfirmation] =
    useState<VoiceBookingConfirmationSummary | null>(null);
  const [confirmedAppointment, setConfirmedAppointment] = useState<AppointmentRecord | null>(null);
  const [isInitializing, setIsInitializing] = useState(false);

  // Voice & audio state
  const [voiceState, setVoiceState] = useState<VoiceEngineState>('idle');
  const [voiceModeActive, setVoiceModeActive] = useState(false);
  const [ttsMuted, setTtsMuted] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState('');
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [waveformLevels, setWaveformLevels] = useState<number[]>(
    Array(WAVEFORM_BAR_COUNT).fill(0.14)
  );
  const [speechSupported] = useState<boolean>(() => Boolean(getSpeechRecognitionConstructor()));

  // Text input fallback state
  const [textInput, setTextInput] = useState('');
  const [isSending, setIsSending] = useState(false);

  // Mutable refs for real-time audio & recognition lifecycle (avoids stale closures)
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);
  const voiceModeActiveRef = useRef(false);
  const isSpeakingRef = useRef(false);
  const isProcessingRef = useRef(false);
  const sessionIdRef = useRef<string | null>(null);
  const languageRef = useRef<string>('en-US');
  const ttsMutedRef = useRef<boolean>(false);
  const lastUtteranceRef = useRef<string>('');
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const textInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    languageRef.current = language;
  }, [language]);

  useEffect(() => {
    ttsMutedRef.current = ttsMuted;
  }, [ttsMuted]);

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, interimTranscript, recommendedDoctor, confirmedAppointment]);

  // Stop audio analyser & release microphone stream cleanly
  const stopAudioMeter = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
    }
    if (audioContextRef.current) {
      audioContextRef.current.close().catch(() => {});
      audioContextRef.current = null;
    }
    analyserRef.current = null;
    setWaveformLevels(Array(WAVEFORM_BAR_COUNT).fill(0.14));
  }, []);

  // Stop speech recognition safely
  const stopRecognition = useCallback(() => {
    const rec = recognitionRef.current;
    if (rec) {
      rec.onstart = null;
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.abort();
      } catch {
        // Ignore already-stopped recognition
      }
      recognitionRef.current = null;
    }
    setInterimTranscript('');
  }, []);

  // Cancel TTS immediately
  const stopSpeaking = useCallback(() => {
    isSpeakingRef.current = false;
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore
      }
    }
  }, []);

  // Full voice shutdown (never leaves mic open)
  const deactivateVoice = useCallback(() => {
    voiceModeActiveRef.current = false;
    setVoiceModeActive(false);
    stopRecognition();
    stopSpeaking();
    stopAudioMeter();
    setVoiceState('idle');
  }, [stopAudioMeter, stopRecognition, stopSpeaking]);

  // Start real-time microphone waveform using Web Audio API (only called after explicit user gesture)
  const startAudioMeter = useCallback(async (): Promise<boolean> => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      return false;
    }
    try {
      if (mediaStreamRef.current) {
        return true;
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!voiceModeActiveRef.current || !mountedRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return false;
      }
      mediaStreamRef.current = stream;

      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 64;
        analyser.smoothingTimeConstant = 0.72;
        source.connect(analyser);
        audioContextRef.current = ctx;
        analyserRef.current = analyser;

        const freqData = new Uint8Array(analyser.frequencyBinCount);
        const tick = () => {
          if (!analyserRef.current || !voiceModeActiveRef.current) return;
          analyserRef.current.getByteFrequencyData(freqData);
          const nextLevels: number[] = [];
          for (let i = 0; i < WAVEFORM_BAR_COUNT; i++) {
            const idx = Math.min(freqData.length - 1, Math.floor((i / WAVEFORM_BAR_COUNT) * freqData.length));
            const normalized = Math.max(0.14, Math.min(1, freqData[idx] / 190));
            nextLevels.push(normalized);
          }
          setWaveformLevels(nextLevels);
          rafRef.current = requestAnimationFrame(tick);
        };
        rafRef.current = requestAnimationFrame(tick);
      }
      return true;
    } catch (err: unknown) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setVoiceError(
          'Microphone permission was denied. Allow microphone access to use voice, or type your booking request below.'
        );
      } else {
        setVoiceError(
          'Could not access your microphone. You can retry or complete your booking using text below.'
        );
      }
      setVoiceState('error');
      textInputRef.current?.focus();
      return false;
    }
  }, []);

  // Forward declarations via ref so startListening and speakText can coordinate cleanly
  const startListeningRef = useRef<() => void>(() => {});
  const submitTurnRef = useRef<(utterance: string, inputMode: 'voice' | 'text') => Promise<void>>(
    async () => {}
  );

  // Speak assistant reply via Web Speech Synthesis with echo prevention & continuous re-arm
  const speakReply = useCallback(
    (text: string, continueListeningAfter: boolean) => {
      if (
        ttsMutedRef.current ||
        typeof window === 'undefined' ||
        !('speechSynthesis' in window) ||
        !text.trim()
      ) {
        if (voiceModeActiveRef.current && continueListeningAfter) {
          startListeningRef.current();
        } else {
          setVoiceState('idle');
        }
        return;
      }

      // Suspend recognition while agent speaks so it does not listen to its own voice
      stopRecognition();
      stopSpeaking();

      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = languageRef.current;
      utterance.rate = 1.0;
      utterance.pitch = 1.0;

      const voices = window.speechSynthesis.getVoices();
      const preferredVoice =
        voices.find(
          (v) =>
            v.lang.toLowerCase().startsWith(languageRef.current.toLowerCase()) &&
            /google|natural|samantha|aria|jenny|daniel|karen/i.test(v.name)
        ) ||
        voices.find((v) => v.lang.toLowerCase().startsWith(languageRef.current.slice(0, 2).toLowerCase()));
      if (preferredVoice) {
        utterance.voice = preferredVoice;
      }

      utterance.onstart = () => {
        if (!mountedRef.current) return;
        isSpeakingRef.current = true;
        setVoiceState('speaking');
      };

      const finishSpeaking = () => {
        if (!mountedRef.current) return;
        isSpeakingRef.current = false;
        if (voiceModeActiveRef.current && continueListeningAfter && !isProcessingRef.current) {
          setTimeout(() => {
            if (voiceModeActiveRef.current && !isSpeakingRef.current && !isProcessingRef.current) {
              startListeningRef.current();
            }
          }, 260);
        } else if (!isProcessingRef.current) {
          setVoiceState('idle');
        }
      };

      utterance.onend = finishSpeaking;
      utterance.onerror = finishSpeaking;

      isSpeakingRef.current = true;
      setVoiceState('speaking');
      window.speechSynthesis.speak(utterance);
    },
    [stopRecognition, stopSpeaking]
  );

  // Start a single speech-to-text listening turn (re-arms automatically while voice mode is active)
  const startListening = useCallback(() => {
    const RecognitionCtor = getSpeechRecognitionConstructor();
    if (!RecognitionCtor) {
      voiceModeActiveRef.current = false;
      setVoiceModeActive(false);
      setVoiceError(
        'Voice recognition is not supported in this browser. Type your booking details below to continue.'
      );
      setVoiceState('error');
      textInputRef.current?.focus();
      return;
    }

    if (!voiceModeActiveRef.current || isSpeakingRef.current || isProcessingRef.current) {
      return;
    }

    stopRecognition();

    const recognition = new RecognitionCtor();
    recognition.lang = languageRef.current;
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    recognitionRef.current = recognition;

    let finalBuffer = '';

    recognition.onstart = () => {
      if (!mountedRef.current) return;
      setVoiceError(null);
      setInterimTranscript('');
      setVoiceState('listening');
    };

    recognition.onresult = (event: SpeechRecognitionEventLike) => {
      if (!mountedRef.current) return;
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const chunk = event.results[i][0]?.transcript || '';
        if (event.results[i].isFinal) {
          finalBuffer += `${chunk} `;
        } else {
          interim += chunk;
        }
      }
      setInterimTranscript((finalBuffer + interim).trim());
    };

    recognition.onerror = (event: SpeechRecognitionErrorEventLike) => {
      if (!mountedRef.current) return;
      const errCode = event.error || 'unknown';
      if (errCode === 'aborted') {
        return;
      }
      if (errCode === 'no-speech') {
        // Patient paused quietly — keep listening if voice mode is still active
        return;
      }
      if (errCode === 'not-allowed' || errCode === 'service-not-allowed') {
        voiceModeActiveRef.current = false;
        setVoiceModeActive(false);
        stopAudioMeter();
        setVoiceError(
          'Microphone permission was denied. Enable microphone access or type your message below.'
        );
        setVoiceState('error');
        textInputRef.current?.focus();
        return;
      }
      if (errCode === 'audio-capture' || errCode === 'network') {
        voiceModeActiveRef.current = false;
        setVoiceModeActive(false);
        stopAudioMeter();
        setVoiceError(
          'Voice recognition encountered a connection or microphone error. Retry voice or continue using text below.'
        );
        setVoiceState('error');
        textInputRef.current?.focus();
      }
    };

    recognition.onend = () => {
      if (!mountedRef.current) return;
      recognitionRef.current = null;
      const transcript = finalBuffer.trim();
      setInterimTranscript('');

      if (transcript) {
        void submitTurnRef.current(transcript, 'voice');
        return;
      }

      // If voice mode is still active and nothing was spoken yet, continue listening seamlessly
      if (voiceModeActiveRef.current && !isSpeakingRef.current && !isProcessingRef.current) {
        setTimeout(() => {
          if (voiceModeActiveRef.current && !isSpeakingRef.current && !isProcessingRef.current) {
            startListeningRef.current();
          }
        }, 320);
      } else if (!isSpeakingRef.current && !isProcessingRef.current) {
        setVoiceState('idle');
      }
    };

    try {
      recognition.start();
    } catch {
      setVoiceError('Could not start voice listening. Click retry or use text input below.');
      setVoiceState('error');
    }
  }, [stopAudioMeter, stopRecognition]);

  useEffect(() => {
    startListeningRef.current = startListening;
  }, [startListening]);

  // Send a patient turn (voice or text) to the LangGraph backend
  const submitTurn = useCallback(
    async (rawUtterance: string, inputMode: 'voice' | 'text') => {
      const cleaned = rawUtterance.trim();
      if (!cleaned || isProcessingRef.current) return;

      lastUtteranceRef.current = cleaned;
      isProcessingRef.current = true;
      setIsSending(true);
      setVoiceError(null);
      stopSpeaking();
      stopRecognition();
      setVoiceState('processing');

      const patientMsg: VoiceBookingMessage = {
        id: `local-patient-${Date.now()}`,
        sender: 'patient',
        text: cleaned,
        timestamp: new Date().toISOString(),
        inputMode,
      };
      setMessages((prev) => [...prev, patientMsg]);

      const response = await voiceBookingService.sendTurn({
        sessionId: sessionIdRef.current,
        utterance: cleaned,
        inputMode,
        language: languageRef.current,
      });

      if (!mountedRef.current) return;

      isProcessingRef.current = false;
      setIsSending(false);

      if (response.sessionId) {
        setSessionId(response.sessionId);
        sessionIdRef.current = response.sessionId;
      }

      setStage(response.stage);
      setRequirements(response.requirements);
      setRecommendedDoctor(response.recommendedDoctor);
      setPendingConfirmation(response.pendingConfirmation);

      const assistantMsg: VoiceBookingMessage = {
        id: `assistant-${Date.now()}`,
        sender: 'assistant',
        text: response.reply,
        timestamp: new Date().toISOString(),
        nodeTrace: response.nodeTrace,
      };
      setMessages((prev) => [...prev, assistantMsg]);

      if (response.confirmedAppointment) {
        setConfirmedAppointment(response.confirmedAppointment);
        onBookingConfirmed(response.confirmedAppointment, response.notification);
      }

      if (!response.success) {
        setVoiceError(response.message || 'Unable to process your booking request.');
        setVoiceState('error');
        return;
      }

      const shouldContinue =
        voiceModeActiveRef.current &&
        response.shouldContinueListening &&
        response.stage !== 'booked' &&
        response.stage !== 'declined';

      if (response.stage === 'booked' || response.stage === 'declined') {
        voiceModeActiveRef.current = false;
        setVoiceModeActive(false);
        stopAudioMeter();
      }

      if (inputMode === 'voice' || voiceModeActiveRef.current) {
        speakReply(response.spokenReply || response.reply, shouldContinue);
      } else {
        setVoiceState('idle');
      }
    },
    [onBookingConfirmed, speakReply, stopAudioMeter, stopRecognition, stopSpeaking]
  );

  useEffect(() => {
    submitTurnRef.current = submitTurn;
  }, [submitTurn]);

  // Initialize a fresh backend session when modal opens
  const startNewSession = useCallback(async () => {
    deactivateVoice();
    setIsInitializing(true);
    setVoiceError(null);
    setConfirmedAppointment(null);
    setRecommendedDoctor(null);
    setPendingConfirmation(null);
    setRequirements(EMPTY_REQUIREMENTS);
    setStage('collecting_requirements');
    setMessages([]);

    const res = await voiceBookingService.createSession(languageRef.current);
    if (!mountedRef.current) return;

    setIsInitializing(false);
    if (res.success && res.session) {
      setSessionId(res.session.sessionId);
      sessionIdRef.current = res.session.sessionId;
      setMessages(res.session.messages || []);
      setStage(res.session.stage);
      setRequirements(res.session.requirements || EMPTY_REQUIREMENTS);
    } else {
      setVoiceError(res.message || 'Could not start booking session.');
      setVoiceState('error');
    }
  }, [deactivateVoice]);

  useEffect(() => {
    mountedRef.current = true;
    if (isOpen) {
      void startNewSession();
    }
    return () => {
      mountedRef.current = false;
      deactivateVoice();
      if (sessionIdRef.current) {
        void voiceBookingService.closeSession(sessionIdRef.current);
      }
    };
  }, [isOpen, startNewSession, deactivateVoice]);

  // Explicit microphone button toggle (also supports interrupting the agent while speaking!)
  const handleMicToggle = async () => {
    if (isInitializing || isSending) return;

    // Interruption (barge-in): if the agent is currently speaking, stop TTS and listen right away
    if (voiceState === 'speaking') {
      stopSpeaking();
      voiceModeActiveRef.current = true;
      setVoiceModeActive(true);
      const meterOk = await startAudioMeter();
      if (meterOk) {
        startListening();
      }
      return;
    }

    if (voiceModeActive) {
      deactivateVoice();
      return;
    }

    if (!speechSupported) {
      setVoiceError(
        'Voice recognition is not supported in this browser. Use the text input below to book your appointment.'
      );
      setVoiceState('error');
      textInputRef.current?.focus();
      return;
    }

    setVoiceError(null);
    voiceModeActiveRef.current = true;
    setVoiceModeActive(true);
    const meterOk = await startAudioMeter();
    if (!meterOk) {
      voiceModeActiveRef.current = false;
      setVoiceModeActive(false);
      return;
    }
    startListening();
  };

  // Explicit interrupt button while agent is speaking
  const handleInterruptAndSpeak = async () => {
    stopSpeaking();
    voiceModeActiveRef.current = true;
    setVoiceModeActive(true);
    const meterOk = await startAudioMeter();
    if (meterOk) {
      startListening();
    }
  };

  const handleTextSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = textInput.trim();
    if (!cleaned || isSending) return;
    setTextInput('');
    await submitTurn(cleaned, 'text');
  };

  const handleClose = () => {
    deactivateVoice();
    if (sessionIdRef.current) {
      void voiceBookingService.closeSession(sessionIdRef.current);
      sessionIdRef.current = null;
      setSessionId(null);
    }
    onClose();
  };

  if (!isOpen) return null;

  // Build captured requirement summary items (clean typographic separator — no pill clutter)
  const capturedSummaryParts: string[] = [];
  if (requirements.specialty) capturedSummaryParts.push(requirements.specialty);
  if (requirements.dateLabel || requirements.appointmentDate) {
    capturedSummaryParts.push(requirements.dateLabel || requirements.appointmentDate || '');
  }
  if (requirements.preferredTime) {
    capturedSummaryParts.push(formatSlot12Hour(requirements.preferredTime));
  } else if (requirements.timePeriod && requirements.timePeriod !== 'any') {
    capturedSummaryParts.push(
      requirements.timePeriod.charAt(0).toUpperCase() + requirements.timePeriod.slice(1)
    );
  }
  if (requirements.preferredDoctorName) {
    capturedSummaryParts.push(requirements.preferredDoctorName);
  }

  const stateMeta: Record<
    VoiceEngineState,
    { label: string; helper: string; colorClass: string }
  > = {
    idle: {
      label: 'Ready',
      helper: 'Tap the microphone to speak, or type your request below.',
      colorClass: 'text-[#526581]',
    },
    listening: {
      label: 'Listening',
      helper: 'Speak naturally — I will respond automatically when you pause.',
      colorClass: 'text-[#047857]',
    },
    processing: {
      label: 'Checking live schedule',
      helper: 'Matching specialists and verifying real-time clinic slots…',
      colorClass: 'text-[#0D9488]',
    },
    speaking: {
      label: 'Speaking',
      helper: 'Tap Interrupt or the microphone anytime to jump in.',
      colorClass: 'text-[#047857]',
    },
    error: {
      label: 'Voice attention needed',
      helper: 'You can retry microphone access or continue seamlessly via text.',
      colorClass: 'text-rose-700',
    },
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="MediAI Voice Appointment Booking Agent"
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-slate-900/55 backdrop-blur-sm"
    >
      <div className="w-full max-w-3xl max-h-[92vh] rounded-3xl bg-[#FFFFFF] border border-[#DCE5EC] shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 sm:px-6 py-4 bg-white border-b border-[#DCE5EC] flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#059669] to-[#0D9488] text-white flex items-center justify-center shrink-0">
              <AudioLines size={20} />
            </div>
            <div className="min-w-0">
              <h2 className="text-base sm:text-lg font-bold text-[#172B4D] tracking-tight truncate">
                Voice Appointment Booking
              </h2>
              <p className="text-xs text-[#526581] truncate">
                {patientName ? `Booking for ${patientName}` : 'Hands-free clinical scheduling'} · Real-time availability
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {/* Extensible Language Selector */}
            <label className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-[#F5F8FA] border border-[#DCE5EC] text-xs text-[#334155]">
              <Globe size={14} className="text-[#059669]" />
              <select
                aria-label="Voice language"
                value={language}
                onChange={(e) => setLanguage(e.target.value)}
                className="bg-transparent text-xs font-medium text-[#172B4D] focus:outline-none cursor-pointer"
              >
                {SUPPORTED_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.label}
                  </option>
                ))}
              </select>
            </label>

            {/* Mute / Unmute TTS */}
            <button
              type="button"
              onClick={() => {
                if (!ttsMuted) stopSpeaking();
                setTtsMuted((m) => !m);
              }}
              aria-label={ttsMuted ? 'Unmute spoken responses' : 'Mute spoken responses'}
              title={ttsMuted ? 'Unmute spoken responses' : 'Mute spoken responses'}
              className="p-2 rounded-xl border border-[#DCE5EC] bg-white text-[#526581] hover:text-[#172B4D] hover:bg-[#F5F8FA] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#059669]"
            >
              {ttsMuted ? <VolumeX size={17} /> : <Volume2 size={17} />}
            </button>

            {/* Restart Session */}
            <button
              type="button"
              onClick={() => void startNewSession()}
              title="Start a new booking conversation"
              aria-label="Restart booking conversation"
              className="p-2 rounded-xl border border-[#DCE5EC] bg-white text-[#526581] hover:text-[#172B4D] hover:bg-[#F5F8FA] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#059669]"
            >
              <RotateCcw size={17} />
            </button>

            {/* Close */}
            <button
              type="button"
              onClick={handleClose}
              aria-label="Close voice booking assistant"
              className="p-2 rounded-xl border border-[#DCE5EC] bg-white text-[#526581] hover:text-[#172B4D] hover:bg-[#F5F8FA] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#059669]"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Captured Requirements Strip (clean unboxed typographic bar) */}
        {capturedSummaryParts.length > 0 && (
          <div className="px-5 sm:px-6 py-2.5 bg-[#F5F8FA] border-b border-[#DCE5EC] flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 text-[#172B4D] font-medium">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[#526581]">
                Request
              </span>
              <span className="text-[#DCE5EC]">|</span>
              <span className="tabular-nums">{capturedSummaryParts.join(' · ')}</span>
            </div>
            {requirements.consultationType && (
              <span className="text-[11px] text-[#526581] font-medium">
                {requirements.consultationType}
              </span>
            )}
          </div>
        )}

        {/* Voice Control Studio Strip */}
        <div className="px-5 sm:px-6 py-4 bg-[#F5F8FA] border-b border-[#DCE5EC] flex flex-col sm:flex-row items-center gap-4">
          {/* Primary Microphone Activation Button */}
          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => void handleMicToggle()}
              disabled={isInitializing || isSending}
              aria-label={
                voiceState === 'speaking'
                  ? 'Interrupt assistant and speak'
                  : voiceModeActive
                  ? 'Turn off microphone'
                  : 'Start voice conversation'
              }
              className={`w-14 h-14 rounded-2xl flex items-center justify-center transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[#059669] disabled:opacity-50 ${
                voiceModeActive && voiceState === 'listening'
                  ? 'bg-[#059669] text-white shadow-lg shadow-[#059669]/25'
                  : voiceState === 'speaking'
                  ? 'bg-[#0D9488] text-white shadow-md shadow-[#0D9488]/25'
                  : 'bg-white text-[#047857] border-2 border-[#059669] hover:bg-[#ECFDF5]'
              }`}
            >
              {voiceState === 'processing' ? (
                <Loader2 size={24} className="animate-spin" />
              ) : voiceModeActive ? (
                <Mic size={24} />
              ) : (
                <MicOff size={22} />
              )}
            </button>

            <div className="min-w-0">
              <div className={`text-sm font-bold flex items-center gap-2 ${stateMeta[voiceState].colorClass}`}>
                <span>{stateMeta[voiceState].label}</span>
              </div>
              <p className="text-xs text-[#526581] max-w-xs leading-snug">
                {stateMeta[voiceState].helper}
              </p>
            </div>
          </div>

          {/* Real-Time Audio Waveform + Interruption Control */}
          <div className="flex-1 w-full flex items-center justify-end gap-3">
            <div
              aria-hidden="true"
              className="flex-1 sm:max-w-[220px] h-11 px-3 rounded-xl bg-white border border-[#DCE5EC] flex items-center justify-center gap-1"
            >
              {waveformLevels.map((level, idx) => {
                const heightPx =
                  voiceState === 'listening'
                    ? Math.max(6, Math.round(level * 30))
                    : voiceState === 'speaking'
                    ? 8 + ((idx * 7) % 16)
                    : 5;
                return (
                  <span
                    key={idx}
                    style={{ height: `${heightPx}px` }}
                    className={`w-1 rounded-full transition-all duration-100 ${
                      voiceState === 'listening'
                        ? 'bg-[#059669]'
                        : voiceState === 'speaking'
                        ? 'bg-[#0D9488]'
                        : 'bg-[#DCE5EC]'
                    }`}
                  />
                );
              })}
            </div>

            {voiceState === 'speaking' && (
              <button
                type="button"
                onClick={() => void handleInterruptAndSpeak()}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white border border-[#059669] text-[#047857] hover:bg-[#ECFDF5] text-xs font-bold transition-colors cursor-pointer shrink-0"
              >
                <Hand size={14} />
                <span>Interrupt</span>
              </button>
            )}
          </div>
        </div>

        {/* Error & Retry Banner */}
        {voiceError && (
          <div className="mx-5 sm:mx-6 mt-3 p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-900 text-xs flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <AlertCircle size={15} className="text-rose-600 shrink-0" />
              <span>{voiceError}</span>
            </div>
            <div className="flex items-center gap-2">
              {speechSupported && (
                <button
                  type="button"
                  onClick={() => {
                    setVoiceError(null);
                    void handleMicToggle();
                  }}
                  className="px-2.5 py-1 rounded-lg bg-white border border-rose-300 text-rose-700 font-semibold hover:bg-rose-100 transition-colors cursor-pointer"
                >
                  Retry Voice
                </button>
              )}
              {lastUtteranceRef.current && (
                <button
                  type="button"
                  onClick={() => void submitTurn(lastUtteranceRef.current, 'text')}
                  className="px-2.5 py-1 rounded-lg bg-rose-600 text-white font-semibold hover:bg-rose-700 transition-colors cursor-pointer"
                >
                  Retry Request
                </button>
              )}
            </div>
          </div>
        )}

        {/* Scrollable Conversation & Structured Cards */}
        <div className="flex-1 overflow-y-auto px-5 sm:px-6 py-4 space-y-4 bg-white">
          {isInitializing ? (
            <div className="py-10 flex flex-col items-center justify-center gap-2 text-xs text-[#526581]">
              <Loader2 size={22} className="animate-spin text-[#059669]" />
              <span>Preparing your MediAI voice booking session…</span>
            </div>
          ) : (
            <>
              {messages.map((msg) => {
                const isPatient = msg.sender === 'patient';
                return (
                  <div
                    key={msg.id}
                    className={`flex ${isPatient ? 'justify-end' : 'justify-start'}`}
                  >
                    <div
                      className={`max-w-[85%] rounded-2xl px-4 py-3 text-sm leading-relaxed ${
                        isPatient
                          ? 'bg-[#059669] text-white'
                          : 'bg-[#F5F8FA] text-[#172B4D] border border-[#DCE5EC]'
                      }`}
                    >
                      <div className="flex items-center gap-1.5 text-[11px] font-semibold mb-1 opacity-80">
                        {isPatient ? (
                          <>
                            {msg.inputMode === 'voice' ? <Mic size={11} /> : <MessageSquare size={11} />}
                            <span>You</span>
                          </>
                        ) : (
                          <>
                            <Stethoscope size={11} className="text-[#059669]" />
                            <span className="text-[#047857]">MediAI Booking Agent</span>
                          </>
                        )}
                      </div>
                      <p className="whitespace-pre-wrap">{msg.text}</p>
                    </div>
                  </div>
                );
              })}

              {/* Live Interim Speech Transcription */}
              {interimTranscript && (
                <div className="flex justify-end">
                  <div className="max-w-[85%] rounded-2xl px-4 py-2.5 text-sm bg-[#ECFDF5] text-[#047857] border border-emerald-200 italic">
                    <span className="block text-[10px] font-bold uppercase tracking-wider not-italic text-[#059669] mb-0.5">
                      Live Transcription
                    </span>
                    {interimTranscript}
                  </div>
                </div>
              )}

              {/* Recommended Doctor Card (Verified DB Data Only) */}
              {recommendedDoctor && !confirmedAppointment && (
                <div className="rounded-2xl bg-[#F5F8FA] border border-[#DCE5EC] p-4 space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex items-start gap-3">
                      <div className="w-10 h-10 rounded-xl bg-[#ECFDF5] border border-emerald-200 text-[#059669] flex items-center justify-center shrink-0">
                        <Stethoscope size={19} />
                      </div>
                      <div>
                        <p className="text-[11px] font-semibold uppercase tracking-wider text-[#047857]">
                          {pendingConfirmation ? 'Ready to Confirm' : 'Recommended Specialist'}
                        </p>
                        <h3 className="text-sm sm:text-base font-bold text-[#172B4D]">
                          {recommendedDoctor.doctor_name}
                        </h3>
                        <p className="text-xs text-[#526581]">
                          {[
                            recommendedDoctor.specialty,
                            recommendedDoctor.qualification || null,
                            recommendedDoctor.experience_years !== null
                              ? `${recommendedDoctor.experience_years} yrs exp`
                              : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </p>
                      </div>
                    </div>

                    {recommendedDoctor.rating !== null && (
                      <div className="flex items-center gap-1 text-xs font-bold text-[#172B4D] tabular-nums">
                        <Star size={14} className="text-amber-500 fill-amber-500" />
                        <span>{recommendedDoctor.rating.toFixed(1)}</span>
                        {recommendedDoctor.feedback_count > 0 && (
                          <span className="font-normal text-[#526581]">
                            ({recommendedDoctor.feedback_count} reviews)
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-2 border-t border-[#DCE5EC] text-xs text-[#334155]">
                    <div className="flex items-center gap-1.5 tabular-nums">
                      <Calendar size={14} className="text-[#059669] shrink-0" />
                      <span className="font-semibold">
                        {pendingConfirmation?.appointmentDate || requirements.appointmentDate}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 tabular-nums">
                      <Clock size={14} className="text-[#0D9488] shrink-0" />
                      <span className="font-semibold">
                        {formatSlot12Hour(
                          pendingConfirmation?.appointmentTime || recommendedDoctor.recommended_slot
                        )}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Building2 size={14} className="text-[#526581] shrink-0" />
                      <span className="truncate">{recommendedDoctor.hospital_branch}</span>
                    </div>
                  </div>

                  {/* Secondary quick-action helpers (booking still works 100% by voice) */}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {stage === 'awaiting_confirmation' ? (
                      <>
                        <button
                          type="button"
                          disabled={isSending}
                          onClick={() => void submitTurn('Yes, confirm my appointment', 'text')}
                          className="px-3.5 py-2 rounded-xl bg-[#059669] hover:bg-[#047857] text-white text-xs font-bold transition-colors cursor-pointer disabled:opacity-50"
                        >
                          Yes, Confirm Booking
                        </button>
                        <button
                          type="button"
                          disabled={isSending}
                          onClick={() => void submitTurn('Show me another doctor', 'text')}
                          className="px-3.5 py-2 rounded-xl bg-white border border-[#DCE5EC] hover:border-[#059669] text-[#172B4D] text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50"
                        >
                          Another Doctor
                        </button>
                        <button
                          type="button"
                          disabled={isSending}
                          onClick={() => void submitTurn('No, cancel', 'text')}
                          className="px-3 py-2 rounded-xl text-rose-700 hover:bg-rose-50 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50"
                        >
                          Decline
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={isSending}
                          onClick={() => void submitTurn('Yes, book with this doctor', 'text')}
                          className="px-3.5 py-2 rounded-xl bg-[#059669] hover:bg-[#047857] text-white text-xs font-bold transition-colors cursor-pointer disabled:opacity-50"
                        >
                          Choose This Doctor
                        </button>
                        <button
                          type="button"
                          disabled={isSending}
                          onClick={() => void submitTurn('Do you have another doctor?', 'text')}
                          className="px-3.5 py-2 rounded-xl bg-white border border-[#DCE5EC] hover:border-[#059669] text-[#172B4D] text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50"
                        >
                          Another Option
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}

              {/* Confirmed Appointment Card */}
              {confirmedAppointment && (
                <div className="rounded-2xl bg-[#ECFDF5] border border-emerald-300 p-5 space-y-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <CheckCircle2 size={22} className="text-[#059669] shrink-0" />
                      <div>
                        <p className="text-xs font-bold uppercase tracking-wider text-[#047857]">
                          Appointment Confirmed
                        </p>
                        <h3 className="text-base font-bold text-[#172B4D]">
                          {confirmedAppointment.doctor_name}
                        </h3>
                      </div>
                    </div>
                    <span className="font-mono text-xs font-bold text-[#047857] tabular-nums">
                      {confirmedAppointment.appointment_id}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-emerald-200 text-xs">
                    <div>
                      <span className="block text-[10px] uppercase font-semibold text-[#526581]">
                        Department
                      </span>
                      <strong className="text-[#172B4D]">
                        {confirmedAppointment.department_name || confirmedAppointment.specialty}
                      </strong>
                    </div>
                    <div>
                      <span className="block text-[10px] uppercase font-semibold text-[#526581]">
                        Date
                      </span>
                      <strong className="text-[#172B4D] tabular-nums">
                        {confirmedAppointment.appointment_date}
                      </strong>
                    </div>
                    <div>
                      <span className="block text-[10px] uppercase font-semibold text-[#526581]">
                        Time
                      </span>
                      <strong className="text-[#172B4D] tabular-nums">
                        {formatSlot12Hour(confirmedAppointment.appointment_time)}
                      </strong>
                    </div>
                    <div>
                      <span className="block text-[10px] uppercase font-semibold text-[#526581]">
                        Status
                      </span>
                      <strong className="text-[#047857]">{confirmedAppointment.status}</strong>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => void startNewSession()}
                      className="px-4 py-2 rounded-xl bg-white border border-emerald-300 text-[#047857] hover:bg-emerald-50 text-xs font-bold transition-colors cursor-pointer"
                    >
                      Book Another Appointment
                    </button>
                    <button
                      type="button"
                      onClick={handleClose}
                      className="px-4 py-2 rounded-xl bg-[#059669] hover:bg-[#047857] text-white text-xs font-bold transition-colors cursor-pointer"
                    >
                      View in My Appointments
                    </button>
                  </div>
                </div>
              )}

              <div ref={transcriptEndRef} />
            </>
          )}
        </div>

        {/* Always-Available Text Input Fallback */}
        <form
          onSubmit={handleTextSubmit}
          className="px-5 sm:px-6 py-3.5 bg-[#F5F8FA] border-t border-[#DCE5EC] flex items-center gap-2.5"
        >
          <input
            ref={textInputRef}
            type="text"
            value={textInput}
            onChange={(e) => setTextInput(e.target.value)}
            disabled={isInitializing || isSending}
            placeholder="Or type your request (e.g., Book a cardiology appointment tomorrow morning)"
            aria-label="Type your appointment request"
            className="flex-1 px-4 py-2.5 rounded-xl bg-white border border-[#DCE5EC] text-sm text-[#172B4D] placeholder:text-[#64748B] focus:outline-none focus:ring-2 focus:ring-[#059669] disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={!textInput.trim() || isInitializing || isSending}
            aria-label="Send message"
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-[#059669] hover:bg-[#047857] text-white text-xs font-bold transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isSending ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
            <span className="hidden sm:inline">Send</span>
          </button>
        </form>
      </div>
    </div>
  );
};
