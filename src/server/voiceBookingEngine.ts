/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { GoogleGenAI, Type } from '@google/genai';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AppointmentRecord, NotificationItem } from '../types/patient';
import type {
  DoctorRankingWeights,
  RankedDoctorCandidate,
  TimePreferencePeriod,
  VoiceAgentIntent,
  VoiceBookingRequirements,
} from '../types/voiceBooking';
import {
  STANDARD_CLINIC_SLOTS,
  MEDICAL_SPECIALTIES,
  getHospitalTimezone,
  getHospitalLocalDateTime,
  validateAppointmentDate,
  validateAppointmentTimeSlot,
} from './bookingValidation';
import { evaluateDoctorScheduleAvailability } from './hybridRagQuery';

// ============================================================================
// CONFIGURABLE DOCTOR RANKING WEIGHTS
// Prioritizes specialty compatibility and actual availability first,
// then verified ratings, experience, and patient feedback volume.
// ============================================================================
export const DEFAULT_DOCTOR_RANKING_WEIGHTS: DoctorRankingWeights = {
  specialtyMatch: 30,
  availabilityFit: 30,
  ratingScore: 20,
  experienceScore: 12,
  feedbackVolumeScore: 8,
};

// ============================================================================
// IN-PROCESS ATOMIC SLOT MUTEX FOR CONCURRENCY-SAFE BOOKING
// Prevents simultaneous double-booking of the exact same doctor/date/time slot
// across concurrent requests before database unique constraints commit.
// ============================================================================
const inFlightSlotLocks = new Set<string>();

export function buildSlotLockKey(doctorId: string, date: string, time: string): string {
  return `${doctorId.trim().toUpperCase()}|${date.trim()}|${time.trim().slice(0, 5)}`;
}

export function acquireSlotLock(doctorId: string, date: string, time: string): boolean {
  const key = buildSlotLockKey(doctorId, date, time);
  if (inFlightSlotLocks.has(key)) {
    return false;
  }
  inFlightSlotLocks.add(key);
  return true;
}

export function releaseSlotLock(doctorId: string, date: string, time: string): void {
  inFlightSlotLocks.delete(buildSlotLockKey(doctorId, date, time));
}

// ============================================================================
// DEDUPLICATED PATIENT DASHBOARD NOTIFICATIONS STORE
// Keyed by patientId -> Map<notificationId, NotificationItem> so repeated
// refreshes or retries never generate duplicate appointment notifications.
// ============================================================================
const patientNotificationsStore = new Map<string, Map<string, NotificationItem>>();

export function upsertPatientBookingNotification(
  patientId: string,
  appointment: AppointmentRecord
): NotificationItem {
  const id = `voice-apt-${appointment.appointment_id}`;
  let patientMap = patientNotificationsStore.get(patientId);
  if (!patientMap) {
    patientMap = new Map<string, NotificationItem>();
    patientNotificationsStore.set(patientId, patientMap);
  }

  const existing = patientMap.get(id);
  if (existing) {
    return existing;
  }

  const formattedTime = formatSlotForSpeech(appointment.appointment_time);
  const dept = appointment.specialty || appointment.specialization || appointment.department_name || 'Clinical Consultation';

  const notification: NotificationItem = {
    id,
    title: 'Appointment Confirmed via Voice Assistant',
    message: `Your appointment (${appointment.appointment_id}) with ${appointment.doctor_name || appointment.doctor_id} (${dept}) is scheduled for ${appointment.appointment_date} at ${formattedTime}.`,
    timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    type: 'appointment',
    read: false,
  };

  patientMap.set(id, notification);
  return notification;
}

export function getPatientVoiceNotifications(patientId: string): NotificationItem[] {
  const patientMap = patientNotificationsStore.get(patientId);
  if (!patientMap) return [];
  return Array.from(patientMap.values()).reverse();
}

export function clearPatientVoiceNotificationsForTest(patientId?: string): void {
  if (patientId) {
    patientNotificationsStore.delete(patientId);
  } else {
    patientNotificationsStore.clear();
  }
}

// ============================================================================
// DATABASE REPOSITORY INTERFACE (VERIFIED SILVER TABLES ONLY)
// ============================================================================
export interface SilverDoctorRow {
  doctor_id: string;
  doctor_name: string;
  specialty: string;
  specialization?: string | null;
  department_id?: string | null;
  department_name?: string | null;
  qualification?: string | null;
  experience_years?: number | string | null;
  hospital_branch?: string | null;
  consultation_fee?: number | string | null;
  availability?: string | null;
  availability_schedule?: string | null;
  rating?: number | string | null;
  is_active?: boolean | null;
  gender?: string | null; // Optional — only used if column actually exists in Supabase
}

export interface SilverFeedbackRow {
  doctor_id: string;
  rating?: number | null;
  doctor_rating?: number | null;
  sentiment?: string | null;
}

export interface SilverAppointmentSlotRow {
  appointment_id: string;
  patient_id: string;
  doctor_id: string;
  appointment_date: string;
  appointment_time: string;
  status: string;
}

export interface CreateAppointmentInput {
  patientId: string;
  doctorId: string;
  appointmentDate: string;
  appointmentTime: string;
  consultationType: 'In-Person' | 'Online' | 'Video' | 'Telehealth';
  reason: string | null;
  notes: string | null;
}

export interface CreateAppointmentResult {
  success: boolean;
  conflict?: boolean;
  duplicatePatientBooking?: boolean;
  error?: string;
  appointment?: AppointmentRecord;
}

export interface VoiceBookingRepository {
  listActiveDoctors(): Promise<SilverDoctorRow[]>;
  getDoctorById(doctorId: string): Promise<SilverDoctorRow | null>;
  listFeedbackForDoctors(doctorIds: string[]): Promise<SilverFeedbackRow[]>;
  listActiveAppointmentsOnDate(
    dateStr: string,
    doctorIds?: string[]
  ): Promise<SilverAppointmentSlotRow[]>;
  listPatientActiveAppointmentsOnDate(
    patientId: string,
    dateStr: string
  ): Promise<SilverAppointmentSlotRow[]>;
  createAppointment(input: CreateAppointmentInput): Promise<CreateAppointmentResult>;
}

/**
 * Production Supabase PostgreSQL Repository using verified Silver tables:
 * - public.silver_doctors
 * - public.silver_feedback
 * - public.silver_appointments
 */
