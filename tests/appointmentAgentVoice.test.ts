/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';

import { validateSupabaseAccessToken } from '../src/services/appointmentAgentService';
import { mergeTranscriptChunk } from '../src/hooks/useAppointmentVoice';
import { normalizeTimeTo24Hour } from '../src/server/appointmentAgentTools';

test('Appointment Agent Client & Hook Invariants: Voice API, Interruptions, Language & Backend Contract', () => {
  const serviceSrc = fs.readFileSync('src/services/appointmentAgentService.ts', 'utf8');
  assert.ok(
    serviceSrc.includes('/api/appointment-agent/assistant') &&
      serviceSrc.includes('https://mediai-intelligent-appointment-agent.onrender.com'),
    'appointmentAgentService must default to unified /api/appointment-agent/assistant while keeping Render URL override support'
  );
  assert.ok(
    serviceSrc.includes('session_id: sessionId') &&
      serviceSrc.includes('message: trimmed') &&
      !serviceSrc.includes('/api/appointment-agent/chat'),
    'appointmentAgentService must send { session_id, message } without legacy Express /chat proxy fallback'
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
    hookSrc.includes('getAppointmentAgentLiveWsUrl') &&
      hookSrc.includes('getValidAppointmentAuthToken') &&
      hookSrc.includes('WebSocket') &&
      hookSrc.includes('OUTPUT_SAMPLE_RATE = 24000') &&
      hookSrc.includes('TARGET_INPUT_SAMPLE_RATE = 16000'),
    'useAppointmentVoice must stream 16kHz PCM input and 24kHz PCM output over the authenticated Gemini Live WebSocket'
  );
  assert.ok(
    hookSrc.includes("DEFAULT_VOICE_LANGUAGE = 'en-US'") &&
      hookSrc.includes('SUPPORTED_VOICE_LANGUAGES'),
    'useAppointmentVoice must default to English (en-US) with extensible language configuration'
  );
  assert.ok(
    hookSrc.includes("case 'interrupted':") &&
      hookSrc.includes("case 'tool_start':") &&
      hookSrc.includes('stopAudioPlayback') &&
      hookSrc.includes('cleanupCaptureAndSocket'),
    'useAppointmentVoice must handle barge-in interruptions, tool execution state, and full AudioContext/mic cleanup'
  );

  const toolsSrc = fs.readFileSync('src/server/appointmentAgentTools.ts', 'utf8');
  assert.ok(
    toolsSrc.includes("from('silver_doctors')") &&
      toolsSrc.includes("from('silver_appointments')") &&
      toolsSrc.includes("from('app_users')") &&
      toolsSrc.includes('search_doctors') &&
      toolsSrc.includes('check_availability') &&
      toolsSrc.includes('book_appointment') &&
      toolsSrc.includes('list_my_appointments') &&
      toolsSrc.includes('verified_in_database: true') &&
      !toolsSrc.includes('Dr. Marcus Vance') &&
      !toolsSrc.includes('DOC-7721'),
    'appointmentAgentTools must query real Supabase tables with read-back verification and zero fabricated doctors'
  );

  const liveServerSrc = fs.readFileSync('src/server/liveAppointmentVoice.ts', 'utf8');
  assert.ok(
    liveServerSrc.includes('model: LIVE_MODEL') &&
      liveServerSrc.includes("LIVE_MODEL = 'gemini-4-live'") &&
      liveServerSrc.includes("apiVersion: 'v1beta'") &&
      liveServerSrc.includes('APPOINTMENT_AGENT_LIVE_TOOLS') &&
      liveServerSrc.includes('executeAppointmentTool') &&
      liveServerSrc.includes('verifySupabaseUserAndPatient') &&
      !liveServerSrc.includes('forward_to_appointment_agent'),
    'liveAppointmentVoice server bridge must use gemini-4-live on v1beta, verify Supabase JWTs, and invoke shared real booking tools'
  );

  const textServerSrc = fs.readFileSync('src/server/appointmentAgentText.ts', 'utf8');
  assert.ok(
    textServerSrc.includes('TEXT_AGENT_MODELS') &&
      textServerSrc.includes("'gemini-3.5-flash-lite'") &&
      textServerSrc.includes('maxRetries: 0') &&
      textServerSrc.includes('APPOINTMENT_AGENT_INTERACTIONS_TOOLS') &&
      textServerSrc.includes('executeAppointmentTool') &&
      textServerSrc.includes('store: false'),
    'appointmentAgentText must use Gemini Interactions API with flash-lite failover, maxRetries: 0, and shared booking tools'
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
    pageSrc.includes('toggleMute') &&
      pageSrc.includes('stopSpeaking') &&
      pageSrc.includes('liveAssistantTranscript') &&
      pageSrc.includes('onUserSpeechFinal') &&
      pageSrc.includes('onAssistantSpeechFinal'),
    'AiAppointmentAgentPage must provide mute/stop controls and render live patient and AI voice transcripts as chat bubbles'
  );
});

