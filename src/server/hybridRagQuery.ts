/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { HospitalRole } from '../types/auth';
import { getHospitalLocalDateTime, getHospitalTimezone } from './bookingValidation';
import { isUnhelpfulRagAnswer } from './roleBasedRag';

export type ChatQueryMode = 'live_db' | 'static_rag' | 'hybrid';

export type LiveMetricIntent =
  | 'registered_patients'
  | 'registered_doctors'
  | 'available_doctors'
  | 'todays_appointments'
  | 'my_appointments'
  | 'staff_assigned_to_doctors'
  | 'registered_staff';

export interface VerifiedChatUserContext {
  authenticated: boolean;
  role: HospitalRole | null;
  userId?: string | null;
  patientId?: string | null;
  doctorId?: string | null;
  staffId?: string | null;
}

export interface ChatIntentClassification {
  mode: ChatQueryMode;
  metrics: LiveMetricIntent[];
  ragQuestion: string;
}

export type MetricAccessScope = 'hospital' | 'self';

export interface MetricAuthorizationDecision {
  allowed: boolean;
  scope?: MetricAccessScope;
  reason?: string;
}

export interface LiveMetricSource {
  source: string;
  title: string;
  section: string;
}

export interface LiveMetricQueryOutcome {
  metric: LiveMetricIntent;
  status: 'ok' | 'denied' | 'error';
  scope?: MetricAccessScope;
  summaryLine: string;
  table?: string;
  data?: Record<string, number | string | null>;
  errorMessage?: string;
}

export interface LiveHospitalQueryBundle {
  asOfDisplay: string;
  asOfIso: string;
  hospitalTimezone: string;
  hospitalDate: string;
  hospitalTime: string;
  outcomes: LiveMetricQueryOutcome[];
  formattedReply: string;
  sources: LiveMetricSource[];
  hasAnySuccess: boolean;
  hasAnyError: boolean;
  hasAnyDenied: boolean;
}

export interface ScheduleAvailabilityEvaluation {
  hasValidSchedule: boolean;
  availableToday: boolean;
  availableNow: boolean;
  isOnCall24x7: boolean;
}

const WEEKDAY_INDEX: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

const WEEKDAY_SHORT_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

const ACTIVE_APPOINTMENT_STATUSES = ['Scheduled', 'Confirmed'] as const;
const ACTIVE_ASSIGNMENT_STATUSES = ['Scheduled', 'Active', 'In Progress'] as const;

const QUANTITATIVE_SIGNAL_REGEX =
  /\b(how many|total|count|number of|headcount|tally|currently|right now|on duty|available today|available now|scheduled today|registered in|registered at|are registered|are available|are scheduled|are assigned)\b/i;

const STATIC_KNOWLEDGE_SIGNAL_REGEX =
  /\b(polic(?:y|ies)|guideline(?:s)?|protocol(?:s)?|procedure(?:s)?|visiting hours|working hours|opening hours|operating hours|insurance|billing|copay|cancellation|reschedul(?:e|ing)|how (?:do|can|to|are|is|does)\b|what (?:is|are) the (?:rules|steps|process|requirements|documents|hours|contact|address|location|campus|benefits|coverage|purpose|scope|responsibilities)|faq|guide|discharge|admission|emergency|symptoms|triage|dress code|parking|pharmacy|cafeteria|explain|describe|tell me about)\b/i;

const METRIC_LABELS: Record<LiveMetricIntent, string> = {
  registered_patients: 'Hospital-wide registered patient count',
  registered_doctors: 'Registered doctor count',
  available_doctors: 'Live doctor availability',
  todays_appointments: "Today's scheduled appointments",
  my_appointments: 'Your appointment status',
  staff_assigned_to_doctors: 'Staff members assigned to doctors',
  registered_staff: 'Registered hospital staff count',
};

/**
 * Classifies a user's chatbot question into:
 * - 'live_db': answered strictly from live Supabase Silver tables (never RAG documents for counts/status)
 * - 'static_rag': answered strictly by the document-grounded MediAI RAG workflow
 * - 'hybrid': combines authorized live Supabase database queries with document-grounded MediAI RAG knowledge
 */
