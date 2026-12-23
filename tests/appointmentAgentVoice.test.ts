/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';

import { validateSupabaseAccessToken } from '../src/services/appointmentAgentService';

test('Appointment Agent Client & Hook Invariants: Voice API, Interruptions, Language & Backend Contract', () => {
  const serviceSrc = fs.readFileSync('src/services/appointmentAgentService.ts', 'utf8');
  assert.ok(
    serviceSrc.includes('https://mediai-intelligent-appointment-agent.onrender.com') &&
      (serviceSrc.includes("'/chat'") || serviceSrc.includes('`${base}/chat`')),
    'appointmentAgentService must target the Render FastAPI POST /chat endpoint'
  );
  assert.ok(
    serviceSrc.includes('session_id: sessionId') &&
      serviceSrc.includes('message: trimmed') &&
      !serviceSrc.includes('/api/appointment-agent/chat'),
    'appointmentAgentService must send { session_id, message } directly to Render without Express /chat proxy fallback'
  );
  assert.ok(
    serviceSrc.includes('directRes.status === 401') &&
      serviceSrc.includes('directRes.status === 403') &&
      serviceSrc.includes('directRes.status === 404') &&
      serviceSrc.includes('directRes.status === 422') &&
      serviceSrc.includes('cors_or_network_error') &&
      serviceSrc.includes('redactSensitiveText'),
    'appointmentAgentService must distinguish HTTP 401/403/404/422/500/CORS-network failures and redact sensitive log data'
  );
  assert.ok(
    serviceSrc.includes('Authorization: `Bearer ${token}`'),
    'appointmentAgentService must forward the authenticated patient Supabase token as a Bearer token'
  );
  assert.ok(
    serviceSrc.includes('supabase.auth.getSession()') &&
      serviceSrc.includes('supabase.auth.refreshSession()') &&
      !serviceSrc.includes('authService.getAuthToken') &&
      !serviceSrc.includes('authService.refreshToken'),
    'appointmentAgentService must obtain and refresh tokens exclusively via Supabase auth session APIs'
  );

  const hookSrc = fs.readFileSync('src/hooks/useAppointmentVoice.ts', 'utf8');
  assert.ok(
    hookSrc.includes('SpeechRecognition') &&
      hookSrc.includes('webkitSpeechRecognition') &&
      hookSrc.includes('speechSynthesis'),
    'useAppointmentVoice must implement browser SpeechRecognition / webkitSpeechRecognition and speechSynthesis'
  );
  assert.ok(
    hookSrc.includes("DEFAULT_VOICE_LANGUAGE = 'en-US'") &&
      hookSrc.includes('SUPPORTED_VOICE_LANGUAGES'),
    'useAppointmentVoice must default to English (en-US) with extensible language configuration'
  );
  assert.ok(
    hookSrc.includes('isListeningRef.current') && hookSrc.includes('speechTokenRef.current'),
    'useAppointmentVoice must prevent duplicate mic sessions and stale TTS callbacks'
  );
  assert.ok(
    hookSrc.includes("errCode === 'network'") &&
      hookSrc.includes('startAudioRecorderCapture') &&
      hookSrc.includes('transcribeAppointmentAudio'),
    'useAppointmentVoice must fall back cleanly to MediaRecorder + server transcription on SpeechRecognition network errors'
  );

  const orbSrc = fs.readFileSync('src/components/VoiceAgentOrb.tsx', 'utf8');
  assert.ok(
    orbSrc.includes('idle:') &&
      orbSrc.includes('listening:') &&
      orbSrc.includes('thinking:') &&
      orbSrc.includes('speaking:'),
    'VoiceAgentOrb must support Idle, Listening, Thinking, and Speaking states'
  );

  const pageSrc = fs.readFileSync('src/components/AiAppointmentAgentPage.tsx', 'utf8');
  assert.ok(
    pageSrc.includes('mediai_appointment_agent_history_') &&
      !pageSrc.includes('aiChatService'),
    'AiAppointmentAgentPage must keep chat history isolated from the general hospital chatbot'
  );
  assert.ok(
    pageSrc.includes('toggleMute') && pageSrc.includes('stopSpeaking'),
    'AiAppointmentAgentPage must provide mute/unmute and stop-speaking controls'
  );
});

