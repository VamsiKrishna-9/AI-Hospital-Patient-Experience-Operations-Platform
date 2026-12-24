/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { HospitalBranch } from '../types/patient';

// Standard clinic schedule: 09:00 to 17:00 at 30-min increments (excluding lunch break)
export const STANDARD_CLINIC_SLOTS = [
  '09:00', '09:30', '10:00', '10:30', '11:00', '11:30',
  '14:00', '14:30', '15:00', '15:30', '16:00', '16:30'
];

export const ALLOWED_CONSULTATION_TYPES = ['In-Person', 'Online', 'Video', 'Telehealth'];

export const CANONICAL_BRANCH_IDS = ['BR-MAIN', 'BR-WEST', 'BR-CARD', 'BR-NEURO'] as const;

export const HOSPITAL_BRANCHES: HospitalBranch[] = [
  {
    branch_id: 'BR-MAIN',
    name: 'MediAI Medical Center — Main Campus',
    address: '400 Medical Center Way, Suite 100',
    city: 'Metro Medical District',
    phone: '+1 (555) 234-8000',
    working_hours: 'Mon-Sun: 24/7 Emergency & Inpatient | Outpatient: 8:00 AM - 8:00 PM',
  },
  {
    branch_id: 'BR-WEST',
    name: 'MediAI West Ambulatory & Imaging Pavilion',
    address: '1850 Valley View Boulevard',
    city: 'Westwood Heights',
    phone: '+1 (555) 234-8100',
    working_hours: 'Mon-Fri: 7:30 AM - 6:30 PM | Sat: 8:00 AM - 2:00 PM',
  },
  {
    branch_id: 'BR-CARD',
    name: 'MediAI Heart & Vascular Specialty Institute',
    address: '920 Cardio Boulevard, Building B',
    city: 'Central Health District',
    phone: '+1 (555) 234-8200',
    working_hours: 'Mon-Fri: 8:00 AM - 6:00 PM | Urgent Cardiology On-Call',
  },
  {
    branch_id: 'BR-NEURO',
    name: 'MediAI Neurosciences & Pediatric Specialty Care',
    address: '310 Pediatric Way',
    city: 'North Hills Campus',
    phone: '+1 (555) 234-8300',
    working_hours: 'Mon-Fri: 8:00 AM - 5:30 PM | Sat: 9:00 AM - 1:00 PM',
  },
];

export const MEDICAL_SPECIALTIES = [
  'Cardiology & Vascular Medicine',
  'Neurology & Neurosciences',
  'General Internal Medicine',
  'Emergency Medicine & Trauma',
  'Pediatrics & Neonatology',
  'Oncology & Hematology',
  'Orthopedic Surgery',
  'Obstetrics & Gynecology',
  'Radiology & Diagnostic Imaging',
  'Pulmonology & Critical Care',
];

/**
 * Authoritative fallback timezone when process.env.HOSPITAL_TIMEZONE is unset.
 * Matches the hospital's operational timezone (Asia/Kolkata, IST / UTC+5:30).
 */
export const DEFAULT_HOSPITAL_TIMEZONE = 'Asia/Kolkata';

export const PAST_APPOINTMENT_ERROR_MESSAGE =
  'This appointment time has already passed. Please select a future time.';

/**
 * Validates an IANA timezone identifier using ECMA-402 Intl.DateTimeFormat.
 */
