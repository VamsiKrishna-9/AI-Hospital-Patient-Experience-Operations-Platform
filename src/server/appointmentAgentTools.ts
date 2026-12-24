/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Type, type FunctionDeclaration } from '@google/genai';
import {
  getSupabaseAdmin,
  getSupabaseAnon,
  getSupabaseUserClient,
  sanitizeError,
} from './supabase';
import {
  ALLOWED_CONSULTATION_TYPES,
  DEFAULT_HOSPITAL_TIMEZONE,
  PAST_APPOINTMENT_ERROR_MESSAGE,
  STANDARD_CLINIC_SLOTS,
  getHospitalLocalDateTime,
  getHospitalTimezone,
  validateAppointmentDate,
  validateAppointmentTimeSlot,
  validateDoctorWorkingHours,
} from './bookingValidation';
import { upsertAppointmentNotification } from './appointmentNotifications';

const BASE64URL_SEGMENT_REGEX = /^[A-Za-z0-9_-]+$/;
const ACTIVE_APPOINTMENT_STATUSES = ['Scheduled', 'Confirmed'];
const CANCELLABLE_APPOINTMENT_STATUSES = ['Scheduled', 'Confirmed', 'scheduled', 'confirmed'];

export interface VerifiedAppointmentAuth {
  valid: boolean;
  statusCode: number;
  error?: string;
  userId?: string;
  email?: string;
  patientId?: string;
  fullName?: string;
  phone?: string;
  role?: string;
}

export interface RealDoctorRecord {
  doctor_id: string;
  doctor_name: string;
  specialty: string;
  qualification: string | null;
  experience_years: number | null;
  hospital_branch: string;
  consultation_fee: number | null;
  availability_schedule: string | null;
  rating: number | null;
  phone_number: string | null;
}

export interface ToolExecutionResult {
  ok: boolean;
  statusCode: number;
  tool: string;
  data?: Record<string, unknown>;
  error?: string;
  bookedAppointment?: Record<string, unknown>;
  cancelledAppointment?: Record<string, unknown>;
}

const SPECIALTY_SYNONYM_GROUPS: string[][] = [
  ['cardiology', 'cardiologist', 'interventional cardiologist', 'heart', 'cardiac', 'vascular'],
  ['dermatology', 'dermatologist', 'dermatology specialist', 'skin', 'rash', 'acne', 'eczema'],
  ['pediatrics', 'pediatrician', 'child specialist', 'child', 'children', 'kids', 'baby', 'infant', 'neonatology'],
  ['general medicine', 'general physician', 'internal medicine', 'internal medicine specialist', 'general practice', 'primary care', 'family medicine', 'fever', 'cold', 'flu'],
  ['neurology', 'neurologist', 'neurospecialist', 'brain', 'nerve', 'migraine', 'seizure', 'stroke'],
  ['orthopedics', 'orthopedic', 'orthopedic surgeon', 'orthopedic specialist', 'bone', 'joint', 'knee', 'fracture', 'spine', 'back pain'],
  ['gynecology', 'gynecologist', 'obstetrician', 'obgyn', 'ob-gyn', 'obstetrics', 'pregnancy', 'women'],
  ['psychiatry', 'psychiatrist', 'mental health', 'mental health specialist', 'depression', 'anxiety', 'therapy'],
  ['ent', 'otolaryngologist', 'ent specialist', 'ear', 'nose', 'throat', 'sinus'],
  ['ophthalmology', 'ophthalmologist', 'eye specialist', 'eye', 'vision'],
  ['pulmonology', 'pulmonologist', 'respiratory specialist', 'lung', 'breathing', 'asthma', 'respiratory'],
  ['gastroenterology', 'gastroenterologist', 'gi specialist', 'stomach', 'digestive', 'liver', 'gi'],
  ['nephrology', 'nephrologist', 'renal specialist', 'kidney', 'renal'],
  ['urology', 'urologist', 'urology specialist', 'urinary', 'bladder', 'prostate'],
  ['oncology', 'medical oncologist', 'surgical oncologist', 'cancer', 'tumor'],
  ['dentistry', 'dentist', 'dental', 'tooth', 'teeth', 'oral', 'maxillofacial'],
  ['radiology', 'radiologist', 'diagnostic radiologist', 'xray', 'x-ray', 'mri', 'ct scan', 'ultrasound', 'imaging'],
  ['surgery', 'general surgeon', 'laparoscopic surgeon', 'surgeon'],
  ['emergency', 'emergency medicine', 'emergency physician', 'trauma', 'urgent'],
  ['anesthesiology', 'anesthesiologist', 'critical care anesthesiologist', 'anesthesia'],
];

export function redactSensitiveText(input: unknown, maxLength = 300): string {
  const raw =
    input instanceof Error ? input.message : typeof input === 'string' ? input : 'Unexpected error';
  const cleaned = sanitizeError(raw)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED_JWT]');
  return cleaned.length <= maxLength ? cleaned : `${cleaned.slice(0, maxLength)}...`;
}

export function isValidSupabaseJwtStructure(rawToken: unknown): rawToken is string {
  if (typeof rawToken !== 'string') return false;
  const trimmed = rawToken.trim();
  if (!trimmed || trimmed !== rawToken || /\s/.test(trimmed)) return false;
  const parts = trimmed.split('.');
  if (parts.length !== 3) return false;
  if (!parts.every((p) => p.length > 0 && BASE64URL_SEGMENT_REGEX.test(p))) return false;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!header?.alg || String(header.alg).toLowerCase() === 'none') return false;
    if (payload?.role === 'anon' || payload?.role === 'service_role') return false;
    if (typeof payload?.sub !== 'string' || !payload.sub.trim()) return false;
    if (typeof payload?.exp === 'number' && Date.now() >= payload.exp * 1000) return false;
    return true;
  } catch {
    return false;
  }
}

export async function verifySupabaseUserAndPatient(
  rawToken: string
): Promise<VerifiedAppointmentAuth> {
  if (!isValidSupabaseJwtStructure(rawToken)) {
    return {
      valid: false,
      statusCode: 401,
      error: 'A valid, non-expired Supabase session token is required. Please sign in again.',
    };
  }

  const authClient =
    getSupabaseAdmin() || getSupabaseAnon() || getSupabaseUserClient(rawToken);
  if (!authClient) {
    return {
      valid: false,
      statusCode: 503,
      error: 'Supabase authentication is not configured on the server.',
    };
  }

  let authUser: { id: string; email?: string; user_metadata?: Record<string, any> } | null = null;
  try {
    const { data, error } = await authClient.auth.getUser(rawToken);
    if (error || !data?.user?.id) {
      return {
        valid: false,
        statusCode: 401,
        error: 'Your Supabase session is invalid or expired. Please sign in again.',
      };
    }
    authUser = {
      id: data.user.id,
      email: data.user.email,
      user_metadata: (data.user.user_metadata || {}) as Record<string, any>,
    };
  } catch {
    return {
      valid: false,
      statusCode: 401,
      error: 'Unable to verify your Supabase session right now. Please sign in again.',
    };
  }

  const admin = getSupabaseAdmin();
  if (!admin) {
    return {
      valid: false,
      statusCode: 503,
      error: 'Database service is not configured on the server (SUPABASE_SERVICE_ROLE_KEY missing).',
    };
  }

  try {
    const emailLower = authUser.email?.trim().toLowerCase() || '';

    let { data: appUser } = await admin
      .from('app_users')
      .select('id, patient_id, role, full_name, phone, email, is_active')
      .eq('id', authUser.id)
      .maybeSingle();

    if (!appUser && emailLower) {
      const { data: byEmail } = await admin
        .from('app_users')
        .select('id, patient_id, role, full_name, phone, email, is_active')
        .eq('email', emailLower)
        .maybeSingle();
      appUser = byEmail || null;
    }

    if (appUser && appUser.is_active === false) {
      return {
        valid: false,
        statusCode: 403,
        error: 'This account has been deactivated. Please contact hospital administration.',
      };
    }

    let patientId: string | undefined = appUser?.patient_id || undefined;
    let fullName: string | undefined =
      appUser?.full_name || authUser.user_metadata?.full_name || authUser.user_metadata?.name || undefined;
    let phone: string | undefined = appUser?.phone || undefined;

    if (!patientId) {
      const baseQuery = admin
        .from('silver_patients')
        .select('patient_id, name, phone_number, email, user_id');
      const { data: sp } = emailLower
        ? await baseQuery.or(`user_id.eq.${authUser.id},email.eq.${emailLower}`).maybeSingle()
        : await baseQuery.eq('user_id', authUser.id).maybeSingle();

      if (sp?.patient_id) {
        patientId = sp.patient_id;
        fullName = fullName || sp.name || undefined;
        phone = phone || sp.phone_number || undefined;
      }
    } else if (!fullName || !phone) {
      const { data: sp } = await admin
        .from('silver_patients')
        .select('name, phone_number')
        .eq('patient_id', patientId)
        .maybeSingle();
      if (sp) {
        fullName = fullName || sp.name || undefined;
        phone = phone || sp.phone_number || undefined;
      }
    }

    return {
      valid: true,
      statusCode: 200,
      userId: authUser.id,
      email: emailLower || undefined,
      patientId,
      fullName,
      phone,
      role: (appUser?.role || 'patient').toLowerCase(),
    };
  } catch (err) {
    console.error('[MediAI][AppointmentAgentTools] verifySupabaseUserAndPatient error:', err);
    return {
      valid: false,
      statusCode: 500,
      error: `Failed to resolve patient identity: ${redactSensitiveText(err)}`,
    };
  }
}