export function classifyChatIntent(rawQuestion: string): ChatIntentClassification {
  const question = (rawQuestion || '').trim();
  if (!question) {
    return { mode: 'static_rag', metrics: [], ragQuestion: '' };
  }

  const lower = question.toLowerCase();
  const hasQuantSignal = QUANTITATIVE_SIGNAL_REGEX.test(lower);
  const metrics: LiveMetricIntent[] = [];

  // 0. Personal appointment status / schedule lookup (live DB strictly scoped to verified caller)
  const isProceduralBookingOrPolicyQuestion =
    /\b(how\s+(?:do|can|to)\s+(?:i|a\s+patient|patients?)\s+(?:book|schedule|cancel|reschedule)|cancellation\s+policy|reschedul(?:e|ing)\s+policy|booking\s+(?:policy|process|steps|guide))\b/i.test(
      lower
    );

  const asksMyAppointmentStatus =
    !isProceduralBookingOrPolicyQuestion &&
    (/\b(?:what\s+is|check|show|view|get|tell\s+me)\b[^?.!]{0,30}\bmy\s+(?:upcoming\s+|next\s+|current\s+|scheduled\s+)?appointments?(?:\s+status)?\b/i.test(
      lower
    ) ||
      /\bmy\s+(?:upcoming\s+|next\s+|current\s+|scheduled\s+)?appointment(?:\s+status|\s+details|\s+schedule)\b/i.test(
        lower
      ) ||
      /\b(?:do\s+i\s+have|what\s+are)\s+(?:any\s+)?my\s+(?:upcoming\s+|scheduled\s+)?appointments?\b/i.test(
        lower
      ) ||
      /\bstatus\s+of\s+my\s+appointment\b/i.test(lower));

  if (asksMyAppointmentStatus) {
    metrics.push('my_appointments');
  }

  if (hasQuantSignal) {
    // 1. Registered patients count
    const asksPatientsCount =
      /\b(how many|total|count|number of|headcount)\b(?:\s+(?:registered|active|total|enrolled))?\s+patients?\b/i.test(
        lower
      ) ||
      /\bpatients?\b[^?.!]{0,25}\b(are\s+registered|registered|enrolled|count|total)\b/i.test(
        lower
      ) ||
      /\bpatient\s+(count|total|headcount)\b/i.test(lower);
    if (
      asksPatientsCount &&
      !/\bhow\s+(?:do|can|to)\s+(?:i|a\s+patient|patients?)\s+register\b/i.test(lower)
    ) {
      metrics.push('registered_patients');
    }

    // 2. Available doctors count & live availability listing
    const asksAvailableDoctors =
      /\b(how many|total|count|number of|which|who)\b(?:\s+(?:active|currently|total))?\s+(?:doctors?|physicians?)\b[^?.!]{0,30}\b(available|on duty|on call|free|practicing|working)\b/i.test(
        lower
      ) ||
      /\b(how many|total|count|number of|which)\b(?:\s+(?:currently|active|total))?\s+available\s+(?:doctors?|physicians?)\b/i.test(
        lower
      ) ||
      /\b(available|on[- ]duty)\s+(doctors?|physicians?)\s+(count|total|right now|today|currently)\b/i.test(
        lower
      ) ||
      /\b(doctors?|physicians?)\s+(?:are\s+)?available\s+(right now|now|today|currently)\b/i.test(
        lower
      );
    if (asksAvailableDoctors) {
      metrics.push('available_doctors');
    }

    // 3. Registered / total doctors count (strictly doctor subject; never false-matches "staff assigned to doctors")
    const asksRegisteredDoctors =
      /\b(how many|total|count|number of|headcount)\b(?:\s+(?:registered|active|total|licensed|certified))?\s+(?:doctors?|physicians?)\b(?![^?.!]{0,25}\b(available|on duty|on call|free|practicing|working)\b)/i.test(
        lower
      ) ||
      /\b(doctors?|physicians?)\b[^?.!]{0,25}\b(are\s+registered|registered|in the hospital|in mediai|count|total)\b/i.test(
        lower
      ) ||
      /\b(doctor|physician)\s+(count|total|headcount)\b/i.test(lower);
    if (asksRegisteredDoctors) {
      const explicitlyMentionsRegisteredOrTotal =
        /\b(registered|total\s+(?:number\s+of\s+)?(?:doctors?|physicians?)|all\s+(?:doctors?|physicians?)|doctor\s+count|physician\s+count|in\s+the\s+hospital)\b/i.test(
          lower
        ) || !metrics.includes('available_doctors');
      if (explicitlyMentionsRegisteredOrTotal) {
        metrics.push('registered_doctors');
      }
    }

    // 4. Appointments scheduled today
    const asksTodaysAppointments =
      /\b(how many|total|count|number of)\b[^?.!]{0,40}\bappointments?\b[^?.!]{0,40}\btoday\b/i.test(
        lower
      ) ||
      /\b(today'?s|scheduled today)\b[^?.!]{0,30}\bappointments?\b/i.test(lower) ||
      /\bappointments?\s+(scheduled|booked|confirmed)\s+(for\s+)?today\b/i.test(lower);
    if (asksTodaysAppointments) {
      metrics.push('todays_appointments');
    }

    // 5. Staff members assigned to doctors (strictly quantitative; never hijack procedural "How are staff assigned to doctors?")
    const isProceduralStaffAssignmentQuestion =
      /\bhow\s+(?:are|do|does|is|can)\b[^?.!]{0,45}\b(staff|nurses?|clinical staff|staff members?)\b[^?.!]{0,35}\bassigned\b/i.test(
        lower
      ) && !/\b(how many|total|count|number of|headcount|tally)\b/i.test(lower);

    const asksStaffAssignedToDoctors =
      !isProceduralStaffAssignmentQuestion &&
      (/\b(how many|total|count|number of|headcount|tally)\b[^?.!]{0,45}\b(staff|nurses?|clinical staff|staff members?)\b[^?.!]{0,35}\bassigned\s+to\s+(doctors?|physicians?|me)\b/i.test(
        lower
      ) ||
        /\bstaff(?:\s+members?)?\s+(?:currently\s+)?assigned\s+to\s+(doctors?|physicians?)\s+(count|total|headcount)\b/i.test(
          lower
        ));
    if (asksStaffAssignedToDoctors) {
      metrics.push('staff_assigned_to_doctors');
    }

    // 6. Total registered staff (only when not solely asking about doctor assignments)
    const asksRegisteredStaff =
      (/\b(how many|total|count|number of|headcount)\b(?:\s+(?:registered|active|total|clinical|hospital))?\s+(?:staff|staff members?)\b/i.test(
        lower
      ) ||
        /\bstaff(?:\s+members?)?\b[^?.!]{0,25}\b(are\s+registered|registered|in the hospital|in mediai|count|total)\b/i.test(
          lower
        )) &&
      (!metrics.includes('staff_assigned_to_doctors') ||
        /\b(registered\s+staff|total\s+staff)\b/i.test(lower));
    if (asksRegisteredStaff) {
      metrics.push('registered_staff');
    }
  }

  const uniqueMetrics = Array.from(new Set(metrics));
  if (uniqueMetrics.length === 0) {
    return {
      mode: 'static_rag',
      metrics: [],
      ragQuestion: question,
    };
  }

  const hasStaticKnowledgePart = STATIC_KNOWLEDGE_SIGNAL_REGEX.test(lower);
  if (hasStaticKnowledgePart) {
    const clauses = question
      .split(/(?:\s*,?\s+\b(?:and|also|plus)\b\s+|[;?]+)/i)
      .map((c) => c.trim())
      .filter(Boolean);
    const staticClauses = clauses.filter((c) => STATIC_KNOWLEDGE_SIGNAL_REGEX.test(c));
    const focusedRagQuestion =
      staticClauses.length > 0 ? staticClauses.join(' ') : question;

    return {
      mode: 'hybrid',
      metrics: uniqueMetrics,
      ragQuestion: focusedRagQuestion,
    };
  }

  return {
    mode: 'live_db',
    metrics: uniqueMetrics,
    ragQuestion: question,
  };
}

/**
 * Enforces strict server-side role permissions for live Supabase aggregate metrics.
 * Never trusts client-supplied role values.
 */
export function authorizeLiveMetric(
  metric: LiveMetricIntent,
  user: VerifiedChatUserContext
): MetricAuthorizationDecision {
  const role = user.authenticated ? user.role : null;

  // Admin: full access to hospital-wide live aggregates
  if (role === 'admin') {
    return { allowed: true, scope: 'hospital' };
  }

  // Public care-access aggregates (aligned with public.silver_doctors_public & /api/booking/doctors)
  if (metric === 'available_doctors' || metric === 'registered_doctors') {
    return { allowed: true, scope: 'hospital' };
  }

  if (!user.authenticated || !role) {
    return {
      allowed: false,
      reason: `${METRIC_LABELS[metric]} requires signing in with an authorized hospital account.`,
    };
  }

  if (role === 'doctor') {
    if (metric === 'registered_staff') {
      return { allowed: true, scope: 'hospital' };
    }
    if (metric === 'todays_appointments' || metric === 'my_appointments') {
      if (user.doctorId) {
        return { allowed: true, scope: 'self' };
      }
      return {
        allowed: false,
        reason:
          'Your account does not have a linked doctor profile ID, so your personal appointment schedule cannot be verified and hospital-wide appointment totals are restricted to Administrators and clinical Staff.',
      };
    }
    if (metric === 'staff_assigned_to_doctors') {
      if (user.doctorId) {
        return { allowed: true, scope: 'self' };
      }
      return {
        allowed: false,
        reason:
          'Your account does not have a linked doctor profile ID, so physician-scoped staff assignments cannot be verified and hospital-wide staffing counts are restricted to Administrators and Staff.',
      };
    }
    return {
      allowed: false,
      reason:
        'Hospital-wide registered patient counts are restricted to Hospital Administrators. Your Doctor role is authorized for doctor availability, registered doctor counts, and your own schedule/staff assignments.',
    };
  }

  if (role === 'staff') {
    if (
      metric === 'todays_appointments' ||
      metric === 'staff_assigned_to_doctors' ||
      metric === 'registered_staff'
    ) {
      return { allowed: true, scope: 'hospital' };
    }
    if (metric === 'my_appointments') {
      return {
        allowed: false,
        reason:
          'Personal appointment status lookup is scoped to signed-in Patient and Doctor accounts. Your Staff role can query today’s hospital-wide scheduled appointments.',
      };
    }
    return {
      allowed: false,
      reason:
        'Hospital-wide registered patient counts are restricted to Hospital Administrators. Your Staff role is authorized for doctor availability, today’s appointment totals, and staff-to-doctor assignment counts.',
    };
  }

  // Patient role
  if (metric === 'todays_appointments' || metric === 'my_appointments') {
    if (user.patientId) {
      return { allowed: true, scope: 'self' };
    }
    return {
      allowed: false,
      reason:
        'Your account does not have a linked patient ID, so your appointment records cannot be verified.',
    };
  }

  return {
    allowed: false,
    reason: `${METRIC_LABELS[metric]} is restricted to authorized hospital personnel. Patient accounts can access doctor availability, registered doctor counts, and their own scheduled appointments.`,
  };
}

/**
 * Converts a 12-hour or 24-hour time string (e.g. "9AM", "1:30 PM", "17:00") to minutes since midnight.
 */
function parseClockTimeToMinutes(raw: string): number | null {
  const match = raw.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (!match) return null;
  let hours = Number(match[1]);
  const minutes = match[2] ? Number(match[2]) : 0;
  const meridiem = match[3]?.toLowerCase();

  if (Number.isNaN(hours) || Number.isNaN(minutes) || minutes < 0 || minutes > 59) {
    return null;
  }

  if (meridiem) {
    if (hours < 1 || hours > 12) return null;
    if (meridiem === 'am') {
      hours = hours === 12 ? 0 : hours;
    } else {
      hours = hours === 12 ? 12 : hours + 12;
    }
  } else if (hours < 0 || hours > 23) {
    return null;
  }

  return hours * 60 + minutes;
}

/**
 * Computes the hospital-local weekday index (0=Sun..6=Sat) and minutes since midnight (0..1439).
 */
export function getHospitalClockSnapshot(
  tz?: string,
  referenceDate: Date = new Date()
): {
  timezone: string;
  dateStr: string;
  timeStr: string;
  weekdayIndex: number;
  weekdayName: string;
  minutesSinceMidnight: number;
  asOfDisplay: string;
  asOfIso: string;
} {
  const timezone = tz !== undefined ? tz.trim() : getHospitalTimezone();
  const { dateStr, timeStr } = getHospitalLocalDateTime(timezone, referenceDate);

  const weekdayStr = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
  })
    .format(referenceDate)
    .toLowerCase()
    .slice(0, 3);

  const weekdayIndex = WEEKDAY_INDEX[weekdayStr] ?? referenceDate.getUTCDay();
  const [hStr, mStr] = timeStr.split(':');
  const minutesSinceMidnight = Number(hStr) * 60 + Number(mStr);

  return {
    timezone,
    dateStr,
    timeStr,
    weekdayIndex,
    weekdayName: WEEKDAY_SHORT_NAMES[weekdayIndex],
    minutesSinceMidnight,
    asOfDisplay: `${dateStr} ${timeStr} ${timezone}`,
    asOfIso: referenceDate.toISOString(),
  };
}