export function isValidTimezone(tz?: string | null): boolean {
  if (!tz || typeof tz !== 'string' || !tz.trim()) {
    return false;
  }
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the authoritative hospital timezone from process.env.HOSPITAL_TIMEZONE.
 * - If unset: returns 'Asia/Kolkata'.
 * - If set and valid: returns the configured IANA timezone.
 * - If set and invalid: throws a clear server configuration Error rather than silently defaulting.
 */
export function getHospitalTimezone(): string {
  const envTz = (process.env.HOSPITAL_TIMEZONE || process.env.VITE_HOSPITAL_TIMEZONE)?.trim();
  if (!envTz) {
    return DEFAULT_HOSPITAL_TIMEZONE;
  }

  if (!isValidTimezone(envTz)) {
    throw new Error(
      `Invalid hospital timezone configured in HOSPITAL_TIMEZONE: "${envTz}". Must be a valid IANA timezone identifier (e.g., 'Asia/Kolkata').`
    );
  }

  return envTz;
}

/**
 * Resolves hospital local calendar date (YYYY-MM-DD) and clock time (HH:MM).
 * Uses standard IANA timezone resolution via Intl.DateTimeFormat with hourCycle: 'h23'.
 * Fails safely with an explicit Error if an invalid timezone is supplied or configured.
 */
export function getHospitalLocalDateTime(
  tz?: string,
  referenceDate: Date = new Date()
): { dateStr: string; timeStr: string } {
  const resolvedTz = tz !== undefined ? tz.trim() : getHospitalTimezone();

  if (!isValidTimezone(resolvedTz)) {
    throw new Error(
      `Invalid hospital timezone: "${resolvedTz}". Must be a valid IANA timezone identifier (e.g., 'Asia/Kolkata').`
    );
  }

  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: resolvedTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });

  const parts = formatter.formatToParts(referenceDate);
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  const hour = parts.find((p) => p.type === 'hour')?.value;
  const minute = parts.find((p) => p.type === 'minute')?.value;

  if (!year || !month || !day || !hour || !minute) {
    throw new Error(`Failed to format hospital-local date/time for timezone: "${resolvedTz}".`);
  }

  return {
    dateStr: `${year}-${month}-${day}`,
    timeStr: `${hour}:${minute}`,
  };
}

/**
 * Validates appointment calendar date.
 * Rejects invalid formats, non-existent dates, and dates in the past (based on hospital local timezone).
 */
export function validateAppointmentDate(
  dateStr: string,
  hospitalTz?: string,
  referenceDate: Date = new Date()
): { valid: boolean; message?: string } {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return { valid: false, message: 'Appointment date must be a valid date in YYYY-MM-DD format.' };
  }

  const [y, m, d] = dateStr.split('-').map(Number);
  const parsed = new Date(y, m - 1, d);
  if (parsed.getFullYear() !== y || parsed.getMonth() !== m - 1 || parsed.getDate() !== d) {
    return { valid: false, message: 'Appointment date is not a valid calendar date.' };
  }

  const hospitalNow = getHospitalLocalDateTime(hospitalTz, referenceDate);
  if (dateStr < hospitalNow.dateStr) {
    return {
      valid: false,
      message: `${PAST_APPOINTMENT_ERROR_MESSAGE} Today is ${hospitalNow.dateStr}.`,
    };
  }

  return { valid: true };
}

/**
 * Authoritative timezone-aware date+time check.
 * Rejects any requested appointment datetime that is earlier than OR equal to the current hospital local datetime.
 */