export function normalizeTimeTo24Hour(rawTime: unknown): string | null {
  if (typeof rawTime !== 'string') return null;
  const cleaned = rawTime.trim().replace(/\./g, ':').replace(/\s+/g, ' ');
  if (!cleaned) return null;

  // Match 24-hour format: HH:MM or HH:MM:SS
  const m24 = cleaned.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (m24) {
    const h = Number(m24[1]);
    const min = Number(m24[2]);
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
      return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
    }
    return null;
  }

  // Match 12-hour format: H(:MM)? AM/PM
  const m12 = cleaned.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  if (m12) {
    let h = Number(m12[1]);
    const min = m12[2] ? Number(m12[2]) : 0;
    const meridiem = m12[3].toLowerCase();
    if (h < 1 || h > 12 || min < 0 || min > 59) return null;
    if (meridiem === 'pm' && h < 12) h += 12;
    if (meridiem === 'am' && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
  }

  return null;
}

function expandSearchTerms(rawTerm: string): string[] {
  const lower = rawTerm.trim().toLowerCase();
  if (!lower) return [];
  const terms = new Set<string>([lower]);

  for (const group of SPECIALTY_SYNONYM_GROUPS) {
    const matchesGroup = group.some(
      (token) => lower.includes(token) || (lower.length >= 4 && token.includes(lower))
    );
    if (matchesGroup) {
      for (const token of group) terms.add(token);
    }
  }
  return Array.from(terms);
}

function isCleanSpecialty(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const t = value.trim();
  if (!t || /^\*+$/.test(t)) return false;
  return true;
}

function mapDoctorRow(row: any): RealDoctorRecord {
  return {
    doctor_id: String(row.doctor_id),
    doctor_name: String(row.doctor_name || row.name || '').trim() || `Doctor ${row.doctor_id}`,
    specialty: isCleanSpecialty(row.specialty) ? row.specialty.trim() : 'General Practice',
    qualification: typeof row.qualification === 'string' && row.qualification.trim() ? row.qualification.trim() : null,
    experience_years:
      typeof row.experience_years === 'number' && Number.isFinite(row.experience_years)
        ? row.experience_years
        : null,
    hospital_branch:
      typeof row.hospital_branch === 'string' && row.hospital_branch.trim()
        ? row.hospital_branch.trim()
        : 'MediAI Medical Center — Main Campus',
    consultation_fee:
      row.consultation_fee !== null && row.consultation_fee !== undefined && Number.isFinite(Number(row.consultation_fee))
        ? Number(row.consultation_fee)
        : null,
    availability_schedule:
      typeof row.availability_schedule === 'string' && row.availability_schedule.trim()
        ? row.availability_schedule.trim()
        : null,
    rating:
      row.rating !== null && row.rating !== undefined && Number.isFinite(Number(row.rating))
        ? Number(row.rating)
        : null,
    phone_number:
      typeof row.phone_number === 'string' && row.phone_number.trim() ? row.phone_number.trim() : null,
  };
}

export async function searchDoctors(args: {
  specialty?: string;
  query?: string;
  branch?: string;
  limit?: number;
}): Promise<ToolExecutionResult> {
  const admin = getSupabaseAdmin();
  if (!admin) {
    return {
      ok: false,
      statusCode: 503,
      tool: 'search_doctors',
      error: 'Database unavailable: Supabase service role is not configured on the server.',
    };
  }

  const specialtyInput = typeof args.specialty === 'string' ? args.specialty.trim() : '';
  const queryInput = typeof args.query === 'string' ? args.query.trim() : '';
  const branchInput = typeof args.branch === 'string' ? args.branch.trim() : '';
  const requestedLimit = Number(args.limit);
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(12, Math.floor(requestedLimit)))
    : 8;

  try {
    const { data: rows, error } = await admin
      .from('silver_doctors')
      .select(
        'doctor_id, doctor_name, specialty, qualification, experience_years, hospital_branch, consultation_fee, availability_schedule, rating, phone_number, is_active'
      )
      .eq('is_active', true);

    if (error) {
      console.error('[MediAI][AppointmentAgentTools] searchDoctors DB error:', error);
      return {
        ok: false,
        statusCode: 500,
        tool: 'search_doctors',
        error: `Unable to query hospital doctor directory: ${redactSensitiveText(error.message)}`,
      };
    }

    const activeRows = (rows || []).filter((r: any) => r?.doctor_id && isCleanSpecialty(r.specialty));
    if (activeRows.length === 0) {
      return {
        ok: true,
        statusCode: 200,
        tool: 'search_doctors',
        data: {
          count: 0,
          doctors: [],
          available_specialties: [],
          note: 'No active doctors are currently listed in the hospital database.',
        },
      };
    }

    const specialtyTerms = specialtyInput ? expandSearchTerms(specialtyInput) : [];
    const queryLower = queryInput.toLowerCase();
    const queryTerms = queryInput ? expandSearchTerms(queryInput) : [];
    const branchLower = branchInput.toLowerCase();

    const scored = activeRows
      .map((row: any) => {
        const docName = String(row.doctor_name || '').toLowerCase();
        const docSpec = String(row.specialty || '').toLowerCase();
        const docBranch = String(row.hospital_branch || '').toLowerCase();
        const docId = String(row.doctor_id || '').toLowerCase();

        if (branchLower && !docBranch.includes(branchLower)) {
          return { row, score: -1 };
        }

        let score = 0;

        if (specialtyInput) {
          const specLower = specialtyInput.toLowerCase();
          if (docSpec === specLower) {
            score += 100;
          } else if (docSpec.includes(specLower) || specLower.includes(docSpec)) {
            score += 75;
          } else if (specialtyTerms.some((t) => t.length >= 3 && docSpec.includes(t))) {
            score += 55;
          } else {
            return { row, score: -1 };
          }
        }

        if (queryInput) {
          if (docId === queryLower) {
            score += 120;
          } else if (docName.includes(queryLower)) {
            score += 90;
          } else if (docSpec.includes(queryLower)) {
            score += 60;
          } else if (queryTerms.some((t) => t.length >= 3 && (docSpec.includes(t) || docName.includes(t)))) {
            score += 40;
          } else if (!specialtyInput) {
            return { row, score: -1 };
          }
        }

        // Tie-break by rating and experience (real DB columns)
        const rating = Number(row.rating);
        const exp = Number(row.experience_years);
        if (Number.isFinite(rating)) score += Math.min(5, rating);
        if (Number.isFinite(exp)) score += Math.min(3, exp / 10);

        return { row, score };
      })
      .filter((entry) => entry.score >= 0)
      .sort((a, b) => b.score - a.score);

    const matchedDoctors = scored.slice(0, limit).map((e) => mapDoctorRow(e.row));

    const availableSpecialties = Array.from(
      new Set(activeRows.map((r: any) => String(r.specialty).trim()))
    )
      .sort()
      .slice(0, 45);

    return {
      ok: true,
      statusCode: 200,
      tool: 'search_doctors',
      data: {
        search_specialty: specialtyInput || null,
        search_query: queryInput || null,
        search_branch: branchInput || null,
        total_matches: scored.length,
        returned_count: matchedDoctors.length,
        doctors: matchedDoctors,
        ...(matchedDoctors.length === 0 ? { available_specialties: availableSpecialties } : {}),
      },
    };
  } catch (err) {
    console.error('[MediAI][AppointmentAgentTools] searchDoctors exception:', err);
    return {
      ok: false,
      statusCode: 500,
      tool: 'search_doctors',
      error: `Error searching doctors: ${redactSensitiveText(err)}`,
    };
  }
}

export interface AppointmentToolRuntimeOptions {
  /** Optional clock override for deterministic automated testing. */
  referenceDate?: Date;
  /** Optional Supabase admin client override for isolated automated testing. */
  adminClient?: any;
}

