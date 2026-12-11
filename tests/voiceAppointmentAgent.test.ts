/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VOICE_BOOKING_NODES,
  createVoiceBookingSession,
  runVoiceBookingTurn,
  clearAllVoiceBookingSessionsForTest,
  getOwnedVoiceBookingSession,
} from '../src/server/voiceBookingGraph';
import {
  VoiceBookingRepository,
  SilverDoctorRow,
  SilverFeedbackRow,
  SilverAppointmentSlotRow,
  CreateAppointmentInput,
  CreateAppointmentResult,
  acquireSlotLock,
  releaseSlotLock,
  getPatientVoiceNotifications,
  upsertPatientBookingNotification,
  clearPatientVoiceNotificationsForTest,
} from '../src/server/voiceBookingEngine';
import { getHospitalLocalDateTime } from '../src/server/bookingValidation';
import type { AppointmentRecord } from '../src/types/patient';

/**
 * Helper to compute a valid future weekday YYYY-MM-DD in hospital timezone
 */
function getFutureWeekdayDate(daysAheadMin: number = 2, preferredWeekday?: number): string {
  const local = getHospitalLocalDateTime();
  const [y, m, d] = local.dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + daysAheadMin);

  for (let i = 0; i < 14; i++) {
    const dow = dt.getUTCDay(); // 0=Sun, 6=Sat
    if (preferredWeekday !== undefined) {
      if (dow === preferredWeekday) break;
    } else if (dow >= 1 && dow <= 5) {
      break;
    }
    dt.setUTCDate(dt.getUTCDate() + 1);
  }

  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(
    dt.getUTCDate()
  ).padStart(2, '0')}`;
}

/**
 * Deterministic in-memory repository faithfully modeling verified Silver tables:
 * - silver_doctors
 * - silver_feedback
 * - silver_appointments (with concurrency-safe slot mutex + conflict/duplicate checks)
 */
class InMemorySilverBookingRepo implements VoiceBookingRepository {
  public doctors: SilverDoctorRow[];
  public feedback: SilverFeedbackRow[];
  public appointments: AppointmentRecord[];
  private seq = 1000;
  private artificialDelayMs: number;

  constructor(params: {
    doctors: SilverDoctorRow[];
    feedback?: SilverFeedbackRow[];
    appointments?: AppointmentRecord[];
    artificialDelayMs?: number;
  }) {
    this.doctors = params.doctors;
    this.feedback = params.feedback || [];
    this.appointments = [...(params.appointments || [])];
    this.artificialDelayMs = params.artificialDelayMs || 0;
  }

  async listActiveDoctors(): Promise<SilverDoctorRow[]> {
    return this.doctors.filter((d) => d.is_active !== false);
  }

  async getDoctorById(doctorId: string): Promise<SilverDoctorRow | null> {
    return this.doctors.find((d) => d.doctor_id === doctorId) || null;
  }

  async listFeedbackForDoctors(doctorIds: string[]): Promise<SilverFeedbackRow[]> {
    const set = new Set(doctorIds);
    return this.feedback.filter((f) => set.has(f.doctor_id));
  }

  async listActiveAppointmentsOnDate(
    dateStr: string,
    doctorIds?: string[]
  ): Promise<SilverAppointmentSlotRow[]> {
    const set = doctorIds ? new Set(doctorIds) : null;
    return this.appointments
      .filter((a) => {
        if (a.appointment_date !== dateStr) return false;
        const st = (a.status || '').toLowerCase();
        if (st === 'cancelled' || st === 'no show') return false;
        if (set && !set.has(a.doctor_id)) return false;
        return true;
      })
      .map((a) => ({
        appointment_id: a.appointment_id,
        patient_id: a.patient_id,
        doctor_id: a.doctor_id,
        appointment_date: a.appointment_date,
        appointment_time: a.appointment_time,
        status: a.status,
      }));
  }

  async listPatientActiveAppointmentsOnDate(
    patientId: string,
    dateStr: string
  ): Promise<SilverAppointmentSlotRow[]> {
    return this.appointments
      .filter((a) => {
        if (a.patient_id !== patientId || a.appointment_date !== dateStr) return false;
        const st = (a.status || '').toLowerCase();
        return st !== 'cancelled' && st !== 'no show';
      })
      .map((a) => ({
        appointment_id: a.appointment_id,
        patient_id: a.patient_id,
        doctor_id: a.doctor_id,
        appointment_date: a.appointment_date,
        appointment_time: a.appointment_time,
        status: a.status,
      }));
  }

  async createAppointment(input: CreateAppointmentInput): Promise<CreateAppointmentResult> {
    const normalizedTime = input.appointmentTime.trim().slice(0, 5);
    const lockAcquired = acquireSlotLock(input.doctorId, input.appointmentDate, normalizedTime);
    if (!lockAcquired) {
      return {
        success: false,
        conflict: true,
        error: 'This time slot is currently being reserved by another patient.',
      };
    }

    try {
      if (this.artificialDelayMs > 0) {
        await new Promise((r) => setTimeout(r, this.artificialDelayMs));
      }

      const doctorConflict = this.appointments.some(
        (a) =>
          a.doctor_id === input.doctorId &&
          a.appointment_date === input.appointmentDate &&
          a.appointment_time.slice(0, 5) === normalizedTime &&
          a.status !== 'Cancelled' &&
          a.status !== 'No Show'
      );
      if (doctorConflict) {
        return {
          success: false,
          conflict: true,
          error: 'This time slot has already been booked.',
        };
      }

      const patientConflict = this.appointments.some(
        (a) =>
          a.patient_id === input.patientId &&
          a.appointment_date === input.appointmentDate &&
          a.appointment_time.slice(0, 5) === normalizedTime &&
          a.status !== 'Cancelled' &&
          a.status !== 'No Show'
      );
      if (patientConflict) {
        return {
          success: false,
          duplicatePatientBooking: true,
          error: 'You already have an appointment scheduled at this date and time.',
        };
      }

      const doc = this.doctors.find((d) => d.doctor_id === input.doctorId);
      const id = `APT${++this.seq}`;
      const record: AppointmentRecord = {
        appointment_id: id,
        patient_id: input.patientId,
        doctor_id: input.doctorId,
        doctor_name: doc?.doctor_name || input.doctorId,
        specialty: doc?.specialty || 'General Medicine',
        department_name: doc?.department_name || doc?.specialty || 'General Medicine',
        branch_name: doc?.hospital_branch || 'Central Hospital Campus',
        appointment_date: input.appointmentDate,
        appointment_time: normalizedTime,
        status: 'Scheduled',
        consultation_type: input.consultationType,
        appointment_type: input.consultationType,
        reason: input.reason || undefined,
      };
      this.appointments.push(record);
      return { success: true, appointment: record };
    } finally {
      releaseSlotLock(input.doctorId, input.appointmentDate, normalizedTime);
    }
  }
}

function buildStandardDoctors(): SilverDoctorRow[] {
  return [
    {
      doctor_id: 'DOC-CARD-1',
      doctor_name: 'Dr. Elena Rostova',
      specialty: 'Cardiology',
      department_name: 'Cardiology',
      qualification: 'MD, FACC',
      experience_years: 16,
      hospital_branch: 'Central Medical Pavilion',
      consultation_fee: 180,
      availability: 'Mon-Fri 09:00-17:00',
      availability_schedule: 'Mon-Fri 09:00-17:00',
      rating: 4.9,
      is_active: true,
    },
    {
      doctor_id: 'DOC-CARD-2',
      doctor_name: 'Dr. Marcus Chen',
      specialty: 'Cardiology',
      department_name: 'Cardiology',
      qualification: 'MD',
      experience_years: 9,
      hospital_branch: 'North Wing Clinic',
      consultation_fee: 150,
      availability: 'Mon-Fri 09:00-17:00',
      availability_schedule: 'Mon-Fri 09:00-17:00',
      rating: 4.5,
      is_active: true,
    },
    {
      doctor_id: 'DOC-DERM-1',
      doctor_name: 'Dr. Priya Nair',
      specialty: 'Dermatology',
      department_name: 'Dermatology',
      qualification: 'MD, FAAD',
      experience_years: 11,
      hospital_branch: 'Central Medical Pavilion',
      consultation_fee: 140,
      availability: 'Mon-Fri 09:00-16:00',
      availability_schedule: 'Mon-Fri 09:00-16:00',
      rating: 4.8,
      is_active: true,
    },
    {
      doctor_id: 'DOC-PED-1',
      doctor_name: 'Dr. Lucas Bennett',
      specialty: 'Pediatrics',
      department_name: 'Pediatrics',
      qualification: 'MD',
      experience_years: 8,
      hospital_branch: 'Westside Family Center',
      consultation_fee: 120,
      availability: 'Mon-Wed 09:00-12:00',
      availability_schedule: 'Mon-Wed 09:00-12:00',
      rating: 4.6,
      is_active: true,
    },
  ];
}

function buildStandardFeedback(): SilverFeedbackRow[] {
  return [
    { doctor_id: 'DOC-CARD-1', rating: 5, doctor_rating: 5, sentiment: 'positive' },
    { doctor_id: 'DOC-CARD-1', rating: 5, doctor_rating: 4.9, sentiment: 'positive' },
    { doctor_id: 'DOC-CARD-1', rating: 4.8, doctor_rating: 4.8, sentiment: 'positive' },
    { doctor_id: 'DOC-CARD-2', rating: 4.5, doctor_rating: 4.5, sentiment: 'positive' },
    { doctor_id: 'DOC-DERM-1', rating: 4.8, doctor_rating: 4.9, sentiment: 'positive' },
  ];
}

test.beforeEach(() => {
  clearAllVoiceBookingSessionsForTest();
  clearPatientVoiceNotificationsForTest();
});

test('LangGraph workflow exports all 13 required node names', () => {
  const expected = [
    'understand_patient_request',
    'extract_requirements',
    'collect_missing_information',
    'identify_specialty',
    'search_doctors',
    'rank_doctors',
    'check_availability',
    'recommend_doctor',
    'collect_patient_confirmation',
    'validate_booking',
    'execute_booking',
    'send_dashboard_notification',
    'booking_completed',
  ];
  assert.deepEqual([...VOICE_BOOKING_NODES], expected);
});

test('Scenario 1: Patient provides department, date, and time in one sentence (skips missing-info step)', async () => {
  const repo = new InMemorySilverBookingRepo({
    doctors: buildStandardDoctors(),
    feedback: buildStandardFeedback(),
  });
  const targetDate = getFutureWeekdayDate(3);
  const { session } = createVoiceBookingSession({ patientId: 'PAT-101', userId: 'USR-101' });

  const result = await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-101',
    userId: 'USR-101',
    utterance: `Book a cardiology appointment on ${targetDate} at 10:00 AM`,
    inputMode: 'voice',
    options: { repository: repo, skipLlm: true },
  });

  assert.equal(result.status, 'ok');
  assert.equal(result.response.requirements.specialty, 'Cardiology & Vascular Medicine');
  assert.equal(result.response.requirements.appointmentDate, targetDate);
  assert.equal(result.response.requirements.preferredTime, '10:00');
  assert.ok(!result.response.nodeTrace.includes('collect_missing_information'));
  assert.ok(result.response.nodeTrace.includes('identify_specialty'));
  assert.ok(result.response.nodeTrace.includes('search_doctors'));
  assert.ok(result.response.nodeTrace.includes('check_availability'));
  assert.ok(result.response.nodeTrace.includes('rank_doctors'));
  assert.ok(result.response.nodeTrace.includes('recommend_doctor'));
  assert.equal(result.response.recommendedDoctor?.doctor_id, 'DOC-CARD-1');
  assert.equal(result.response.stage, 'awaiting_confirmation');
});

test('Scenario 2: Patient asks agent to recommend a doctor (ranks by verified DB rating, experience, feedback)', async () => {
  const repo = new InMemorySilverBookingRepo({
    doctors: buildStandardDoctors(),
    feedback: buildStandardFeedback(),
  });
  const targetDate = getFutureWeekdayDate(3);
  const { session } = createVoiceBookingSession({ patientId: 'PAT-102', userId: 'USR-102' });

  const turn1 = await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-102',
    userId: 'USR-102',
    utterance: 'Can you recommend the best cardiology doctor?',
    inputMode: 'voice',
    options: { repository: repo, skipLlm: true },
  });
  assert.equal(turn1.status, 'ok');
  assert.equal(turn1.response.stage, 'collecting_requirements');
  assert.ok(turn1.response.nodeTrace.includes('collect_missing_information'));
  assert.equal(turn1.response.requirements.specialty, 'Cardiology & Vascular Medicine');

  const turn2 = await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-102',
    userId: 'USR-102',
    utterance: `On ${targetDate} in the morning`,
    inputMode: 'voice',
    options: { repository: repo, skipLlm: true },
  });
  assert.equal(turn2.status, 'ok');
  assert.equal(turn2.response.recommendedDoctor?.doctor_id, 'DOC-CARD-1');
  assert.equal(turn2.response.recommendedDoctor?.rating, 4.9);
  assert.equal(turn2.response.recommendedDoctor?.experience_years, 16);
  assert.equal(turn2.response.recommendedDoctor?.feedback_count, 3);
  assert.ok(turn2.response.alternativeDoctors.some((d) => d.doctor_id === 'DOC-CARD-2'));
});

test('Scenario 3: Patient requests a specific doctor by name', async () => {
  const repo = new InMemorySilverBookingRepo({
    doctors: buildStandardDoctors(),
    feedback: buildStandardFeedback(),
  });
  const targetDate = getFutureWeekdayDate(3);
  const { session } = createVoiceBookingSession({ patientId: 'PAT-103', userId: 'USR-103' });

  const res = await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-103',
    userId: 'USR-103',
    utterance: `I want to book with Dr. Marcus Chen on ${targetDate} at 11:00 AM`,
    inputMode: 'voice',
    options: { repository: repo, skipLlm: true },
  });

  assert.equal(res.status, 'ok');
  assert.equal(res.response.recommendedDoctor?.doctor_id, 'DOC-CARD-2');
  assert.equal(res.response.recommendedDoctor?.doctor_name, 'Dr. Marcus Chen');
  assert.equal(res.response.pendingConfirmation?.appointmentTime, '11:00');
});

test('Scenario 4: Preferred doctor is unavailable -> explains and recommends available peer', async () => {
  const targetDate = getFutureWeekdayDate(3);
  // Pre-book ALL standard clinic slots for Dr. Marcus Chen on targetDate
  const blockedSlots = [
    '09:00', '09:30', '10:00', '10:30', '11:00', '11:30',
    '12:00', '12:30', '13:00', '13:30', '14:00', '14:30',
    '15:00', '15:30', '16:00', '16:30',
  ];
  const existingAppointments: AppointmentRecord[] = blockedSlots.map((slot, i) => ({
    appointment_id: `APT-PRE-${i}`,
    patient_id: `PAT-OTHER-${i}`,
    doctor_id: 'DOC-CARD-2',
    doctor_name: 'Dr. Marcus Chen',
    specialty: 'Cardiology',
    department_name: 'Cardiology',
    appointment_date: targetDate,
    appointment_time: slot,
    status: 'Scheduled',
  }));

  const repo = new InMemorySilverBookingRepo({
    doctors: buildStandardDoctors(),
    feedback: buildStandardFeedback(),
    appointments: existingAppointments,
  });

  const { session } = createVoiceBookingSession({ patientId: 'PAT-104', userId: 'USR-104' });
  const res = await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-104',
    userId: 'USR-104',
    utterance: `Book an appointment with Dr. Marcus Chen on ${targetDate} in the morning`,
    inputMode: 'voice',
    options: { repository: repo, skipLlm: true },
  });

  assert.equal(res.status, 'ok');
  assert.match(res.response.reply.toLowerCase(), /marcus chen/);
  assert.equal(res.response.recommendedDoctor?.doctor_id, 'DOC-CARD-1');
});

test('Scenario 5: No doctors are available for requested specialty/date', async () => {
  const repo = new InMemorySilverBookingRepo({
    doctors: buildStandardDoctors(), // No Neurology doctors exist
    feedback: buildStandardFeedback(),
  });
  const targetDate = getFutureWeekdayDate(3);
  const { session } = createVoiceBookingSession({ patientId: 'PAT-105', userId: 'USR-105' });

  const res = await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-105',
    userId: 'USR-105',
    utterance: `Book a neurology appointment on ${targetDate} at 10:00 AM`,
    inputMode: 'voice',
    options: { repository: repo, skipLlm: true },
  });

  assert.equal(res.status, 'ok');
  assert.equal(res.response.stage, 'unavailable');
  assert.equal(res.response.recommendedDoctor, null);
  assert.equal(repo.appointments.length, 0);
});

test('Scenario 6: Patient changes the appointment date midway', async () => {
  const repo = new InMemorySilverBookingRepo({
    doctors: buildStandardDoctors(),
    feedback: buildStandardFeedback(),
  });
  const firstDate = getFutureWeekdayDate(3);
  const secondDate = getFutureWeekdayDate(5);
  const { session } = createVoiceBookingSession({ patientId: 'PAT-106', userId: 'USR-106' });

  const turn1 = await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-106',
    userId: 'USR-106',
    utterance: `Book a dermatology appointment on ${firstDate} at 10:00 AM`,
    inputMode: 'voice',
    options: { repository: repo, skipLlm: true },
  });
  assert.equal(turn1.status, 'ok');
  assert.equal(turn1.response.pendingConfirmation?.appointmentDate, firstDate);

  const turn2 = await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-106',
    userId: 'USR-106',
    utterance: `Actually change the date to ${secondDate}`,
    inputMode: 'voice',
    options: { repository: repo, skipLlm: true },
  });
  assert.equal(turn2.status, 'ok');
  assert.equal(turn2.response.requirements.specialty, 'Dermatology');
  assert.equal(turn2.response.requirements.appointmentDate, secondDate);
  assert.equal(turn2.response.pendingConfirmation?.appointmentDate, secondDate);
  assert.equal(repo.appointments.length, 0); // Still requires confirmation after date change
});

test('Scenario 7: Patient rejects the recommendation -> agent proposes next ranked doctor', async () => {
  const repo = new InMemorySilverBookingRepo({
    doctors: buildStandardDoctors(),
    feedback: buildStandardFeedback(),
  });
  const targetDate = getFutureWeekdayDate(3);
  const { session } = createVoiceBookingSession({ patientId: 'PAT-107', userId: 'USR-107' });

  const turn1 = await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-107',
    userId: 'USR-107',
    utterance: `Book a cardiology visit on ${targetDate} at 10:00 AM`,
    inputMode: 'voice',
    options: { repository: repo, skipLlm: true },
  });
  assert.equal(turn1.status, 'ok');
  assert.equal(turn1.response.recommendedDoctor?.doctor_id, 'DOC-CARD-1');

  const turn2 = await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-107',
    userId: 'USR-107',
    utterance: 'Show me another doctor instead',
    inputMode: 'voice',
    options: { repository: repo, skipLlm: true },
  });
  assert.equal(turn2.status, 'ok');
  assert.equal(turn2.response.recommendedDoctor?.doctor_id, 'DOC-CARD-2');
  assert.equal(turn2.response.recommendedDoctor?.doctor_name, 'Dr. Marcus Chen');
});

test('Scenario 8: Ambiguous response refuses to book; explicit verbal confirmation executes booking & creates notification', async () => {
  const repo = new InMemorySilverBookingRepo({
    doctors: buildStandardDoctors(),
    feedback: buildStandardFeedback(),
  });
  const targetDate = getFutureWeekdayDate(3);
  const { session } = createVoiceBookingSession({ patientId: 'PAT-108', userId: 'USR-108' });

  const proposed = await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-108',
    userId: 'USR-108',
    utterance: `Book cardiology on ${targetDate} at 09:30 AM`,
    inputMode: 'voice',
    options: { repository: repo, skipLlm: true },
  });
  assert.equal(proposed.status, 'ok');
  assert.ok(proposed.response.nodeTrace.includes('collect_patient_confirmation'));

  // Ambiguous confirmation must NOT book
  const ambiguous = await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-108',
    userId: 'USR-108',
    utterance: 'Maybe, I am not sure yet',
    inputMode: 'voice',
    options: { repository: repo, skipLlm: true },
  });
  assert.equal(ambiguous.status, 'ok');
  assert.equal(ambiguous.response.confirmedAppointment, null);
  assert.equal(repo.appointments.length, 0);
  assert.equal(ambiguous.response.stage, 'awaiting_confirmation');

  // Explicit verbal confirmation MUST validate, execute, notify, and complete
  const confirmed = await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-108',
    userId: 'USR-108',
    utterance: 'Yes, confirm the appointment',
    inputMode: 'voice',
    options: { repository: repo, skipLlm: true },
  });
  assert.equal(confirmed.status, 'ok');
  assert.equal(confirmed.response.stage, 'booked');
  assert.ok(confirmed.response.confirmedAppointment?.appointment_id);
  assert.ok(confirmed.response.nodeTrace.includes('validate_booking'));
  assert.ok(confirmed.response.nodeTrace.includes('execute_booking'));
  assert.ok(confirmed.response.nodeTrace.includes('send_dashboard_notification'));
  assert.ok(confirmed.response.nodeTrace.includes('booking_completed'));
  assert.equal(repo.appointments.length, 1);
  assert.ok(confirmed.response.notification?.id.includes(confirmed.response.confirmedAppointment!.appointment_id));
});

test('Scenario 9: Patient declines booking -> no appointment created', async () => {
  const repo = new InMemorySilverBookingRepo({
    doctors: buildStandardDoctors(),
    feedback: buildStandardFeedback(),
  });
  const targetDate = getFutureWeekdayDate(3);
  const { session } = createVoiceBookingSession({ patientId: 'PAT-109', userId: 'USR-109' });

  await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-109',
    userId: 'USR-109',
    utterance: `Schedule dermatology on ${targetDate} at 10:30 AM`,
    inputMode: 'voice',
    options: { repository: repo, skipLlm: true },
  });

  const declined = await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-109',
    userId: 'USR-109',
    utterance: 'No, cancel that booking',
    inputMode: 'voice',
    options: { repository: repo, skipLlm: true },
  });
  assert.equal(declined.status, 'ok');
  assert.equal(declined.response.stage, 'declined');
  assert.equal(declined.response.confirmedAppointment, null);
  assert.equal(repo.appointments.length, 0);
});

test('Scenario 10: Two patients attempt to book the exact same slot concurrently -> zero double booking', async () => {
  const repo = new InMemorySilverBookingRepo({
    doctors: buildStandardDoctors(),
    feedback: buildStandardFeedback(),
    artificialDelayMs: 40, // Force overlap during createAppointment
  });
  const targetDate = getFutureWeekdayDate(4);

  const s1 = createVoiceBookingSession({ patientId: 'PAT-RACE-1', userId: 'USR-RACE-1' }).session;
  const s2 = createVoiceBookingSession({ patientId: 'PAT-RACE-2', userId: 'USR-RACE-2' }).session;

  // Both patients reach confirmation for Dr. Elena Rostova at 10:00 on targetDate
  await Promise.all([
    runVoiceBookingTurn({
      sessionId: s1.sessionId,
      patientId: 'PAT-RACE-1',
      userId: 'USR-RACE-1',
      utterance: `Book cardiology on ${targetDate} at 10:00 AM`,
      inputMode: 'voice',
      options: { repository: repo, skipLlm: true },
    }),
    runVoiceBookingTurn({
      sessionId: s2.sessionId,
      patientId: 'PAT-RACE-2',
      userId: 'USR-RACE-2',
      utterance: `Book cardiology on ${targetDate} at 10:00 AM`,
      inputMode: 'voice',
      options: { repository: repo, skipLlm: true },
    }),
  ]);

  // Both confirm at the exact same instant
  const [r1, r2] = await Promise.all([
    runVoiceBookingTurn({
      sessionId: s1.sessionId,
      patientId: 'PAT-RACE-1',
      userId: 'USR-RACE-1',
      utterance: 'Yes, confirm my booking',
      inputMode: 'voice',
      options: { repository: repo, skipLlm: true },
    }),
    runVoiceBookingTurn({
      sessionId: s2.sessionId,
      patientId: 'PAT-RACE-2',
      userId: 'USR-RACE-2',
      utterance: 'Yes, confirm my booking',
      inputMode: 'voice',
      options: { repository: repo, skipLlm: true },
    }),
  ]);

  assert.equal(r1.status, 'ok');
  assert.equal(r2.status, 'ok');
  const bookedResponses = [r1.response, r2.response].filter((r) => r.stage === 'booked');
  const conflictResponses = [r1.response, r2.response].filter((r) => r.stage !== 'booked');

  assert.equal(bookedResponses.length, 1, 'Exactly one concurrent patient should book the slot');
  assert.equal(conflictResponses.length, 1, 'Second concurrent patient must receive conflict handling');
  assert.equal(repo.appointments.length, 1, 'Database must contain strictly one appointment for that slot');
});

test('Scenario 11: Patient refreshes dashboard after booking -> appointment persisted & notifications deduplicated', async () => {
  const repo = new InMemorySilverBookingRepo({
    doctors: buildStandardDoctors(),
    feedback: buildStandardFeedback(),
  });
  const targetDate = getFutureWeekdayDate(3);
  const { session } = createVoiceBookingSession({ patientId: 'PAT-111', userId: 'USR-111' });

  await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-111',
    userId: 'USR-111',
    utterance: `Book dermatology on ${targetDate} at 14:00`,
    inputMode: 'voice',
    options: { repository: repo, skipLlm: true },
  });

  const confirm = await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-111',
    userId: 'USR-111',
    utterance: 'Yes confirm',
    inputMode: 'voice',
    options: { repository: repo, skipLlm: true },
  });

  assert.equal(confirm.status, 'ok');
  const apt = confirm.response.confirmedAppointment!;
  assert.ok(apt.appointment_id);

  // Simulate repeated notification upsert / dashboard refresh
  upsertPatientBookingNotification('PAT-111', apt);
  upsertPatientBookingNotification('PAT-111', apt);

  const notifications = getPatientVoiceNotifications('PAT-111');
  assert.equal(notifications.length, 1, 'Notification must be deduplicated across refreshes');
  assert.equal(notifications[0].id, `voice-apt-${apt.appointment_id}`);

  const persisted = await repo.listPatientActiveAppointmentsOnDate('PAT-111', targetDate);
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].appointment_id, apt.appointment_id);
});

test('Scenario 12: Voice recognition fails and text fallback completes booking + enforces patient session ownership', async () => {
  const repo = new InMemorySilverBookingRepo({
    doctors: buildStandardDoctors(),
    feedback: buildStandardFeedback(),
  });
  const targetDate = getFutureWeekdayDate(3);
  const { session } = createVoiceBookingSession({ patientId: 'PAT-112', userId: 'USR-112' });

  // Cross-patient hijacking attempt must be blocked (403 forbidden)
  const hijackAttempt = getOwnedVoiceBookingSession(session.sessionId, {
    patientId: 'PAT-999',
    userId: 'USR-999',
  });
  assert.equal(hijackAttempt.status, 'forbidden');

  const hijackTurn = await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-999',
    userId: 'USR-999',
    utterance: 'Yes confirm',
    inputMode: 'text',
    options: { repository: repo, skipLlm: true },
  });
  assert.equal(hijackTurn.status, 'forbidden');

  // Legitimate patient completes entire booking using text fallback mode
  const t1 = await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-112',
    userId: 'USR-112',
    utterance: `Book cardiology on ${targetDate} at 15:00`,
    inputMode: 'text',
    options: { repository: repo, skipLlm: true },
  });
  assert.equal(t1.status, 'ok');
  assert.equal(t1.response.stage, 'awaiting_confirmation');

  const t2 = await runVoiceBookingTurn({
    sessionId: session.sessionId,
    patientId: 'PAT-112',
    userId: 'USR-112',
    utterance: 'Yes, please confirm',
    inputMode: 'text',
    options: { repository: repo, skipLlm: true },
  });
  assert.equal(t2.status, 'ok');
  assert.equal(t2.response.stage, 'booked');
  assert.ok(t2.response.confirmedAppointment?.appointment_id);
  assert.equal(t2.response.confirmedAppointment?.patient_id, 'PAT-112');
});
