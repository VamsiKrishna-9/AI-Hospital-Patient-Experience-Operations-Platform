/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import {
  getAppointmentAgentLiveWsUrl,
  getValidAppointmentAuthToken,
} from '../services/appointmentAgentService';

export type AgentVoiceState = 'idle' | 'listening' | 'thinking' | 'speaking';
export type VoiceCaptureMode = 'gemini-live';

export interface VoiceLanguageOption {
  code: string;
  label: string;
}

export const DEFAULT_VOICE_LANGUAGE = 'en-US';

export const SUPPORTED_VOICE_LANGUAGES: VoiceLanguageOption[] = [
  { code: 'en-US', label: 'English (US)' },
  { code: 'en-GB', label: 'English (UK)' },
  { code: 'en-IN', label: 'English (India)' },
];

const TARGET_INPUT_SAMPLE_RATE = 16000;
const OUTPUT_SAMPLE_RATE = 24000;
const SCRIPT_PROCESSOR_BUFFER_SIZE = 4096;
const SPEECH_RMS_THRESHOLD = 0.016;
const MAX_RECONNECT_ATTEMPTS = 2;
const RECONNECT_DELAYS_MS = [1200, 2600];

function isEmbeddedPreviewFrame(): boolean {
  try {
    return typeof window !== 'undefined' && window.self !== window.top;
  } catch {
    return true;
  }
}

function isLiveAudioSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof WebSocket !== 'undefined' &&
    Boolean(
      window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    )
  );
}

function createAudioContext(sampleRate?: number): AudioContext {
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) {
    throw new Error('Web Audio API is not available in this browser.');
  }
  if (sampleRate) {
    try {
      return new Ctor({ sampleRate });
    } catch {
      return new Ctor();
    }
  }
  return new Ctor();
}

function downsampleFloat32(
  input: Float32Array,
  inputRate: number,
  targetRate: number
): Float32Array {
  if (inputRate === targetRate || input.length === 0) {
    return input;
  }
  const ratio = inputRate / targetRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    if (end <= start) {
      output[i] = input[Math.min(start, input.length - 1)] || 0;
    } else {
      let sum = 0;
      for (let j = start; j < end; j += 1) {
        sum += input[j];
      }
      output[i] = sum / (end - start);
    }
  }
  return output;
}

function float32ToPcm16Base64(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const int16 = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    view.setInt16(i * 2, Math.round(int16), true);
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64Pcm16ToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const byteLength = binary.length;
  const sampleCount = Math.floor(byteLength / 2);
  const bytes = new Uint8Array(sampleCount * 2);
  for (let i = 0; i < sampleCount * 2; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const output = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    output[i] = view.getInt16(i * 2, true) / 0x8000;
  }
  return output;
}