export async function checkAvailability(
  args: {
    doctor_id?: string;
    appointment_date?: string;
    preferred_time?: string;
  },
  options?: AppointmentToolRuntimeOptions
): Promise<ToolExecutionResult> {
  const doctorId = typeof args.doctor_id === 'string' ? args.doctor_id.trim() : '';
  const dateStr = typeof args.appointment_date === 'string' ? args.appointment_date.trim() : '';
  const rawPreferredTime =
    typeof args.preferred_time === 'string' ? args.preferred_time.trim() : '';

  if (!doctorId || !dateStr) {
    return {
      ok: false,
      statusCode: 400,
      tool: 'check_availability',
      error: 'Both doctor_id and appointment_date (YYYY-MM-DD) are required to check availability.',
    };
  }

  let tz: string;
  let hospitalNow: { dateStr: string; timeStr: string };
  try {
    tz = getHospitalTimezone();
    hospitalNow = getHospitalLocalDateTime(tz, options?.referenceDate);
  } catch (err) {
    return {
      ok: false,
      statusCode: 500,
      tool: 'check_availability',
      error: `Hospital timezone configuration error: ${redactSensitiveText(err)}`,
    };
  }

  const dateValidation = validateAppointmentDate(dateStr, tz, options?.referenceDate);
  if (!dateValidation.valid) {
    return {
      ok: false,
      statusCode: 400,
      tool: 'check_availability',
      error: dateValidation.message || 'Invalid appointment date.',
    };
  }

  const admin = options?.adminClient ?? getSupabaseAdmin();
  if (!admin) {
    return {
      ok: false,
      statusCode: 503,
      tool: 'check_availability',
      error: 'Database unavailable: Supabase service role is not configured on the server.',
    };
  }

  try {
    const { data: doctor, error: docErr } = await admin
      .from('silver_doctors')
      .select(
        'doctor_id, doctor_name, specialty, hospital_branch, consultation_fee, availability_schedule, is_active'
      )
      .eq('doctor_id', doctorId)
      .maybeSingle();

    if (docErr) {
      return {
        ok: false,
        statusCode: 500,
        tool: 'check_availability',
        error: `Unable to verify doctor: ${redactSensitiveText(docErr.message)}`,
      };
    }

    if (!doctor) {
      return {
        ok: false,
        statusCode: 404,
        tool: 'check_availability',
        error: `Doctor with ID "${doctorId}" was not found in the hospital database.`,
      };
    }

    if (!doctor.is_active) {
      return {
        ok: false,
        statusCode: 400,
        tool: 'check_availability',
        error: `${doctor.doctor_name || doctorId} is currently not accepting appointments.`,
      };
    }

    const { data: existingRows, error: aptErr } = await admin
      .from('silver_appointments')
      .select('appointment_time, status')
      .eq('doctor_id', doctorId)
      .eq('appointment_date', dateStr)
      .in('status', ACTIVE_APPOINTMENT_STATUSES);

    if (aptErr) {
      console.error('[MediAI][AppointmentAgentTools] checkAvailability DB error:', aptErr);
      return {
        ok: false,
        statusCode: 500,
        tool: 'check_availability',
        error: `Unable to read existing appointments: ${redactSensitiveText(aptErr.message)}`,
      };
    }

    const bookedSet = new Set(
      (existingRows || [])
        .map((row: any) => String(row.appointment_time || '').slice(0, 5))
        .filter(Boolean)
    );

    const [nowH, nowM] = hospitalNow.timeStr.split(':').map(Number);
    const availableSlots: string[] = [];
    const unavailableSlots: Array<{ time: string; reason: string }> = [];

    for (const slot of STANDARD_CLINIC_SLOTS) {
      if (bookedSet.has(slot)) {
        unavailableSlots.push({ time: slot, reason: 'already_booked' });
        continue;
      }
      if (dateStr === hospitalNow.dateStr) {
        const [slotH, slotM] = slot.split(':').map(Number);
        if (slotH * 60 + slotM <= nowH * 60 + nowM) {
          unavailableSlots.push({ time: slot, reason: 'past_time_today' });
          continue;
        }
      }
      const hoursCheck = validateDoctorWorkingHours(doctor.availability_schedule, dateStr, slot);
      if (!hoursCheck.valid) {
        unavailableSlots.push({ time: slot, reason: 'outside_doctor_hours' });
        continue;
      }
      availableSlots.push(slot);
    }

    let preferredSlotCheck: Record<string, unknown> | undefined;
    if (rawPreferredTime) {
      const normalized = normalizeTimeTo24Hour(rawPreferredTime);
      if (!normalized) {
        preferredSlotCheck = {
          requested: rawPreferredTime,
          available: false,
          reason: `Could not parse "${rawPreferredTime}" as a valid time. Please use HH:MM (24-hour) or e.g. 10:00 AM / 2:30 PM.`,
        };
      } else {
        const slotValidation = validateAppointmentTimeSlot(
          normalized,
          dateStr,
          tz,
          options?.referenceDate
        );
        const hoursCheck = slotValidation.valid
          ? validateDoctorWorkingHours(doctor.availability_schedule, dateStr, normalized)
          : { valid: true };
        if (!slotValidation.valid) {
          preferredSlotCheck = {
            requested: rawPreferredTime,
            normalized_time: normalized,
            available: false,
            is_past: Boolean(slotValidation.isPast),
            reason: slotValidation.message,
          };
        } else if (!hoursCheck.valid) {
          preferredSlotCheck = {
            requested: rawPreferredTime,
            normalized_time: normalized,
            available: false,
            reason: hoursCheck.message,
          };
        } else if (bookedSet.has(normalized)) {
          preferredSlotCheck = {
            requested: rawPreferredTime,
            normalized_time: normalized,
            available: false,
            reason: `${normalized} is already booked for ${doctor.doctor_name}.`,
          };
        } else {
          preferredSlotCheck = {
            requested: rawPreferredTime,
            normalized_time: normalized,
            available: true,
          };
        }
      }
    }

    return {
      ok: true,
      statusCode: 200,
      tool: 'check_availability',
      data: {
        doctor_id: doctor.doctor_id,
        doctor_name: doctor.doctor_name,
        specialty: doctor.specialty,
        hospital_branch: doctor.hospital_branch,
        consultation_fee: doctor.consultation_fee,
        availability_schedule: doctor.availability_schedule,
        appointment_date: dateStr,
        timezone: tz,
        clinic_slots: STANDARD_CLINIC_SLOTS,
        available_slots: availableSlots,
        booked_slots: Array.from(bookedSet).sort(),
        unavailable_slots: unavailableSlots,
        ...(preferredSlotCheck ? { preferred_time_check: preferredSlotCheck } : {}),
      },
    };
  } catch (err) {
    console.error('[MediAI][AppointmentAgentTools] checkAvailability exception:', err);
    return {
      ok: false,
      statusCode: 500,
      tool: 'check_availability',
      error: `Error checking availability: ${redactSensitiveText(err)}`,
    };
  }
}