export function validateFutureAppointmentDateTime(
  dateStr: string,
  rawTime: string,
  hospitalTz?: string,
  referenceDate: Date = new Date()
): { valid: boolean; normalizedTime: string; isPast: boolean; message?: string } {
  const dateCheck = validateAppointmentDate(dateStr, hospitalTz, referenceDate);
  if (!dateCheck.valid) {
    return {
      valid: false,
      normalizedTime: '',
      isPast: Boolean(dateCheck.message?.includes('already passed')),
      message: dateCheck.message,
    };
  }

  if (!rawTime || typeof rawTime !== 'string') {
    return {
      valid: false,
      normalizedTime: '',
      isPast: false,
      message: 'Appointment time is required.',
    };
  }

  const trimmed = rawTime.trim();
  const normalizedTime = trimmed.length > 5 ? trimmed.slice(0, 5) : trimmed.padStart(5, '0');
  if (!/^\d{2}:\d{2}$/.test(normalizedTime)) {
    return {
      valid: false,
      normalizedTime: '',
      isPast: false,
      message: 'Appointment time must be a valid time in HH:MM format.',
    };
  }

  const [slotH, slotM] = normalizedTime.split(':').map(Number);
  if (slotH < 0 || slotH > 23 || slotM < 0 || slotM > 59) {
    return {
      valid: false,
      normalizedTime: '',
      isPast: false,
      message: 'Appointment time must be between 00:00 and 23:59.',
    };
  }

  const hospitalNow = getHospitalLocalDateTime(hospitalTz, referenceDate);
  const [nowH, nowM] = hospitalNow.timeStr.split(':').map(Number);

  // Reject past dates or same-day times earlier than OR equal to current hospital local time
  if (dateStr < hospitalNow.dateStr) {
    return {
      valid: false,
      normalizedTime,
      isPast: true,
      message: `${PAST_APPOINTMENT_ERROR_MESSAGE} Today is ${hospitalNow.dateStr}.`,
    };
  }
  if (dateStr === hospitalNow.dateStr && slotH * 60 + slotM <= nowH * 60 + nowM) {
    return {
      valid: false,
      normalizedTime,
      isPast: true,
      message: PAST_APPOINTMENT_ERROR_MESSAGE,
    };
  }

  return { valid: true, normalizedTime, isPast: false };
}

/**
 * Validates appointment time slot.
 * Checks past/current datetime FIRST so past slots like 10:00 AM or 2:59 PM always
 * return a clear past-time rejection message, then verifies clinic operating slots.
 */
export function validateAppointmentTimeSlot(
  rawTime: string,
  dateStr: string,
  hospitalTz?: string,
  referenceDate: Date = new Date()
): { valid: boolean; normalizedTime: string; isPast?: boolean; message?: string } {
  const futureCheck = validateFutureAppointmentDateTime(dateStr, rawTime, hospitalTz, referenceDate);
  if (!futureCheck.valid) {
    return futureCheck;
  }

  const normalizedTime = futureCheck.normalizedTime;
  if (!STANDARD_CLINIC_SLOTS.includes(normalizedTime)) {
    return {
      valid: false,
      normalizedTime,
      isPast: false,
      message: `Selected appointment time (${normalizedTime}) is outside clinic operating slots. Available slots: ${STANDARD_CLINIC_SLOTS.join(', ')}.`,
    };
  }

  return { valid: true, normalizedTime, isPast: false };
}

const DAY_INDEX: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

function parseShortTimeMinutes(token: string): number | null {
  const m = token.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  if (!m) return null;
  let h = Number(m[1]);
  const min = m[2] ? Number(m[2]) : 0;
  const meridiem = m[3].toLowerCase();
  if (h < 1 || h > 12 || min < 0 || min > 59) return null;
  if (meridiem === 'pm' && h < 12) h += 12;
  if (meridiem === 'am' && h === 12) h = 0;
  return h * 60 + min;
}

/**
 * Validates requested date and time against a doctor's actual availability_schedule string
 * from public.silver_doctors (e.g., "Mon-Fri 9AM-1PM", "Tue-Sat 10AM-3PM",
 * "Mon-Fri 2PM-6PM", "Mon-Sat 4PM-8PM", "Weekends Only", "24x7 On Call", "Anytime",
 * "Mon-Fri: 9:00 AM - 5:00 PM").
 */