/**
 * Evaluates a doctor's `availability` / `availability_schedule` text against hospital-local weekday & time.
 * Accurately handles actual Silver values:
 *   - "24x7 On Call", "Anytime"
 *   - "Mon-Fri 9AM-1PM", "Mon-Fri 2PM-6PM", "Tue-Sat 10AM-3PM", "Mon-Sat 9AM-2PM", "Mon-Sat 4PM-8PM"
 *   - "Mon-Fri: 9:00 AM - 5:00 PM", "Mon-Fri: 09:00 - 17:00"
 *   - "Weekends Only"
 *   - Excludes blank/null, placeholder ("****"), or explicitly unavailable values.
 */
export function evaluateDoctorScheduleAvailability(
  rawSchedule: string | null | undefined,
  weekdayIndex: number,
  minutesSinceMidnight: number
): ScheduleAvailabilityEvaluation {
  const text = (rawSchedule || '').trim();
  if (!text) {
    return {
      hasValidSchedule: false,
      availableToday: false,
      availableNow: false,
      isOnCall24x7: false,
    };
  }

  // Reject punctuation-only placeholders (e.g. "****", "---", "???") or explicit unavailable flags
  if (
    /^[\s*\-_?\/.,:;]+$/.test(text) ||
    /\b(unavailable|not available|on leave|off duty|inactive|n\/a|none|closed)\b/i.test(text)
  ) {
    return {
      hasValidSchedule: false,
      availableToday: false,
      availableNow: false,
      isOnCall24x7: false,
    };
  }

  const lower = text.toLowerCase();

  // 24x7 / Anytime / On Call schedules
  if (/\b(24\s*[x/]\s*7|anytime|always|all\s*days|on\s*call)\b/i.test(lower)) {
    return {
      hasValidSchedule: true,
      availableToday: true,
      availableNow: true,
      isOnCall24x7: true,
    };
  }

  // Extract time window if present (e.g. "9AM-1PM", "9:00 AM - 5:00 PM", "09:00 - 17:00")
  const timeRangeMatch = text.match(
    /(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:-|to|–)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i
  );
  let startMin: number | null = null;
  let endMin: number | null = null;
  if (timeRangeMatch) {
    startMin = parseClockTimeToMinutes(timeRangeMatch[1]);
    endMin = parseClockTimeToMinutes(timeRangeMatch[2]);
  }

  // Determine scheduled days of week
  const scheduledDays = new Set<number>();

  if (/\bweekends?\b/i.test(lower)) {
    scheduledDays.add(0);
    scheduledDays.add(6);
  }
  if (/\bweekdays?\b/i.test(lower)) {
    for (let d = 1; d <= 5; d++) scheduledDays.add(d);
  }
  if (/\b(daily|every\s*day)\b/i.test(lower)) {
    for (let d = 0; d <= 6; d++) scheduledDays.add(d);
  }

  // Day ranges like "Mon-Fri", "Tue-Sat", "Mon - Sun"
  const dayRangeRegex =
    /\b(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)\s*(?:-|to|–)\s*(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)\b/gi;
  let rangeMatch: RegExpExecArray | null;
  while ((rangeMatch = dayRangeRegex.exec(lower)) !== null) {
    const startDay = WEEKDAY_INDEX[rangeMatch[1].toLowerCase()];
    const endDay = WEEKDAY_INDEX[rangeMatch[2].toLowerCase()];
    if (startDay !== undefined && endDay !== undefined) {
      let cur = startDay;
      for (let step = 0; step < 7; step++) {
        scheduledDays.add(cur);
        if (cur === endDay) break;
        cur = (cur + 1) % 7;
      }
    }
  }

  // Individual day tokens (e.g. "Mon, Wed, Fri")
  if (scheduledDays.size === 0) {
    const singleDayRegex =
      /\b(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)\b/gi;
    let dayMatch: RegExpExecArray | null;
    while ((dayMatch = singleDayRegex.exec(lower)) !== null) {
      const idx = WEEKDAY_INDEX[dayMatch[1].toLowerCase()];
      if (idx !== undefined) {
        scheduledDays.add(idx);
      }
    }
  }

  // If neither days nor a time window could be recognized, treat schedule as unparseable/invalid
  if (scheduledDays.size === 0 && (startMin === null || endMin === null)) {
    return {
      hasValidSchedule: false,
      availableToday: false,
      availableNow: false,
      isOnCall24x7: false,
    };
  }

  const availableToday = scheduledDays.size > 0 ? scheduledDays.has(weekdayIndex) : true;
  let availableNow = availableToday;

  if (availableToday && startMin !== null && endMin !== null) {
    if (endMin > startMin) {
      availableNow = minutesSinceMidnight >= startMin && minutesSinceMidnight < endMin;
    } else if (endMin < startMin) {
      // Overnight shift crossing midnight
      availableNow = minutesSinceMidnight >= startMin || minutesSinceMidnight < endMin;
    }
  }

  return {
    hasValidSchedule: true,
    availableToday,
    availableNow,
    isOnCall24x7: false,
  };
}