export function createSupabaseVoiceBookingRepository(
  client: SupabaseClient | null
): VoiceBookingRepository {
  return {
    async listActiveDoctors(): Promise<SilverDoctorRow[]> {
      if (!client) return [];
      const { data, error } = await client
        .from('silver_doctors')
        .select('*')
        .eq('is_active', true);
      if (error || !Array.isArray(data)) {
        return [];
      }
      return data as SilverDoctorRow[];
    },

    async getDoctorById(doctorId: string): Promise<SilverDoctorRow | null> {
      if (!client) return null;
      const { data, error } = await client
        .from('silver_doctors')
        .select('*')
        .eq('doctor_id', doctorId)
        .maybeSingle();
      if (error || !data) return null;
      return data as SilverDoctorRow;
    },

    async listFeedbackForDoctors(doctorIds: string[]): Promise<SilverFeedbackRow[]> {
      if (!client || doctorIds.length === 0) return [];
      const { data, error } = await client
        .from('silver_feedback')
        .select('doctor_id, rating, doctor_rating, sentiment')
        .in('doctor_id', doctorIds);
      if (error || !Array.isArray(data)) {
        return [];
      }
      return data as SilverFeedbackRow[];
    },

    async listActiveAppointmentsOnDate(
      dateStr: string,
      doctorIds?: string[]
    ): Promise<SilverAppointmentSlotRow[]> {
      if (!client) return [];
      let query = client
        .from('silver_appointments')
        .select('appointment_id, patient_id, doctor_id, appointment_date, appointment_time, status')
        .eq('appointment_date', dateStr)
        .in('status', ['Scheduled', 'Confirmed']);
      if (doctorIds && doctorIds.length > 0) {
        query = query.in('doctor_id', doctorIds);
      }
      const { data, error } = await query;
      if (error || !Array.isArray(data)) return [];
      return data as SilverAppointmentSlotRow[];
    },

    async listPatientActiveAppointmentsOnDate(
      patientId: string,
      dateStr: string
    ): Promise<SilverAppointmentSlotRow[]> {
      if (!client) return [];
      const { data, error } = await client
        .from('silver_appointments')
        .select('appointment_id, patient_id, doctor_id, appointment_date, appointment_time, status')
        .eq('patient_id', patientId)
        .eq('appointment_date', dateStr)
        .in('status', ['Scheduled', 'Confirmed']);
      if (error || !Array.isArray(data)) return [];
      return data as SilverAppointmentSlotRow[];
    },

    async createAppointment(input: CreateAppointmentInput): Promise<CreateAppointmentResult> {
      if (!client) {
        return {
          success: false,
          error: 'Hospital database is currently unavailable. Please try again shortly.',
        };
      }

      const normalizedTime = input.appointmentTime.slice(0, 5);

      // 1. Verify doctor exists and is active
      const doctor = await this.getDoctorById(input.doctorId);
      if (!doctor || doctor.is_active === false) {
        return {
          success: false,
          error: 'The selected doctor is no longer active or available in the hospital registry.',
        };
      }

      // 2. Acquire in-process atomic slot lock to prevent race conditions
      if (!acquireSlotLock(input.doctorId, input.appointmentDate, normalizedTime)) {
        return {
          success: false,
          conflict: true,
          error: `This time slot (${normalizedTime} on ${input.appointmentDate}) is currently being booked by another patient.`,
        };
      }

      try {
        // 3. Re-check doctor slot collision against live Supabase
        const { data: doctorConflict } = await client
          .from('silver_appointments')
          .select('appointment_id')
          .eq('doctor_id', input.doctorId)
          .eq('appointment_date', input.appointmentDate)
          .eq('appointment_time', normalizedTime)
          .in('status', ['Scheduled', 'Confirmed'])
          .maybeSingle();

        if (doctorConflict) {
          return {
            success: false,
            conflict: true,
            error: `${doctor.doctor_name} already has an active appointment at ${normalizedTime} on ${input.appointmentDate}.`,
          };
        }

        // 4. Prevent duplicate booking for the same patient at the same time or same doctor/date
        const { data: patientExisting } = await client
          .from('silver_appointments')
          .select('appointment_id, doctor_id, appointment_time')
          .eq('patient_id', input.patientId)
          .eq('appointment_date', input.appointmentDate)
          .in('status', ['Scheduled', 'Confirmed']);

        if (Array.isArray(patientExisting)) {
          const sameSlot = patientExisting.find(
            (a) => String(a.appointment_time || '').slice(0, 5) === normalizedTime
          );
          if (sameSlot) {
            return {
              success: false,
              duplicatePatientBooking: true,
              error: `You already have an active appointment (${sameSlot.appointment_id}) scheduled at ${normalizedTime} on ${input.appointmentDate}.`,
            };
          }
          const sameDoctorSameDay = patientExisting.find(
            (a) => a.doctor_id === input.doctorId
          );
          if (sameDoctorSameDay) {
            return {
              success: false,
              duplicatePatientBooking: true,
              error: `You already have an active appointment (${sameDoctorSameDay.appointment_id}) with ${doctor.doctor_name} on ${input.appointmentDate}.`,
            };
          }
        }

        // 5. Insert strictly using verified canonical base columns of silver_appointments
        const canonicalPayload = {
          patient_id: input.patientId,
          doctor_id: input.doctorId,
          appointment_date: input.appointmentDate,
          appointment_time: normalizedTime,
          consultation_type: input.consultationType,
          reason: input.reason,
          symptoms: null,
          notes: input.notes || 'Booked via MediAI Voice Appointment Agent',
          status: 'Scheduled',
        };

        const { data: inserted, error: insertError } = await client
          .from('silver_appointments')
          .insert(canonicalPayload)
          .select()
          .single();

        if (insertError || !inserted) {
          const isConflict =
            insertError?.code === '23505' ||
            insertError?.message?.toLowerCase().includes('already has an active appointment') ||
            insertError?.message?.toLowerCase().includes('duplicate');
          return {
            success: false,
            conflict: isConflict,
            error: isConflict
              ? `That slot (${normalizedTime} on ${input.appointmentDate}) was just booked by another patient.`
              : insertError?.message || 'Unable to save appointment in the database.',
          };
        }

        const specialtyLabel = doctor.specialization || doctor.specialty || 'General Practice';
        const formattedAppointment: AppointmentRecord = {
          appointment_id: inserted.appointment_id,
          patient_id: inserted.patient_id,
          doctor_id: inserted.doctor_id,
          doctor_name: doctor.doctor_name || 'Attending Physician',
          specialization: specialtyLabel,
          specialty: specialtyLabel,
          department_name: inserted.department_name || doctor.department_name || specialtyLabel,
          hospital_branch: doctor.hospital_branch || 'MediAI Medical Center — Main Campus',
          branch_name: doctor.hospital_branch || 'MediAI Medical Center — Main Campus',
          appointment_date: inserted.appointment_date,
          appointment_time: String(inserted.appointment_time || normalizedTime).slice(0, 5),
          appointment_type: inserted.appointment_type || inserted.consultation_type || input.consultationType,
          consultation_type: inserted.consultation_type || input.consultationType,
          booking_channel: inserted.booking_channel || 'Voice AI Assistant',
          priority: inserted.priority || 'Normal',
          status: inserted.status || 'Scheduled',
          wait_time_minutes: inserted.wait_time_minutes || 0,
          consultation_duration_minutes: inserted.consultation_duration_minutes || 30,
          consultation_fee: Number(inserted.consultation_fee || doctor.consultation_fee) || 0,
          reason: inserted.reason || input.reason || '',
          notes: inserted.notes || '',
          created_at: inserted.created_at,
        };

        return {
          success: true,
          appointment: formattedAppointment,
        };
      } finally {
        releaseSlotLock(input.doctorId, input.appointmentDate, normalizedTime);
      }
    },
  };
}

// ============================================================================
// SPECIALTY / DEPARTMENT IDENTIFICATION & MATCHING
// ============================================================================
interface SpecialtyRule {
  canonical: string;
  aliases: string[];
  symptomKeywords: string[];
  doctorKeywords: string[];
}

