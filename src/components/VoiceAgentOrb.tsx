/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { Loader2, Mic, Stethoscope, Volume2, Square } from 'lucide-react';
import type { AgentVoiceState } from '../hooks/useAppointmentVoice';

interface VoiceAgentOrbProps {
  voiceState: AgentVoiceState;
  isSpeechDetected?: boolean;
  interimTranscript?: string;
  statusHint?: string;
  onOrbClick: () => void;
  onStopSpeaking: () => void;
}

const STATE_CONFIG: Record<
  AgentVoiceState,
  { label: string; sublabel: string; accentClass: string; badgeClass: string }
> = {
  idle: {
    label: 'Ready for voice or text',
    sublabel: 'Tap the mic orb to speak, or type your request below',
    accentClass: 'text-[#0F766E]',
    badgeClass: 'text-[#526581]',
  },
  listening: {
    label: 'Listening',
    sublabel: 'Speak naturally — tap again when finished',
    accentClass: 'text-[#047857]',
    badgeClass: 'text-[#047857]',
  },
  thinking: {
    label: 'Processing',
    sublabel: 'Consulting MediAI appointment assistant...',
    accentClass: 'text-[#0369A1]',
    badgeClass: 'text-[#0369A1]',
  },
  speaking: {
    label: 'Speaking',
    sublabel: 'Reading response aloud — tap to interrupt',
    accentClass: 'text-[#0F766E]',
    badgeClass: 'text-[#0F766E]',
  },
};

const EQUALIZER_WEIGHTS = [0.45, 0.85, 0.65, 1.0, 0.72, 0.92, 0.55, 0.78, 0.48];