export function mergeTranscriptChunk(prev: string, rawChunk: string): string {
  if (!rawChunk) return prev;
  const trimmedChunk = rawChunk.trim();
  if (!trimmedChunk) return prev;
  const prevTrimmed = prev.trim();
  if (!prevTrimmed) return trimmedChunk;

  // Handle cumulative snapshots where the server resends the full transcript so far
  if (trimmedChunk.toLowerCase().startsWith(prevTrimmed.toLowerCase())) {
    return trimmedChunk;
  }
  // Ignore exact duplicate trailing chunk
  if (
    trimmedChunk.length >= 4 &&
    prevTrimmed.toLowerCase().endsWith(trimmedChunk.toLowerCase())
  ) {
    return prevTrimmed;
  }

  // Handle incremental word/subword deltas: preserve spaces sent by Gemini Live
  const startsWithSpace = /^\s/.test(rawChunk);
  const endsWithSpace = /\s$/.test(prev);
  const startsWithPunctuation = /^[,.;:!?'"’”)\]}]/.test(trimmedChunk);
  const needsSentenceSpace =
    !startsWithSpace &&
    !endsWithSpace &&
    !startsWithPunctuation &&
    /[.!?]$/.test(prevTrimmed) &&
    /^[A-Za-z0-9]/.test(trimmedChunk);

  if (startsWithPunctuation) {
    return `${prevTrimmed}${trimmedChunk}`;
  }
  const joined = startsWithSpace || endsWithSpace || needsSentenceSpace
    ? `${prevTrimmed} ${trimmedChunk}`
    : `${prev}${rawChunk}`;
  return joined.replace(/\s+/g, ' ').trim();
}

export interface LangGraphVoiceTurn {
  userMessage: string;
  agentReply: string;
  sessionId?: string;
}

interface UseAppointmentVoiceOptions {
  language?: string;
  sessionId?: string;
  onTranscriptReady?: (transcript: string) => void;
  onUserSpeechFinal?: (text: string) => void;
  onAssistantSpeechFinal?: (text: string) => void;
  onLangGraphTurn?: (turn: LangGraphVoiceTurn) => void;
  onAppointmentBooked?: (appointment: Record<string, unknown>) => void;
  onAppointmentCancelled?: (appointment: Record<string, unknown>) => void;
}

export function useAppointmentVoice({
  language = DEFAULT_VOICE_LANGUAGE,
  sessionId = '',
  onTranscriptReady,
  onUserSpeechFinal,
  onAssistantSpeechFinal,
  onLangGraphTurn,
  onAppointmentBooked,
  onAppointmentCancelled,
}: UseAppointmentVoiceOptions) {
  const [isListening, setIsListening] = useState(false);
  const [isSpeechDetected, setIsSpeechDetected] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [isConnected, setIsConnected] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState('');
  const [liveAssistantTranscript, setLiveAssistantTranscript] = useState('');
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const captureMode: VoiceCaptureMode = 'gemini-live';

  const isRecognitionSupported = isLiveAudioSupported();
  const isSynthesisSupported = isLiveAudioSupported();

  const wsRef = useRef<WebSocket | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const inputAudioCtxRef = useRef<AudioContext | null>(null);
  const outputAudioCtxRef = useRef<AudioContext | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const processorNodeRef = useRef<ScriptProcessorNode | null>(null);
  const silentGainRef = useRef<GainNode | null>(null);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const nextStartTimeRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptsRef = useRef(0);

  const isActiveRef = useRef(false);
  const isConnectedRef = useRef(false);
  const isConnectingRef = useRef(false);
  const userStoppedRef = useRef(false);
  const fatalErrorRef = useRef(false);
  const isMutedRef = useRef(isMuted);
  const lastVoiceDetectedAtRef = useRef(0);
  const speechTokenRef = useRef(0);
  const sessionIdRef = useRef(sessionId);
  const languageRef = useRef(language);
  const onTranscriptReadyRef = useRef(onTranscriptReady);
  const onUserSpeechFinalRef = useRef(onUserSpeechFinal);
  const onAssistantSpeechFinalRef = useRef(onAssistantSpeechFinal);
  const onLangGraphTurnRef = useRef(onLangGraphTurn);
  const onAppointmentBookedRef = useRef(onAppointmentBooked);
  const onAppointmentCancelledRef = useRef(onAppointmentCancelled);
  const inputTranscriptBufferRef = useRef('');
  const outputTranscriptBufferRef = useRef('');
  const hasCommittedUserForTurnRef = useRef(false);
  const pendingLangGraphReplyRef = useRef('');

  isMutedRef.current = isMuted;
  sessionIdRef.current = sessionId;
  languageRef.current = language;
  onTranscriptReadyRef.current = onTranscriptReady;
  onUserSpeechFinalRef.current = onUserSpeechFinal;
  onAssistantSpeechFinalRef.current = onAssistantSpeechFinal;
  onLangGraphTurnRef.current = onLangGraphTurn;
  onAppointmentBookedRef.current = onAppointmentBooked;
  onAppointmentCancelledRef.current = onAppointmentCancelled;

  const flushUserTranscript = useCallback((fallbackText?: string) => {
    const text = (inputTranscriptBufferRef.current || fallbackText || '').trim();
    inputTranscriptBufferRef.current = '';
    setInterimTranscript('');
    if (!text) return false;
    if (onUserSpeechFinalRef.current) {
      hasCommittedUserForTurnRef.current = true;
      onUserSpeechFinalRef.current(text);
      return true;
    }
    return false;
  }, []);

  const flushAssistantTranscript = useCallback((allowLangGraphFallback = true) => {
    const spoken = outputTranscriptBufferRef.current.trim();
    const fallback = allowLangGraphFallback ? pendingLangGraphReplyRef.current.trim() : '';
    const finalText = spoken || fallback;
    outputTranscriptBufferRef.current = '';
    pendingLangGraphReplyRef.current = '';
    setLiveAssistantTranscript('');
    if (!finalText) return false;
    if (onAssistantSpeechFinalRef.current) {
      onAssistantSpeechFinalRef.current(finalText);
      return true;
    }
    return false;
  }, []);

  const stopAudioPlayback = useCallback(() => {
    speechTokenRef.current += 1;
    activeSourcesRef.current.forEach((node) => {
      try {
        node.onended = null;
        node.stop();
        node.disconnect();
      } catch {
        // Ignore nodes already stopped
      }
    });
    activeSourcesRef.current.clear();
    nextStartTimeRef.current = 0;
    setIsSpeaking(false);
  }, []);

  const scheduleAudioChunk = useCallback((base64Pcm: string) => {
    if (isMutedRef.current) return;
    if (!base64Pcm) return;

    try {
      let ctx = outputAudioCtxRef.current;
      if (!ctx || ctx.state === 'closed') {
        ctx = createAudioContext(OUTPUT_SAMPLE_RATE);
        outputAudioCtxRef.current = ctx;
        nextStartTimeRef.current = 0;
      }
      if (ctx.state === 'suspended') {
        void ctx.resume();
      }

      const samples = base64Pcm16ToFloat32(base64Pcm);
      if (samples.length === 0) return;

      const buffer = ctx.createBuffer(1, samples.length, OUTPUT_SAMPLE_RATE);
      buffer.getChannelData(0).set(samples);

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);

      const now = ctx.currentTime;
      const startAt = Math.max(nextStartTimeRef.current, now + 0.02);
      nextStartTimeRef.current = startAt + buffer.duration;

      const currentToken = speechTokenRef.current;
      activeSourcesRef.current.add(source);
      setIsSpeaking(true);

      source.onended = () => {
        activeSourcesRef.current.delete(source);
        try {
          source.disconnect();
        } catch {
          // Ignore disconnect error
        }
        if (
          speechTokenRef.current === currentToken &&
          activeSourcesRef.current.size === 0
        ) {
          setIsSpeaking(false);
        }
      };

      source.start(startAt);
    } catch {
      // Ignore individual malformed chunk without dropping the live call
    }
  }, []);

  const cleanupCaptureAndSocket = useCallback(
    (closeOutputCtx = true) => {
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }

      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'close' }));
          }
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(1000, 'Session stopped');
          }
        } catch {
          // Ignore close errors
        }
      }

      if (processorNodeRef.current) {
        processorNodeRef.current.onaudioprocess = null;
        try {
          processorNodeRef.current.disconnect();
        } catch {
          // Ignore disconnect error
        }
        processorNodeRef.current = null;
      }

      if (silentGainRef.current) {
        try {
          silentGainRef.current.disconnect();
        } catch {
          // Ignore disconnect error
        }
        silentGainRef.current = null;
      }

      if (sourceNodeRef.current) {
        try {
          sourceNodeRef.current.disconnect();
        } catch {
          // Ignore disconnect error
        }
        sourceNodeRef.current = null;
      }

      if (inputAudioCtxRef.current) {
        const ctx = inputAudioCtxRef.current;
        inputAudioCtxRef.current = null;
        try {
          void ctx.close();
        } catch {
          // Ignore close error
        }
      }

      if (mediaStreamRef.current) {
        try {
          mediaStreamRef.current.getTracks().forEach((track) => track.stop());
        } catch {
          // Ignore track stop error
        }
        mediaStreamRef.current = null;
      }

      stopAudioPlayback();

      if (closeOutputCtx && outputAudioCtxRef.current) {
        const outCtx = outputAudioCtxRef.current;
        outputAudioCtxRef.current = null;
        try {
          void outCtx.close();
        } catch {
          // Ignore close error
        }
      }

      isConnectedRef.current = false;
      isConnectingRef.current = false;
      inputTranscriptBufferRef.current = '';
      outputTranscriptBufferRef.current = '';
      hasCommittedUserForTurnRef.current = false;
      pendingLangGraphReplyRef.current = '';
      setIsConnected(false);
      setIsConnecting(false);
      setIsTranscribing(false);
      setIsSpeechDetected(false);
      setInterimTranscript('');
      setLiveAssistantTranscript('');
    },
    [stopAudioPlayback]
  );

  const startLiveSessionRef = useRef<() => Promise<void>>(async () => {});

  const startLiveSession = useCallback(async () => {
    if (!isLiveAudioSupported()) {
      setVoiceError(
        'Real-time voice requires Web Audio and microphone support. Please use Chrome, Edge, or Safari, or type your message below.'
      );
      return;
    }

    if (isConnectingRef.current || isConnectedRef.current) {
      return;
    }

    userStoppedRef.current = false;
    fatalErrorRef.current = false;
    isConnectingRef.current = true;
    isActiveRef.current = true;
    setIsConnecting(true);
    setIsListening(false);
    setIsTranscribing(false);
    setVoiceError(null);
    setInterimTranscript('');

    // Validate Supabase session token before prompting microphone or opening WebSocket
    const authResult = await getValidAppointmentAuthToken();
    if (!authResult.token) {
      isConnectingRef.current = false;
      isActiveRef.current = false;
      setIsConnecting(false);
      setVoiceError(
        authResult.error ||
          'Authentication required. Please sign in again to start a voice conversation.'
      );
      return;
    }

    if (userStoppedRef.current) {
      isConnectingRef.current = false;
      isActiveRef.current = false;
      setIsConnecting(false);
      return;
    }

    // Request microphone access
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
    } catch (err: any) {
      isConnectingRef.current = false;
      isActiveRef.current = false;
      setIsConnecting(false);
      const errName = err?.name || '';
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        setVoiceError(
          isEmbeddedPreviewFrame()
            ? 'Microphone permission is blocked in the embedded preview. Allow microphone access in browser site settings or open the app in a new tab.'
            : 'Microphone permission was denied. Enable microphone access in your browser site settings to use voice chat.'
        );
      } else if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
        setVoiceError('No microphone was detected. Connect a microphone or type your message below.');
      } else {
        setVoiceError('Unable to access your microphone right now. Please check permissions or type below.');
      }
      return;
    }

    if (userStoppedRef.current) {
      stream.getTracks().forEach((t) => t.stop());
      isConnectingRef.current = false;
      isActiveRef.current = false;
      setIsConnecting(false);
      return;
    }

    mediaStreamRef.current = stream;

    // Pre-warm dedicated 24kHz playback AudioContext on user gesture
    try {
      if (!outputAudioCtxRef.current || outputAudioCtxRef.current.state === 'closed') {
        outputAudioCtxRef.current = createAudioContext(OUTPUT_SAMPLE_RATE);
      }
      if (outputAudioCtxRef.current.state === 'suspended') {
        void outputAudioCtxRef.current.resume();
      }
    } catch {
      // Output context will be recreated lazily on first audio chunk
    }

    const activeSessionId =
      sessionIdRef.current?.trim() || `mediai-apt-agent-${Date.now()}`;
    const wsUrl = getAppointmentAgentLiveWsUrl();

    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      cleanupCaptureAndSocket(false);
      isActiveRef.current = false;
      setVoiceError('Unable to open the real-time voice WebSocket connection.');
      return;
    }
    wsRef.current = ws;

    const attachMicPipeline = () => {
      const currentStream = mediaStreamRef.current;
      if (!currentStream) return;
      try {
        const inputCtx = createAudioContext(TARGET_INPUT_SAMPLE_RATE);
        inputAudioCtxRef.current = inputCtx;
        if (inputCtx.state === 'suspended') {
          void inputCtx.resume();
        }

        const source = inputCtx.createMediaStreamSource(currentStream);
        const processor = inputCtx.createScriptProcessor(SCRIPT_PROCESSOR_BUFFER_SIZE, 1, 1);
        const silentGain = inputCtx.createGain();
        silentGain.gain.value = 0;

        sourceNodeRef.current = source;
        processorNodeRef.current = processor;
        silentGainRef.current = silentGain;

        processor.onaudioprocess = (event) => {
          const activeWs = wsRef.current;
          if (
            !activeWs ||
            activeWs.readyState !== WebSocket.OPEN ||
            !isConnectedRef.current ||
            userStoppedRef.current
          ) {
            return;
          }

          const inputData = event.inputBuffer.getChannelData(0);
          let sumSq = 0;
          for (let i = 0; i < inputData.length; i += 1) {
            sumSq += inputData[i] * inputData[i];
          }
          const rms = Math.sqrt(sumSq / inputData.length);
          const now = Date.now();
          if (rms > SPEECH_RMS_THRESHOLD) {
            lastVoiceDetectedAtRef.current = now;
            setIsSpeechDetected(true);
          } else if (now - lastVoiceDetectedAtRef.current > 350) {
            setIsSpeechDetected(false);
          }

          const pcm16k = downsampleFloat32(
            inputData,
            inputCtx.sampleRate,
            TARGET_INPUT_SAMPLE_RATE
          );
          const base64Audio = float32ToPcm16Base64(pcm16k);
          try {
            activeWs.send(JSON.stringify({ type: 'audio', data: base64Audio }));
          } catch {
            // Ignore write errors while closing
          }
        };

        source.connect(processor);
        processor.connect(silentGain);
        silentGain.connect(inputCtx.destination);
      } catch {
        setVoiceError('Unable to initialize microphone audio streaming in this browser.');
        cleanupCaptureAndSocket(false);
        isActiveRef.current = false;
        setIsListening(false);
      }
    };

    ws.onopen = () => {
      if (wsRef.current !== ws || userStoppedRef.current) {
        try {
          ws.close(1000, 'Cancelled');
        } catch {
          // Ignore close error
        }
        return;
      }

      try {
        ws.send(
          JSON.stringify({
            type: 'auth',
            token: authResult.token,
            sessionId: activeSessionId,
            language: languageRef.current,
          })
        );
      } catch {
        cleanupCaptureAndSocket(false);
        isActiveRef.current = false;
        setVoiceError('Failed to authenticate real-time voice connection.');
      }
    };

    ws.onmessage = (event) => {
      if (wsRef.current !== ws) return;
      let msg: any;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      switch (msg.type) {
        case 'ready': {
          reconnectAttemptsRef.current = 0;
          isConnectingRef.current = false;
          isConnectedRef.current = true;
          setIsConnecting(false);
          setIsConnected(true);
          setIsListening(true);
          attachMicPipeline();
          break;
        }
        case 'audio': {
          if (typeof msg.data === 'string') {
            scheduleAudioChunk(msg.data);
          }
          break;
        }
        case 'input_transcript': {
          if (typeof msg.text === 'string' && msg.text.length > 0) {
            const nextText = mergeTranscriptChunk(inputTranscriptBufferRef.current, msg.text);
            inputTranscriptBufferRef.current = nextText;
            setInterimTranscript(nextText);
          }
          break;
        }
        case 'output_transcript': {
          if (typeof msg.text === 'string' && msg.text.length > 0) {
            // Lock in the patient's spoken message right before the AI's reply begins
            if (inputTranscriptBufferRef.current.trim()) {
              flushUserTranscript();
            }
            const nextAiText = mergeTranscriptChunk(outputTranscriptBufferRef.current, msg.text);
            outputTranscriptBufferRef.current = nextAiText;
            setLiveAssistantTranscript(nextAiText);
          }
          break;
        }
        case 'tool_start': {
          // Patient finished speaking and Gemini invoked LangGraph: lock in user bubble above thinking indicator
          if (inputTranscriptBufferRef.current.trim()) {
            flushUserTranscript();
          }
          setIsTranscribing(true);
          break;
        }
        case 'tool_end': {
          setIsTranscribing(false);
          break;
        }
        case 'appointment_booked': {
          if (
            msg.appointment &&
            typeof msg.appointment === 'object' &&
            typeof msg.appointment.appointment_id === 'string'
          ) {
            onAppointmentBookedRef.current?.(msg.appointment as Record<string, unknown>);
          }
          break;
        }
        case 'appointment_cancelled': {
          if (
            msg.appointment &&
            typeof msg.appointment === 'object' &&
            typeof msg.appointment.appointment_id === 'string'
          ) {
            onAppointmentCancelledRef.current?.(msg.appointment as Record<string, unknown>);
          }
          break;
        }
        case 'langgraph_turn': {
          setIsTranscribing(false);
          if (
            typeof msg.userMessage === 'string' &&
            msg.userMessage.trim() &&
            !hasCommittedUserForTurnRef.current
          ) {
            flushUserTranscript(msg.userMessage);
          } else {
            inputTranscriptBufferRef.current = '';
            setInterimTranscript('');
          }

          if (typeof msg.agentReply === 'string' && msg.agentReply.trim()) {
            pendingLangGraphReplyRef.current = msg.agentReply.trim();
          }

          // Only forward full turn to legacy handler when live transcript callbacks are not provided
          if (
            !onUserSpeechFinalRef.current &&
            !onAssistantSpeechFinalRef.current &&
            typeof msg.userMessage === 'string' &&
            typeof msg.agentReply === 'string' &&
            onLangGraphTurnRef.current
          ) {
            onLangGraphTurnRef.current({
              userMessage: msg.userMessage,
              agentReply: msg.agentReply,
              sessionId: typeof msg.sessionId === 'string' ? msg.sessionId : undefined,
            });
          } else if (typeof msg.sessionId === 'string' && msg.sessionId.trim()) {
            sessionIdRef.current = msg.sessionId.trim();
            if (onLangGraphTurnRef.current) {
              onLangGraphTurnRef.current({
                userMessage: '',
                agentReply: '',
                sessionId: msg.sessionId.trim(),
              });
            }
          } else if (
            !onUserSpeechFinalRef.current &&
            !onAssistantSpeechFinalRef.current &&
            typeof msg.userMessage === 'string' &&
            onTranscriptReadyRef.current
          ) {
            onTranscriptReadyRef.current(msg.userMessage);
          }
          break;
        }
        case 'interrupted': {
          // Preserve whatever the AI had already spoken before the patient interrupted
          if (outputTranscriptBufferRef.current.trim()) {
            flushAssistantTranscript(false);
          }
          hasCommittedUserForTurnRef.current = false;
          stopAudioPlayback();
          if (isActiveRef.current) {
            setIsListening(true);
          }
          break;
        }
        case 'turn_complete': {
          setIsTranscribing(false);
          if (inputTranscriptBufferRef.current.trim()) {
            flushUserTranscript();
          }
          flushAssistantTranscript(true);
          hasCommittedUserForTurnRef.current = false;
          break;
        }
        case 'error': {
          const code = String(msg.code || '');
          const message =
            typeof msg.message === 'string' && msg.message.trim()
              ? msg.message.trim()
              : 'Real-time voice encountered an error.';
          if (
            code === 'AUTH_FAILED' ||
            code === 'AUTH_EXPIRED' ||
            code === 'AUTH_REQUIRED' ||
            code === 'AUTH_TIMEOUT' ||
            code === 'GEMINI_NOT_CONFIGURED' ||
            code === 'GEMINI_CONNECT_FAILED'
          ) {
            fatalErrorRef.current = true;
          }
          setIsTranscribing(false);
          setVoiceError(message);
          break;
        }
        default:
          break;
      }
    };

    ws.onerror = () => {
      if (wsRef.current !== ws || userStoppedRef.current) return;
      if (!isConnectedRef.current && !fatalErrorRef.current) {
        setVoiceError(
          'Unable to connect to the real-time voice server. Please retry or type your message below.'
        );
      }
    };

    ws.onclose = () => {
      if (wsRef.current !== ws) return;
      const shouldReconnect =
        isActiveRef.current &&
        !userStoppedRef.current &&
        !fatalErrorRef.current &&
        reconnectAttemptsRef.current < MAX_RECONNECT_ATTEMPTS;

      cleanupCaptureAndSocket(!shouldReconnect);

      if (shouldReconnect) {
        const delay =
          RECONNECT_DELAYS_MS[reconnectAttemptsRef.current] ||
          RECONNECT_DELAYS_MS[RECONNECT_DELAYS_MS.length - 1];
        reconnectAttemptsRef.current += 1;
        setVoiceError(`Voice connection dropped. Reconnecting (${reconnectAttemptsRef.current}/${MAX_RECONNECT_ATTEMPTS})...`);
        reconnectTimerRef.current = window.setTimeout(() => {
          reconnectTimerRef.current = null;
          if (isActiveRef.current && !userStoppedRef.current) {
            void startLiveSessionRef.current();
          }
        }, delay);
      } else {
        isActiveRef.current = false;
        setIsListening(false);
      }
    };
  }, [cleanupCaptureAndSocket, scheduleAudioChunk, stopAudioPlayback]);

  startLiveSessionRef.current = startLiveSession;

  const stopSpeaking = useCallback(() => {
    stopAudioPlayback();
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'interrupt' }));
      } catch {
        // Ignore send error
      }
    }
  }, [stopAudioPlayback]);

  const stopListening = useCallback(
    (discardTranscript = false) => {
      userStoppedRef.current = true;
      isActiveRef.current = false;
      reconnectAttemptsRef.current = 0;
      if (!discardTranscript) {
        if (inputTranscriptBufferRef.current.trim()) {
          flushUserTranscript();
        }
        if (outputTranscriptBufferRef.current.trim() || pendingLangGraphReplyRef.current.trim()) {
          flushAssistantTranscript(true);
        }
      }
      setIsListening(false);
      setInterimTranscript('');
      setLiveAssistantTranscript('');
      cleanupCaptureAndSocket(true);
    },
    [cleanupCaptureAndSocket, flushAssistantTranscript, flushUserTranscript]
  );

  const startListening = useCallback(() => {
    if (isConnectedRef.current || isConnectingRef.current) {
      stopListening(false);
      return;
    }
    void startLiveSession();
  }, [startLiveSession, stopListening]);

  // Preserve speak() signature for backward compatibility with AiAppointmentAgentPage
  // (Gemini Live outputs native 24kHz audio directly over the active WebSocket session)
  const speak = useCallback((_text: string) => {
    // No-op when using Gemini Live API; audio arrives natively in real time
  }, []);

  const sendTextContext = useCallback((text: string) => {
    const trimmed = text.trim();
    const ws = wsRef.current;
    if (!trimmed || !ws || ws.readyState !== WebSocket.OPEN || !isConnectedRef.current) {
      return;
    }
    try {
      ws.send(JSON.stringify({ type: 'user_text', text: trimmed }));
    } catch {
      // Ignore write errors
    }
  }, []);

  const toggleMute = useCallback(() => {
    setIsMuted((prev) => {
      const next = !prev;
      if (next) {
        stopAudioPlayback();
      }
      return next;
    });
  }, [stopAudioPlayback]);

  const clearVoiceError = useCallback(() => {
    setVoiceError(null);
  }, []);

  // Reconnect cleanly when language changes mid-session
  const prevLanguageRef = useRef(language);
  useEffect(() => {
    if (prevLanguageRef.current === language) return;
    prevLanguageRef.current = language;
    if (isConnectedRef.current || isConnectingRef.current) {
      cleanupCaptureAndSocket(false);
      if (isActiveRef.current && !userStoppedRef.current) {
        void startLiveSessionRef.current();
      }
    }
  }, [cleanupCaptureAndSocket, language]);

  // Full cleanup on unmount
  useEffect(() => {
    return () => {
      userStoppedRef.current = true;
      isActiveRef.current = false;
      cleanupCaptureAndSocket(true);
    };
  }, [cleanupCaptureAndSocket]);

  return {
    isListening,
    isSpeechDetected,
    isTranscribing,
    isSpeaking,
    isConnecting,
    isConnected,
    isMuted,
    captureMode,
    interimTranscript,
    liveAssistantTranscript,
    voiceError,
    isRecognitionSupported,
    isSynthesisSupported,
    startListening,
    stopListening,
    speak,
    stopSpeaking,
    toggleMute,
    clearVoiceError,
    sendTextContext,
  };
}