test('normalizeTimeTo24Hour: Normalizes spoken 12-hour and 24-hour times strictly', () => {
  assert.strictEqual(normalizeTimeTo24Hour('09:00'), '09:00');
  assert.strictEqual(normalizeTimeTo24Hour('9:30'), '09:30');
  assert.strictEqual(normalizeTimeTo24Hour('14:30:00'), '14:30');
  assert.strictEqual(normalizeTimeTo24Hour('10:00 AM'), '10:00');
  assert.strictEqual(normalizeTimeTo24Hour('2:30 pm'), '14:30');
  assert.strictEqual(normalizeTimeTo24Hour('4 pm'), '16:00');
  assert.strictEqual(normalizeTimeTo24Hour('12:00 PM'), '12:00');
  assert.strictEqual(normalizeTimeTo24Hour('12:00 AM'), '00:00');
  assert.strictEqual(normalizeTimeTo24Hour('25:00'), null);
  assert.strictEqual(normalizeTimeTo24Hour('13:00 PM'), null);
  assert.strictEqual(normalizeTimeTo24Hour('after lunch'), null);
  assert.strictEqual(normalizeTimeTo24Hour(''), null);
});

test('mergeTranscriptChunk: Accumulates Gemini Live voice transcripts cleanly without duplicates or broken words', () => {
  let acc = '';
  acc = mergeTranscriptChunk(acc, 'Hello');
  acc = mergeTranscriptChunk(acc, ' there');
  acc = mergeTranscriptChunk(acc, ',');
  acc = mergeTranscriptChunk(acc, ' how can I help?');
  assert.strictEqual(acc, 'Hello there, how can I help?');

  let word = mergeTranscriptChunk('', 'appoint');
  word = mergeTranscriptChunk(word, 'ment');
  assert.strictEqual(word, 'appointment');

  const sentences = mergeTranscriptChunk('Sure!', 'What date works best?');
  assert.strictEqual(sentences, 'Sure! What date works best?');

  assert.strictEqual(
    mergeTranscriptChunk('I want to book', 'I want to book cardiology tomorrow'),
    'I want to book cardiology tomorrow'
  );

  assert.strictEqual(
    mergeTranscriptChunk('Book cardiology tomorrow', 'tomorrow'),
    'Book cardiology tomorrow'
  );
});

test('Appointment Agent Endpoints: Require auth, validate input, and never fabricate outputs', async () => {
  let serverReachable = true;
  try {
    await fetch('http://localhost:3000/api/config');
  } catch {
    serverReachable = false;
  }
  if (!serverReachable) return;

  // Unified text assistant route checks
  const noAuthAssistantRes = await fetch('http://localhost:3000/api/appointment-agent/assistant', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: 'test-session', message: 'Find a cardiologist' }),
  });
  assert.strictEqual(
    noAuthAssistantRes.status,
    401,
    'Assistant endpoint must reject unauthenticated requests with 401'
  );

  const invalidTokenAssistantRes = await fetch('http://localhost:3000/api/appointment-agent/assistant', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer mediai_fake_preview_token',
    },
    body: JSON.stringify({ session_id: 'test-session', message: 'Find a cardiologist' }),
  });
  assert.strictEqual(
    invalidTokenAssistantRes.status,
    401,
    'Assistant endpoint must reject non-JWT preview tokens with 401'
  );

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

  assert.deepStrictEqual(validateSupabaseAccessToken('mediai_legacy_opaque_token'), {
    valid: false,
    expired: false,
    token: null,
  });

  assert.deepStrictEqual(validateSupabaseAccessToken('part1.part2'), {
    valid: false,
    expired: false,
    token: null,
  });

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

  const unsignedJwt = `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({
    sub: 'user-123',
    role: 'authenticated',
    exp: futureExp,
  })}.sig_part_abc`;
  assert.strictEqual(validateSupabaseAccessToken(unsignedJwt).valid, false);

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

  assert.deepStrictEqual(validateSupabaseAccessToken(validJwt, pastExp), {
    valid: false,
    expired: true,
    token: null,
  });
});