/**
 * Helper to paginate minimal columns safely beyond PostgREST's 1,000-row response limit.
 */
async function fetchPaginatedMinimalRows<T = Record<string, any>>(
  buildPageQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>
): Promise<{ rows: T[]; error: string | null }> {
  const rows: T[] = [];
  const pageSize = 1000;
  let page = 0;

  while (page < 100) {
    const from = page * pageSize;
    const to = from + pageSize - 1;
    const { data, error } = await buildPageQuery(from, to);
    if (error) {
      return { rows: [], error: error.message || String(error) };
    }
    if (!data || data.length === 0) {
      break;
    }
    rows.push(...data);
    if (data.length < pageSize) {
      break;
    }
    page += 1;
  }

  return { rows, error: null };
}

async function queryRegisteredPatientsCount(
  client: SupabaseClient
): Promise<LiveMetricQueryOutcome> {
  const { count, error } = await client
    .from('silver_patients')
    .select('patient_id', { count: 'exact', head: true });

  if (error || count === null || count === undefined) {
    return {
      metric: 'registered_patients',
      status: 'error',
      table: 'public.silver_patients',
      errorMessage: error?.message || 'Exact patient count could not be retrieved.',
      summaryLine:
        'Unable to retrieve the live registered patient count from the hospital database right now.',
    };
  }

  return {
    metric: 'registered_patients',
    status: 'ok',
    scope: 'hospital',
    table: 'public.silver_patients',
    data: { totalRegisteredPatients: count },
    summaryLine: `**Registered Patients (Hospital-Wide):** **${count.toLocaleString()}** patients are currently registered in MediAI.`,
  };
}

async function queryRegisteredDoctorsCount(
  client: SupabaseClient
): Promise<LiveMetricQueryOutcome> {
  const [totalRes, activeRes] = await Promise.all([
    client.from('silver_doctors').select('doctor_id', { count: 'exact', head: true }),
    client
      .from('silver_doctors')
      .select('doctor_id', { count: 'exact', head: true })
      .eq('is_active', true),
  ]);

  if (
    totalRes.error ||
    activeRes.error ||
    totalRes.count === null ||
    totalRes.count === undefined ||
    activeRes.count === null ||
    activeRes.count === undefined
  ) {
    const errMsg = totalRes.error?.message || activeRes.error?.message || 'Doctor count query failed.';
    return {
      metric: 'registered_doctors',
      status: 'error',
      table: 'public.silver_doctors',
      errorMessage: errMsg,
      summaryLine:
        'Unable to retrieve the live registered doctor count from the hospital database right now.',
    };
  }

  const totalDoctors = totalRes.count;
  const activeDoctors = activeRes.count;
  const inactiveDoctors = Math.max(0, totalDoctors - activeDoctors);

  const detail =
    inactiveDoctors > 0
      ? ` (**${activeDoctors.toLocaleString()}** active, **${inactiveDoctors.toLocaleString()}** inactive)`
      : ` (**${activeDoctors.toLocaleString()}** active)`;

  return {
    metric: 'registered_doctors',
    status: 'ok',
    scope: 'hospital',
    table: 'public.silver_doctors',
    data: {
      totalRegisteredDoctors: totalDoctors,
      activeDoctors,
      inactiveDoctors,
    },
    summaryLine: `**Registered Doctors:** **${totalDoctors.toLocaleString()}** doctors are registered in the hospital${detail}.`,
  };
}