const SPECIALTY_RULES: SpecialtyRule[] = [
  {
    canonical: 'Cardiology & Vascular Medicine',
    aliases: ['cardiology', 'cardiologist', 'heart', 'cardiac', 'vascular'],
    symptomKeywords: ['chest pain', 'palpitations', 'blood pressure', 'hypertension', 'heart checkup', 'ecg', 'ekg', 'heartbeat'],
    doctorKeywords: ['cardio', 'vascular', 'heart'],
  },
  {
    canonical: 'Neurology & Neurosciences',
    aliases: ['neurology', 'neurologist', 'neuro', 'neuroscience', 'brain', 'nerve'],
    symptomKeywords: ['migraine', 'headache', 'seizure', 'numbness', 'dizziness', 'vertigo', 'memory', 'tremor', 'stroke'],
    doctorKeywords: ['neuro', 'brain', 'nerve', 'spine'],
  },
  {
    canonical: 'General Internal Medicine',
    aliases: ['general medicine', 'internal medicine', 'general physician', 'primary care', 'internist', 'general practice', 'family medicine', 'gp', 'general'],
    symptomKeywords: ['fever', 'cold', 'flu', 'checkup', 'annual checkup', 'routine checkup', 'fatigue', 'cough', 'physical exam', 'body ache', 'stomach'],
    doctorKeywords: ['internal', 'general', 'physician', 'internist', 'family'],
  },
  {
    canonical: 'Pediatrics & Neonatology',
    aliases: ['pediatrics', 'pediatrician', 'pediatric', 'paediatrics', 'neonatology', 'child specialist', 'kids doctor'],
    symptomKeywords: ['my child', 'my son', 'my daughter', 'baby', 'infant', 'toddler', 'vaccination', 'child fever'],
    doctorKeywords: ['pediatric', 'paediatric', 'child', 'neonat'],
  },
  {
    canonical: 'Orthopedic Surgery',
    aliases: ['orthopedics', 'orthopedic', 'orthopaedics', 'orthopedist', 'ortho', 'bone specialist'],
    symptomKeywords: ['knee pain', 'back pain', 'joint pain', 'fracture', 'sprain', 'shoulder pain', 'arthritis', 'bone', 'sports injury', 'ankle'],
    doctorKeywords: ['ortho', 'bone', 'musculoskeletal', 'joint'],
  },
  {
    canonical: 'Obstetrics & Gynecology',
    aliases: ['gynecology', 'gynecologist', 'obstetrics', 'obgyn', 'ob/gyn', 'ob-gyn', 'maternity', 'women health', "women's health"],
    symptomKeywords: ['pregnancy', 'prenatal', 'period', 'pcos', 'gynec', 'gynaec'],
    doctorKeywords: ['obstetric', 'gynecol', 'gynaecol', 'women', 'maternity'],
  },
  {
    canonical: 'Oncology & Hematology',
    aliases: ['oncology', 'oncologist', 'hematology', 'hematologist', 'cancer'],
    symptomKeywords: ['tumor', 'biopsy', 'chemotherapy', 'anemia', 'blood disorder', 'lump'],
    doctorKeywords: ['oncolog', 'cancer', 'hematolog'],
  },
  {
    canonical: 'Pulmonology & Critical Care',
    aliases: ['pulmonology', 'pulmonologist', 'respiratory', 'lung specialist', 'chest specialist', 'pulmonary'],
    symptomKeywords: ['asthma', 'shortness of breath', 'breathing', 'wheezing', 'chronic cough', 'bronchitis', 'sleep apnea'],
    doctorKeywords: ['pulmon', 'respiratory', 'lung', 'critical care'],
  },
  {
    canonical: 'Emergency Medicine & Trauma',
    aliases: ['emergency', 'trauma', 'urgent care'],
    symptomKeywords: ['injury', 'accident', 'urgent'],
    doctorKeywords: ['emergency', 'trauma', 'urgent', 'casualty'],
  },
  {
    canonical: 'Radiology & Diagnostic Imaging',
    aliases: ['radiology', 'radiologist', 'imaging', 'mri', 'ct scan', 'x-ray', 'xray', 'ultrasound'],
    symptomKeywords: ['scan', 'imaging', 'ultrasound', 'sonography'],
    doctorKeywords: ['radiolog', 'imaging', 'scan', 'sonograph'],
  },
  {
    canonical: 'Dermatology',
    aliases: ['dermatology', 'dermatologist', 'skin specialist', 'skin'],
    symptomKeywords: ['rash', 'acne', 'eczema', 'skin allergy', 'itching', 'psoriasis'],
    doctorKeywords: ['dermatol', 'skin'],
  },
  {
    canonical: 'ENT (Otolaryngology)',
    aliases: ['ent', 'otolaryngology', 'ear nose throat'],
    symptomKeywords: ['ear pain', 'sinus', 'sore throat', 'tonsils', 'hearing'],
    doctorKeywords: ['ent', 'otolaryngol', 'ear'],
  },
  {
    canonical: 'Ophthalmology',
    aliases: ['ophthalmology', 'ophthalmologist', 'eye specialist', 'eye doctor'],
    symptomKeywords: ['vision', 'eye pain', 'blurry vision', 'cataract', 'eye checkup'],
    doctorKeywords: ['ophthalm', 'eye'],
  },
  {
    canonical: 'Gastroenterology',
    aliases: ['gastroenterology', 'gastroenterologist', 'gastro', 'digestive'],
    symptomKeywords: ['acid reflux', 'gastritis', 'stomach pain', 'ulcer', 'liver', 'ibs', 'digestion'],
    doctorKeywords: ['gastro', 'digestive', 'hepatolog'],
  },
  {
    canonical: 'Urology',
    aliases: ['urology', 'urologist'],
    symptomKeywords: ['kidney stone', 'urinary', 'uti', 'prostate'],
    doctorKeywords: ['urolog', 'renal'],
  },
];

export function identifyCanonicalSpecialty(rawInput: string | null | undefined): string | null {
  if (!rawInput || !rawInput.trim()) return null;
  const text = rawInput.toLowerCase().trim();

  // 1. Direct canonical match
  for (const canonical of MEDICAL_SPECIALTIES) {
    if (text === canonical.toLowerCase() || text.includes(canonical.toLowerCase())) {
      return canonical;
    }
  }

  // 2. Alias match (strongest intent signal)
  for (const rule of SPECIALTY_RULES) {
    if (rule.aliases.some((alias) => new RegExp(`\\b${escapeRegExp(alias)}\\b`, 'i').test(text))) {
      return rule.canonical;
    }
  }

  // 3. Symptom keyword match
  for (const rule of SPECIALTY_RULES) {
    if (rule.symptomKeywords.some((kw) => text.includes(kw))) {
      return rule.canonical;
    }
  }

  return null;
}

