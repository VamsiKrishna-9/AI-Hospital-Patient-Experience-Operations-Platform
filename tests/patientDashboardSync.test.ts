/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';

import {
  buildAppointmentEventKey,
  deriveNotificationFromAppointment,
} from '../src/server/appointmentNotifications';

test('Appointment notification keys are deterministic and prevent duplicates across polling/realtime', () => {
  const keyA = buildAppointmentEventKey('APT10001', 'Scheduled', '2026-12-26', '10:30:00', 'booked');
  const keyB = buildAppointmentEventKey('APT10001', 'Scheduled', '2026-12-26', '10:30', 'booked');
  assert.strictEqual(keyA, keyB, 'Time formatting difference (HH:MM:SS vs HH:MM) must produce identical event key');

  const keyConfirmed = buildAppointmentEventKey('APT10001', 'Confirmed', '2026-12-26', '10:30', 'confirmed');
  const keyCancelled = buildAppointmentEventKey('APT10001', 'Cancelled', '2026-12-26', '10:30', 'cancelled');
  const keyRescheduled = buildAppointmentEventKey('APT10001', 'Scheduled', '2026-12-28', '14:00', 'rescheduled');

  assert.notStrictEqual(keyA, keyConfirmed);
  assert.notStrictEqual(keyConfirmed, keyCancelled);
  assert.notStrictEqual(keyA, keyRescheduled);

  const derived = deriveNotificationFromAppointment({
    appointment_id: 'APT10001',
    patient_id: 'P1001',
    doctor_id: 'DOC100004',
    doctor_name: 'Dr. Sneha Yadav',
    specialty: 'Emergency Medicine Specialist',
    appointment_date: '2026-12-26',
    appointment_time: '10:30:00',
    status: 'Confirmed',
    created_at: '2026-12-24T08:00:00.000Z',
  });

  assert.strictEqual(derived.title, 'Appointment Confirmed');
  assert.strictEqual(derived.doctor_name, 'Dr. Sneha Yadav');
  assert.strictEqual(derived.specialty, 'Emergency Medicine Specialist');
  assert.strictEqual(derived.appointment_date, '2026-12-26');
  assert.strictEqual(derived.appointment_time, '10:30');
  assert.strictEqual(derived.event_key, keyConfirmed);
  assert.ok(derived.message.includes('APT10001'));
});

test('SQL migration enables patient_notifications RLS, deduplication, realtime publication, and trigger', () => {
  const sql = fs.readFileSync(
    'supabase/migrations/20261224000000_appointment_sync_and_notifications.sql',
    'utf8'
  );
  assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS public.patient_notifications'));
  assert.ok(sql.includes('UNIQUE (patient_id, event_key)'));
  assert.ok(sql.includes('ENABLE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('public.get_current_patient_id()'));
  assert.ok(sql.includes("ALTER PUBLICATION supabase_realtime ADD TABLE public.silver_appointments"));
  assert.ok(sql.includes("ALTER PUBLICATION supabase_realtime ADD TABLE public.patient_notifications"));
  assert.ok(sql.includes('trg_notify_patient_on_appointment_change'));
  assert.ok(sql.includes('ON CONFLICT (patient_id, event_key) DO NOTHING'));
});

test('Patient dashboard, AI agent, voice hook, and backend share one unified sync & notification architecture', () => {
  const dashboardSrc = fs.readFileSync('src/components/PatientDashboard.tsx', 'utf8');
  assert.ok(dashboardSrc.includes('POLL_INTERVAL_MS = 30000'), 'Must poll every 30 seconds');
  assert.ok(dashboardSrc.includes('visibilitychange'), 'Must refresh when tab becomes visible');
  assert.ok(dashboardSrc.includes("window.addEventListener('focus'"), 'Must refresh on window focus');
  assert.ok(dashboardSrc.includes('inFlightFetchRef') && dashboardSrc.includes('pendingRefetchRef'), 'Must deduplicate overlapping dashboard fetches');
  assert.ok(dashboardSrc.includes("event: 'INSERT'") && dashboardSrc.includes("event: 'UPDATE'"), 'Must subscribe to appointment INSERT and UPDATE realtime events');
  assert.ok(dashboardSrc.includes("table: 'silver_appointments'") && dashboardSrc.includes("table: 'patient_notifications'"));
  assert.ok(dashboardSrc.includes('removeChannel'), 'Must clean up realtime subscription on unmount');
  assert.ok(dashboardSrc.includes('onAppointmentBooked={handleAiAppointmentBooked}'));
  assert.ok(dashboardSrc.includes('apt.hospital_branch'), 'Must display real hospital_branch on appointment cards');
  assert.ok(!dashboardSrc.includes('SUPABASE_SERVICE_ROLE_KEY'), 'Never expose service role key in frontend');

  const agentPageSrc = fs.readFileSync('src/components/AiAppointmentAgentPage.tsx', 'utf8');
  assert.ok(
    agentPageSrc.includes('onAppointmentBooked') &&
      agentPageSrc.includes('response.appointment') &&
      agentPageSrc.includes('onAppointmentBooked: (apt)'),
    'Both text and voice bookings must invoke onAppointmentBooked'
  );

  const voiceHookSrc = fs.readFileSync('src/hooks/useAppointmentVoice.ts', 'utf8');
  assert.ok(
    voiceHookSrc.includes("case 'appointment_booked':") &&
      voiceHookSrc.includes('onAppointmentBookedRef'),
    'Voice hook must forward verified appointment_booked events'
  );

  const agentSvcSrc = fs.readFileSync('src/services/appointmentAgentService.ts', 'utf8');
  assert.ok(
    agentSvcSrc.includes('appointment?: Record<string, unknown>') &&
      agentSvcSrc.includes('directRes.data?.appointment'),
    'Text agent service must pass through confirmed appointment payload'
  );
});

test('POST /api/patient/notifications/read rejects unauthenticated requests with 401', async () => {
  let reachable = true;
  try {
    await fetch('http://localhost:3000/api/config');
  } catch {
    reachable = false;
  }
  if (!reachable) return;

  const res = await fetch('http://localhost:3000/api/patient/notifications/read', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.strictEqual(res.status, 401, 'Notifications read endpoint must require authentication');
});