async function fetchActiveDoctorSchedules(client: SupabaseClient): Promise<{
  rows: Array<{
    doctor_id: string;
    doctor_name?: string | null;
    specialty?: string | null;
    availability?: string | null;
    availability_schedule?: string | null;
  }>;
  error: string | null;
}> {
  type DoctorScheduleRow = {
    doctor_id: string;
    doctor_name?: string | null;
    specialty?: string | null;
    availability?: string | null;
    availability_schedule?: string | null;
  };

  // Primary canonical columns with safe fallback if optional display columns are absent
  const selectCandidates = [
    'doctor_id, doctor_name, specialty, availability, availability_schedule',
    'doctor_id, availability, availability_schedule',
    'doctor_id, availability_schedule',
    'doctor_id, availability',
  ] as const;

  let lastError: string | null = null;
  for (const selectCols of selectCandidates) {
    const res = await fetchPaginatedMinimalRows<DoctorScheduleRow>(async (from, to) => {
      const { data, error } = await client
        .from('silver_doctors')
        .select(selectCols)
        .eq('is_active', true)
        .range(from, to);
      return {
        data: (data as unknown as DoctorScheduleRow[] | null) ?? null,
        error,
      };
    });
    if (!res.error) {
      return res;
    }
    lastError = res.error;
    // Only retry another column set when PostgreSQL/PostgREST reports a missing column
    if (!/does not exist|42703|Could not find/i.test(res.error)) {
      break;
    }
  }

  return { rows: [], error: lastError };
}

async function queryAvailableDoctorsCount(
  client: SupabaseClient,
  clock: ReturnType<typeof getHospitalClockSnapshot>
): Promise<LiveMetricQueryOutcome> {
  const [totalRes, activeRes, schedulePageRes] = await Promise.all([
    client.from('silver_doctors').select('doctor_id', { count: 'exact', head: true }),
    client
      .from('silver_doctors')
      .select('doctor_id', { count: 'exact', head: true })
      .eq('is_active', true),
    fetchActiveDoctorSchedules(client),
  ]);

  if (
    totalRes.error ||
    activeRes.error ||
    schedulePageRes.error ||
    totalRes.count === null ||
    totalRes.count === undefined ||
    activeRes.count === null ||
    activeRes.count === undefined
  ) {
    const errMsg =
      totalRes.error?.message ||
      activeRes.error?.message ||
      schedulePageRes.error ||
      'Doctor availability query failed.';
    return {
      metric: 'available_doctors',
      status: 'error',
      table: 'public.silver_doctors',
      errorMessage: errMsg,
      summaryLine:
        'Unable to retrieve live doctor availability from the hospital database right now.',
    };
  }

  let availableNowCount = 0;
  let availableTodayCount = 0;
  let onCall24x7Count = 0;
  let validScheduleCount = 0;
  let unscheduledOrInvalidCount = 0;
  const verifiedTodayDoctorSamples: string[] = [];

  for (const doc of schedulePageRes.rows) {
    const rawSchedule = doc.availability || doc.availability_schedule || '';
    const evalResult = evaluateDoctorScheduleAvailability(
      rawSchedule,
      clock.weekdayIndex,
      clock.minutesSinceMidnight
    );
    if (evalResult.hasValidSchedule) {
      validScheduleCount += 1;
      if (evalResult.availableToday) {
        availableTodayCount += 1;
        const cleanName = typeof doc.doctor_name === 'string' ? doc.doctor_name.trim() : '';
        if (cleanName && verifiedTodayDoctorSamples.length < 5) {
          const cleanSpec = typeof doc.specialty === 'string' ? doc.specialty.trim() : '';
          verifiedTodayDoctorSamples.push(cleanSpec ? `${cleanName} (${cleanSpec})` : cleanName);
        }
      }
      if (evalResult.availableNow) availableNowCount += 1;
      if (evalResult.isOnCall24x7) onCall24x7Count += 1;
    } else {
      unscheduledOrInvalidCount += 1;
    }
  }

  const totalRegistered = totalRes.count;
  const activeDoctors = activeRes.count;

  const scheduleNote =
    unscheduledOrInvalidCount > 0
      ? ` (${unscheduledOrInvalidCount.toLocaleString()} active doctor${unscheduledOrInvalidCount === 1 ? '' : 's'} without a valid schedule excluded)`
      : '';

  const sampleDoctorsNote =
    verifiedTodayDoctorSamples.length > 0
      ? ` Verified doctors scheduled today include: ${verifiedTodayDoctorSamples.join(', ')}${availableTodayCount > verifiedTodayDoctorSamples.length ? `, and ${(availableTodayCount - verifiedTodayDoctorSamples.length).toLocaleString()} more` : ''}.`
      : '';

  return {
    metric: 'available_doctors',
    status: 'ok',
    scope: 'hospital',
    table: 'public.silver_doctors',
    data: {
      availableNow: availableNowCount,
      availableToday: availableTodayCount,
      onCall24x7: onCall24x7Count,
      validScheduleActiveDoctors: validScheduleCount,
      activeDoctors,
      totalRegisteredDoctors: totalRegistered,
      unscheduledOrInvalidActiveDoctors: unscheduledOrInvalidCount,
    },
    summaryLine:
      `**Available Doctors (${clock.weekdayName}, ${clock.timeStr} ${clock.timezone}):** ` +
      `**${availableNowCount.toLocaleString()}** doctors are available right now ` +
      `(including **${onCall24x7Count.toLocaleString()}** 24x7/Anytime on-call), and ` +
      `**${availableTodayCount.toLocaleString()}** active doctors have scheduled practice hours today ` +
      `out of **${activeDoctors.toLocaleString()}** active / **${totalRegistered.toLocaleString()}** total registered doctors${scheduleNote}.${sampleDoctorsNote}`,
  };
}

