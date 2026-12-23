/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import { transcribeAppointmentAudio } from '../services/appointmentAgentService';

export type AgentVoiceState = 'idle' | 'listening' | 'thinking' | 'speaking';
export type VoiceCaptureMode = 'speech-api' | 'recorder';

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

const VOICE_RECORDER_FALLBACK_STORAGE_KEY = 'mediai_voice_prefer_recorder';
const MAX_RECORDING_MS = 45000;
const AUTO_SILENCE_STOP_MS = 1600;
const SPEECH_RMS_THRESHOLD = 0.018;

interface SpeechRecognitionAlternativeLike {
  transcript: string;
  confidence: number;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionResultListLike {
  length: number;
  [index: number]: SpeechRecognitionResultLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: SpeechRecognitionResultListLike;
}

interface SpeechRecognitionErrorEventLike {
  error: string;
  message?: string;
}

interface SpeechRecognitionInstance {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onspeechstart: (() => void) | null;
  onspeechend: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionInstance;

function getSpeechRecognitionCtor(): SpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as Record<string, unknown>;
  const ctor = win.SpeechRecognition || win.webkitSpeechRecognition;
  return typeof ctor === 'function' ? (ctor as SpeechRecognitionConstructor) : null;
}

function isMediaRecorderAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== 'undefined'
  );
}

function isEmbeddedPreviewFrame(): boolean {
  try {
    return typeof window !== 'undefined' && window.self !== window.top;
  } catch {
    return true;
  }
}

function selectSupportedRecorderMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
    'audio/ogg',
  ];
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) {
        return mime;
      }
    } catch {
      // Ignore probe error and continue
    }
  }
  return '';
}

function readRecorderFallbackPreference(): boolean {
  try {
    return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(VOICE_RECORDER_FALLBACK_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function persistRecorderFallbackPreference(): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(VOICE_RECORDER_FALLBACK_STORAGE_KEY, '1');
    }
  } catch {
    // Ignore storage restriction
  }
}