export async function bookAppointment(
  auth: VerifiedAppointmentAuth,
  args: {
    doctor_id?: string;
    appointment_date?: string;
    appointment_time?: string;
    reason?: string;
    symptoms?: string;
    consultation_type?: string;
    notes?: string;
    contact_number?: string;
    patient_name?: string;
  },
  options?: AppointmentToolRuntimeOptions
): Promise<ToolExecutionResult> {
  if (!auth.valid || !auth.userId) {
    return {
      ok: false,
      statusCode: 401,
      tool: 'book_appointment',
      error: 'Authentication is required to book an appointment. Please sign in again.',
    };
  }

  if (!auth.patientId) {
    return {
      ok: false,
      statusCode: 403,
      tool: 'book_appointment',
      error:
        'No verified patient record is linked to your account yet. Please complete your patient profile before booking.',
    };
  }

  const doctorId = typeof args.doctor_id === 'string' ? args.doctor_id.trim() : '';
  const dateStr = typeof args.appointment_date === 'string' ? args.appointment_date.trim() : '';
  const rawTime = typeof args.appointment_time === 'string' ? args.appointment_time.trim() : '';
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  const symptoms = typeof args.symptoms === 'string' ? args.symptoms.trim() : '';
  const notes = typeof args.notes === 'string' ? args.notes.trim() : '';
  const contactNumber = typeof args.contact_number === 'string' ? args.contact_number.trim() : '';
  const consultationType =
    typeof args.consultation_type === 'string' && args.consultation_type.trim()
      ? args.consultation_type.trim()
      : 'In-Person';

  if (!doctorId || !dateStr || !rawTime) {
    return {
      ok: false,
      statusCode: 400,
      tool: 'book_appointment',
      error: 'doctor_id, appointment_date (YYYY-MM-DD), and appointment_time are all required.',
    };
  }

  if (!reason && !symptoms) {
    return {
      ok: false,
      statusCode: 400,
      tool: 'book_appointment',
      error: 'Please provide the consultation reason or symptoms before confirming the booking.',
    };
  }

  if (!ALLOWED_CONSULTATION_TYPES.includes(consultationType)) {
    return {
      ok: false,
      statusCode: 400,
      tool: 'book_appointment',
      error: `Invalid consultation type "${consultationType}". Allowed values: ${ALLOWED_CONSULTATION_TYPES.join(', ')}.`,
    };
  }

  let tz: string;
  try {
    tz = getHospitalTimezone();
  } catch (err) {
    return {
      ok: false,
      statusCode: 500,
      tool: 'book_appointment',
      error: `Hospital timezone configuration error: ${redactSensitiveText(err)}`,
    };
  }

  const dateValidation = validateAppointmentDate(dateStr, tz, options?.referenceDate);
  if (!dateValidation.valid) {
    return {
      ok: false,
      statusCode: 400,
      tool: 'book_appointment',
      error: dateValidation.message || 'Invalid appointment date.',
    };
  }

  const normalizedTime = normalizeTimeTo24Hour(rawTime);
  if (!normalizedTime) {
    return {
      ok: false,
      statusCode: 400,
      tool: 'book_appointment',
      error: `Could not understand time "${rawTime}". Valid clinic slots: ${STANDARD_CLINIC_SLOTS.join(', ')}.`,
    };
  }

  // Server-side timezone-aware past/current datetime check runs BEFORE any DB query or insert.
  const slotValidation = validateAppointmentTimeSlot(
    normalizedTime,
    dateStr,
    tz,
    options?.referenceDate
  );
  if (!slotValidation.valid) {
    return {
      ok: false,
      statusCode: 400,
      tool: 'book_appointment',
      error: slotValidation.message || 'Invalid appointment time slot.',
    };
  }

  const admin = options?.adminClient ?? getSupabaseAdmin();
  if (!admin) {
    return {
      ok: false,
      statusCode: 503,
      tool: 'book_appointment',
      error: 'Database unavailable: Supabase service role is not configured on the server.',
    };
  }

  try {
    // 1. Verify doctor exists, is active, and works at the requested date/time in public.silver_doctors
    const { data: doctor, error: docErr } = await admin
      .from('silver_doctors')
      .select(
        'doctor_id, doctor_name, specialty, hospital_branch, consultation_fee, availability_schedule, is_active'
      )
      .eq('doctor_id', doctorId)
      .maybeSingle();

    if (docErr) {
      return {
        ok: false,
        statusCode: 500,
        tool: 'book_appointment',
        error: `Database error verifying doctor: ${redactSensitiveText(docErr.message)}`,
      };
    }
    if (!doctor) {
      return {
        ok: false,
        statusCode: 404,
        tool: 'book_appointment',
        error: `Doctor with ID "${doctorId}" was not found. Use search_doctors to get a valid doctor_id.`,
      };
    }
    if (!doctor.is_active) {
      return {
        ok: false,
        statusCode: 400,
        tool: 'book_appointment',
        error: `${doctor.doctor_name || doctorId} is currently not accepting appointments.`,
      };
    }

    const workingHoursCheck = validateDoctorWorkingHours(
      doctor.availability_schedule,
      dateStr,
      normalizedTime
    );
    if (!workingHoursCheck.valid) {
      return {
        ok: false,
        statusCode: 400,
        tool: 'book_appointment',
        error:
          workingHoursCheck.message ||
          `${doctor.doctor_name} is not available at ${normalizedTime} on ${dateStr}.`,
      };
    }

    // 2. Pre-insert doctor slot collision check (compare HH:MM prefix safely)
    const { data: doctorExisting, error: docCheckErr } = await admin
      .from('silver_appointments')
      .select('appointment_id, appointment_time')
      .eq('doctor_id', doctorId)
      .eq('appointment_date', dateStr)
      .in('status', ACTIVE_APPOINTMENT_STATUSES);

    if (docCheckErr) {
      return {
        ok: false,
        statusCode: 500,
        tool: 'book_appointment',
        error: `Unable to check doctor slot availability: ${redactSensitiveText(docCheckErr.message)}`,
      };
    }

    const doctorConflict = (doctorExisting || []).find(
      (row: any) => String(row.appointment_time || '').slice(0, 5) === normalizedTime
    );
    if (doctorConflict) {
      return {
        ok: false,
        statusCode: 409,
        tool: 'book_appointment',
        error: `${doctor.doctor_name} already has an active appointment at ${normalizedTime} on ${dateStr}. Please choose another available slot.`,
      };
    }

    // 3. Pre-insert patient duplicate check (same patient, date, time)
    const { data: patientExisting, error: patCheckErr } = await admin
      .from('silver_appointments')
      .select('appointment_id, doctor_id, appointment_time')
      .eq('patient_id', auth.patientId)
      .eq('appointment_date', dateStr)
      .in('status', ACTIVE_APPOINTMENT_STATUSES);

    if (patCheckErr) {
      return {
        ok: false,
        statusCode: 500,
        tool: 'book_appointment',
        error: `Unable to check existing patient appointments: ${redactSensitiveText(patCheckErr.message)}`,
      };
    }

    const patientConflict = (patientExisting || []).find(
      (row: any) => String(row.appointment_time || '').slice(0, 5) === normalizedTime
    );
    if (patientConflict) {
      return {
        ok: false,
        statusCode: 409,
        tool: 'book_appointment',
        error: `You already have an active appointment (${patientConflict.appointment_id}) at ${normalizedTime} on ${dateStr}. Please choose a different time.`,
      };
    }

    // 4. Insert canonical appointment using ONLY server-derived patient_id
    const compiledNotes = [
      notes || null,
      contactNumber ? `Patient contact confirmed via agent: ${contactNumber}` : null,
      'Booked via MediAI Appointment Agent',
    ]
      .filter(Boolean)
      .join(' | ');

    const insertPayload = {
      patient_id: auth.patientId,
      doctor_id: doctor.doctor_id,
      appointment_date: dateStr,
      appointment_time: normalizedTime,
      consultation_type: consultationType,
      reason: reason || symptoms,
      symptoms: symptoms || reason,
      notes: compiledNotes,
      status: 'Scheduled',
    };

    const { data: inserted, error: insertErr } = await admin
      .from('silver_appointments')
      .insert(insertPayload)
      .select('appointment_id, patient_id, doctor_id, appointment_date, appointment_time, consultation_type, status, reason, symptoms, created_at')
      .single();

    if (insertErr) {
      console.error('[MediAI][AppointmentAgentTools] bookAppointment insert error:', insertErr);
      const errMsg = String(insertErr.message || '');
      const lowerMsg = errMsg.toLowerCase();
      if (lowerMsg.includes('already passed') || lowerMsg.includes('past appointment')) {
        return {
          ok: false,
          statusCode: 400,
          tool: 'book_appointment',
          error: PAST_APPOINTMENT_ERROR_MESSAGE,
        };
      }
      if (
        insertErr.code === '23505' ||
        lowerMsg.includes('already has an active appointment') ||
        lowerMsg.includes('duplicate')
      ) {
        return {
          ok: false,
          statusCode: 409,
          tool: 'book_appointment',
          error: `Scheduling conflict: ${doctor.doctor_name} already has an active appointment at ${normalizedTime} on ${dateStr}. Please choose another slot.`,
        };
      }
      return {
        ok: false,
        statusCode: 400,
        tool: 'book_appointment',
        error: `Failed to save appointment in database: ${redactSensitiveText(errMsg)}`,
      };
    }

    if (!inserted?.appointment_id) {
      return {
        ok: false,
        statusCode: 500,
        tool: 'book_appointment',
        error: 'Database did not return a confirmed appointment_id after insert. Booking was NOT confirmed.',
      };
    }

    // 5. Read-back verification to guarantee persistence before claiming success
    const { data: verifiedRow, error: verifyErr } = await admin
      .from('silver_appointments')
      .select('appointment_id, patient_id, doctor_id, appointment_date, appointment_time, consultation_type, status')
      .eq('appointment_id', inserted.appointment_id)
      .single();

    if (verifyErr || !verifiedRow?.appointment_id) {
      console.error('[MediAI][AppointmentAgentTools] bookAppointment verification read failed:', verifyErr);
      return {
        ok: false,
        statusCode: 500,
        tool: 'book_appointment',
        error: 'Appointment insert could not be verified in the database. Please check My Appointments before retrying.',
      };
    }

    const confirmation = {
      appointment_id: verifiedRow.appointment_id,
      patient_id: verifiedRow.patient_id,
      doctor_id: doctor.doctor_id,
      doctor_name: doctor.doctor_name,
      specialty: doctor.specialty,
      hospital_branch: doctor.hospital_branch || 'MediAI Medical Center — Main Campus',
      appointment_date: verifiedRow.appointment_date,
      appointment_time: String(verifiedRow.appointment_time || normalizedTime).slice(0, 5),
      consultation_type: verifiedRow.consultation_type || consultationType,
      consultation_fee:
        doctor.consultation_fee !== null && doctor.consultation_fee !== undefined
          ? Number(doctor.consultation_fee)
          : null,
      status: verifiedRow.status,
      reason: reason || symptoms,
    };

    // Persist deduplicated confirmation notification ONLY after database read-back confirms the row
    await upsertAppointmentNotification(admin, {
      patientId: verifiedRow.patient_id,
      appointmentId: verifiedRow.appointment_id,
      doctorName: doctor.doctor_name,
      specialty: doctor.specialty,
      appointmentDate: verifiedRow.appointment_date,
      appointmentTime: confirmation.appointment_time,
      status: verifiedRow.status,
      eventKind:
        String(verifiedRow.status || '').toLowerCase() === 'confirmed' ? 'confirmed' : 'booked',
    });

    return {
      ok: true,
      statusCode: 201,
      tool: 'book_appointment',
      data: {
        booked: true,
        verified_in_database: true,
        ...confirmation,
      },
      bookedAppointment: confirmation,
    };
  } catch (err) {
    console.error('[MediAI][AppointmentAgentTools] bookAppointment exception:', err);
    return {
      ok: false,
      statusCode: 500,
      tool: 'book_appointment',
      error: `Unexpected error booking appointment: ${redactSensitiveText(err)}`,
    };
  }
}