async function queryTodaysAppointmentsCount(
  client: SupabaseClient,
  clock: ReturnType<typeof getHospitalClockSnapshot>,
  scope: MetricAccessScope,
  user: VerifiedChatUserContext
): Promise<LiveMetricQueryOutcome> {
  let scheduledQuery = client
    .from('silver_appointments')
    .select('appointment_id', { count: 'exact', head: true })
    .eq('appointment_date', clock.dateStr)
    .in('status', [...ACTIVE_APPOINTMENT_STATUSES]);

  let totalTodayQuery = client
    .from('silver_appointments')
    .select('appointment_id', { count: 'exact', head: true })
    .eq('appointment_date', clock.dateStr);

  let scopeLabel = 'Hospital-Wide';
  if (scope === 'self') {
    if (user.role === 'doctor' && user.doctorId) {
      scheduledQuery = scheduledQuery.eq('doctor_id', user.doctorId);
      totalTodayQuery = totalTodayQuery.eq('doctor_id', user.doctorId);
      scopeLabel = 'Your Physician Schedule';
    } else if (user.role === 'patient' && user.patientId) {
      scheduledQuery = scheduledQuery.eq('patient_id', user.patientId);
      totalTodayQuery = totalTodayQuery.eq('patient_id', user.patientId);
      scopeLabel = 'Your Patient Schedule';
    }
  }

  const [scheduledRes, totalRes] = await Promise.all([scheduledQuery, totalTodayQuery]);

  if (
    scheduledRes.error ||
    totalRes.error ||
    scheduledRes.count === null ||
    scheduledRes.count === undefined ||
    totalRes.count === null ||
    totalRes.count === undefined
  ) {
    const errMsg =
      scheduledRes.error?.message || totalRes.error?.message || 'Appointments count query failed.';
    return {
      metric: 'todays_appointments',
      status: 'error',
      scope,
      table: 'public.silver_appointments',
      errorMessage: errMsg,
      summaryLine:
        "Unable to retrieve today's scheduled appointment count from the hospital database right now.",
    };
  }

  const scheduledToday = scheduledRes.count;
  const totalToday = totalRes.count;
  const extraNote =
    totalToday > scheduledToday
      ? ` (${totalToday.toLocaleString()} total appointments recorded for ${clock.dateStr} across all statuses)`
      : '';

  return {
    metric: 'todays_appointments',
    status: 'ok',
    scope,
    table: 'public.silver_appointments',
    data: {
      appointmentDate: clock.dateStr,
      scheduledOrConfirmedToday: scheduledToday,
      totalAppointmentsToday: totalToday,
    },
    summaryLine: `**Appointments Scheduled Today (${scopeLabel}, ${clock.dateStr}):** **${scheduledToday.toLocaleString()}** scheduled/confirmed appointment${scheduledToday === 1 ? '' : 's'}${extraNote}.`,
  };
}

/**
 * Retrieves the verified caller's own live appointment status from `public.silver_appointments`.
 * Strictly scoped to authenticated patient_id or doctor_id (or hospital summary for Admin).
 * Never fabricates missing/null fields — omits unpopulated optional fields and explicitly notes
 * missing core details when absent in the database.
 */
async function queryMyAppointmentStatus(
  client: SupabaseClient,
  clock: ReturnType<typeof getHospitalClockSnapshot>,
  scope: MetricAccessScope,
  user: VerifiedChatUserContext
): Promise<LiveMetricQueryOutcome> {
  if (scope === 'hospital' && user.role === 'admin') {
    const todayOutcome = await queryTodaysAppointmentsCount(client, clock, 'hospital', user);
    return {
      ...todayOutcome,
      metric: 'my_appointments',
    };
  }

  const filterCol =
    user.role === 'doctor' && user.doctorId
      ? 'doctor_id'
      : user.role === 'patient' && user.patientId
      ? 'patient_id'
      : null;
  const filterVal =
    filterCol === 'doctor_id'
      ? user.doctorId || null
      : filterCol === 'patient_id'
      ? user.patientId || null
      : null;

  if (!filterCol || !filterVal) {
    return {
      metric: 'my_appointments',
      status: 'denied',
      scope: 'self',
      table: 'public.silver_appointments',
      summaryLine:
        'Your account does not have a linked patient or doctor profile ID, so your appointment status cannot be verified.',
    };
  }

  type AppointmentStatusRow = {
    appointment_id?: string | null;
    appointment_date?: string | null;
    appointment_time?: string | null;
    status?: string | null;
    doctor_id?: string | null;
    patient_id?: string | null;
    reason?: string | null;
    branch_name?: string | null;
  };

  const selectCandidates = [
    'appointment_id, appointment_date, appointment_time, status, doctor_id, patient_id, reason, branch_name',
    'appointment_id, appointment_date, appointment_time, status, doctor_id, patient_id',
  ] as const;

  let rows: AppointmentStatusRow[] | null = null;
  let lastError: string | null = null;

  for (const selectCols of selectCandidates) {
    const { data, error } = await client
      .from('silver_appointments')
      .select(selectCols)
      .eq(filterCol, filterVal)
      .range(0, 19);

    if (!error) {
      rows = Array.isArray(data) ? (data as unknown as AppointmentStatusRow[]) : [];
      lastError = null;
      break;
    }

    lastError = error.message || 'Unable to retrieve appointment status.';
    if (!/does not exist|42703|Could not find/i.test(lastError)) {
      break;
    }
  }

  if (lastError || rows === null) {
    return {
      metric: 'my_appointments',
      status: 'error',
      scope: 'self',
      table: 'public.silver_appointments',
      errorMessage: lastError || 'Appointment status query failed.',
      summaryLine:
        'Unable to retrieve your live appointment status from the hospital database right now.',
    };
  }

  const scopeLabel = user.role === 'doctor' ? 'Your Physician Schedule' : 'Your Patient Appointments';

  if (rows.length === 0) {
    return {
      metric: 'my_appointments',
      status: 'ok',
      scope: 'self',
      table: 'public.silver_appointments',
      data: {
        totalMatchingAppointments: 0,
        upcomingOrActiveCount: 0,
      },
      summaryLine: `**Appointment Status (${scopeLabel}):** No appointments are currently recorded in the hospital database under your account.`,
    };
  }

  // Sort most recent / upcoming dates first without mutating DB values
  const sorted = [...rows].sort((a, b) =>
    String(b.appointment_date || '').localeCompare(String(a.appointment_date || ''))
  );

  const activeCount = sorted.filter(
    (r) => r.status && ACTIVE_APPOINTMENT_STATUSES.includes(r.status as any)
  ).length;

  const missingFieldLabels = new Set<string>();
  const entrySummaries = sorted.slice(0, 3).map((apt) => {
    const idStr = apt.appointment_id?.trim() ? `#${apt.appointment_id.trim()}` : 'ID not recorded';
    const statusStr = apt.status?.trim() || 'status not recorded';
    const dateStr = apt.appointment_date?.trim() || 'date not recorded';
    const timeStr = apt.appointment_time?.trim() || null;
    const branchStr = apt.branch_name?.trim() || null;

    if (!apt.appointment_time?.trim()) missingFieldLabels.add('appointment time');
    if (!apt.status?.trim()) missingFieldLabels.add('status');
    if (!apt.appointment_date?.trim()) missingFieldLabels.add('appointment date');

    const details: string[] = [`${idStr}: **${statusStr}** on ${dateStr}`];
    if (timeStr) details.push(`at ${timeStr}`);
    if (branchStr) details.push(`(${branchStr})`);
    return details.join(' ');
  });

  const missingNote =
    missingFieldLabels.size > 0
      ? ` *(Some optional or unpopulated fields—${Array.from(missingFieldLabels).join(', ')}—are not recorded in the database.)*`
      : '';

  return {
    metric: 'my_appointments',
    status: 'ok',
    scope: 'self',
    table: 'public.silver_appointments',
    data: {
      totalMatchingAppointments: sorted.length,
      upcomingOrActiveCount: activeCount,
      latestAppointmentId: sorted[0]?.appointment_id?.trim() || null,
      latestAppointmentStatus: sorted[0]?.status?.trim() || null,
      latestAppointmentDate: sorted[0]?.appointment_date?.trim() || null,
    },
    summaryLine:
      `**Appointment Status (${scopeLabel}):** Found **${sorted.length.toLocaleString()}** recorded appointment${sorted.length === 1 ? '' : 's'} (**${activeCount.toLocaleString()}** scheduled/confirmed). ` +
      `Latest: ${entrySummaries.join('; ')}.${missingNote}`,
  };
}