export function validateDoctorWorkingHours(
  availabilitySchedule: string | null | undefined,
  dateStr: string,
  normalizedTime: string
): { valid: boolean; message?: string } {
  const raw = typeof availabilitySchedule === 'string' ? availabilitySchedule.trim() : '';
  if (!raw || /^\*+$/.test(raw)) {
    return { valid: true };
  }

  const lower = raw.toLowerCase();
  if (lower.includes('24x7') || lower.includes('24/7') || lower === 'anytime') {
    return { valid: true };
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !/^\d{2}:\d{2}$/.test(normalizedTime)) {
    return { valid: true };
  }

  const [y, m, d] = dateStr.split('-').map(Number);
  const dayOfWeek = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun..6=Sat
  const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const [slotH, slotM] = normalizedTime.split(':').map(Number);
  const slotMinutes = slotH * 60 + slotM;

  if (lower.includes('weekends only')) {
    if (dayOfWeek !== 0 && dayOfWeek !== 6) {
      return {
        valid: false,
        message: `This doctor is available on weekends only (${raw}). ${dateStr} is a ${dayNames[dayOfWeek]}. Please pick a Saturday/Sunday or another doctor.`,
      };
    }
    return { valid: true };
  }

  // Check day range e.g. "Mon-Fri", "Tue-Sat", "Mon-Sat"
  const dayRangeMatch = raw.match(/\b(sun|mon|tue|wed|thu|fri|sat)\s*-\s*(sun|mon|tue|wed|thu|fri|sat)\b/i);
  if (dayRangeMatch) {
    const startDay = DAY_INDEX[dayRangeMatch[1].toLowerCase()];
    const endDay = DAY_INDEX[dayRangeMatch[2].toLowerCase()];
    const inRange =
      startDay <= endDay
        ? dayOfWeek >= startDay && dayOfWeek <= endDay
        : dayOfWeek >= startDay || dayOfWeek <= endDay;

    if (!inRange) {
      return {
        valid: false,
        message: `This doctor works ${raw} and is not available on ${dayNames[dayOfWeek]} (${dateStr}). Please select a different date or doctor.`,
      };
    }
  }

  // Check time window e.g. "9AM-1PM", "9:00 AM - 5:00 PM", "4PM-8PM"
  const timeRangeMatch = raw.match(
    /(\d{1,2}(?::\d{2})?\s*(?:am|pm))\s*-\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm))/i
  );
  if (timeRangeMatch) {
    const startMin = parseShortTimeMinutes(timeRangeMatch[1]);
    const endMin = parseShortTimeMinutes(timeRangeMatch[2]);
    if (startMin !== null && endMin !== null) {
      // Slot must start at or after shift start and strictly before shift end
      if (slotMinutes < startMin || slotMinutes >= endMin) {
        return {
          valid: false,
          message: `Requested time ${normalizedTime} is outside this doctor's working hours (${raw}). Please choose a time within their schedule.`,
        };
      }
    }
  }

  return { valid: true };
}

/**
 * Resolves branch query filters for doctor directory search.
 * Matches against branch_id or full name.
 */
export function resolveBranchFilterValues(rawBranch?: string): string[] | null {
  if (!rawBranch) return null;
  const trimmed = rawBranch.trim();
  const matched = HOSPITAL_BRANCHES.find(
    (b) => b.branch_id === trimmed || b.name.toLowerCase() === trimmed.toLowerCase()
  );
  if (matched) {
    return [matched.branch_id, matched.name, trimmed];
  }
  return [trimmed];
}

/**
 * Validates hospitalBranch input for doctor registration.
 * Allows null/undefined/empty string for backward compatibility.
 * When provided, validates against canonical branch IDs (BR-MAIN, BR-WEST, BR-CARD, BR-NEURO) or names.
 */
export function validateHospitalBranch(branchInput?: string | null): {
  valid: boolean;
  branchId: string | null;
  message?: string;
} {
  if (!branchInput || !branchInput.toString().trim()) {
    return { valid: true, branchId: null };
  }

  const cleanInput = branchInput.toString().trim();
  const matched = HOSPITAL_BRANCHES.find(
    (b) => b.branch_id === cleanInput || b.name.toLowerCase() === cleanInput.toLowerCase()
  );

  if (!matched) {
    return {
      valid: false,
      branchId: null,
      message: `Invalid hospital branch "${cleanInput}". Allowed branches: ${CANONICAL_BRANCH_IDS.join(', ')}.`,
    };
  }

  return { valid: true, branchId: matched.branch_id };
}