function sanitizeTextForSpeech(rawText: string): string {
  return rawText
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function pickPreferredVoice(voices: SpeechSynthesisVoice[], language: string): SpeechSynthesisVoice | null {
  if (!voices.length) return null;
  const normalizedLang = language.toLowerCase();
  const baseLang = normalizedLang.split('-')[0];

  const exactMatch =
    voices.find((v) => v.lang.toLowerCase() === normalizedLang && v.localService) ||
    voices.find((v) => v.lang.toLowerCase() === normalizedLang);
  if (exactMatch) return exactMatch;

  return (
    voices.find((v) => v.lang.toLowerCase().startsWith(baseLang) && /natural|neural|google|samantha|daniel/i.test(v.name)) ||
    voices.find((v) => v.lang.toLowerCase().startsWith(baseLang)) ||
    voices[0]
  );
}

interface UseAppointmentVoiceOptions {
  language?: string;
  onTranscriptReady: (transcript: string) => void;
}

export function useAppointmentVoice({
  language = DEFAULT_VOICE_LANGUAGE,
  onTranscriptReady,
}: UseAppointmentVoiceOptions) {
  const [isListening, setIsListening] = useState(false);
  const [isSpeechDetected, setIsSpeechDetected] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState('');
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [captureMode, setCaptureMode] = useState<VoiceCaptureMode>('speech-api');

  const hasWebSpeech = Boolean(getSpeechRecognitionCtor());
  const hasMediaRecorder = isMediaRecorderAvailable();
  const isRecognitionSupported = hasWebSpeech || hasMediaRecorder;

  const isSynthesisSupported =
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof SpeechSynthesisUtterance !== 'undefined';

  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const audioContextRef = useRef<AudioContext | null>(null);
  const vadIntervalRef = useRef<number | null>(null);
  const maxRecordTimerRef = useRef<number | null>(null);

  const isListeningRef = useRef(false);
  const isStartingRecorderRef = useRef(false);
  const userAbortedListeningRef = useRef(false);
  const preferAudioRecorderRef = useRef(readRecorderFallbackPreference());
  const isMutedRef = useRef(isMuted);
  const speechTokenRef = useRef(0);
  const voicesRef = useRef<SpeechSynthesisVoice[]>([]);
  const onTranscriptReadyRef = useRef(onTranscriptReady);
  const languageRef = useRef(language);

  isMutedRef.current = isMuted;
  onTranscriptReadyRef.current = onTranscriptReady;
  languageRef.current = language;

  // Load available browser TTS voices cleanly
  useEffect(() => {
    if (!isSynthesisSupported) return;

    const loadVoices = () => {
      try {
        voicesRef.current = window.speechSynthesis.getVoices() || [];
      } catch {
        voicesRef.current = [];
      }
    };

    loadVoices();
    if (typeof window.speechSynthesis.addEventListener === 'function') {
      window.speechSynthesis.addEventListener('voiceschanged', loadVoices);
      return () => {
        window.speechSynthesis.removeEventListener('voiceschanged', loadVoices);
      };
    }
    return undefined;
  }, [isSynthesisSupported]);

  const cleanupRecorderResources = useCallback(() => {
    if (vadIntervalRef.current !== null) {
      window.clearInterval(vadIntervalRef.current);
      vadIntervalRef.current = null;
    }
    if (maxRecordTimerRef.current !== null) {
      window.clearTimeout(maxRecordTimerRef.current);
      maxRecordTimerRef.current = null;
    }
    if (audioContextRef.current) {
      try {
        void audioContextRef.current.close();
      } catch {
        // Ignore AudioContext close error
      }
      audioContextRef.current = null;
    }
    if (mediaStreamRef.current) {
      try {
        mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      } catch {
        // Ignore track stop error
      }
      mediaStreamRef.current = null;
    }
  }, []);

  const stopSpeaking = useCallback(() => {
    speechTokenRef.current += 1;
    setIsSpeaking(false);
    if (isSynthesisSupported) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore synthesis cancel failures
      }
    }
  }, [isSynthesisSupported]);

  const stopListening = useCallback(
    (discardTranscript = false) => {
      userAbortedListeningRef.current = discardTranscript;
      isListeningRef.current = false;
      isStartingRecorderRef.current = false;
      setIsListening(false);
      setIsSpeechDetected(false);
      if (discardTranscript) {
        setInterimTranscript('');
      }

      const instance = recognitionRef.current;
      if (instance) {
        try {
          if (discardTranscript) {
            instance.abort();
          } else {
            instance.stop();
          }
        } catch {
          // Ignore stop errors if already ended
        }
      }

      const recorder = mediaRecorderRef.current;
      if (recorder) {
        try {
          if (recorder.state !== 'inactive') {
            recorder.stop();
          } else {
            cleanupRecorderResources();
          }
        } catch {
          cleanupRecorderResources();
        }
      } else {
        cleanupRecorderResources();
      }
    },
    [cleanupRecorderResources]
  );

  const speak = useCallback(
    (text: string) => {
      if (!isSynthesisSupported || isMutedRef.current) return;
      const cleanText = sanitizeTextForSpeech(text);
      if (!cleanText) return;

      // Cancel any ongoing speech before starting a new utterance
      speechTokenRef.current += 1;
      const currentToken = speechTokenRef.current;

      try {
        window.speechSynthesis.cancel();

        const utterance = new SpeechSynthesisUtterance(cleanText);
        utterance.lang = language;
        utterance.rate = 1.02;
        utterance.pitch = 1.0;

        const preferredVoice = pickPreferredVoice(voicesRef.current, language);
        if (preferredVoice) {
          utterance.voice = preferredVoice;
        }

        utterance.onstart = () => {
          if (speechTokenRef.current === currentToken) {
            setIsSpeaking(true);
          }
        };

        utterance.onend = () => {
          if (speechTokenRef.current === currentToken) {
            setIsSpeaking(false);
          }
        };

        utterance.onerror = () => {
          if (speechTokenRef.current === currentToken) {
            setIsSpeaking(false);
          }
        };

        setIsSpeaking(true);
        window.speechSynthesis.speak(utterance);
      } catch {
        if (speechTokenRef.current === currentToken) {
          setIsSpeaking(false);
        }
      }
    },
    [isSynthesisSupported, language]
  );

  const startAudioRecorderCapture = useCallback(async () => {
    if (!isMediaRecorderAvailable()) {
      setVoiceError(
        'Voice recording is not supported in this browser. Please type your message below.'
      );
      return;
    }
    if (isListeningRef.current || isStartingRecorderRef.current) {
      return;
    }

    isStartingRecorderRef.current = true;
    userAbortedListeningRef.current = false;
    recordedChunksRef.current = [];
    setCaptureMode('recorder');
    setVoiceError(null);
    setInterimTranscript('');

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      if (userAbortedListeningRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        isStartingRecorderRef.current = false;
        return;
      }

      mediaStreamRef.current = stream;

      const preferredMime = selectSupportedRecorderMimeType();
      const recorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream);

      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (event: BlobEvent) => {
        if (event.data && event.data.size > 0) {
          recordedChunksRef.current.push(event.data);
        }
      };

      recorder.onerror = () => {
        cleanupRecorderResources();
        mediaRecorderRef.current = null;
        isListeningRef.current = false;
        isStartingRecorderRef.current = false;
        setIsListening(false);
        setIsSpeechDetected(false);
        setVoiceError('Microphone recording stopped unexpectedly. Please try again or type below.');
      };

      recorder.onstop = async () => {
        const mimeType = recorder.mimeType || preferredMime || 'audio/webm';
        const chunks = recordedChunksRef.current.slice();
        recordedChunksRef.current = [];
        mediaRecorderRef.current = null;
        cleanupRecorderResources();

        isListeningRef.current = false;
        isStartingRecorderRef.current = false;
        setIsListening(false);
        setIsSpeechDetected(false);

        if (userAbortedListeningRef.current) {
          return;
        }

        const audioBlob = new Blob(chunks, { type: mimeType });
        if (audioBlob.size < 256) {
          setVoiceError('No speech was detected. Tap the microphone and speak clearly.');
          return;
        }

        setIsTranscribing(true);
        const result = await transcribeAppointmentAudio(audioBlob, languageRef.current);
        setIsTranscribing(false);

        if (!result.success) {
          setVoiceError(
            result.error || 'Unable to transcribe voice recording. Please try again or type below.'
          );
          return;
        }

        const cleanTranscript = (result.transcript || '').trim();
        if (!cleanTranscript) {
          setVoiceError('No speech was detected. Tap the microphone and speak clearly.');
          return;
        }

        onTranscriptReadyRef.current(cleanTranscript);
      };

      // Set up real-time mic level + silence auto-stop detection
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (AudioCtx) {
          const ctx = new AudioCtx();
          audioContextRef.current = ctx;
          const source = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 512;
          source.connect(analyser);

          const dataArray = new Uint8Array(analyser.fftSize);
          let hasHeardVoice = false;
          let lastVoiceAt = Date.now();

          vadIntervalRef.current = window.setInterval(() => {
            if (!isListeningRef.current || mediaRecorderRef.current?.state !== 'recording') {
              return;
            }
            analyser.getByteTimeDomainData(dataArray);
            let sumSquares = 0;
            for (let i = 0; i < dataArray.length; i += 1) {
              const normalized = (dataArray[i] - 128) / 128;
              sumSquares += normalized * normalized;
            }
            const rms = Math.sqrt(sumSquares / dataArray.length);
            const now = Date.now();

            if (rms > SPEECH_RMS_THRESHOLD) {
              hasHeardVoice = true;
              lastVoiceAt = now;
              setIsSpeechDetected(true);
            } else {
              if (now - lastVoiceAt > 400) {
                setIsSpeechDetected(false);
              }
              if (hasHeardVoice && now - lastVoiceAt >= AUTO_SILENCE_STOP_MS) {
                stopListening(false);
              }
            }
          }, 80);
        }
      } catch {
        // Silence detector is optional; manual stop remains active
      }

      maxRecordTimerRef.current = window.setTimeout(() => {
        if (isListeningRef.current) {
          stopListening(false);
        }
      }, MAX_RECORDING_MS);

      recorder.start(250);
      isListeningRef.current = true;
      isStartingRecorderRef.current = false;
      setIsListening(true);
      setIsSpeechDetected(false);
    } catch (err: any) {
      cleanupRecorderResources();
      isListeningRef.current = false;
      isStartingRecorderRef.current = false;
      setIsListening(false);
      setIsSpeechDetected(false);

      const errName = err?.name || '';
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        setVoiceError(
          isEmbeddedPreviewFrame()
            ? 'Microphone permission is blocked in the embedded preview. Allow microphone access in browser site settings or open the preview in a new tab.'
            : 'Microphone permission was denied. Enable microphone access in your browser site settings to use voice input.'
        );
      } else if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
        setVoiceError(
          'No microphone was detected. Connect a microphone or type your message below.'
        );
      } else {
        setVoiceError('Unable to access microphone right now. Check browser permissions or type below.');
      }
    }
  }, [cleanupRecorderResources, stopListening]);

  const startListening = useCallback(() => {
    if (!isRecognitionSupported) {
      setVoiceError(
        'Voice input is not supported in this browser. Please use Chrome, Edge, or Safari, or type your message below.'
      );
      return;
    }

    // Prevent starting duplicate microphone sessions
    if (isListeningRef.current || isStartingRecorderRef.current) {
      stopListening(false);
      return;
    }

    // Interrupt AI speech immediately when patient starts speaking
    stopSpeaking();
    setVoiceError(null);
    setInterimTranscript('');
    userAbortedListeningRef.current = false;

    const RecognitionCtor = getSpeechRecognitionCtor();
    if (
      !RecognitionCtor ||
      ((preferAudioRecorderRef.current || isEmbeddedPreviewFrame()) && hasMediaRecorder)
    ) {
      void startAudioRecorderCapture();
      return;
    }

    setCaptureMode('speech-api');

    try {
      const recognition = new RecognitionCtor();
      recognition.lang = language;
      recognition.interimResults = true;
      recognition.continuous = false;
      recognition.maxAlternatives = 1;

      let hasSubmittedUtterance = false;
      let didFallbackToRecorder = false;
      let latestCapturedText = '';

      recognition.onstart = () => {
        if (didFallbackToRecorder) return;
        isListeningRef.current = true;
        setIsListening(true);
        setIsSpeechDetected(false);
      };

      recognition.onspeechstart = () => {
        setIsSpeechDetected(true);
      };

      recognition.onspeechend = () => {
        setIsSpeechDetected(false);
      };

      recognition.onresult = (event: SpeechRecognitionEventLike) => {
        let finalText = '';
        let interimText = '';

        for (let i = 0; i < event.results.length; i += 1) {
          const result = event.results[i];
          const transcript = result?.[0]?.transcript || '';
          if (result.isFinal) {
            finalText += `${transcript} `;
          } else {
            interimText += `${transcript} `;
          }
        }

        const cleanFinal = finalText.trim();
        const cleanCombined = `${cleanFinal} ${interimText.trim()}`.trim();
        latestCapturedText = cleanCombined;

        if (cleanFinal && !hasSubmittedUtterance) {
          hasSubmittedUtterance = true;
          setInterimTranscript('');
          isListeningRef.current = false;
          setIsListening(false);
          setIsSpeechDetected(false);
          try {
            recognition.stop();
          } catch {
            // Ignore stop after final
          }
          onTranscriptReadyRef.current(cleanFinal);
          return;
        }

        setInterimTranscript(cleanCombined);
      };

      recognition.onerror = (event: SpeechRecognitionErrorEventLike) => {
        const errCode = event?.error || '';

        if (errCode === 'aborted' && userAbortedListeningRef.current) {
          isListeningRef.current = false;
          setIsListening(false);
          setIsSpeechDetected(false);
          setInterimTranscript('');
          return;
        }

        // Seamless automatic fallback when Chromium's Web Speech cloud endpoint is unreachable ('network')
        if (errCode === 'network' && hasMediaRecorder && !didFallbackToRecorder) {
          didFallbackToRecorder = true;
          preferAudioRecorderRef.current = true;
          persistRecorderFallbackPreference();
          if (recognitionRef.current === recognition) {
            recognitionRef.current = null;
          }
          isListeningRef.current = false;
          setIsSpeechDetected(false);
          setInterimTranscript('');
          void startAudioRecorderCapture();
          return;
        }

        isListeningRef.current = false;
        setIsListening(false);
        setIsSpeechDetected(false);
        setInterimTranscript('');

        if (errCode === 'not-allowed' || errCode === 'service-not-allowed') {
          setVoiceError(
            'Microphone permission was denied. Enable microphone access in your browser site settings to use voice input.'
          );
        } else if (errCode === 'audio-capture') {
          setVoiceError(
            'No microphone was detected. Connect a microphone or type your message below.'
          );
        } else if (errCode === 'no-speech') {
          setVoiceError('No speech was detected. Tap the microphone and speak clearly.');
        } else if (errCode === 'network') {
          setVoiceError('Speech recognition network error. Check connectivity or type your message.');
        } else if (errCode && errCode !== 'aborted') {
          setVoiceError(`Voice recognition stopped (${errCode}). Please try again.`);
        }
      };

      recognition.onend = () => {
        if (recognitionRef.current === recognition) {
          recognitionRef.current = null;
        }
        if (didFallbackToRecorder) {
          return;
        }

        isListeningRef.current = false;
        setIsListening(false);
        setIsSpeechDetected(false);

        const fallbackText = latestCapturedText.trim();
        setInterimTranscript('');

        if (!hasSubmittedUtterance && !userAbortedListeningRef.current && fallbackText) {
          hasSubmittedUtterance = true;
          onTranscriptReadyRef.current(fallbackText);
        }
      };

      recognitionRef.current = recognition;
      recognition.start();
    } catch {
      if (hasMediaRecorder) {
        preferAudioRecorderRef.current = true;
        persistRecorderFallbackPreference();
        void startAudioRecorderCapture();
      } else {
        isListeningRef.current = false;
        setIsListening(false);
        setVoiceError('Unable to access microphone right now. Check browser permissions or type below.');
      }
    }
  }, [hasMediaRecorder, isRecognitionSupported, language, startAudioRecorderCapture, stopListening, stopSpeaking]);

  const toggleMute = useCallback(() => {
    setIsMuted((prev) => {
      const next = !prev;
      if (next) {
        stopSpeaking();
      }
      return next;
    });
  }, [stopSpeaking]);

  const clearVoiceError = useCallback(() => {
    setVoiceError(null);
  }, []);

  // Full cleanup on unmount
  useEffect(() => {
    return () => {
      userAbortedListeningRef.current = true;
      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort();
        } catch {
          // Ignore unmount abort failures
        }
        recognitionRef.current = null;
      }
      if (mediaRecorderRef.current) {
        try {
          if (mediaRecorderRef.current.state !== 'inactive') {
            mediaRecorderRef.current.stop();
          }
        } catch {
          // Ignore recorder stop errors
        }
        mediaRecorderRef.current = null;
      }
      cleanupRecorderResources();
      speechTokenRef.current += 1;
      if (isSynthesisSupported) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // Ignore unmount synthesis failures
        }
      }
    };
  }, [cleanupRecorderResources, isSynthesisSupported]);

  return {
    isListening,
    isSpeechDetected,
    isTranscribing,
    isSpeaking,
    isMuted,
    captureMode,
    interimTranscript,
    voiceError,
    isRecognitionSupported,
    isSynthesisSupported,
    startListening,
    stopListening,
    speak,
    stopSpeaking,
    toggleMute,
    clearVoiceError,
  };
}