function normalizeDoctorNameQuery(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^(dr\.?|doctor)\s+/i, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function doctorNameMatches(candidateName: string, requestedName: string): boolean {
  const reqNorm = normalizeDoctorNameQuery(requestedName);
  if (!reqNorm) return true;
  const candNorm = normalizeDoctorNameQuery(candidateName);
  if (!candNorm) return false;
  if (candNorm === reqNorm || candNorm.includes(reqNorm) || reqNorm.includes(candNorm)) {
    return true;
  }
  const reqTokens = reqNorm.split(' ').filter((t) => t.length >= 2);
  if (reqTokens.length === 0) return false;
  return reqTokens.every((tok) => candNorm.includes(tok));
}

export async function listPatientAppointments(
  auth: VerifiedAppointmentAuth,
  options?: AppointmentToolRuntimeOptions
): Promise<ToolExecutionResult> {
  if (!auth.valid || !auth.patientId) {
    return {
      ok: false,
      statusCode: 401,
      tool: 'list_my_appointments',
      error: 'A verified patient account is required to view appointments.',
    };
  }

  const admin = options?.adminClient ?? getSupabaseAdmin();
  if (!admin) {
    return {
      ok: false,
      statusCode: 503,
      tool: 'list_my_appointments',
      error: 'Database unavailable: Supabase service role is not configured on the server.',
    };
  }

  try {
    const { data: rows, error } = await admin
      .from('silver_appointments')
      .select(
        'appointment_id, doctor_id, appointment_date, appointment_time, consultation_type, status, reason, symptoms, notes'
      )
      .eq('patient_id', auth.patientId)
      .order('appointment_date', { ascending: false })
      .order('appointment_time', { ascending: false })
      .limit(25);

    if (error) {
      return {
        ok: false,
        statusCode: 500,
        tool: 'list_my_appointments',
        error: `Unable to load your appointments: ${redactSensitiveText(error.message)}`,
      };
    }

    const appointments = rows || [];
    const doctorIds = Array.from(new Set(appointments.map((a: any) => a.doctor_id).filter(Boolean)));
    const doctorMap = new Map<string, { doctor_name: string; specialty: string; hospital_branch: string }>();

    if (doctorIds.length > 0) {
      const { data: doctors } = await admin
        .from('silver_doctors')
        .select('doctor_id, doctor_name, specialty, hospital_branch')
        .in('doctor_id', doctorIds);
      for (const d of doctors || []) {
        doctorMap.set(d.doctor_id, {
          doctor_name: d.doctor_name,
          specialty: d.specialty,
          hospital_branch: d.hospital_branch,
        });
      }
    }

    const formatted = appointments.map((a: any) => {
      const doc = doctorMap.get(a.doctor_id);
      const statusStr = String(a.status || '');
      const isCancellable = ['scheduled', 'confirmed'].includes(statusStr.trim().toLowerCase());
      return {
        appointment_id: a.appointment_id,
        doctor_id: a.doctor_id,
        doctor_name: doc?.doctor_name || a.doctor_id,
        specialty: doc?.specialty || null,
        hospital_branch: doc?.hospital_branch || null,
        appointment_date: a.appointment_date,
        appointment_time: String(a.appointment_time || '').slice(0, 5),
        consultation_type: a.consultation_type,
        status: statusStr,
        cancellable: isCancellable,
        reason: a.reason || a.symptoms || null,
      };
    });

    return {
      ok: true,
      statusCode: 200,
      tool: 'list_my_appointments',
      data: {
        count: formatted.length,
        appointments: formatted,
      },
    };
  } catch (err) {
    console.error('[MediAI][AppointmentAgentTools] listPatientAppointments exception:', err);
    return {
      ok: false,
      statusCode: 500,
      tool: 'list_my_appointments',
      error: `Error fetching appointments: ${redactSensitiveText(err)}`,
    };
  }
}

export async function cancelAppointment(
  auth: VerifiedAppointmentAuth,
  args: {
    appointment_id?: string;
    doctor_name?: string;
    appointment_date?: string;
    appointment_time?: string;
    reason?: string;
    confirmed?: boolean;
  },
  options?: AppointmentToolRuntimeOptions
): Promise<ToolExecutionResult> {
  if (!auth.valid || !auth.userId) {
    return {
      ok: false,
      statusCode: 401,
      tool: 'cancel_appointment',
      error: 'Authentication is required to cancel an appointment. Please sign in again.',
    };
  }

  if (!auth.patientId) {
    return {
      ok: false,
      statusCode: 403,
      tool: 'cancel_appointment',
      error:
        'No verified patient record is linked to your account. Unable to look up or cancel appointments.',
    };
  }

  const appointmentIdInput =
    typeof args.appointment_id === 'string' ? args.appointment_id.trim() : '';
  const doctorNameInput = typeof args.doctor_name === 'string' ? args.doctor_name.trim() : '';
  const dateInput = typeof args.appointment_date === 'string' ? args.appointment_date.trim() : '';
  const rawTimeInput =
    typeof args.appointment_time === 'string' ? args.appointment_time.trim() : '';
  const confirmed = args.confirmed === true;

  let normalizedTimeFilter: string | null = null;
  if (rawTimeInput) {
    normalizedTimeFilter = normalizeTimeTo24Hour(rawTimeInput);
    if (!normalizedTimeFilter) {
      return {
        ok: false,
        statusCode: 400,
        tool: 'cancel_appointment',
        error: `Could not understand the appointment time "${rawTimeInput}". Please specify a valid time such as 10:00 AM or 14:30.`,
      };
    }
  }

  if (dateInput && !/^\d{4}-\d{2}-\d{2}$/.test(dateInput)) {
    return {
      ok: false,
      statusCode: 400,
      tool: 'cancel_appointment',
      error: 'Appointment date must be in YYYY-MM-DD format.',
    };
  }

  const admin = options?.adminClient ?? getSupabaseAdmin();
  if (!admin) {
    return {
      ok: false,
      statusCode: 503,
      tool: 'cancel_appointment',
      error: 'Database unavailable: Supabase service role is not configured on the server.',
    };
  }

  try {
    // 1. If an explicit appointment_id is supplied, verify ownership strictly WITHOUT leaking other patients' data
    if (appointmentIdInput) {
      const { data: existing, error: fetchErr } = await admin
        .from('silver_appointments')
        .select(
          'appointment_id, patient_id, doctor_id, appointment_date, appointment_time, consultation_type, status, reason, symptoms'
        )
        .eq('appointment_id', appointmentIdInput)
        .maybeSingle();

      if (fetchErr) {
        return {
          ok: false,
          statusCode: 500,
          tool: 'cancel_appointment',
          error: `Unable to verify appointment: ${redactSensitiveText(fetchErr.message)}`,
        };
      }

      if (!existing || existing.patient_id !== auth.patientId) {
        return {
          ok: false,
          statusCode: existing ? 403 : 404,
          tool: 'cancel_appointment',
          error: existing
            ? 'You do not have permission to cancel this appointment. Patients can only cancel their own appointments.'
            : `Appointment "${appointmentIdInput}" was not found for your account.`,
        };
      }

      const currentStatusNorm = String(existing.status || '').trim().toLowerCase();
      if (currentStatusNorm === 'cancelled') {
        return {
          ok: false,
          statusCode: 409,
          tool: 'cancel_appointment',
          error: `Appointment ${existing.appointment_id} is already cancelled.`,
        };
      }
      if (!['scheduled', 'confirmed'].includes(currentStatusNorm)) {
        return {
          ok: false,
          statusCode: 400,
          tool: 'cancel_appointment',
          error: `Appointment ${existing.appointment_id} has status "${existing.status}" and cannot be cancelled.`,
        };
      }

      const { data: doctor } = await admin
        .from('silver_doctors')
        .select('doctor_id, doctor_name, specialty, hospital_branch')
        .eq('doctor_id', existing.doctor_id)
        .maybeSingle();

      const summary = {
        appointment_id: existing.appointment_id,
        patient_id: auth.patientId,
        doctor_id: existing.doctor_id,
        doctor_name: doctor?.doctor_name || existing.doctor_id,
        specialty: doctor?.specialty || null,
        hospital_branch: doctor?.hospital_branch || 'MediAI Medical Center — Main Campus',
        appointment_date: existing.appointment_date,
        appointment_time: String(existing.appointment_time || '').slice(0, 5),
        consultation_type: existing.consultation_type || 'In-Person',
        status: existing.status,
      };

      // Confirmation gate: never mutate the DB unless the caller explicitly confirmed
      if (!confirmed) {
        return {
          ok: true,
          statusCode: 200,
          tool: 'cancel_appointment',
          data: {
            cancelled: false,
            needs_confirmation: true,
            appointment: summary,
            confirmation_question: 'Are you sure you want to cancel this appointment?',
          },
        };
      }

      return await performVerifiedCancellation(admin, auth.patientId, summary);
    }

    // 2. Otherwise resolve strictly within the authenticated patient's OWN appointments
    const { data: rows, error: listErr } = await admin
      .from('silver_appointments')
      .select(
        'appointment_id, patient_id, doctor_id, appointment_date, appointment_time, consultation_type, status, reason, symptoms'
      )
      .eq('patient_id', auth.patientId)
      .order('appointment_date', { ascending: true })
      .order('appointment_time', { ascending: true });

    if (listErr) {
      return {
        ok: false,
        statusCode: 500,
        tool: 'cancel_appointment',
        error: `Unable to load your appointments: ${redactSensitiveText(listErr.message)}`,
      };
    }

    const ownAppointments = rows || [];
    if (ownAppointments.length === 0) {
      return {
        ok: false,
        statusCode: 404,
        tool: 'cancel_appointment',
        error: 'You do not have any appointments on file to cancel.',
      };
    }

    const doctorIds = Array.from(
      new Set(ownAppointments.map((a: any) => a.doctor_id).filter(Boolean))
    );
    const doctorMap = new Map<
      string,
      { doctor_name: string; specialty: string | null; hospital_branch: string | null }
    >();
    if (doctorIds.length > 0) {
      const { data: doctors } = await admin
        .from('silver_doctors')
        .select('doctor_id, doctor_name, specialty, hospital_branch')
        .in('doctor_id', doctorIds);
      for (const d of doctors || []) {
        doctorMap.set(d.doctor_id, {
          doctor_name: d.doctor_name,
          specialty: d.specialty || null,
          hospital_branch: d.hospital_branch || null,
        });
      }
    }

    type CancelCandidate = {
      appointment_id: string;
      patient_id: string;
      doctor_id: string;
      doctor_name: string;
      specialty: string | null;
      hospital_branch: string;
      appointment_date: string;
      appointment_time: string;
      consultation_type: string;
      status: string;
    };

    const enriched: CancelCandidate[] = ownAppointments.map((a: any) => {
      const doc = doctorMap.get(a.doctor_id);
      return {
        appointment_id: String(a.appointment_id),
        patient_id: auth.patientId as string,
        doctor_id: String(a.doctor_id),
        doctor_name: doc?.doctor_name || String(a.doctor_id),
        specialty: doc?.specialty || null,
        hospital_branch: doc?.hospital_branch || 'MediAI Medical Center — Main Campus',
        appointment_date: String(a.appointment_date || ''),
        appointment_time: String(a.appointment_time || '').slice(0, 5),
        consultation_type: String(a.consultation_type || 'In-Person'),
        status: String(a.status || ''),
      };
    });

    const matchesFilters = (apt: CancelCandidate): boolean => {
      if (doctorNameInput && !doctorNameMatches(apt.doctor_name, doctorNameInput)) {
        return false;
      }
      if (dateInput && apt.appointment_date !== dateInput) {
        return false;
      }
      if (normalizedTimeFilter && apt.appointment_time !== normalizedTimeFilter) {
        return false;
      }
      return true;
    };

    const allMatched = enriched.filter(matchesFilters);
    const cancellableMatches = allMatched.filter((apt: CancelCandidate) =>
      ['scheduled', 'confirmed'].includes(apt.status.trim().toLowerCase())
    );

    if (cancellableMatches.length === 0) {
      if (allMatched.length > 0) {
        const alreadyCancelled = allMatched.every(
          (a: CancelCandidate) => a.status.trim().toLowerCase() === 'cancelled'
        );
        return {
          ok: false,
          statusCode: alreadyCancelled ? 409 : 400,
          tool: 'cancel_appointment',
          error: alreadyCancelled
            ? `The matching appointment (${allMatched[0].appointment_id} with ${allMatched[0].doctor_name} on ${allMatched[0].appointment_date} at ${allMatched[0].appointment_time}) is already cancelled.`
            : `The matching appointment (${allMatched[0].appointment_id}) has status "${allMatched[0].status}" and cannot be cancelled.`,
        };
      }

      return {
        ok: false,
        statusCode: 404,
        tool: 'cancel_appointment',
        error:
          'No active appointment matching those details was found for your account. Please ask me to list your appointments so you can choose the right one.',
      };
    }

    if (cancellableMatches.length > 1) {
      return {
        ok: true,
        statusCode: 200,
        tool: 'cancel_appointment',
        data: {
          cancelled: false,
          needs_clarification: true,
          match_count: cancellableMatches.length,
          matches: cancellableMatches,
          message:
            'Multiple active appointments match your request. Ask the patient which specific appointment (by doctor, date, time, or appointment ID) they want to cancel. Do not guess.',
        },
      };
    }

    const target = cancellableMatches[0];
    if (!confirmed) {
      return {
        ok: true,
        statusCode: 200,
        tool: 'cancel_appointment',
        data: {
          cancelled: false,
          needs_confirmation: true,
          appointment: target,
          confirmation_question: 'Are you sure you want to cancel this appointment?',
        },
      };
    }

    return await performVerifiedCancellation(admin, auth.patientId, target);
  } catch (err) {
    console.error('[MediAI][AppointmentAgentTools] cancelAppointment exception:', err);
    return {
      ok: false,
      statusCode: 500,
      tool: 'cancel_appointment',
      error: `Unexpected error cancelling appointment: ${redactSensitiveText(err)}`,
    };
  }
}

async function performVerifiedCancellation(
  admin: any,
  patientId: string,
  target: {
    appointment_id: string;
    patient_id: string;
    doctor_id: string;
    doctor_name: string;
    specialty: string | null;
    hospital_branch: string;
    appointment_date: string;
    appointment_time: string;
    consultation_type: string;
    status: string;
  }
): Promise<ToolExecutionResult> {
  // Atomic guarded UPDATE (never DELETE). Protects ownership and prevents duplicate cancellations.
  const { data: updated, error: updateErr } = await admin
    .from('silver_appointments')
    .update({ status: 'Cancelled' })
    .eq('appointment_id', target.appointment_id)
    .eq('patient_id', patientId)
    .in('status', CANCELLABLE_APPOINTMENT_STATUSES)
    .select(
      'appointment_id, patient_id, doctor_id, appointment_date, appointment_time, consultation_type, status'
    )
    .maybeSingle();

  if (updateErr) {
    console.error('[MediAI][AppointmentAgentTools] cancelAppointment update error:', updateErr);
    return {
      ok: false,
      statusCode: 500,
      tool: 'cancel_appointment',
      error: `Failed to cancel appointment in database: ${redactSensitiveText(updateErr.message)}`,
    };
  }

  if (!updated?.appointment_id) {
    return {
      ok: false,
      statusCode: 409,
      tool: 'cancel_appointment',
      error: `Appointment ${target.appointment_id} could not be cancelled because it was already cancelled or is no longer active.`,
    };
  }

  // Read-back verification guarantees the DB status is persisted as 'Cancelled' before claiming success.
  const { data: verifiedRow, error: verifyErr } = await admin
    .from('silver_appointments')
    .select(
      'appointment_id, patient_id, doctor_id, appointment_date, appointment_time, consultation_type, status'
    )
    .eq('appointment_id', updated.appointment_id)
    .eq('patient_id', patientId)
    .maybeSingle();

  if (
    verifyErr ||
    !verifiedRow?.appointment_id ||
    String(verifiedRow.status || '').trim().toLowerCase() !== 'cancelled'
  ) {
    console.error(
      '[MediAI][AppointmentAgentTools] cancelAppointment verification read failed:',
      verifyErr
    );
    return {
      ok: false,
      statusCode: 500,
      tool: 'cancel_appointment',
      error:
        'Cancellation could not be verified in the database. Please check My Appointments before retrying.',
    };
  }

  const cancellation = {
    appointment_id: verifiedRow.appointment_id,
    patient_id: verifiedRow.patient_id,
    doctor_id: target.doctor_id,
    doctor_name: target.doctor_name,
    specialty: target.specialty,
    hospital_branch: target.hospital_branch,
    appointment_date: verifiedRow.appointment_date,
    appointment_time: String(verifiedRow.appointment_time || target.appointment_time).slice(0, 5),
    consultation_type: verifiedRow.consultation_type || target.consultation_type,
    status: verifiedRow.status,
  };

  await upsertAppointmentNotification(admin, {
    patientId: verifiedRow.patient_id,
    appointmentId: verifiedRow.appointment_id,
    doctorName: target.doctor_name,
    specialty: target.specialty,
    appointmentDate: verifiedRow.appointment_date,
    appointmentTime: cancellation.appointment_time,
    status: verifiedRow.status,
    eventKind: 'cancelled',
  });

  return {
    ok: true,
    statusCode: 200,
    tool: 'cancel_appointment',
    data: {
      cancelled: true,
      verified_in_database: true,
      ...cancellation,
    },
    cancelledAppointment: cancellation,
  };
}

export async function executeAppointmentTool(
  toolName: string,
  rawArgs: Record<string, unknown> | undefined,
  auth: VerifiedAppointmentAuth,
  options?: AppointmentToolRuntimeOptions
): Promise<ToolExecutionResult> {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  switch (toolName) {
    case 'search_doctors':
      return searchDoctors({
        specialty: typeof args.specialty === 'string' ? args.specialty : undefined,
        query: typeof args.query === 'string' ? args.query : undefined,
        branch: typeof args.branch === 'string' ? args.branch : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
      });
    case 'check_availability':
      return checkAvailability(
        {
          doctor_id: typeof args.doctor_id === 'string' ? args.doctor_id : undefined,
          appointment_date:
            typeof args.appointment_date === 'string' ? args.appointment_date : undefined,
          preferred_time: typeof args.preferred_time === 'string' ? args.preferred_time : undefined,
        },
        options
      );
    case 'book_appointment':
      return bookAppointment(
        auth,
        {
          doctor_id: typeof args.doctor_id === 'string' ? args.doctor_id : undefined,
          appointment_date:
            typeof args.appointment_date === 'string' ? args.appointment_date : undefined,
          appointment_time:
            typeof args.appointment_time === 'string' ? args.appointment_time : undefined,
          reason: typeof args.reason === 'string' ? args.reason : undefined,
          symptoms: typeof args.symptoms === 'string' ? args.symptoms : undefined,
          consultation_type:
            typeof args.consultation_type === 'string' ? args.consultation_type : undefined,
          notes: typeof args.notes === 'string' ? args.notes : undefined,
          contact_number: typeof args.contact_number === 'string' ? args.contact_number : undefined,
          patient_name: typeof args.patient_name === 'string' ? args.patient_name : undefined,
        },
        options
      );
    case 'list_my_appointments':
      return listPatientAppointments(auth, options);
    case 'cancel_appointment':
      return cancelAppointment(
        auth,
        {
          appointment_id:
            typeof args.appointment_id === 'string' ? args.appointment_id : undefined,
          doctor_name: typeof args.doctor_name === 'string' ? args.doctor_name : undefined,
          appointment_date:
            typeof args.appointment_date === 'string' ? args.appointment_date : undefined,
          appointment_time:
            typeof args.appointment_time === 'string' ? args.appointment_time : undefined,
          reason: typeof args.reason === 'string' ? args.reason : undefined,
          confirmed: args.confirmed === true,
        },
        options
      );
    default:
      return {
        ok: false,
        statusCode: 400,
        tool: toolName,
        error: `Unknown tool: ${toolName}`,
      };
  }
}

export const APPOINTMENT_AGENT_INTERACTIONS_TOOLS = [
  {
    type: 'function' as const,
    name: 'search_doctors',
    description:
      'Search real, active doctors in the MediAI hospital Supabase database (silver_doctors) by medical specialty, doctor name/ID, or hospital branch. Always call this before naming any doctor or specialty availability.',
    parameters: {
      type: 'object',
      properties: {
        specialty: {
          type: 'string',
          description:
            'Medical specialty or clinical area (e.g., Cardiology, Dermatology, Pediatrics, Neurology, General Medicine, Orthopedics, ENT, Eye, Kidney, Lung).',
        },
        query: {
          type: 'string',
          description: 'Optional doctor name, doctor ID (e.g., DOC100004), or symptom keyword.',
        },
        branch: {
          type: 'string',
          description: 'Optional hospital branch filter.',
        },
        limit: {
          type: 'number',
          description: 'Max number of doctors to return (1-12, default 8).',
        },
      },
    },
  },
  {
    type: 'function' as const,
    name: 'check_availability',
    description:
      'Check real open and booked clinic time slots in Supabase (silver_appointments) for a specific doctor_id on a YYYY-MM-DD date. Always call this before confirming a slot is open.',
    parameters: {
      type: 'object',
      properties: {
        doctor_id: {
          type: 'string',
          description: 'Exact doctor_id returned by search_doctors (e.g., DOC100004).',
        },
        appointment_date: {
          type: 'string',
          description: 'Appointment date in YYYY-MM-DD format.',
        },
        preferred_time: {
          type: 'string',
          description: 'Optional preferred time (e.g., 10:00, 14:30, or 2:30 PM).',
        },
      },
      required: ['doctor_id', 'appointment_date'],
    },
  },
  {
    type: 'function' as const,
    name: 'book_appointment',
    description:
      'Create and verify a real appointment record in Supabase (silver_appointments) for the authenticated patient. Only call after the patient explicitly confirms the doctor, date, time, and reason. Never claim a booking succeeded unless this tool returns ok=true with an appointment_id.',
    parameters: {
      type: 'object',
      properties: {
        doctor_id: {
          type: 'string',
          description: 'Exact verified doctor_id from search_doctors.',
        },
        appointment_date: {
          type: 'string',
          description: 'Confirmed date in YYYY-MM-DD format.',
        },
        appointment_time: {
          type: 'string',
          description: 'Confirmed clinic time slot (e.g., 09:00, 10:30, 14:00, 15:30).',
        },
        reason: {
          type: 'string',
          description: 'Consultation reason or chief complaint.',
        },
        symptoms: {
          type: 'string',
          description: 'Optional symptoms description.',
        },
        consultation_type: {
          type: 'string',
          description: 'In-Person, Online, Video, or Telehealth (defaults to In-Person).',
        },
        contact_number: {
          type: 'string',
          description: 'Patient contact phone number confirmed during the conversation.',
        },
        patient_name: {
          type: 'string',
          description: 'Patient full name confirmed during the conversation.',
        },
      },
      required: ['doctor_id', 'appointment_date', 'appointment_time', 'reason'],
    },
  },
  {
    type: 'function' as const,
    name: 'list_my_appointments',
    description:
      'Fetch the authenticated patient’s real appointments from Supabase (silver_appointments).',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    type: 'function' as const,
    name: 'cancel_appointment',
    description:
      'Cancel one of the authenticated patient’s real Scheduled/Confirmed appointments in Supabase (updates status to Cancelled, never deletes). First call with confirmed=false to resolve and verify the exact appointment; ONLY call with confirmed=true after the patient explicitly confirms cancelling that specific appointment.',
    parameters: {
      type: 'object',
      properties: {
        appointment_id: {
          type: 'string',
          description: 'Exact appointment_id of the appointment to cancel (when known).',
        },
        doctor_name: {
          type: 'string',
          description: 'Doctor name mentioned by the patient (e.g., "Dr. Ramesh").',
        },
        appointment_date: {
          type: 'string',
          description: 'Appointment date in YYYY-MM-DD format.',
        },
        appointment_time: {
          type: 'string',
          description: 'Appointment time (e.g., "10:00", "10:00 AM", "14:30").',
        },
        reason: {
          type: 'string',
          description: 'Optional cancellation reason stated by the patient.',
        },
        confirmed: {
          type: 'boolean',
          description:
            'MUST be false when looking up/previewing an appointment for confirmation. Set to true ONLY after the patient explicitly confirms they want to cancel that specific appointment.',
        },
      },
    },
  },
];

export const APPOINTMENT_AGENT_LIVE_TOOLS: FunctionDeclaration[] = [
  {
    name: 'search_doctors',
    description:
      'Search real, active doctors in the MediAI hospital Supabase database (silver_doctors) by medical specialty, doctor name/ID, or hospital branch. Always call this before naming any doctor.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        specialty: {
          type: Type.STRING,
          description:
            'Medical specialty (e.g., Cardiology, Dermatology, Pediatrics, Neurology, General Medicine, Orthopedics).',
        },
        query: {
          type: Type.STRING,
          description: 'Optional doctor name, doctor ID (e.g., DOC100004), or keyword.',
        },
        branch: {
          type: Type.STRING,
          description: 'Optional hospital branch filter.',
        },
        limit: {
          type: Type.NUMBER,
          description: 'Max number of doctors to return (1-12, default 8).',
        },
      },
    },
  },
  {
    name: 'check_availability',
    description:
      'Check real open and booked clinic time slots in Supabase (silver_appointments) for a specific doctor_id on a YYYY-MM-DD date.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        doctor_id: {
          type: Type.STRING,
          description: 'Exact doctor_id returned by search_doctors.',
        },
        appointment_date: {
          type: Type.STRING,
          description: 'Date in YYYY-MM-DD format.',
        },
        preferred_time: {
          type: Type.STRING,
          description: 'Optional preferred time (e.g., 10:00, 14:30, or 2:30 PM).',
        },
      },
      required: ['doctor_id', 'appointment_date'],
    },
  },
  {
    name: 'book_appointment',
    description:
      'Insert and verify a real appointment in Supabase (silver_appointments) for the authenticated patient. Only call after the patient confirms doctor, date, time, and reason.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        doctor_id: {
          type: Type.STRING,
          description: 'Exact verified doctor_id from search_doctors.',
        },
        appointment_date: {
          type: Type.STRING,
          description: 'Confirmed date in YYYY-MM-DD format.',
        },
        appointment_time: {
          type: Type.STRING,
          description: 'Confirmed clinic time slot (e.g., 09:00, 10:30, 14:00, 15:30).',
        },
        reason: {
          type: Type.STRING,
          description: 'Consultation reason or chief complaint.',
        },
        symptoms: {
          type: Type.STRING,
          description: 'Optional symptoms description.',
        },
        consultation_type: {
          type: Type.STRING,
          description: 'In-Person, Online, Video, or Telehealth (defaults to In-Person).',
        },
        contact_number: {
          type: Type.STRING,
          description: 'Confirmed patient contact phone number.',
        },
        patient_name: {
          type: Type.STRING,
          description: 'Confirmed patient name.',
        },
      },
      required: ['doctor_id', 'appointment_date', 'appointment_time', 'reason'],
    },
  },
  {
    name: 'list_my_appointments',
    description:
      'Retrieve the authenticated patient’s real appointments from Supabase (silver_appointments).',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'cancel_appointment',
    description:
      'Cancel one of the authenticated patient’s real Scheduled/Confirmed appointments in Supabase (updates status to Cancelled, never deletes). First call with confirmed=false to match the exact appointment; ONLY call with confirmed=true after the patient explicitly confirms.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        appointment_id: {
          type: Type.STRING,
          description: 'Exact appointment_id to cancel (when known).',
        },
        doctor_name: {
          type: Type.STRING,
          description: 'Doctor name mentioned by the patient (e.g., "Dr. Ramesh").',
        },
        appointment_date: {
          type: Type.STRING,
          description: 'Appointment date in YYYY-MM-DD format.',
        },
        appointment_time: {
          type: Type.STRING,
          description: 'Appointment time (e.g., "10:00", "10:00 AM", "14:30").',
        },
        reason: {
          type: Type.STRING,
          description: 'Optional cancellation reason.',
        },
        confirmed: {
          type: Type.BOOLEAN,
          description:
            'MUST be false for initial lookup/preview. Set to true ONLY after the patient explicitly confirms cancelling that specific appointment.',
        },
      },
    },
  },
];