test('Appointment Agent Proxy & Transcription Endpoints: Require auth, validate input, and never fabricate outputs', async () => {
  let serverReachable = true;
  try {
    await fetch('http://localhost:3000/api/config');
  } catch {
    serverReachable = false;
  }
  if (!serverReachable) return;

  const noAuthRes = await fetch('http://localhost:3000/api/appointment-agent/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'Book cardiology tomorrow' }),
  });
  assert.strictEqual(noAuthRes.status, 401, 'Proxy must reject unauthenticated requests with 401');

  const noAuthTranscribeRes = await fetch('http://localhost:3000/api/appointment-agent/transcribe', {
    method: 'POST',
  });
  assert.strictEqual(noAuthTranscribeRes.status, 401, 'Transcribe route must reject unauthenticated requests with 401');

  const emptyTranscribeRes = await fetch('http://localhost:3000/api/appointment-agent/transcribe', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer demo-patient-token',
    },
    body: new FormData(),
  });
  assert.strictEqual(emptyTranscribeRes.status, 400, 'Transcribe route must reject missing audio uploads with 400');

  const emptyMsgRes = await fetch('http://localhost:3000/api/appointment-agent/chat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer test-token-for-validation',
    },
    body: JSON.stringify({ message: '   ' }),
  });
  assert.strictEqual(emptyMsgRes.status, 400, 'Proxy must reject empty messages with 400');

  const unreachableRes = await fetch('http://localhost:3000/api/appointment-agent/chat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer test-token-for-validation',
    },
    body: JSON.stringify({ message: 'Schedule follow-up', session_id: 'test-session' }),
  });
  const json = await unreachableRes.json();
  if (!unreachableRes.ok) {
    assert.strictEqual(json.success, false, 'Must fail cleanly without fabricating AI responses when the Appointment Agent is unavailable');
  }
});

test('validateSupabaseAccessToken: Accepts only non-expired 3-segment user JWTs', () => {
  const b64url = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const pastExp = Math.floor(Date.now() / 1000) - 120;

  const validJwt = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({
    sub: 'user-123',
    role: 'authenticated',
    exp: futureExp,
  })}.sig_part_abc`;
  assert.deepStrictEqual(validateSupabaseAccessToken(validJwt, futureExp), {
    valid: true,
    expired: false,
    token: validJwt,
  });

  // Single-segment legacy/opaque token
  assert.deepStrictEqual(validateSupabaseAccessToken('mediai_legacy_opaque_token'), {
    valid: false,
    expired: false,
    token: null,
  });

  // Two-segment malformed token
  assert.deepStrictEqual(validateSupabaseAccessToken('part1.part2'), {
    valid: false,
    expired: false,
    token: null,
  });

  // Supabase anon / service_role API keys
  const anonKeyJwt = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({
    role: 'anon',
    iss: 'supabase',
    exp: futureExp,
  })}.sig_part_abc`;
  assert.strictEqual(validateSupabaseAccessToken(anonKeyJwt).valid, false);

  const serviceRoleJwt = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({
    sub: 'svc',
    role: 'service_role',
    exp: futureExp,
  })}.sig_part_abc`;
  assert.strictEqual(validateSupabaseAccessToken(serviceRoleJwt).valid, false);

  // Unsigned alg: "none" JWT
  const unsignedJwt = `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({
    sub: 'user-123',
    role: 'authenticated',
    exp: futureExp,
  })}.sig_part_abc`;
  assert.strictEqual(validateSupabaseAccessToken(unsignedJwt).valid, false);

  // Expired JWT
  const expiredJwt = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({
    sub: 'user-123',
    role: 'authenticated',
    exp: pastExp,
  })}.sig_part_abc`;
  assert.deepStrictEqual(validateSupabaseAccessToken(expiredJwt), {
    valid: false,
    expired: true,
    token: null,
  });

  // Expired session timestamp even when JWT exp is in the future
  assert.deepStrictEqual(validateSupabaseAccessToken(validJwt, pastExp), {
    valid: false,
    expired: true,
    token: null,
  });
});