export function doesDoctorMatchSpecialty(
  doc: SilverDoctorRow,
  targetSpecialty: string | null
): boolean {
  if (!targetSpecialty || !targetSpecialty.trim()) return true;
  const docSpecRaw = `${doc.specialty || ''} ${doc.specialization || ''} ${doc.department_name || ''}`
    .trim()
    .toLowerCase();
  if (!docSpecRaw || /^\*+$/.test(docSpecRaw.replace(/\s+/g, ''))) return false;

  const targetLower = targetSpecialty.trim().toLowerCase();
  if (docSpecRaw.includes(targetLower) || targetLower.includes(docSpecRaw)) {
    return true;
  }

  for (const rule of SPECIALTY_RULES) {
    const targetMatchesRule =
      rule.canonical.toLowerCase() === targetLower ||
      rule.aliases.some((a) => targetLower.includes(a)) ||
      rule.doctorKeywords.some((k) => targetLower.includes(k));
    if (targetMatchesRule) {
      if (rule.doctorKeywords.some((k) => docSpecRaw.includes(k))) {
        return true;
      }
    }
  }

  return false;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ============================================================================
// HOSPITAL TIMEZONE DATE & TIME PARSING
// ============================================================================
const WEEKDAY_MAP: Record<string, number> = {
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tue: 2,
  tues: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thu: 4,
  thur: 4,
  thurs: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6,
};

const MONTH_MAP: Record<string, number> = {
  january: 1, jan: 1,
  february: 2, feb: 2,
  march: 3, mar: 3,
  april: 4, apr: 4,
  may: 5,
  june: 6, jun: 6,
  july: 7, jul: 7,
  august: 8, aug: 8,
  september: 9, sep: 9, sept: 9,
  october: 10, oct: 10,
  november: 11, nov: 11,
  december: 12, dec: 12,
};

function addDaysToYmd(ymd: string, daysToAdd: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d + daysToAdd));
  const yy = utc.getUTCFullYear();
  const mm = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(utc.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function getWeekdayIndexForYmd(ymd: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function formatDateForSpeech(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d));
  return utc.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export function formatSlotForSpeech(hhmm: string): string {
  const clean = hhmm.trim().slice(0, 5);
  const [hStr, mStr] = clean.split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  if (Number.isNaN(h) || Number.isNaN(m)) return clean;
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

/**
 * Resolves natural language dates ("today", "tomorrow", "next Monday", "this weekend",
 * "in 3 days", "Dec 15", "2026-12-20") strictly in the hospital's configured timezone.
 */
export function resolveNaturalDateInHospitalTimezone(
  rawText: string,
  hospitalTz?: string,
  referenceDate: Date = new Date()
): { dateStr: string; dateLabel: string } | null {
  const text = rawText.toLowerCase();
  const tz = hospitalTz || getHospitalTimezone();
  const { dateStr: todayStr } = getHospitalLocalDateTime(tz, referenceDate);
  const todayWeekday = getWeekdayIndexForYmd(todayStr);

  // 1. Explicit ISO date YYYY-MM-DD
  const isoMatch = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (isoMatch) {
    const candidate = isoMatch[1];
    const [y, m, d] = candidate.split('-').map(Number);
    const check = new Date(Date.UTC(y, m - 1, d));
    if (check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d) {
      return { dateStr: candidate, dateLabel: formatDateForSpeech(candidate) };
    }
  }

  // 2. "day after tomorrow"
  if (/\bday\s+after\s+tomorrow\b/i.test(text)) {
    const target = addDaysToYmd(todayStr, 2);
    return { dateStr: target, dateLabel: formatDateForSpeech(target) };
  }

  // 3. "tomorrow"
  if (/\btomorrow\b/i.test(text)) {
    const target = addDaysToYmd(todayStr, 1);
    return { dateStr: target, dateLabel: formatDateForSpeech(target) };
  }

  // 4. "today"
  if (/\btoday\b/i.test(text)) {
    return { dateStr: todayStr, dateLabel: formatDateForSpeech(todayStr) };
  }

  // 5. "in N days"
  const inDaysMatch = text.match(/\bin\s+(\d{1,2})\s+days?\b/i);
  if (inDaysMatch) {
    const offset = Number(inDaysMatch[1]);
    if (offset >= 0 && offset <= 90) {
      const target = addDaysToYmd(todayStr, offset);
      return { dateStr: target, dateLabel: formatDateForSpeech(target) };
    }
  }

  // 6. "this weekend" / "next weekend" -> resolves to upcoming Saturday
  if (/\b(this|next)\s+weekend\b/i.test(text)) {
    const isNext = /\bnext\s+weekend\b/i.test(text);
    let delta = (6 - todayWeekday + 7) % 7;
    if (delta === 0 && isNext) delta = 7;
    else if (isNext) delta += 7;
    const target = addDaysToYmd(todayStr, delta);
    return { dateStr: target, dateLabel: formatDateForSpeech(target) };
  }

  // 7. "next <weekday>", "this <weekday>", "on <weekday>", or bare weekday
  const weekdayRegex =
    /\b(?:(next|this|on|coming)\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)\b/i;
  const weekdayMatch = text.match(weekdayRegex);
  if (weekdayMatch) {
    const modifier = (weekdayMatch[1] || '').toLowerCase();
    const targetWeekday = WEEKDAY_MAP[weekdayMatch[2].toLowerCase()];
    if (targetWeekday !== undefined) {
      let delta = (targetWeekday - todayWeekday + 7) % 7;
      if (delta === 0) {
        delta = 7; // "Monday" on a Monday means next week's Monday
      } else if (modifier === 'next' && delta <= 2 && todayWeekday !== 0) {
        // If today is Saturday and user says "next Monday", most people mean the upcoming Monday (2 days away),
        // whereas if today is Tuesday and user says "next Wednesday", keep upcoming or +7 only if same week?
        // Standard hospital UX: upcoming occurrence of that weekday (1..7 days ahead).
      }
      const target = addDaysToYmd(todayStr, delta);
      return { dateStr: target, dateLabel: formatDateForSpeech(target) };
    }
  }

  // 8. "Month Day" (e.g., "December 15", "Dec 15th", "15 December")
  const monthDayMatch = text.match(
    /\b(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sep|sept|october|oct|november|nov|december|dec)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b/i
  );
  const dayMonthMatch = text.match(
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sep|sept|october|oct|november|nov|december|dec)(?:,?\s*(\d{4}))?\b/i
  );

  const md = monthDayMatch
    ? { month: MONTH_MAP[monthDayMatch[1].toLowerCase()], day: Number(monthDayMatch[2]), year: monthDayMatch[3] ? Number(monthDayMatch[3]) : null }
    : dayMonthMatch
    ? { month: MONTH_MAP[dayMonthMatch[2].toLowerCase()], day: Number(dayMonthMatch[1]), year: dayMonthMatch[3] ? Number(dayMonthMatch[3]) : null }
    : null;

  if (md && md.month && md.day >= 1 && md.day <= 31) {
    const currentYear = Number(todayStr.slice(0, 4));
    let year = md.year || currentYear;
    let candidate = `${year}-${String(md.month).padStart(2, '0')}-${String(md.day).padStart(2, '0')}`;
    if (!md.year && candidate < todayStr) {
      year = currentYear + 1;
      candidate = `${year}-${String(md.month).padStart(2, '0')}-${String(md.day).padStart(2, '0')}`;
    }
    const check = new Date(Date.UTC(year, md.month - 1, md.day));
    if (check.getUTCFullYear() === year && check.getUTCMonth() === md.month - 1 && check.getUTCDate() === md.day) {
      return { dateStr: candidate, dateLabel: formatDateForSpeech(candidate) };
    }
  }

  return null;
}

/**
 * Extracts time preference (period like morning/afternoon/evening, exact time like "10:30 AM" or "2 PM",
 * or range like "between 2 and 4 PM").
 */
export function extractTimePreference(rawText: string): {
  timePeriod: TimePreferencePeriod | null;
  preferredTime: string | null;
  preferredTimeWindowStart: string | null;
  preferredTimeWindowEnd: string | null;
} {
  const text = rawText.toLowerCase();

  // 1. Explicit range e.g. "between 2 and 4 pm" or "10 am to 12 pm"
  const rangeMatch = text.match(
    /\b(?:between\s+|from\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:and|to|-)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i
  );
  if (rangeMatch && (rangeMatch[3] || rangeMatch[6] || text.includes('between') || text.includes('from'))) {
    const endMeridiem = (rangeMatch[6] || rangeMatch[3] || '').toLowerCase();
    const startMeridiem = (rangeMatch[3] || endMeridiem || '').toLowerCase();
    const startHhmm = to24HourHhmm(Number(rangeMatch[1]), Number(rangeMatch[2] || 0), startMeridiem);
    const endHhmm = to24HourHhmm(Number(rangeMatch[4]), Number(rangeMatch[5] || 0), endMeridiem);
    if (startHhmm && endHhmm) {
      const startHour = Number(startHhmm.slice(0, 2));
      const period: TimePreferencePeriod = startHour < 12 ? 'morning' : startHour < 17 ? 'afternoon' : 'evening';
      return {
        timePeriod: period,
        preferredTime: null,
        preferredTimeWindowStart: startHhmm,
        preferredTimeWindowEnd: endHhmm,
      };
    }
  }

  // 2. Explicit clock time e.g. "10:30 AM", "2 PM", "14:00", "at 11"
  const explicitAmPm = text.match(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)\b/i);
  if (explicitAmPm) {
    const meridiem = explicitAmPm[3].replace(/\./g, '').toLowerCase();
    const hhmm = to24HourHhmm(Number(explicitAmPm[1]), Number(explicitAmPm[2] || 0), meridiem);
    if (hhmm) {
      const hour = Number(hhmm.slice(0, 2));
      return {
        timePeriod: hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening',
        preferredTime: hhmm,
        preferredTimeWindowStart: hhmm,
        preferredTimeWindowEnd: hhmm,
      };
    }
  }

  const explicit24 = text.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (explicit24) {
    const hhmm = `${String(Number(explicit24[1])).padStart(2, '0')}:${explicit24[2]}`;
    const hour = Number(explicit24[1]);
    return {
      timePeriod: hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening',
      preferredTime: hhmm,
      preferredTimeWindowStart: hhmm,
      preferredTimeWindowEnd: hhmm,
    };
  }

  // 3. Period keywords
  if (/\b(morning|early|before\s+noon|forenoon)\b/i.test(text)) {
    return {
      timePeriod: 'morning',
      preferredTime: null,
      preferredTimeWindowStart: '09:00',
      preferredTimeWindowEnd: '12:00',
    };
  }
  if (/\b(afternoon|after\s+lunch|post\s+lunch|midday)\b/i.test(text)) {
    return {
      timePeriod: 'afternoon',
      preferredTime: null,
      preferredTimeWindowStart: '14:00',
      preferredTimeWindowEnd: '17:00',
    };
  }
  if (/\b(evening|late\s+afternoon)\b/i.test(text)) {
    return {
      timePeriod: 'evening',
      preferredTime: null,
      preferredTimeWindowStart: '15:30',
      preferredTimeWindowEnd: '17:00',
    };
  }
  if (/\b(any\s*time|any\s+slot|whenever|earliest|first\s+available|doesn'?t\s+matter)\b/i.test(text)) {
    return {
      timePeriod: 'any',
      preferredTime: null,
      preferredTimeWindowStart: '09:00',
      preferredTimeWindowEnd: '17:00',
    };
  }

  return {
    timePeriod: null,
    preferredTime: null,
    preferredTimeWindowStart: null,
    preferredTimeWindowEnd: null,
  };
}

function to24HourHhmm(hour: number, minute: number, meridiem: string): string | null {
  if (minute < 0 || minute > 59 || hour < 0 || hour > 23) return null;
  let h = hour;
  if (meridiem === 'pm' && h < 12) h += 12;
  if (meridiem === 'am' && h === 12) h = 0;
  // Heuristic when meridiem omitted in hospital hours (e.g. "between 2 and 4" means 14:00-16:00)
  if (!meridiem && h >= 1 && h <= 6) h += 12;
  if (h < 0 || h > 23) return null;
  return `${String(h).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

// ============================================================================
// REAL-TIME DOCTOR AVAILABILITY ENGINE
// Combines:
//   1. Verified doctor schedule (`availability` / `availability_schedule`)
//   2. Standard clinic slots (30-min duration, hospital operating hours)
//   3. Hospital timezone past-slot validation
//   4. Live Supabase `silver_appointments` conflicts for doctor & patient
// Never assumes an empty appointment table means a doctor works that day/hour!
// ============================================================================
export function computeDoctorAvailableSlotsForDate(params: {
  doctor: SilverDoctorRow;
  dateStr: string;
  doctorBookedTimes: Set<string>;
  patientBookedTimes: Set<string>;
  hospitalTz?: string;
  referenceDate?: Date;
}): string[] {
  const { doctor, dateStr, doctorBookedTimes, patientBookedTimes, hospitalTz, referenceDate } = params;
  if (doctor.is_active === false) return [];

  const dateValidation = validateAppointmentDate(dateStr, hospitalTz, referenceDate);
  if (!dateValidation.valid) return [];

  const rawSchedule = (doctor.availability || doctor.availability_schedule || '').trim();
  const weekdayIndex = getWeekdayIndexForYmd(dateStr);

  // Evaluate whether doctor actually has a valid schedule covering this weekday
  const dayEval = evaluateDoctorScheduleAvailability(rawSchedule, weekdayIndex, 10 * 60);
  // If doctor has an explicit schedule string (not blank) and does NOT work on that weekday, return []
  // Also never assume an explicitly unavailable/placeholder schedule is available
  if (!rawSchedule || !dayEval.hasValidSchedule || !dayEval.availableToday) {
    return [];
  }

  const openSlots: string[] = [];

  for (const slot of STANDARD_CLINIC_SLOTS) {
    // 1. Check past time in hospital timezone if date is today
    const timeCheck = validateAppointmentTimeSlot(slot, dateStr, hospitalTz, referenceDate);
    if (!timeCheck.valid) continue;

    // 2. Check doctor's working hours cover this exact slot
    const [h, m] = slot.split(':').map(Number);
    const slotEval = evaluateDoctorScheduleAvailability(rawSchedule, weekdayIndex, h * 60 + m);
    if (!slotEval.availableNow) continue;

    // 3. Check live doctor booking conflicts
    if (doctorBookedTimes.has(slot)) continue;

    // 4. Check live patient booking conflicts (cannot double-book patient)
    if (patientBookedTimes.has(slot)) continue;

    // 5. Check in-flight atomic slot lock
    if (inFlightSlotLocks.has(buildSlotLockKey(doctor.doctor_id, dateStr, slot))) continue;

    openSlots.push(slot);
  }

  return openSlots;
}

export function filterSlotsByTimePreference(
  openSlots: string[],
  req: VoiceBookingRequirements
): string[] {
  if (openSlots.length === 0) return [];

  // Exact time preference
  if (req.preferredTime) {
    const exact = openSlots.find((s) => s === req.preferredTime);
    if (exact) return [exact];

    // Nearest slot within 60 mins of requested exact time
    const [prefH, prefM] = req.preferredTime.split(':').map(Number);
    const prefTotal = prefH * 60 + prefM;
    const nearby = openSlots
      .map((s) => {
        const [sh, sm] = s.split(':').map(Number);
        return { slot: s, diff: Math.abs(sh * 60 + sm - prefTotal) };
      })
      .filter((x) => x.diff <= 60)
      .sort((a, b) => a.diff - b.diff)
      .map((x) => x.slot);
    return nearby;
  }

  // Time window range
  if (req.preferredTimeWindowStart && req.preferredTimeWindowEnd && req.timePeriod !== 'any') {
    const inWindow = openSlots.filter(
      (s) => s >= req.preferredTimeWindowStart! && s <= req.preferredTimeWindowEnd!
    );
    return inWindow;
  }

  return openSlots;
}

// ============================================================================
// DOCTOR RANKING ENGINE (ZERO FABRICATED DATA)
// ============================================================================
export function rankDoctorCandidates(params: {
  doctors: SilverDoctorRow[];
  feedbackRows: SilverFeedbackRow[];
  slotsByDoctorId: Map<string, string[]>;
  requirements: VoiceBookingRequirements;
  rejectedDoctorIds: string[];
  weights?: DoctorRankingWeights;
}): RankedDoctorCandidate[] {
  const {
    doctors,
    feedbackRows,
    slotsByDoctorId,
    requirements,
    rejectedDoctorIds,
    weights = DEFAULT_DOCTOR_RANKING_WEIGHTS,
  } = params;

  const rejectedSet = new Set(rejectedDoctorIds.map((id) => id.toUpperCase()));

  // Aggregate real verified feedback per doctor
  const feedbackMap = new Map<string, { sum: number; count: number; positiveCount: number }>();
  for (const row of feedbackRows) {
    if (!row.doctor_id) continue;
    const score = Number(row.doctor_rating ?? row.rating);
    if (!Number.isFinite(score) || score <= 0) continue;
    const prev = feedbackMap.get(row.doctor_id) || { sum: 0, count: 0, positiveCount: 0 };
    prev.sum += score;
    prev.count += 1;
    if (String(row.sentiment || '').toLowerCase() === 'positive' || score >= 4) {
      prev.positiveCount += 1;
    }
    feedbackMap.set(row.doctor_id, prev);
  }

  const ranked: RankedDoctorCandidate[] = [];

  for (const doc of doctors) {
    if (rejectedSet.has(doc.doctor_id.toUpperCase())) continue;

    const availableSlots = slotsByDoctorId.get(doc.doctor_id) || [];
    const matchingSlots = filterSlotsByTimePreference(availableSlots, requirements);

    // Verified feedback & rating (never fabricate!)
    const fb = feedbackMap.get(doc.doctor_id);
    const dbRating = doc.rating !== null && doc.rating !== undefined && doc.rating !== ''
      ? Number(doc.rating)
      : null;
    const verifiedRating =
      fb && fb.count > 0
        ? Number((fb.sum / fb.count).toFixed(2))
        : dbRating !== null && Number.isFinite(dbRating) && dbRating > 0
        ? Number(dbRating.toFixed(2))
        : null;

    const verifiedExp =
      doc.experience_years !== null && doc.experience_years !== undefined && doc.experience_years !== ''
        ? Number(doc.experience_years)
        : null;

    const specialtyMatched = requirements.specialty
      ? doesDoctorMatchSpecialty(doc, requirements.specialty)
      : true;

    // Score components (strictly bounded 0..weight)
    const specialtyMatch = specialtyMatched ? weights.specialtyMatch : 0;
    const availabilityFit =
      matchingSlots.length > 0
        ? weights.availabilityFit
        : availableSlots.length > 0
        ? Math.round(weights.availabilityFit * 0.45)
        : 0;
    const ratingScore =
      verifiedRating !== null
        ? Number(((Math.min(5, Math.max(0, verifiedRating)) / 5) * weights.ratingScore).toFixed(2))
        : 0;
    const experienceScore =
      verifiedExp !== null && Number.isFinite(verifiedExp) && verifiedExp > 0
        ? Number(((Math.min(25, verifiedExp) / 25) * weights.experienceScore).toFixed(2))
        : 0;
    const feedbackVolumeScore =
      fb && fb.count > 0
        ? Number(((Math.min(20, fb.count) / 20) * weights.feedbackVolumeScore).toFixed(2))
        : 0;

    const totalScore = Number(
      (specialtyMatch + availabilityFit + ratingScore + experienceScore + feedbackVolumeScore).toFixed(2)
    );

    const recommendedSlot = matchingSlots[0] || availableSlots[0] || null;

    ranked.push({
      doctor_id: doc.doctor_id,
      doctor_name: doc.doctor_name,
      specialty: doc.specialization || doc.specialty || 'General Practice',
      department_name: doc.department_name || doc.specialization || doc.specialty || 'General Practice',
      qualification: doc.qualification || '',
      experience_years: verifiedExp !== null && Number.isFinite(verifiedExp) ? verifiedExp : null,
      hospital_branch: doc.hospital_branch || 'MediAI Medical Center — Main Campus',
      consultation_fee:
        doc.consultation_fee !== null && doc.consultation_fee !== undefined && doc.consultation_fee !== ''
          ? Number(doc.consultation_fee)
          : null,
      availability_schedule: doc.availability || doc.availability_schedule || '',
      rating: verifiedRating,
      feedback_count: fb?.count || 0,
      positive_feedback_ratio: fb && fb.count > 0 ? Number((fb.positiveCount / fb.count).toFixed(2)) : null,
      gender: doc.gender ?? null,
      available_slots: availableSlots,
      matching_slots: matchingSlots,
      recommended_slot: recommendedSlot,
      score: totalScore,
      score_breakdown: {
        specialtyMatch,
        availabilityFit,
        ratingScore,
        experienceScore,
        feedbackVolumeScore,
      },
    });
  }

  // Sort: matching-slot availability first, then any availability, then score desc, then rating desc, then exp desc
  ranked.sort((a, b) => {
    const aHasMatch = a.matching_slots.length > 0 ? 1 : 0;
    const bHasMatch = b.matching_slots.length > 0 ? 1 : 0;
    if (bHasMatch !== aHasMatch) return bHasMatch - aHasMatch;

    const aHasAny = a.available_slots.length > 0 ? 1 : 0;
    const bHasAny = b.available_slots.length > 0 ? 1 : 0;
    if (bHasAny !== aHasAny) return bHasAny - aHasAny;

    if (b.score !== a.score) return b.score - a.score;
    return (b.rating || 0) - (a.rating || 0);
  });

  return ranked;
}

// ============================================================================
// NATURAL LANGUAGE UNDERSTANDING (DETERMINISTIC + SERVER-SIDE GEMINI 4 HYDROGEN)
// Never trusts LLM output blindly — all fields are validated server-side.
// ============================================================================
export interface ParsedPatientUtterance {
  intent: VoiceAgentIntent;
  specialty: string | null;
  appointmentDate: string | null;
  dateLabel: string | null;
  timePeriod: TimePreferencePeriod | null;
  preferredTime: string | null;
  preferredTimeWindowStart: string | null;
  preferredTimeWindowEnd: string | null;
  preferredDoctorName: string | null;
  genderPreference: 'female' | 'male' | null;
  reason: string | null;
  consultationType: 'In-Person' | 'Online' | 'Video' | 'Telehealth' | null;
  isUnambiguousConfirmation: boolean;
  isAmbiguousConfirmation: boolean;
  isExplicitDecline: boolean;
  wantsAnotherDoctor: boolean;
  wantsRecommendation: boolean;
  isRequirementChange: boolean;
}

const UNAMBIGUOUS_CONFIRM_PATTERNS = [
  /^(?:yes|yeah|yep|yup|sure|absolutely|definitely|of\s+course|correct|confirmed?|book\s+it|confirm\s+it|go\s+ahead|please\s+book|please\s+confirm|yes\s+please|yes,?\s*(?:book|confirm|go\s+ahead|please|that\s+works|sounds\s+good|do\s+it)|sounds\s+good,?\s*(?:book|confirm|please|go\s+ahead)|i\s+confirm|that\s+works,?\s*(?:book|confirm|please)|proceed|schedule\s+it)[.!\s]*$/i,
  /\b(?:yes,?\s*(?:please\s+)?(?:confirm|book|schedule|go\s+ahead)|confirm\s+(?:the\s+|this\s+|my\s+)?appointment|book\s+(?:the\s+|this\s+|my\s+)?appointment|go\s+ahead\s+and\s+book)\b/i,
];

const AMBIGUOUS_PATTERNS = [
  /\b(maybe|perhaps|not\s+sure|i\s+think\s+so|let\s+me\s+think|let\s+me\s+check|probably|might|hmm+|um+|hold\s+on|wait\s+a\s+sec|i\s+guess|possibly)\b/i,
];

const EXPLICIT_DECLINE_PATTERNS = [
  /^(?:no|nope|nah|cancel|decline|stop|never\s*mind|forget\s+it|don'?t\s+book|do\s+not\s+book|no\s+thanks|no\s+thank\s+you|no,?\s+cancel(?:\s+(?:it|that|this|the|my)?\s*(?:booking|appointment)?)?|cancel\s+(?:it|booking|(?:the|this|that|my)\s+(?:booking|appointment)|appointment))[.!\s]*$/i,
  /\b(?:don'?t\s+book|do\s+not\s+book|cancel\s+(?:the\s+|this\s+|that\s+|my\s+)?(?:booking|appointment)|never\s*mind|i\s+decline|no,?\s+don'?t|no,?\s+cancel)\b/i,
];

const REJECT_DOCTOR_PATTERNS = [
  /\b(another\s+doctor|someone\s+else|different\s+doctor|other\s+doctor|next\s+doctor|next\s+option|not\s+that\s+doctor|anyone\s+else|show\s+me\s+another|prefer\s+another|don'?t\s+want\s+(?:dr\.?|him|her|that\s+doctor)|reject)\b/i,
];

const RECOMMEND_REQUEST_PATTERNS = [
  /\b(recommend|suggest|best\s+doctor|top\s+doctor|highest\s+rated|who\s+(?:is|do\s+you)\s+recommend|don'?t\s+know\s+(?:a|any|which)\s+doctor|pick\s+(?:a|the\s+best)\s+doctor|choose\s+(?:a|one)\s+for\s+me)\b/i,
];

const CHANGE_CUE_PATTERNS = [
  /\b(actually|instead|change\s+(?:the\s+)?(?:date|time|doctor|department|specialty)|make\s+it|move\s+it\s+to|switch\s+to|reschedule\s+to|rather)\b/i,
];

export function extractDoctorNameMention(text: string): string | null {
  // Matches "Dr. Marcus Vance", "Doctor Elena Rostova", "Dr Sharma", "with Dr. Vance"
  const match = text.match(
    /\b(?:dr\.?|doctor)\s+([A-Z]?[a-z]+(?:\s+[A-Z]?[a-z]+)?)/i
  );
  if (!match) return null;
  const candidate = match[1].trim();
  // Exclude generic non-name phrases after "doctor" like "doctor tomorrow", "doctor for cardiology", "doctor available", "doctor recommendation"
  const stopWords = new Set([
    'for', 'in', 'on', 'at', 'tomorrow', 'today', 'next', 'this', 'who', 'that', 'with',
    'available', 'please', 'appointment', 'recommendation', 'recommended', 'best', 'good',
    'near', 'from', 'to', 'and', 'or', 'is', 'are', 'can', 'could', 'would', 'instead',
    'in', 'cardiology', 'neurology', 'orthopedics', 'pediatrics', 'dermatology', 'general',
    'internal', 'medicine', 'any', 'someone', 'else', 'male', 'female', 'lady', 'woman', 'man',
  ]);
  const tokens = candidate.split(/\s+/).filter((t) => !stopWords.has(t.toLowerCase()));
  if (tokens.length === 0) return null;
  return tokens.join(' ');
}

export function extractGenderPreference(text: string): 'female' | 'male' | null {
  if (/\b(female\s+doctor|woman\s+doctor|lady\s+doctor|prefer\s+(?:a\s+)?female|female\s+(?:cardiologist|neurologist|physician|specialist|gynecologist|pediatrician|dermatologist|orthopedist))\b/i.test(text)) {
    return 'female';
  }
  if (/\b(male\s+doctor|man\s+doctor|prefer\s+(?:a\s+)?male|male\s+(?:cardiologist|neurologist|physician|specialist|pediatrician|dermatologist|orthopedist))\b/i.test(text)) {
    return 'male';
  }
  return null;
}

export function extractConsultationType(
  text: string
): 'In-Person' | 'Online' | 'Video' | 'Telehealth' | null {
  if (/\b(video\s+(?:call|visit|consultation))\b/i.test(text)) return 'Video';
  if (/\b(telehealth|telemedicine)\b/i.test(text)) return 'Telehealth';
  if (/\b(online\s+(?:visit|consultation|appointment)|virtual)\b/i.test(text)) return 'Online';
  if (/\b(in[\s-]person|clinic\s+visit|hospital\s+visit)\b/i.test(text)) return 'In-Person';
  return null;
}

export function extractAppointmentReason(text: string): string | null {
  const reasonMatch = text.match(
    /\b(?:for|because\s+of|about|regarding|suffering\s+from|having|experiencing)\s+([^,.!?]{4,90})/i
  );
  if (!reasonMatch) return null;
  const candidate = reasonMatch[1]
    .replace(/\b(tomorrow|today|next\s+\w+|this\s+\w+|in\s+the\s+(?:morning|afternoon|evening)|at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (candidate.length < 4) return null;
  // Don't treat bare "a doctor" or "an appointment" as clinical reason
  if (/^(?:a|an|the)?\s*(?:doctor|appointment|visit|slot|time)$/i.test(candidate)) {
    return null;
  }
  return candidate;
}

/**
 * Deterministic parser covering all voice/text booking intents and slots.
 */
export function parseUtteranceDeterministic(
  utterance: string,
  context: {
    awaitingConfirmation: boolean;
    hasRecommendedDoctor: boolean;
    hospitalTz?: string;
    referenceDate?: Date;
  }
): ParsedPatientUtterance {
  const trimmed = utterance.trim();

  const isAmbiguousConfirmation = AMBIGUOUS_PATTERNS.some((re) => re.test(trimmed));
  const isUnambiguousConfirmation =
    !isAmbiguousConfirmation && UNAMBIGUOUS_CONFIRM_PATTERNS.some((re) => re.test(trimmed));
  const isExplicitDecline = EXPLICIT_DECLINE_PATTERNS.some((re) => re.test(trimmed));
  const wantsAnotherDoctor = REJECT_DOCTOR_PATTERNS.some((re) => re.test(trimmed));
  const wantsRecommendation = RECOMMEND_REQUEST_PATTERNS.some((re) => re.test(trimmed));
  const isRequirementChange = CHANGE_CUE_PATTERNS.some((re) => re.test(trimmed));

  const specialty = identifyCanonicalSpecialty(trimmed);
  const resolvedDate = resolveNaturalDateInHospitalTimezone(
    trimmed,
    context.hospitalTz,
    context.referenceDate
  );
  const timePref = extractTimePreference(trimmed);
  const preferredDoctorName = extractDoctorNameMention(trimmed);
  const genderPreference = extractGenderPreference(trimmed);
  const consultationType = extractConsultationType(trimmed);
  const reason = extractAppointmentReason(trimmed);

  const hasNewRequirements = Boolean(
    specialty ||
      resolvedDate ||
      timePref.timePeriod ||
      timePref.preferredTime ||
      preferredDoctorName ||
      genderPreference
  );

  // Determine primary intent with strict priority
  let intent: VoiceAgentIntent = 'provide_info';
  if (wantsAnotherDoctor) {
    intent = 'reject_doctor';
  } else if (isRequirementChange && hasNewRequirements) {
    intent = 'change_requirements';
  } else if (context.awaitingConfirmation && isExplicitDecline && !hasNewRequirements) {
    intent = 'decline_booking';
  } else if (context.awaitingConfirmation && isUnambiguousConfirmation && !hasNewRequirements) {
    intent = 'confirm_booking';
  } else if (isExplicitDecline && !hasNewRequirements) {
    intent = 'cancel_flow';
  } else if (preferredDoctorName) {
    intent = 'select_doctor';
  } else if (wantsRecommendation) {
    intent = 'request_recommendation';
  } else if (hasNewRequirements) {
    intent = context.hasRecommendedDoctor ? 'change_requirements' : 'booking_request';
  } else if (context.hasRecommendedDoctor && isUnambiguousConfirmation) {
    intent = 'confirm_booking';
  } else if (/\b(help|how\s+does\s+this\s+work|what\s+can\s+you\s+do)\b/i.test(trimmed)) {
    intent = 'general_help';
  }

  return {
    intent,
    specialty,
    appointmentDate: resolvedDate?.dateStr || null,
    dateLabel: resolvedDate?.dateLabel || null,
    timePeriod: timePref.timePeriod,
    preferredTime: timePref.preferredTime,
    preferredTimeWindowStart: timePref.preferredTimeWindowStart,
    preferredTimeWindowEnd: timePref.preferredTimeWindowEnd,
    preferredDoctorName,
    genderPreference,
    reason,
    consultationType,
    isUnambiguousConfirmation,
    isAmbiguousConfirmation,
    isExplicitDecline,
    wantsAnotherDoctor,
    wantsRecommendation,
    isRequirementChange,
  };
}

let cachedGeminiClient: GoogleGenAI | null = null;
function getServerGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
  if (!cachedGeminiClient) {
    cachedGeminiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedGeminiClient;
}

/**
 * Enhances deterministic extraction with server-side Gemini (`gemini-4-hydrogen`)
 * structured JSON understanding when GEMINI_API_KEY is available and the utterance
 * has complex/unparsed clinical phrasing. Never trusts LLM IDs or bypasses deterministic confirmation rules.
 */
export async function parseUtteranceWithAiAssist(
  utterance: string,
  context: {
    awaitingConfirmation: boolean;
    hasRecommendedDoctor: boolean;
    currentRequirements: VoiceBookingRequirements;
    hospitalTz?: string;
    referenceDate?: Date;
    skipLlm?: boolean;
  }
): Promise<ParsedPatientUtterance> {
  const base = parseUtteranceDeterministic(utterance, context);

  // Skip LLM when disabled (e.g. unit tests) or when deterministic parse already clearly identified
  // an unambiguous confirm/decline/reject or extracted full structured slots.
  if (
    context.skipLlm ||
    process.env.NODE_ENV === 'test' ||
    base.isUnambiguousConfirmation ||
    base.isExplicitDecline ||
    base.wantsAnotherDoctor ||
    (base.specialty && base.appointmentDate && (base.preferredTime || base.timePeriod))
  ) {
    return base;
  }

  const ai = getServerGeminiClient();
  if (!ai) {
    return base;
  }

  try {
    const tz = context.hospitalTz || getHospitalTimezone();
    const { dateStr: todayStr } = getHospitalLocalDateTime(tz, context.referenceDate);

    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: `Today's date in hospital timezone (${tz}) is ${todayStr}.
Current captured booking requirements: ${JSON.stringify(context.currentRequirements)}
Awaiting explicit final confirmation: ${context.awaitingConfirmation}
Patient said: "${utterance}"

Extract only explicitly stated appointment booking details. Never invent doctor names, dates, or confirmation.`,
      config: {
        systemInstruction:
          'You are a clinical intake NLU extractor for MediAI Hospital. Extract specialty/department, appointment date (YYYY-MM-DD), time period (morning/afternoon/evening/any), exact time (HH:MM 24h), doctor name if explicitly mentioned, gender preference if explicitly requested, and visit reason. Only set intent to confirm_booking if the patient gave a clear, unambiguous affirmative confirmation.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            specialty: { type: Type.STRING, nullable: true },
            appointmentDate: { type: Type.STRING, nullable: true },
            timePeriod: { type: Type.STRING, nullable: true },
            preferredTime: { type: Type.STRING, nullable: true },
            preferredDoctorName: { type: Type.STRING, nullable: true },
            genderPreference: { type: Type.STRING, nullable: true },
            reason: { type: Type.STRING, nullable: true },
            wantsRecommendation: { type: Type.BOOLEAN, nullable: true },
            wantsAnotherDoctor: { type: Type.BOOLEAN, nullable: true },
          },
        },
      },
    });

    const rawJson = (response.text || '').trim();
    if (!rawJson) return base;
    const parsed = JSON.parse(rawJson);

    const merged = { ...base };
    if (!merged.specialty && typeof parsed.specialty === 'string' && parsed.specialty.trim()) {
      merged.specialty = identifyCanonicalSpecialty(parsed.specialty) || parsed.specialty.trim();
    }
    if (
      !merged.appointmentDate &&
      typeof parsed.appointmentDate === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(parsed.appointmentDate.trim())
    ) {
      const normalizedDate = parsed.appointmentDate.trim();
      merged.appointmentDate = normalizedDate;
      merged.dateLabel = formatDateForSpeech(normalizedDate);
    }
    if (!merged.preferredTime && typeof parsed.preferredTime === 'string' && /^\d{2}:\d{2}$/.test(parsed.preferredTime.trim())) {
      merged.preferredTime = parsed.preferredTime.trim();
      merged.preferredTimeWindowStart = merged.preferredTime;
      merged.preferredTimeWindowEnd = merged.preferredTime;
    }
    if (
      !merged.timePeriod &&
      typeof parsed.timePeriod === 'string' &&
      ['morning', 'afternoon', 'evening', 'any'].includes(parsed.timePeriod.toLowerCase())
    ) {
      merged.timePeriod = parsed.timePeriod.toLowerCase() as TimePreferencePeriod;
      if (merged.timePeriod === 'morning') {
        merged.preferredTimeWindowStart = merged.preferredTimeWindowStart || '09:00';
        merged.preferredTimeWindowEnd = merged.preferredTimeWindowEnd || '12:00';
      } else if (merged.timePeriod === 'afternoon') {
        merged.preferredTimeWindowStart = merged.preferredTimeWindowStart || '14:00';
        merged.preferredTimeWindowEnd = merged.preferredTimeWindowEnd || '17:00';
      } else if (merged.timePeriod === 'evening') {
        merged.preferredTimeWindowStart = merged.preferredTimeWindowStart || '15:30';
        merged.preferredTimeWindowEnd = merged.preferredTimeWindowEnd || '17:00';
      }
    }
    if (!merged.preferredDoctorName && typeof parsed.preferredDoctorName === 'string' && parsed.preferredDoctorName.trim()) {
      merged.preferredDoctorName = parsed.preferredDoctorName.replace(/^dr\.?\s*/i, '').trim();
    }
    if (!merged.genderPreference && (parsed.genderPreference === 'female' || parsed.genderPreference === 'male')) {
      merged.genderPreference = parsed.genderPreference;
    }
    if (!merged.reason && typeof parsed.reason === 'string' && parsed.reason.trim().length >= 3) {
      merged.reason = parsed.reason.trim();
    }
    if (parsed.wantsAnotherDoctor === true) {
      merged.wantsAnotherDoctor = true;
      merged.intent = 'reject_doctor';
    } else if (parsed.wantsRecommendation === true) {
      merged.wantsRecommendation = true;
    }

    return merged;
  } catch {
    // Graceful fallback to deterministic NLU on transient AI error/timeout
    return base;
  }
}