export function buildAppointmentAgentSystemInstruction(options: {
  mode: 'voice' | 'text';
  languageLabel?: string;
  auth: VerifiedAppointmentAuth;
}): string {
  let tz = DEFAULT_HOSPITAL_TIMEZONE;
  let todayDate = '';
  let currentTime = '';
  try {
    tz = getHospitalTimezone();
    const local = getHospitalLocalDateTime(tz);
    todayDate = local.dateStr;
    currentTime = local.timeStr;
  } catch {
    const local = getHospitalLocalDateTime(DEFAULT_HOSPITAL_TIMEZONE);
    todayDate = local.dateStr;
    currentTime = local.timeStr;
  }

  const modeLines =
    options.mode === 'voice'
      ? [
          `You are MediAI, a warm, calm, concise real-time voice appointment assistant for MediAI Hospital.`,
          `Speak naturally in ${options.languageLabel || 'English (United States)'}, using short, clear conversational sentences suited for voice.`,
          `Keep greetings brief and welcoming. Let the patient interrupt you naturally at any time.`,
        ]
      : [
          `You are MediAI, a helpful, calm, concise Appointment Agent for MediAI Hospital.`,
          `Write clear, structured, friendly text responses that make doctor options, available slots, and booking confirmations easy to read.`,
        ];

  const patientContext = [
    `CURRENT HOSPITAL DATE/TIME: ${todayDate} ${currentTime} (${tz}).`,
    options.auth.fullName ? `AUTHENTICATED PATIENT NAME ON FILE: ${options.auth.fullName}` : '',
    options.auth.phone ? `PATIENT PHONE ON FILE: ${options.auth.phone}` : '',
    options.auth.patientId
      ? `PATIENT RECORD: Verified and linked (bookings will be saved automatically to the authenticated patient record).`
      : `PATIENT RECORD: Not yet linked to a silver_patients record (explain this clearly if the patient tries to book).`,
    `STANDARD CLINIC SLOTS: ${STANDARD_CLINIC_SLOTS.join(', ')}.`,
  ]
    .filter(Boolean)
    .join('\n');

  return [
    ...modeLines,
    ``,
    patientContext,
    ``,
    `EMERGENCY TRIAGE (HIGHEST PRIORITY):`,
    `If the patient mentions urgent or emergency symptoms (such as chest pain or pressure, difficulty breathing, stroke warning signs, severe uncontrolled bleeding, loss of consciousness, severe allergic reaction, overdose, or thoughts of self-harm), immediately advise them to call emergency services (e.g., 911 or their local emergency number) or go to the nearest emergency room right away. Do not delay emergency advice to collect booking fields.`,
    ``,
    `APPOINTMENT BOOKING WORKFLOW:`,
    `1. Collect the details naturally (ask only 1 or 2 missing details at a time):`,
    `   - Medical specialty or doctor`,
    `   - Consultation reason / symptoms`,
    `   - Preferred date (resolve relative dates like "tomorrow" using ${todayDate})`,
    `   - Preferred time (from clinic slots: ${STANDARD_CLINIC_SLOTS.join(', ')})`,
    `   - Confirm patient name and contact number if missing on file`,
    `2. ALWAYS call "search_doctors" to fetch real active doctors from the hospital database before mentioning any doctor names, fees, branches, or IDs.`,
    `3. ALWAYS call "check_availability" with the chosen doctor_id and YYYY-MM-DD date before saying a time slot is open or booked.`,
    `4. Before calling "book_appointment", summarize the exact doctor name, specialty, date, time, consultation type, and reason, and ask the patient to confirm if they haven't already explicitly confirmed.`,
    `5. Call "book_appointment" ONLY after explicit confirmation. Report the returned appointment_id, doctor name, date, time, hospital branch, and status.`,
    `6. Use "list_my_appointments" whenever the patient asks to check their existing or upcoming appointments.`,
    ``,
    `APPOINTMENT CANCELLATION WORKFLOW:`,
    `1. When the patient asks to cancel an appointment (e.g., "Cancel my appointment with Dr. Ramesh tomorrow" or "Cancel my appointment on December 26 at 10 AM"), resolve relative dates using ${todayDate} and call "cancel_appointment" with confirmed=false (passing doctor_name, appointment_date, appointment_time, and/or appointment_id).`,
    `2. If "cancel_appointment" returns needs_clarification=true because multiple appointments match, list each matching appointment (doctor, specialty, date, time, ID) and ask the patient which one they want to cancel. NEVER guess.`,
    `3. If "cancel_appointment" returns needs_confirmation=true for a single match, clearly summarize the appointment (doctor name, specialty, date, time, status, and appointment ID) and ask EXACTLY: "Are you sure you want to cancel this appointment?"`,
    `4. Call "cancel_appointment" with confirmed=true and the exact appointment_id ONLY after the patient explicitly confirms (e.g., saying "yes", "yes cancel it", or "confirm" in direct reply to the pending cancellation question).`,
    `5. If the patient says "no" or changes their mind, do NOT call cancel_appointment with confirmed=true; confirm their appointment remains unchanged.`,
    `6. Report cancellation success ONLY when "cancel_appointment" returned ok=true with cancelled=true and verified_in_database=true. If cancellation fails (e.g., already cancelled, not found, unauthorized, database error), explain the exact reason clearly.`,
    ``,
    `STRICT HONESTY & PAST-TIME SAFETY RULES:`,
    `- Current hospital time is ${todayDate} ${currentTime} (${tz}). NEVER confirm, book, or imply availability for any date/time earlier than or equal to ${todayDate} ${currentTime} (${tz}).`,
    `- ALWAYS rely on "check_availability" and "book_appointment" server validation to decide whether a slot is in the future, within the doctor's working hours, and open.`,
    `- If a requested time is rejected because it has already passed, tell the patient clearly: "${PAST_APPOINTMENT_ERROR_MESSAGE}" and ask them to pick a future available slot from check_availability.`,
    `- NEVER invent or guess doctor names, doctor IDs, available time slots, consultation fees, or appointment IDs.`,
    `- NEVER say an appointment is booked, confirmed, cancelled, or saved unless the corresponding tool returned ok=true with verified_in_database=true and a real appointment_id.`,
    `- If any tool returns an error or conflict (e.g., past time, outside doctor working hours, slot already booked, already cancelled, doctor not found, database error), explain the exact problem plainly and offer concrete next steps.`,
  ].join('\n');
}
