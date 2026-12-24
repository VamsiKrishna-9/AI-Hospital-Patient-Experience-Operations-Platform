/**
 * Automated Test Suite: Real Appointment Cancellation (Voice, Text & Dashboard Sync)
 * Uses isolated in-memory Supabase admin mocks (ZERO live DB mutations) to verify:
 * - Lookup by doctor name / date / time
 * - Ambiguous match clarification (never guesses)
 * - Explicit confirmation gate (never updates DB without confirmed=true)
 * - Ownership enforcement (cannot cancel another patient's appointment)
 * - Duplicate cancellation prevention (already Cancelled -> 409)
 * - Atomic UPDATE to status='Cancelled' (never DELETE) + read-back verification
 * - Notification persistence & deduplication
 * - Voice, text, API, and dashboard sync wiring
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  APPOINTMENT_AGENT_INTERACTIONS_TOOLS,
  APPOINTMENT_AGENT_LIVE_TOOLS,
  buildAppointmentAgentSystemInstruction,
  cancelAppointment,
  executeAppointmentTool,
  listPatientAppointments,
  type VerifiedAppointmentAuth,
} from '../src/server/appointmentAgentTools.ts';

const PATIENT_A_AUTH: VerifiedAppointmentAuth = {
  valid: true,
  statusCode: 200,
  userId: 'user-a',
  patientId: 'P-1001',
  fullName: 'Alice Patient',
  role: 'patient',
};

const PATIENT_B_AUTH: VerifiedAppointmentAuth = {
  valid: true,
  statusCode: 200,
  userId: 'user-b',
  patientId: 'P-2002',
  fullName: 'Bob Patient',
  role: 'patient',
};

interface MockAppointmentRow {
  appointment_id: string;
  patient_id: string;
  doctor_id: string;
  appointment_date: string;
  appointment_time: string;
  consultation_type: string;
  status: string;
  reason?: string;
  symptoms?: string;
  notes?: string;
}

interface MockDoctorRow {
  doctor_id: string;
  doctor_name: string;
  specialty: string;
  hospital_branch: string;
}

function createInMemorySupabase(
  initialAppointments: MockAppointmentRow[],
  doctors: MockDoctorRow[],
  opts: { failVerifyReadback?: boolean } = {}
) {
  const appointments = initialAppointments.map((r) => ({ ...r }));
  const notifications: Array<Record<string, any>> = [];
  let updateCount = 0;
  let deleteCount = 0;

  const admin = {
    from(table: string) {
      let op: 'select' | 'update' | 'delete' | 'upsert' = 'select';
      let updatePayload: Record<string, any> | null = null;
      const eqFilters: Array<[string, any]> = [];
      const inFilters: Array<[string, any[]]> = [];

      const applyFilters = <T extends Record<string, any>>(rows: T[]): T[] =>
        rows.filter(
          (row) =>
            eqFilters.every(([col, val]) => row[col] === val) &&
            inFilters.every(([col, vals]) => vals.includes(row[col]))
        );

      const execute = async (mode: 'list' | 'single' | 'maybeSingle') => {
        if (table === 'silver_doctors') {
          const matched = applyFilters(doctors);
          if (mode === 'maybeSingle' || mode === 'single') {
            return { data: matched[0] || null, error: null };
          }
          return { data: matched, error: null };
        }

        if (table === 'silver_appointments') {
          if (op === 'delete') {
            deleteCount += 1;
            return { data: null, error: { message: 'DELETE must never be called for cancellations' } };
          }

          if (op === 'update' && updatePayload) {
            const matched = applyFilters(appointments);
            if (matched.length === 0) {
              return { data: null, error: null };
            }
            updateCount += 1;
            Object.assign(matched[0], updatePayload);
            return { data: { ...matched[0] }, error: null };
          }

          const matched = applyFilters(appointments);
          if (mode === 'maybeSingle' || mode === 'single') {
            const row = matched[0] || null;
            if (row && opts.failVerifyReadback && updateCount > 0) {
              // Simulate broken DB persistence on read-back verification
              return { data: { ...row, status: 'Scheduled' }, error: null };
            }
            return { data: row ? { ...row } : null, error: null };
          }
          return { data: matched.map((r) => ({ ...r })), error: null };
        }

        if (table === 'patient_notifications') {
          return { data: notifications, error: null };
        }

        return { data: null, error: null };
      };

      const chain: any = {
        select() {
          if (op !== 'update') op = 'select';
          return chain;
        },
        update(payload: Record<string, any>) {
          op = 'update';
          updatePayload = payload;
          return chain;
        },
        delete() {
          op = 'delete';
          return chain;
        },
        upsert(payload: Record<string, any>) {
          op = 'upsert';
          const exists = notifications.some(
            (n) => n.patient_id === payload.patient_id && n.event_key === payload.event_key
          );
          if (!exists) notifications.push({ ...payload });
          return Promise.resolve({ data: payload, error: null });
        },
        eq(col: string, val: any) {
          eqFilters.push([col, val]);
          return chain;
        },
        in(col: string, vals: any[]) {
          inFilters.push([col, vals]);
          return chain;
        },
        order() {
          return chain;
        },
        limit() {
          return chain;
        },
        maybeSingle: () => execute('maybeSingle'),
        single: () => execute('single'),
        then(onFulfilled: any, onRejected: any) {
          return execute('list').then(onFulfilled, onRejected);
        },
      };

      return chain;
    },
  };

  return {
    admin,
    appointments,
    notifications,
    getUpdateCount: () => updateCount,
    getDeleteCount: () => deleteCount,
  };
}

const SAMPLE_DOCTORS: MockDoctorRow[] = [
  {
    doctor_id: 'DOC-RAMESH',
    doctor_name: 'Dr. Ramesh Kumar',
    specialty: 'Cardiology',
    hospital_branch: 'MediAI Heart & Vascular Specialty Institute',
  },
  {
    doctor_id: 'DOC-PRIYA',
    doctor_name: 'Dr. Priya Nair',
    specialty: 'Dermatology',
    hospital_branch: 'MediAI Medical Center — Main Campus',
  },
];

test('cancel_appointment is registered in both Gemini Live voice and Interactions text schemas', () => {
  const voiceTool = APPOINTMENT_AGENT_LIVE_TOOLS.find((t) => t.name === 'cancel_appointment');
  const textTool = APPOINTMENT_AGENT_INTERACTIONS_TOOLS.find((t) => t.name === 'cancel_appointment');
  assert.ok(voiceTool, 'Voice tool schema must include cancel_appointment');
  assert.ok(textTool, 'Text tool schema must include cancel_appointment');

  const prompt = buildAppointmentAgentSystemInstruction({ mode: 'voice', auth: PATIENT_A_AUTH });
  assert.ok(prompt.includes('cancel_appointment'));
  assert.ok(prompt.includes('Are you sure you want to cancel this appointment?'));
  assert.ok(prompt.includes('confirmed=true'));
});

test('Confirmation gate: confirmed=false resolves by doctor name and date WITHOUT updating DB', async () => {
  const db = createInMemorySupabase(
    [
      {
        appointment_id: 'APT-101',
        patient_id: 'P-1001',
        doctor_id: 'DOC-RAMESH',
        appointment_date: '2026-12-26',
        appointment_time: '10:00:00',
        consultation_type: 'In-Person',
        status: 'Scheduled',
      },
    ],
    SAMPLE_DOCTORS
  );

  const preview = await cancelAppointment(
    PATIENT_A_AUTH,
    {
      doctor_name: 'Dr. Ramesh',
      appointment_date: '2026-12-26',
      appointment_time: '10 AM',
      confirmed: false,
    },
    { adminClient: db.admin }
  );

  assert.equal(preview.ok, true);
  assert.equal((preview.data as any).cancelled, false);
  assert.equal((preview.data as any).needs_confirmation, true);
  assert.equal((preview.data as any).appointment.appointment_id, 'APT-101');
  assert.equal(
    (preview.data as any).confirmation_question,
    'Are you sure you want to cancel this appointment?'
  );
  assert.equal(db.getUpdateCount(), 0, 'Must NOT mutate DB before confirmation');
  assert.equal(db.appointments[0].status, 'Scheduled');
});

test('Voice & Text shared tool path: confirmed=true updates DB to Cancelled (never deletes) and creates deduplicated notification', async () => {
  const db = createInMemorySupabase(
    [
      {
        appointment_id: 'APT-201',
        patient_id: 'P-1001',
        doctor_id: 'DOC-RAMESH',
        appointment_date: '2026-12-26',
        appointment_time: '10:00',
        consultation_type: 'In-Person',
        status: 'Confirmed',
      },
    ],
    SAMPLE_DOCTORS
  );

  const res = await executeAppointmentTool(
    'cancel_appointment',
    {
      doctor_name: 'Dr. Ramesh',
      appointment_date: '2026-12-26',
      appointment_time: '10:00 AM',
      confirmed: true,
    },
    PATIENT_A_AUTH,
    { adminClient: db.admin }
  );

  assert.equal(res.ok, true);
  assert.equal(res.statusCode, 200);
  assert.equal((res.data as any).cancelled, true);
  assert.equal((res.data as any).verified_in_database, true);
  assert.equal(res.cancelledAppointment?.appointment_id, 'APT-201');
  assert.equal(res.cancelledAppointment?.status, 'Cancelled');
  assert.equal(db.appointments[0].status, 'Cancelled');
  assert.equal(db.getUpdateCount(), 1);
  assert.equal(db.getDeleteCount(), 0, 'Must update status, never delete row');
  assert.equal(db.notifications.length, 1);
  assert.equal(db.notifications[0].title, 'Appointment Cancelled');
  assert.equal(db.notifications[0].event_key, 'apt:APT-201:status:cancelled:2026-12-26_10:00');
});

test('Ambiguous appointment request asks for clarification and never guesses', async () => {
  const db = createInMemorySupabase(
    [
      {
        appointment_id: 'APT-301',
        patient_id: 'P-1001',
        doctor_id: 'DOC-RAMESH',
        appointment_date: '2026-12-26',
        appointment_time: '10:00',
        consultation_type: 'In-Person',
        status: 'Scheduled',
      },
      {
        appointment_id: 'APT-302',
        patient_id: 'P-1001',
        doctor_id: 'DOC-RAMESH',
        appointment_date: '2026-12-28',
        appointment_time: '14:30',
        consultation_type: 'In-Person',
        status: 'Confirmed',
      },
    ],
    SAMPLE_DOCTORS
  );

  const res = await cancelAppointment(
    PATIENT_A_AUTH,
    {
      doctor_name: 'Dr. Ramesh',
      confirmed: true,
    },
    { adminClient: db.admin }
  );

  assert.equal(res.ok, true);
  assert.equal((res.data as any).cancelled, false);
  assert.equal((res.data as any).needs_clarification, true);
  assert.equal((res.data as any).match_count, 2);
  assert.equal(db.getUpdateCount(), 0, 'Must never guess and cancel when multiple appointments match');
});

test('Security: Patient cannot cancel another patient’s appointment and spoofed patient_id is ignored', async () => {
  const db = createInMemorySupabase(
    [
      {
        appointment_id: 'APT-OTHER',
        patient_id: 'P-2002',
        doctor_id: 'DOC-PRIYA',
        appointment_date: '2026-12-27',
        appointment_time: '11:00',
        consultation_type: 'In-Person',
        status: 'Scheduled',
      },
    ],
    SAMPLE_DOCTORS
  );

  // Patient A tries to cancel Patient B's appointment by ID
  const crossPatient = await executeAppointmentTool(
    'cancel_appointment',
    {
      appointment_id: 'APT-OTHER',
      patient_id: 'P-2002', // spoofed client arg must be ignored
      confirmed: true,
    },
    PATIENT_A_AUTH,
    { adminClient: db.admin }
  );

  assert.equal(crossPatient.ok, false);
  assert.equal(crossPatient.statusCode, 403);
  assert.equal(crossPatient.error?.includes('Dr. Priya'), false, 'Must not leak other patient doctor info');
  assert.equal(db.appointments[0].status, 'Scheduled');
  assert.equal(db.getUpdateCount(), 0);

  // Patient B CAN cancel their own appointment
  const ownerRes = await cancelAppointment(
    PATIENT_B_AUTH,
    { appointment_id: 'APT-OTHER', confirmed: true },
    { adminClient: db.admin }
  );
  assert.equal(ownerRes.ok, true);
  assert.equal(db.appointments[0].status, 'Cancelled');
});

test('Duplicate cancellation prevention: already-cancelled appointment returns 409', async () => {
  const db = createInMemorySupabase(
    [
      {
        appointment_id: 'APT-DUP',
        patient_id: 'P-1001',
        doctor_id: 'DOC-RAMESH',
        appointment_date: '2026-12-26',
        appointment_time: '10:00',
        consultation_type: 'In-Person',
        status: 'Cancelled',
      },
    ],
    SAMPLE_DOCTORS
  );

  const byId = await cancelAppointment(
    PATIENT_A_AUTH,
    { appointment_id: 'APT-DUP', confirmed: true },
    { adminClient: db.admin }
  );
  assert.equal(byId.ok, false);
  assert.equal(byId.statusCode, 409);
  assert.ok(byId.error?.toLowerCase().includes('already cancelled'));
  assert.equal(db.getUpdateCount(), 0);

  const byFilter = await cancelAppointment(
    PATIENT_A_AUTH,
    { doctor_name: 'Dr. Ramesh', appointment_date: '2026-12-26', confirmed: true },
    { adminClient: db.admin }
  );
  assert.equal(byFilter.ok, false);
  assert.equal(byFilter.statusCode, 409);
  assert.equal(db.getUpdateCount(), 0);
});

test('Verification safety: does not claim success if DB read-back does not confirm Cancelled status', async () => {
  const db = createInMemorySupabase(
    [
      {
        appointment_id: 'APT-VERIFY',
        patient_id: 'P-1001',
        doctor_id: 'DOC-RAMESH',
        appointment_date: '2026-12-26',
        appointment_time: '10:00',
        consultation_type: 'In-Person',
        status: 'Scheduled',
      },
    ],
    SAMPLE_DOCTORS,
    { failVerifyReadback: true }
  );

  const res = await cancelAppointment(
    PATIENT_A_AUTH,
    { appointment_id: 'APT-VERIFY', confirmed: true },
    { adminClient: db.admin }
  );
  assert.equal(res.ok, false);
  assert.equal(res.statusCode, 500);
  assert.equal(res.cancelledAppointment, undefined);
  assert.ok(res.error?.toLowerCase().includes('could not be verified'));
});

test('list_my_appointments marks only Scheduled/Confirmed appointments as cancellable and scopes to authenticated patient', async () => {
  const db = createInMemorySupabase(
    [
      {
        appointment_id: 'APT-L1',
        patient_id: 'P-1001',
        doctor_id: 'DOC-RAMESH',
        appointment_date: '2026-12-26',
        appointment_time: '10:00',
        consultation_type: 'In-Person',
        status: 'Scheduled',
      },
      {
        appointment_id: 'APT-L2',
        patient_id: 'P-1001',
        doctor_id: 'DOC-PRIYA',
        appointment_date: '2026-12-20',
        appointment_time: '11:00',
        consultation_type: 'In-Person',
        status: 'Cancelled',
      },
      {
        appointment_id: 'APT-L3',
        patient_id: 'P-2002',
        doctor_id: 'DOC-PRIYA',
        appointment_date: '2026-12-29',
        appointment_time: '15:00',
        consultation_type: 'In-Person',
        status: 'Scheduled',
      },
    ],
    SAMPLE_DOCTORS
  );

  const res = await listPatientAppointments(PATIENT_A_AUTH, { adminClient: db.admin });
  assert.equal(res.ok, true);
  const apts = (res.data as any).appointments as Array<Record<string, any>>;
  assert.equal(apts.length, 2, 'Must never return another patient’s appointments');
  assert.equal(apts.find((a) => a.appointment_id === 'APT-L1')?.cancellable, true);
  assert.equal(apts.find((a) => a.appointment_id === 'APT-L2')?.cancellable, false);
});

test('End-to-end wiring: voice, text, API, service, and dashboard all synchronize cancellations immediately', () => {
  const voiceServer = fs.readFileSync(path.resolve('src/server/liveAppointmentVoice.ts'), 'utf8');
  const textServer = fs.readFileSync(path.resolve('src/server/appointmentAgentText.ts'), 'utf8');
  const expressServer = fs.readFileSync(path.resolve('server.ts'), 'utf8');
  const agentService = fs.readFileSync(path.resolve('src/services/appointmentAgentService.ts'), 'utf8');
  const voiceHook = fs.readFileSync(path.resolve('src/hooks/useAppointmentVoice.ts'), 'utf8');
  const agentPage = fs.readFileSync(path.resolve('src/components/AiAppointmentAgentPage.tsx'), 'utf8');
  const dashboard = fs.readFileSync(path.resolve('src/components/PatientDashboard.tsx'), 'utf8');

  assert.ok(voiceServer.includes("type: 'appointment_cancelled'"));
  assert.ok(textServer.includes('cancelledAppointment'));
  assert.ok(expressServer.includes('cancelledAppointment'));
  assert.ok(expressServer.includes('await cancelAppointment('));
  assert.ok(agentService.includes('cancelledAppointment'));
  assert.ok(voiceHook.includes("case 'appointment_cancelled':"));
  assert.ok(agentPage.includes('onAppointmentCancelled'));
  assert.ok(dashboard.includes('handleAiAppointmentCancelled'));
  assert.ok(dashboard.includes('onAppointmentCancelled={handleAiAppointmentCancelled}'));
  assert.ok(dashboard.includes("event: 'UPDATE'"));
  assert.ok(dashboard.includes('keyB.localeCompare(keyA)'));
});
