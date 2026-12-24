/**
 * Automated Test Suite: Past-Time Appointment Booking Validation (Cases A-H)
 * Verifies authoritative server-side validation in Asia/Kolkata (IST, UTC+5:30),
 * doctor availability_schedule working hours enforcement, shared voice/text tool
 * protection before any DB insert, and SQL migration safety invariants.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_HOSPITAL_TIMEZONE,
  PAST_APPOINTMENT_ERROR_MESSAGE,
  validateAppointmentTimeSlot,
  validateDoctorWorkingHours,
  validateFutureAppointmentDateTime,
} from '../src/server/bookingValidation.ts';
import {
  bookAppointment,
  checkAvailability,
  executeAppointmentTool,
  buildAppointmentAgentSystemInstruction,
  type VerifiedAppointmentAuth,
} from '../src/server/appointmentAgentTools.ts';

// Reference instant: 2026-12-24 09:30:00 UTC === 2026-12-24 15:00 IST (Thursday 3:00 PM IST)
const NOW_3PM_IST = new Date('2026-12-24T09:30:00.000Z');
const TODAY_IST = '2026-12-24'; // Thursday
const TOMORROW_IST = '2026-12-25'; // Friday
const YESTERDAY_IST = '2026-12-23'; // Wednesday
const SATURDAY_IST = '2026-12-26'; // Saturday

const MOCK_AUTH: VerifiedAppointmentAuth = {
  valid: true,
  statusCode: 200,
  userId: 'user-test-1',
  patientId: 'P-TEST-1',
  fullName: 'Test Patient',
  role: 'patient',
};

interface MockDbOptions {
  doctor?: Record<string, any> | null;
  existingDoctorBookings?: Array<{ appointment_id: string; appointment_time: string; status: string }>;
  existingPatientBookings?: Array<{ appointment_id: string; doctor_id: string; appointment_time: string; status: string }>;
  insertError?: { code?: string; message: string } | null;
}

function createMockSupabaseAdmin(opts: MockDbOptions = {}) {
  const state = {
    queryCount: 0,
    insertCount: 0,
    lastInsertPayload: null as Record<string, any> | null,
  };

  const defaultDoctor = {
    doctor_id: 'DOC-TEST-01',
    doctor_name: 'Dr. Priya Sharma',
    specialty: 'General Medicine',
    hospital_branch: 'MediAI Medical Center — Main Campus',
    consultation_fee: 800,
    availability_schedule: 'Mon-Fri: 9:00 AM - 5:00 PM',
    is_active: true,
  };

  const doctorRow = opts.doctor === undefined ? defaultDoctor : opts.doctor;
  const docBookings = opts.existingDoctorBookings || [];
  const patBookings = opts.existingPatientBookings || [];

  const admin = {
    from(table: string) {
      const filters: Record<string, any> = {};
      let op: 'select' | 'insert' | 'upsert' = 'select';
      let payload: any = null;

      const resolve = async () => {
        if (table === 'silver_doctors') {
          state.queryCount += 1;
          if (doctorRow && (!filters.doctor_id || doctorRow.doctor_id === filters.doctor_id)) {
            return { data: doctorRow, error: null };
          }
          return { data: null, error: null };
        }

        if (table === 'silver_appointments') {
          if (op === 'insert') {
            state.insertCount += 1;
            state.lastInsertPayload = payload;
            if (opts.insertError) {
              return { data: null, error: opts.insertError };
            }
            return {
              data: {
                appointment_id: 'APT-MOCK-1001',
                ...payload,
                created_at: NOW_3PM_IST.toISOString(),
              },
              error: null,
            };
          }

          state.queryCount += 1;
          if (filters.appointment_id) {
            return {
              data: state.lastInsertPayload
                ? { appointment_id: 'APT-MOCK-1001', ...state.lastInsertPayload }
                : null,
              error: null,
            };
          }
          if (filters.patient_id) {
            return { data: patBookings, error: null };
          }
          return { data: docBookings, error: null };
        }

        if (table === 'patient_notifications') {
          return { data: null, error: null };
        }

        return { data: null, error: null };
      };

      const chain: any = {
        select() {
          if (op !== 'insert') op = 'select';
          return chain;
        },
        insert(row: any) {
          op = 'insert';
          payload = row;
          return chain;
        },
        upsert(row: any) {
          op = 'upsert';
          payload = row;
          return Promise.resolve({ data: row, error: null });
        },
        eq(col: string, val: any) {
          filters[col] = val;
          return chain;
        },
        in(col: string, vals: any) {
          filters[col] = vals;
          return chain;
        },
        maybeSingle: resolve,
        single: resolve,
        then(onFulfilled: any, onRejected: any) {
          return resolve().then(onFulfilled, onRejected);
        },
      };
      return chain;
    },
  };

  return { admin, state };
}

test('Case A: Today at 10:00 AM when current IST time is 3:00 PM -> REJECT before DB access', async () => {
  const { admin, state } = createMockSupabaseAdmin();
  const res = await bookAppointment(
    MOCK_AUTH,
    {
      doctor_id: 'DOC-TEST-01',
      appointment_date: TODAY_IST,
      appointment_time: '10:00 AM',
      reason: 'Routine checkup',
    },
    { referenceDate: NOW_3PM_IST, adminClient: admin }
  );

  assert.equal(res.ok, false);
  assert.equal(res.statusCode, 400);
  assert.equal(res.error, PAST_APPOINTMENT_ERROR_MESSAGE);
  assert.equal(state.insertCount, 0, 'Must never INSERT a past appointment');
  assert.equal(state.queryCount, 0, 'Must reject past time before querying Supabase');
});

test('Case B: Today at 2:59 PM (14:59) when current IST time is 3:00 PM -> REJECT with past-time message', async () => {
  const check = validateFutureAppointmentDateTime(TODAY_IST, '14:59', 'Asia/Kolkata', NOW_3PM_IST);
  assert.equal(check.valid, false);
  assert.equal(check.isPast, true);
  assert.equal(check.message, PAST_APPOINTMENT_ERROR_MESSAGE);

  const slotCheck = validateAppointmentTimeSlot('14:59', TODAY_IST, 'Asia/Kolkata', NOW_3PM_IST);
  assert.equal(slotCheck.valid, false);
  assert.equal(slotCheck.isPast, true);
  assert.equal(slotCheck.message, PAST_APPOINTMENT_ERROR_MESSAGE);

  const { admin, state } = createMockSupabaseAdmin();
  const res = await bookAppointment(
    MOCK_AUTH,
    {
      doctor_id: 'DOC-TEST-01',
      appointment_date: TODAY_IST,
      appointment_time: '2:59 PM',
      reason: 'Follow-up',
    },
    { referenceDate: NOW_3PM_IST, adminClient: admin }
  );

  assert.equal(res.ok, false);
  assert.equal(res.statusCode, 400);
  assert.equal(res.error, PAST_APPOINTMENT_ERROR_MESSAGE);
  assert.equal(state.insertCount, 0);
});

test('Case C: Today at 4:00 PM (16:00) when current IST time is 3:00 PM -> ACCEPT if doctor is available', async () => {
  const { admin, state } = createMockSupabaseAdmin();
  const res = await bookAppointment(
    MOCK_AUTH,
    {
      doctor_id: 'DOC-TEST-01',
      appointment_date: TODAY_IST,
      appointment_time: '4:00 PM',
      reason: 'Fever consultation',
    },
    { referenceDate: NOW_3PM_IST, adminClient: admin }
  );

  assert.equal(res.ok, true);
  assert.equal(res.statusCode, 201);
  assert.equal(state.insertCount, 1);
  assert.equal(state.lastInsertPayload?.appointment_date, TODAY_IST);
  assert.equal(state.lastInsertPayload?.appointment_time, '16:00');
});

test('Case D: Tomorrow at 10:00 AM -> ACCEPT if doctor is available', async () => {
  const { admin, state } = createMockSupabaseAdmin();
  const res = await bookAppointment(
    MOCK_AUTH,
    {
      doctor_id: 'DOC-TEST-01',
      appointment_date: TOMORROW_IST,
      appointment_time: '10:00 AM',
      reason: 'Annual physical',
    },
    { referenceDate: NOW_3PM_IST, adminClient: admin }
  );

  assert.equal(res.ok, true);
  assert.equal(res.statusCode, 201);
  assert.equal(state.insertCount, 1);
  assert.equal(state.lastInsertPayload?.appointment_date, TOMORROW_IST);
  assert.equal(state.lastInsertPayload?.appointment_time, '10:00');
});

test('Case E: Yesterday at 10:00 AM -> REJECT before DB access', async () => {
  const { admin, state } = createMockSupabaseAdmin();
  const res = await bookAppointment(
    MOCK_AUTH,
    {
      doctor_id: 'DOC-TEST-01',
      appointment_date: YESTERDAY_IST,
      appointment_time: '10:00 AM',
      reason: 'Back pain',
    },
    { referenceDate: NOW_3PM_IST, adminClient: admin }
  );

  assert.equal(res.ok, false);
  assert.equal(res.statusCode, 400);
  assert.ok(res.error?.includes(PAST_APPOINTMENT_ERROR_MESSAGE));
  assert.equal(state.insertCount, 0);
  assert.equal(state.queryCount, 0);
});

test('Case F: Appointment time exactly equal to current time (3:00 PM IST) -> REJECT', async () => {
  const { admin, state } = createMockSupabaseAdmin();
  const res = await bookAppointment(
    MOCK_AUTH,
    {
      doctor_id: 'DOC-TEST-01',
      appointment_date: TODAY_IST,
      appointment_time: '3:00 PM',
      reason: 'Headache',
    },
    { referenceDate: NOW_3PM_IST, adminClient: admin }
  );

  assert.equal(res.ok, false);
  assert.equal(res.statusCode, 400);
  assert.equal(res.error, PAST_APPOINTMENT_ERROR_MESSAGE);
  assert.equal(state.insertCount, 0);
});

test('Cases G & H: Both voice and text booking dispatch through executeAppointmentTool and REJECT past slots', async () => {
  const voiceSrc = fs.readFileSync(path.resolve('src/server/liveAppointmentVoice.ts'), 'utf8');
  const textSrc = fs.readFileSync(path.resolve('src/server/appointmentAgentText.ts'), 'utf8');
  assert.ok(voiceSrc.includes('executeAppointmentTool'), 'Voice agent must use shared executeAppointmentTool');
  assert.ok(textSrc.includes('executeAppointmentTool'), 'Text agent must use shared executeAppointmentTool');

  const { admin, state } = createMockSupabaseAdmin();

  // Case G (Voice booking invocation)
  const voiceRes = await executeAppointmentTool(
    'book_appointment',
    {
      doctor_id: 'DOC-TEST-01',
      appointment_date: TODAY_IST,
      appointment_time: '10:00 AM',
      reason: 'Voice-requested visit',
    },
    MOCK_AUTH,
    { referenceDate: NOW_3PM_IST, adminClient: admin }
  );
  assert.equal(voiceRes.ok, false);
  assert.equal(voiceRes.error, PAST_APPOINTMENT_ERROR_MESSAGE);

  // Case H (Text booking invocation)
  const textRes = await executeAppointmentTool(
    'book_appointment',
    {
      doctor_id: 'DOC-TEST-01',
      appointment_date: TODAY_IST,
      appointment_time: '14:59',
      reason: 'Text-requested visit',
    },
    MOCK_AUTH,
    { referenceDate: NOW_3PM_IST, adminClient: admin }
  );
  assert.equal(textRes.ok, false);
  assert.equal(textRes.error, PAST_APPOINTMENT_ERROR_MESSAGE);
  assert.equal(state.insertCount, 0, 'Neither voice nor text may insert a past booking');
});

test('Doctor working hours: validates all real silver_doctors availability_schedule formats', () => {
  // Morning Mon-Fri shift
  assert.equal(validateDoctorWorkingHours('Mon-Fri 9AM-1PM', TOMORROW_IST, '10:00').valid, true);
  assert.equal(validateDoctorWorkingHours('Mon-Fri 9AM-1PM', TOMORROW_IST, '14:00').valid, false);
  assert.equal(validateDoctorWorkingHours('Mon-Fri 9AM-1PM', SATURDAY_IST, '10:00').valid, false);

  // Afternoon Mon-Fri shift
  assert.equal(validateDoctorWorkingHours('Mon-Fri 2PM-6PM', TODAY_IST, '16:00').valid, true);
  assert.equal(validateDoctorWorkingHours('Mon-Fri 2PM-6PM', TODAY_IST, '10:00').valid, false);

  // Tue-Sat shift
  assert.equal(validateDoctorWorkingHours('Tue-Sat 10AM-3PM', SATURDAY_IST, '10:30').valid, true);
  assert.equal(validateDoctorWorkingHours('Tue-Sat 10AM-3PM', SATURDAY_IST, '15:00').valid, false);

  // Mon-Sat evening shift
  assert.equal(validateDoctorWorkingHours('Mon-Sat 4PM-8PM', TODAY_IST, '16:00').valid, true);
  assert.equal(validateDoctorWorkingHours('Mon-Sat 4PM-8PM', TODAY_IST, '14:30').valid, false);

  // Weekends Only
  assert.equal(validateDoctorWorkingHours('Weekends Only', TODAY_IST, '16:00').valid, false);
  assert.equal(validateDoctorWorkingHours('Weekends Only', SATURDAY_IST, '10:00').valid, true);

  // Unrestricted / sentinel schedules
  assert.equal(validateDoctorWorkingHours('24x7 On Call', TODAY_IST, '16:00').valid, true);
  assert.equal(validateDoctorWorkingHours('Anytime', TODAY_IST, '16:00').valid, true);
  assert.equal(validateDoctorWorkingHours('****', TODAY_IST, '16:00').valid, true);
  assert.equal(validateDoctorWorkingHours(null, TODAY_IST, '16:00').valid, true);
});

test('bookAppointment & checkAvailability enforce doctor working hours and filter past slots in IST', async () => {
  const { admin, state } = createMockSupabaseAdmin({
    doctor: {
      doctor_id: 'DOC-MORNING',
      doctor_name: 'Dr. Morning Shift',
      specialty: 'Cardiology',
      hospital_branch: 'BR-CARD',
      consultation_fee: 1000,
      availability_schedule: 'Mon-Fri 9AM-1PM',
      is_active: true,
    },
  });

  // At 3:00 PM IST, morning shift doctor has NO available future slots left today
  const avail = await checkAvailability(
    { doctor_id: 'DOC-MORNING', appointment_date: TODAY_IST, preferred_time: '4:00 PM' },
    { referenceDate: NOW_3PM_IST, adminClient: admin }
  );
  assert.equal(avail.ok, true);
  assert.deepEqual((avail.data as any).available_slots, []);
  assert.equal((avail.data as any).preferred_time_check.available, false);

  // Attempting to book 4:00 PM today with morning-shift doctor must be rejected
  const bookOutside = await bookAppointment(
    MOCK_AUTH,
    {
      doctor_id: 'DOC-MORNING',
      appointment_date: TODAY_IST,
      appointment_time: '16:00',
      reason: 'Chest check',
    },
    { referenceDate: NOW_3PM_IST, adminClient: admin }
  );
  assert.equal(bookOutside.ok, false);
  assert.equal(bookOutside.statusCode, 400);
  assert.ok(bookOutside.error?.includes('Mon-Fri 9AM-1PM'));
  assert.equal(state.insertCount, 0);
});

test('System instruction uses Asia/Kolkata default timezone and prohibits past-time confirmations', () => {
  const originalEnv = process.env.HOSPITAL_TIMEZONE;
  try {
    delete process.env.HOSPITAL_TIMEZONE;
    assert.equal(DEFAULT_HOSPITAL_TIMEZONE, 'Asia/Kolkata');

    const prompt = buildAppointmentAgentSystemInstruction({ mode: 'voice', auth: MOCK_AUTH });
    assert.ok(prompt.includes('(Asia/Kolkata)'));
    assert.ok(prompt.includes(PAST_APPOINTMENT_ERROR_MESSAGE));
    assert.ok(prompt.includes('NEVER confirm, book, or imply availability'));
  } finally {
    process.env.HOSPITAL_TIMEZONE = originalEnv;
  }
});

test('Database migration contains Asia/Kolkata trigger, safe unique indexes, and locked-down RPC', () => {
  const sql = fs.readFileSync(
    path.resolve('supabase/migrations/20261224010000_prevent_past_and_double_bookings.sql'),
    'utf8'
  );
  assert.ok(sql.includes("timezone('Asia/Kolkata', now())"));
  assert.ok(sql.includes(PAST_APPOINTMENT_ERROR_MESSAGE));
  assert.ok(sql.includes('trg_validate_silver_appointment_booking'));
  assert.ok(sql.includes('idx_unique_active_doctor_slot'));
  assert.ok(sql.includes('idx_unique_active_patient_slot'));
  assert.ok(sql.includes('FROM PUBLIC, anon, authenticated'));
  assert.ok(sql.includes('TO service_role'));
});