async function queryStaffAssignedToDoctorsCount(
  client: SupabaseClient,
  scope: MetricAccessScope,
  user: VerifiedChatUserContext
): Promise<LiveMetricQueryOutcome> {
  const doctorFilterId = scope === 'self' && user.role === 'doctor' ? user.doctorId || null : null;

  let activeCountQuery = client
    .from('silver_staff_assignment')
    .select('assignment_id', { count: 'exact', head: true })
    .not('doctor_id', 'is', null)
    .in('assignment_status', [...ACTIVE_ASSIGNMENT_STATUSES]);

  let totalNonCancelledQuery = client
    .from('silver_staff_assignment')
    .select('assignment_id', { count: 'exact', head: true })
    .not('doctor_id', 'is', null)
    .neq('assignment_status', 'Cancelled');

  if (doctorFilterId) {
    activeCountQuery = activeCountQuery.eq('doctor_id', doctorFilterId);
    totalNonCancelledQuery = totalNonCancelledQuery.eq('doctor_id', doctorFilterId);
  }

  const [activeCountRes, nonCancelledCountRes] = await Promise.all([
    activeCountQuery,
    totalNonCancelledQuery,
  ]);

  if (
    activeCountRes.error ||
    nonCancelledCountRes.error ||
    activeCountRes.count === null ||
    activeCountRes.count === undefined ||
    nonCancelledCountRes.count === null ||
    nonCancelledCountRes.count === undefined
  ) {
    const errMsg =
      activeCountRes.error?.message ||
      nonCancelledCountRes.error?.message ||
      'Staff assignment query failed.';
    return {
      metric: 'staff_assigned_to_doctors',
      status: 'error',
      scope,
      table: 'public.silver_staff_assignment',
      errorMessage: errMsg,
      summaryLine:
        'Unable to retrieve live staff-to-doctor assignment counts from the hospital database right now.',
    };
  }

  const activeAssignments = activeCountRes.count;
  const nonCancelledAssignments = nonCancelledCountRes.count;

  let distinctActiveStaffCount = 0;
  let distinctActiveDoctorsCount = 0;

  if (activeAssignments > 0) {
    const activeRowsRes = await fetchPaginatedMinimalRows<{
      staff_id: string | null;
      doctor_id: string | null;
    }>((from, to) => {
      let q = client
        .from('silver_staff_assignment')
        .select('staff_id, doctor_id')
        .not('doctor_id', 'is', null)
        .in('assignment_status', [...ACTIVE_ASSIGNMENT_STATUSES])
        .range(from, to);
      if (doctorFilterId) q = q.eq('doctor_id', doctorFilterId);
      return q;
    });

    if (activeRowsRes.error) {
      return {
        metric: 'staff_assigned_to_doctors',
        status: 'error',
        scope,
        table: 'public.silver_staff_assignment',
        errorMessage: activeRowsRes.error,
        summaryLine:
          'Unable to retrieve live staff-to-doctor assignment counts from the hospital database right now.',
      };
    }

    distinctActiveStaffCount = new Set(
      activeRowsRes.rows.map((r) => r.staff_id).filter((id): id is string => Boolean(id))
    ).size;
    distinctActiveDoctorsCount = new Set(
      activeRowsRes.rows.map((r) => r.doctor_id).filter((id): id is string => Boolean(id))
    ).size;
  }

  const scopeLabel = doctorFilterId ? 'Assigned to You' : 'Hospital-Wide';

  const summaryLine =
    activeAssignments > 0
      ? `**Staff Assigned to Doctors (${scopeLabel}):** **${distinctActiveStaffCount.toLocaleString()}** distinct staff member${distinctActiveStaffCount === 1 ? '' : 's'} across **${activeAssignments.toLocaleString()}** active/scheduled doctor assignment${activeAssignments === 1 ? '' : 's'}${doctorFilterId ? '' : ` supporting **${distinctActiveDoctorsCount.toLocaleString()}** doctor${distinctActiveDoctorsCount === 1 ? '' : 's'}`} (${nonCancelledAssignments.toLocaleString()} total non-cancelled doctor assignment records on file).`
      : `**Staff Assigned to Doctors (${scopeLabel}):** **0** staff members have currently active/scheduled doctor assignments (${nonCancelledAssignments.toLocaleString()} historical non-cancelled doctor assignment record${nonCancelledAssignments === 1 ? '' : 's'} on file).`;

  return {
    metric: 'staff_assigned_to_doctors',
    status: 'ok',
    scope,
    table: 'public.silver_staff_assignment',
    data: {
      distinctActiveStaffAssigned: distinctActiveStaffCount,
      activeDoctorAssignments: activeAssignments,
      distinctDoctorsSupported: distinctActiveDoctorsCount,
      totalNonCancelledDoctorAssignments: nonCancelledAssignments,
    },
    summaryLine,
  };
}