export const VoiceAgentOrb: React.FC<VoiceAgentOrbProps> = React.memo(
  ({
    voiceState,
    isSpeechDetected = false,
    interimTranscript,
    statusHint,
    onOrbClick,
    onStopSpeaking,
  }) => {
    const prefersReducedMotion = useReducedMotion();
    const meta = STATE_CONFIG[voiceState];
    const showVisualizer = voiceState === 'listening' || voiceState === 'speaking';

    const buttonAriaLabel =
      voiceState === 'listening'
        ? 'Stop listening'
        : voiceState === 'speaking'
        ? 'Stop AI voice response'
        : voiceState === 'thinking'
        ? 'Appointment agent is processing'
        : 'Start voice conversation';

    return (
      <div className="flex flex-col sm:flex-row items-center justify-between gap-3 px-5 sm:px-6 py-3 select-none">
        {/* Compact Luminous Orb + State Label */}
        <div className="flex items-center gap-4 min-w-0">
          <div className="relative flex items-center justify-center w-16 h-16 shrink-0">
            {/* Soft Ambient Halo */}
            <motion.div
              aria-hidden="true"
              className="absolute inset-0 rounded-full blur-xl pointer-events-none"
              animate={
                prefersReducedMotion
                  ? { opacity: voiceState === 'idle' ? 0.18 : 0.4 }
                  : voiceState === 'listening'
                  ? {
                      scale: isSpeechDetected ? [1, 1.24, 1.06] : [1, 1.14, 1],
                      opacity: [0.28, 0.55, 0.28],
                    }
                  : voiceState === 'speaking'
                  ? {
                      scale: [1, 1.2, 1.04],
                      opacity: [0.3, 0.55, 0.3],
                    }
                  : voiceState === 'thinking'
                  ? {
                      scale: [0.95, 1.12, 0.95],
                      opacity: [0.24, 0.48, 0.24],
                    }
                  : {
                      scale: [1, 1.05, 1],
                      opacity: [0.16, 0.26, 0.16],
                    }
              }
              transition={{
                duration: voiceState === 'listening' || voiceState === 'speaking' ? 1.3 : 2.8,
                repeat: Infinity,
                ease: 'easeInOut',
              }}
              style={{
                background:
                  voiceState === 'thinking'
                    ? 'radial-gradient(circle, rgba(14,165,233,0.45) 0%, rgba(13,148,136,0.16) 60%, transparent 80%)'
                    : 'radial-gradient(circle, rgba(16,185,129,0.42) 0%, rgba(13,148,136,0.18) 60%, transparent 80%)',
              }}
            />

            {/* Sonar Pulse Ring */}
            {!prefersReducedMotion && (voiceState === 'listening' || voiceState === 'speaking') && (
              <motion.div
                aria-hidden="true"
                className={`absolute inset-1 rounded-full border pointer-events-none ${
                  voiceState === 'listening' ? 'border-emerald-500/50' : 'border-teal-500/50'
                }`}
                initial={{ scale: 0.92, opacity: 0.8 }}
                animate={{ scale: 1.38, opacity: 0 }}
                transition={{
                  duration: voiceState === 'speaking' ? 1.2 : 1.4,
                  repeat: Infinity,
                  ease: 'easeOut',
                }}
              />
            )}

            {/* Rotational Orbital Ring */}
            <motion.div
              aria-hidden="true"
              className={`absolute inset-1 rounded-full pointer-events-none ${
                voiceState === 'thinking'
                  ? 'border-2 border-transparent border-t-sky-500 border-r-teal-400'
                  : 'border border-teal-500/20'
              }`}
              animate={prefersReducedMotion ? undefined : { rotate: 360 }}
              transition={{
                duration: voiceState === 'thinking' ? 1.0 : 18,
                repeat: Infinity,
                ease: 'linear',
              }}
            />

            {/* Core Clickable Voice Orb */}
            <motion.button
              type="button"
              onClick={onOrbClick}
              disabled={voiceState === 'thinking'}
              aria-label={buttonAriaLabel}
              title={buttonAriaLabel}
              whileHover={prefersReducedMotion || voiceState === 'thinking' ? undefined : { scale: 1.05 }}
              whileTap={prefersReducedMotion || voiceState === 'thinking' ? undefined : { scale: 0.95 }}
              className={`relative z-10 w-12 h-12 rounded-full flex items-center justify-center border border-white/60 transition-shadow cursor-pointer disabled:cursor-wait focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 focus-visible:ring-offset-white ${
                voiceState === 'listening'
                  ? 'shadow-[0_6px_20px_rgba(5,150,105,0.38)]'
                  : voiceState === 'speaking'
                  ? 'shadow-[0_6px_20px_rgba(13,148,136,0.36)]'
                  : voiceState === 'thinking'
                  ? 'shadow-[0_6px_18px_rgba(2,132,199,0.32)]'
                  : 'shadow-[0_4px_14px_rgba(13,148,136,0.22)]'
              }`}
              style={{
                background:
                  voiceState === 'thinking'
                    ? 'linear-gradient(135deg, #0284C7 0%, #0D9488 100%)'
                    : voiceState === 'listening'
                    ? 'linear-gradient(135deg, #059669 0%, #047857 100%)'
                    : 'linear-gradient(135deg, #0D9488 0%, #059669 100%)',
              }}
            >
              {voiceState === 'listening' ? (
                <Mic size={20} className="text-white" />
              ) : voiceState === 'thinking' ? (
                <Loader2 size={20} className="text-white animate-spin" />
              ) : voiceState === 'speaking' ? (
                <Volume2 size={20} className="text-white" />
              ) : (
                <Stethoscope size={20} className="text-white" />
              )}
            </motion.button>
          </div>

          <div className="min-w-0 text-left">
            <p className={`text-sm font-semibold leading-tight ${meta.accentClass}`}>
              {meta.label}
            </p>
            <p className="mt-0.5 text-xs text-[#526581] truncate max-w-[260px] sm:max-w-md">
              {interimTranscript ? (
                <span className="text-[#047857] italic">&ldquo;{interimTranscript}&rdquo;</span>
              ) : (
                statusHint || meta.sublabel
              )}
            </p>
          </div>
        </div>

        {/* Live Equalizer + Stop Speaking Control */}
        <div className="flex items-center gap-3 shrink-0 min-h-[32px]">
          {showVisualizer && (
            <div
              aria-hidden="true"
              className="flex items-center justify-center gap-1 h-6 px-2"
            >
              {EQUALIZER_WEIGHTS.map((weight, idx) => (
                <motion.span
                  key={idx}
                  className={`w-1 rounded-full origin-center ${
                    voiceState === 'speaking' ? 'bg-[#0284C7]' : 'bg-[#059669]'
                  }`}
                  style={{ height: 18 }}
                  animate={
                    prefersReducedMotion
                      ? { scaleY: weight * 0.7 }
                      : {
                          scaleY:
                            voiceState === 'speaking' || isSpeechDetected
                              ? [0.28, weight, 0.35, weight * 0.85, 0.28]
                              : [0.22, weight * 0.55, 0.22],
                        }
                  }
                  transition={{
                    duration: voiceState === 'speaking' || isSpeechDetected ? 0.65 : 1.15,
                    repeat: Infinity,
                    delay: idx * 0.06,
                    ease: 'easeInOut',
                  }}
                />
              ))}
            </div>
          )}

          {voiceState === 'speaking' && (
            <button
              type="button"
              onClick={onStopSpeaking}
              aria-label="Stop AI speaking"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-xl bg-white hover:bg-rose-50 border border-rose-200 text-xs font-medium text-rose-700 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 shadow-xs"
            >
              <Square size={10} className="fill-current" />
              <span>Stop Speaking</span>
            </button>
          )}
        </div>
      </div>
    );
  }
);

VoiceAgentOrb.displayName = 'VoiceAgentOrb';