async function queryRegisteredStaffCount(
  client: SupabaseClient
): Promise<LiveMetricQueryOutcome> {
  const [totalRes, activeRes] = await Promise.all([
    client.from('silver_staff').select('staff_id', { count: 'exact', head: true }),
    client
      .from('silver_staff')
      .select('staff_id', { count: 'exact', head: true })
      .eq('is_active', true),
  ]);

  if (
    totalRes.error ||
    activeRes.error ||
    totalRes.count === null ||
    totalRes.count === undefined ||
    activeRes.count === null ||
    activeRes.count === undefined
  ) {
    const errMsg = totalRes.error?.message || activeRes.error?.message || 'Staff count query failed.';
    return {
      metric: 'registered_staff',
      status: 'error',
      table: 'public.silver_staff',
      errorMessage: errMsg,
      summaryLine:
        'Unable to retrieve the live hospital staff count from the database right now.',
    };
  }

  return {
    metric: 'registered_staff',
    status: 'ok',
    scope: 'hospital',
    table: 'public.silver_staff',
    data: {
      totalRegisteredStaff: totalRes.count,
      activeStaff: activeRes.count,
    },
    summaryLine: `**Hospital Staff:** **${totalRes.count.toLocaleString()}** staff members are registered (**${activeRes.count.toLocaleString()}** active).`,
  };
}

/**
 * Executes all authorized live Supabase Silver queries for the detected intents.
 * Enforces server-side RBAC, handles database outages without fabricating counts,
 * and formats the response with an explicit "As of" hospital-local timestamp.
 */
export async function executeLiveHospitalQueries(
  client: SupabaseClient | null,
  metrics: LiveMetricIntent[],
  user: VerifiedChatUserContext,
  options?: { timezone?: string; referenceDate?: Date }
): Promise<LiveHospitalQueryBundle> {
  const clock = getHospitalClockSnapshot(options?.timezone, options?.referenceDate);
  const outcomes: LiveMetricQueryOutcome[] = [];

  for (const metric of metrics) {
    const authDecision = authorizeLiveMetric(metric, user);
    if (!authDecision.allowed) {
      outcomes.push({
        metric,
        status: 'denied',
        summaryLine: `**Access Restricted (${METRIC_LABELS[metric]}):** ${authDecision.reason}`,
      });
      continue;
    }

    if (!client) {
      outcomes.push({
        metric,
        status: 'error',
        errorMessage: 'Supabase PostgreSQL database connection is currently unavailable.',
        summaryLine: `**Live Data Unavailable (${METRIC_LABELS[metric]}):** The MediAI hospital database is currently unavailable, so I cannot provide a verified count right now.`,
      });
      continue;
    }

    try {
      let outcome: LiveMetricQueryOutcome;
      switch (metric) {
        case 'registered_patients':
          outcome = await queryRegisteredPatientsCount(client);
          break;
        case 'registered_doctors':
          outcome = await queryRegisteredDoctorsCount(client);
          break;
        case 'available_doctors':
          outcome = await queryAvailableDoctorsCount(client, clock);
          break;
        case 'todays_appointments':
          outcome = await queryTodaysAppointmentsCount(
            client,
            clock,
            authDecision.scope || 'hospital',
            user
          );
          break;
        case 'my_appointments':
          outcome = await queryMyAppointmentStatus(
            client,
            clock,
            authDecision.scope || 'self',
            user
          );
          break;
        case 'staff_assigned_to_doctors':
          outcome = await queryStaffAssignedToDoctorsCount(
            client,
            authDecision.scope || 'hospital',
            user
          );
          break;
        case 'registered_staff':
          outcome = await queryRegisteredStaffCount(client);
          break;
      }
      outcomes.push(outcome);
    } catch (err: any) {
      console.error(
        `[Hybrid RAG][Live DB] Query exception for metric=${metric}:`,
        err?.message || err
      );
      outcomes.push({
        metric,
        status: 'error',
        errorMessage: err?.message || 'Unexpected database query failure.',
        summaryLine: `**Live Data Unavailable (${METRIC_LABELS[metric]}):** A database query error occurred, so I cannot provide a verified count right now.`,
      });
    }
  }

  const hasAnySuccess = outcomes.some((o) => o.status === 'ok');
  const hasAnyError = outcomes.some((o) => o.status === 'error');
  const hasAnyDenied = outcomes.some((o) => o.status === 'denied');

  const lines: string[] = [];
  if (hasAnySuccess) {
    lines.push(`**Live Hospital Statistics** *(As of ${clock.asOfDisplay})*`);
  }
  for (const outcome of outcomes) {
    lines.push(`- ${outcome.summaryLine}`);
  }
  if (!hasAnySuccess && hasAnyError) {
    lines.push(`*(Checked as of ${clock.asOfDisplay} — no estimates or cached counts were used.)*`);
  }

  const sources: LiveMetricSource[] = [];
  const seenTables = new Set<string>();
  for (const outcome of outcomes) {
    if (outcome.status === 'ok' && outcome.table && !seenTables.has(outcome.table)) {
      seenTables.add(outcome.table);
      sources.push({
        source: 'Live Supabase Database',
        title: outcome.table,
        section: `Verified Live Query · As of ${clock.asOfDisplay}`,
      });
    }
  }

  return {
    asOfDisplay: clock.asOfDisplay,
    asOfIso: clock.asOfIso,
    hospitalTimezone: clock.timezone,
    hospitalDate: clock.dateStr,
    hospitalTime: clock.timeStr,
    outcomes,
    formattedReply: lines.join('\n'),
    sources,
    hasAnySuccess,
    hasAnyError,
    hasAnyDenied,
  };
}

/**
 * Combines live Supabase database query output with document-grounded RAG knowledge output
 * for hybrid questions, keeping live database results authoritative and blocking ungrounded filler.
 */
export function combineHybridResponses(
  liveBundle: LiveHospitalQueryBundle,
  ragAnswer: string | null,
  ragFallbackNote?: string
): string {
  const parts: string[] = [liveBundle.formattedReply];

  const cleanedRag = (ragAnswer || '').trim();
  const isUnhelpfulRag = !cleanedRag || isUnhelpfulRagAnswer(cleanedRag);

  if (!isUnhelpfulRag) {
    parts.push(`**Hospital Knowledge Base Guidance**\n${cleanedRag}`);
  } else if (ragFallbackNote) {
    parts.push(`**Hospital Knowledge Base Guidance**\n${ragFallbackNote}`);
  }

  return parts.join('\n\n');
}
