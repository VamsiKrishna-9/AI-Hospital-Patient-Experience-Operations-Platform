/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'crypto';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import type { AppointmentRecord, NotificationItem } from '../types/patient';
import type {
  DoctorRankingWeights,
  RankedDoctorCandidate,
  VoiceAgentIntent,
  VoiceBookingConfirmationSummary,
  VoiceBookingMessage,
  VoiceBookingRequirements,
  VoiceBookingSessionSnapshot,
  VoiceBookingTurnResponse,
} from '../types/voiceBooking';
import {
  DEFAULT_DOCTOR_RANKING_WEIGHTS,
  ParsedPatientUtterance,
  SilverDoctorRow,
  SilverFeedbackRow,
  VoiceBookingRepository,
  computeDoctorAvailableSlotsForDate,
  doesDoctorMatchSpecialty,
  formatDateForSpeech,
  formatSlotForSpeech,
  identifyCanonicalSpecialty,
  parseUtteranceWithAiAssist,
  rankDoctorCandidates,
  upsertPatientBookingNotification,
} from './voiceBookingEngine';
import {
  getHospitalTimezone,
  validateAppointmentDate,
  validateAppointmentTimeSlot,
} from './bookingValidation';

// ============================================================================
// EXPORTED NODE NAMES (ALL 13 REQUIRED WORKFLOW NODES)
// ============================================================================
export const VOICE_BOOKING_NODES = [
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
] as const;

export type VoiceBookingNodeName = (typeof VOICE_BOOKING_NODES)[number];

export function createEmptyRequirements(): VoiceBookingRequirements {
  return {
    specialty: null,
    department: null,
    appointmentDate: null,
    dateLabel: null,
    timePeriod: null,
    preferredTime: null,
    preferredTimeWindowStart: null,
    preferredTimeWindowEnd: null,
    preferredDoctorName: null,
    genderPreference: null,
    reason: null,
    consultationType: 'In-Person',
  };
}

// ============================================================================
// LANGGRAPH STATE ANNOTATION
// ============================================================================
const VoiceBookingStateAnnotation = Annotation.Root({
  sessionId: Annotation<string>(),
  patientId: Annotation<string>(),
  userId: Annotation<string>(),
  language: Annotation<string>(),
  utterance: Annotation<string>(),
  inputMode: Annotation<'voice' | 'text'>(),

  // Extracted & persisted structured requirements
  requirements: Annotation<VoiceBookingRequirements>(),
  parsed: Annotation<ParsedPatientUtterance | null>(),
  intent: Annotation<VoiceAgentIntent>(),
  missingFields: Annotation<string[]>(),

  // Candidate search, availability & ranking state
  rawDoctors: Annotation<SilverDoctorRow[]>(),
  matchedPreferredDoctor: Annotation<SilverDoctorRow | null>(),
  preferredDoctorUnavailableReason: Annotation<string | null>(),
  genderNotice: Annotation<string | null>(),
  feedbackRows: Annotation<SilverFeedbackRow[]>(),
  slotsByDoctorId: Annotation<Record<string, string[]>>(),
  rankedDoctors: Annotation<RankedDoctorCandidate[]>(),
  rejectedDoctorIds: Annotation<string[]>(),

  // Active selection & confirmation state
  recommendedDoctor: Annotation<RankedDoctorCandidate | null>(),
  alternativeDoctors: Annotation<RankedDoctorCandidate[]>(),
  selectedSlot: Annotation<string | null>(),
  awaitingConfirmation: Annotation<boolean>(),
  pendingConfirmation: Annotation<VoiceBookingConfirmationSummary | null>(),

  // Validation, execution, notification & completion
  validationValid: Annotation<boolean>(),
  validationError: Annotation<string | null>(),
  bookingConflict: Annotation<boolean>(),
  confirmedAppointment: Annotation<AppointmentRecord | null>(),
  notification: Annotation<NotificationItem | null>(),

  // Conversational output & trace
  stage: Annotation<VoiceBookingTurnResponse['stage']>(),
  reply: Annotation<string>(),
  spokenReply: Annotation<string>(),
  shouldContinueListening: Annotation<boolean>(),
  nodeTrace: Annotation<string[]>(),
});

type VoiceBookingGraphState = typeof VoiceBookingStateAnnotation.State;

export interface VoiceBookingRuntimeOptions {
  repository: VoiceBookingRepository;
  rankingWeights?: DoctorRankingWeights;
  hospitalTz?: string;
  referenceDate?: Date;
  skipLlm?: boolean;
}

// ============================================================================
// HELPER UTILITIES
// ============================================================================
function computeMissingFields(req: VoiceBookingRequirements): string[] {
  const missing: string[] = [];
  if (!req.specialty && !req.preferredDoctorName) {
    missing.push('department_or_specialty');
  }
  if (!req.appointmentDate) {
    missing.push('appointment_date');
  }
  if (!req.preferredTime && !req.timePeriod) {
    missing.push('time_preference');
  }
  return missing;
}

function findDoctorByName(
  doctors: SilverDoctorRow[],
  rawName: string
): SilverDoctorRow | null {
  const target = rawName.toLowerCase().replace(/^dr\.?\s*/i, '').trim();
  if (!target) return null;

  // 1. Exact or substring match
  const exact = doctors.find((d) =>
    d.doctor_name.toLowerCase().replace(/^dr\.?\s*/i, '').includes(target)
  );
  if (exact) return exact;

  // 2. Token match (e.g. last name match "Vance" -> "Dr. Marcus Vance, MD")
  const tokens = target.split(/\s+/).filter((t) => t.length >= 2);
  if (tokens.length === 0) return null;
  return (
    doctors.find((d) => {
      const normalized = d.doctor_name.toLowerCase();
      return tokens.every((tok) => normalized.includes(tok));
    }) || null
  );
}

function describeDoctorCredentials(doc: RankedDoctorCandidate): string {
  const parts: string[] = [];
  if (doc.rating !== null) {
    parts.push(`rated ${doc.rating.toFixed(1)} out of 5`);
  }
  if (doc.feedback_count > 0) {
    parts.push(`based on ${doc.feedback_count} verified patient ${doc.feedback_count === 1 ? 'review' : 'reviews'}`);
  }
  if (doc.experience_years !== null && doc.experience_years > 0) {
    parts.push(`with ${doc.experience_years} years of experience`);
  }
  if (parts.length === 0) {
    return `${doc.doctor_name}, specializing in ${doc.specialty}`;
  }
  return `${doc.doctor_name} (${doc.specialty}), ${parts.join(', ')}`;
}

// ============================================================================
// BUILD COMPILED LANGGRAPH STATEGRAPH WITH ALL 13 NAMED NODES
// ============================================================================
export function createVoiceBookingWorkflow(options: VoiceBookingRuntimeOptions) {
  const {
    repository,
    rankingWeights = DEFAULT_DOCTOR_RANKING_WEIGHTS,
    hospitalTz,
    referenceDate,
    skipLlm = false,
  } = options;

  const trace = (state: VoiceBookingGraphState, node: VoiceBookingNodeName) => [
    ...(state.nodeTrace || []),
    node,
  ];

  // --------------------------------------------------------------------------
  // NODE 1: understand_patient_request
  // --------------------------------------------------------------------------
  const understand_patient_request = async (state: VoiceBookingGraphState) => {
    const parsed = await parseUtteranceWithAiAssist(state.utterance, {
      awaitingConfirmation: state.awaitingConfirmation,
      hasRecommendedDoctor: Boolean(state.recommendedDoctor),
      currentRequirements: state.requirements,
      hospitalTz,
      referenceDate,
      skipLlm,
    });

    return {
      parsed,
      intent: parsed.intent,
      nodeTrace: trace(state, 'understand_patient_request'),
    };
  };

  // --------------------------------------------------------------------------
  // NODE 2: extract_requirements
  // Merges newly spoken requirements without overwriting existing fields unless
  // explicitly changed; handles doctor rejection & mid-conversation changes.
  // --------------------------------------------------------------------------
  const extract_requirements = async (state: VoiceBookingGraphState) => {
    const parsed = state.parsed;
    const prev = state.requirements || createEmptyRequirements();
    const nextReq: VoiceBookingRequirements = { ...prev };
    let rejectedDoctorIds = [...(state.rejectedDoctorIds || [])];
    let awaitingConfirmation = state.awaitingConfirmation;
    let recommendedDoctor = state.recommendedDoctor;
    let selectedSlot = state.selectedSlot;
    let pendingConfirmation = state.pendingConfirmation;
    let preferredDoctorUnavailableReason: string | null = null;
    let genderNotice: string | null = null;

    if (parsed) {
      let requirementsMutated = false;

      if (parsed.specialty && parsed.specialty !== prev.specialty) {
        nextReq.specialty = parsed.specialty;
        nextReq.department = parsed.specialty;
        // If specialty changed explicitly, clear previous doctor preference unless also named in this utterance
        if (!parsed.preferredDoctorName && prev.preferredDoctorName) {
          nextReq.preferredDoctorName = null;
        }
        requirementsMutated = true;
      }

      if (parsed.appointmentDate && parsed.appointmentDate !== prev.appointmentDate) {
        nextReq.appointmentDate = parsed.appointmentDate;
        nextReq.dateLabel = parsed.dateLabel || formatDateForSpeech(parsed.appointmentDate);
        requirementsMutated = true;
      }

      if (parsed.preferredTime) {
        nextReq.preferredTime = parsed.preferredTime;
        nextReq.timePeriod = parsed.timePeriod || prev.timePeriod;
        nextReq.preferredTimeWindowStart = parsed.preferredTimeWindowStart;
        nextReq.preferredTimeWindowEnd = parsed.preferredTimeWindowEnd;
        requirementsMutated = true;
      } else if (parsed.timePeriod) {
        nextReq.timePeriod = parsed.timePeriod;
        nextReq.preferredTime = null;
        nextReq.preferredTimeWindowStart = parsed.preferredTimeWindowStart;
        nextReq.preferredTimeWindowEnd = parsed.preferredTimeWindowEnd;
        requirementsMutated = true;
      }

      if (parsed.preferredDoctorName) {
        nextReq.preferredDoctorName = parsed.preferredDoctorName;
        // User explicitly asked for a specific doctor; allow re-evaluating previously skipped doctors if requested
        requirementsMutated = true;
      }

      if (parsed.genderPreference) {
        nextReq.genderPreference = parsed.genderPreference;
        requirementsMutated = true;
      }

      if (parsed.reason) {
        nextReq.reason = parsed.reason;
      }

      if (parsed.consultationType) {
        nextReq.consultationType = parsed.consultationType;
      }

      if (parsed.wantsAnotherDoctor) {
        if (recommendedDoctor && !rejectedDoctorIds.includes(recommendedDoctor.doctor_id)) {
          rejectedDoctorIds.push(recommendedDoctor.doctor_id);
        }
        // Clear preferred doctor name if patient rejected them
        nextReq.preferredDoctorName = null;
        awaitingConfirmation = false;
        recommendedDoctor = null;
        selectedSlot = null;
        pendingConfirmation = null;
      } else if (requirementsMutated) {
        // Any mid-conversation requirement change invalidates stale confirmation
        awaitingConfirmation = false;
        pendingConfirmation = null;
        if (parsed.appointmentDate || parsed.preferredTime || parsed.timePeriod || parsed.specialty || parsed.preferredDoctorName) {
          recommendedDoctor = null;
          selectedSlot = null;
        }
      }
    }

    const missingFields = computeMissingFields(nextReq);

    return {
      requirements: nextReq,
      missingFields,
      rejectedDoctorIds,
      awaitingConfirmation,
      recommendedDoctor,
      selectedSlot,
      pendingConfirmation,
      preferredDoctorUnavailableReason,
      genderNotice,
      validationValid: false,
      validationError: null,
      bookingConflict: false,
      nodeTrace: trace(state, 'extract_requirements'),
    };
  };

  // --------------------------------------------------------------------------
  // NODE 3: collect_missing_information
  // Handles:
  //   - Explicit booking decline / cancellation
  //   - Ambiguous confirmation (refuses to book, asks for clear yes/no)
  //   - Past date rejection
  //   - Asking ONLY for missing required fields (never repeating collected info)
  // --------------------------------------------------------------------------
  const collect_missing_information = async (state: VoiceBookingGraphState) => {
    const req = state.requirements;
    const parsed = state.parsed;

    // 1. Explicit decline while awaiting confirmation
    if (state.intent === 'decline_booking' || state.intent === 'cancel_flow') {
      const msg =
        'No problem at all — I have not booked that appointment. If you would like to choose a different doctor, date, or time, just let me know.';
      return {
        stage: 'declined' as const,
        awaitingConfirmation: false,
        pendingConfirmation: null,
        reply: msg,
        spokenReply: msg,
        shouldContinueListening: false,
        nodeTrace: trace(state, 'collect_missing_information'),
      };
    }

    // 2. Ambiguous confirmation guard: never book on "maybe" / "not sure"
    if (state.awaitingConfirmation && parsed?.isAmbiguousConfirmation && state.pendingConfirmation) {
      const pc = state.pendingConfirmation;
      const msg = `I want to be completely sure before reserving your slot with ${pc.doctorName} on ${formatDateForSpeech(pc.appointmentDate)} at ${formatSlotForSpeech(pc.appointmentTime)}. Please say "yes, confirm" to book it, or tell me if you want to change the doctor, date, or time.`;
      return {
        stage: 'awaiting_confirmation' as const,
        awaitingConfirmation: true,
        reply: msg,
        spokenReply: msg,
        shouldContinueListening: true,
        nodeTrace: trace(state, 'collect_missing_information'),
      };
    }

    // 3. Past date check in hospital timezone
    if (req.appointmentDate) {
      const dateCheck = validateAppointmentDate(req.appointmentDate, hospitalTz, referenceDate);
      if (!dateCheck.valid) {
        const cleanedReq: VoiceBookingRequirements = {
          ...req,
          appointmentDate: null,
          dateLabel: null,
        };
        const msg = `${dateCheck.message} What upcoming date would you prefer for your appointment?`;
        return {
          requirements: cleanedReq,
          missingFields: computeMissingFields(cleanedReq),
          stage: 'collecting_requirements' as const,
          reply: msg,
          spokenReply: msg,
          shouldContinueListening: true,
          nodeTrace: trace(state, 'collect_missing_information'),
        };
      }
    }

    // 4. Help intent
    if (state.intent === 'general_help') {
      const msg =
        'I can book your hospital appointment hands-free. Just tell me the department or doctor you need, your preferred date, and whether you prefer morning or afternoon.';
      return {
        stage: 'collecting_requirements' as const,
        reply: msg,
        spokenReply: msg,
        shouldContinueListening: true,
        nodeTrace: trace(state, 'collect_missing_information'),
      };
    }

    // 5. Ask ONLY for missing required fields
    const missing = state.missingFields;
    const ackParts: string[] = [];
    if (req.specialty) ackParts.push(req.specialty);
    else if (req.preferredDoctorName) ackParts.push(`Dr. ${req.preferredDoctorName}`);
    if (req.dateLabel) ackParts.push(`on ${req.dateLabel}`);
    if (req.preferredTime) ackParts.push(`at ${formatSlotForSpeech(req.preferredTime)}`);
    else if (req.timePeriod && req.timePeriod !== 'any') ackParts.push(`in the ${req.timePeriod}`);

    const ackPrefix = ackParts.length > 0 ? `Got it — ${ackParts.join(' ')}. ` : '';

    let question = '';
    if (missing.includes('department_or_specialty') && missing.includes('appointment_date') && missing.includes('time_preference')) {
      question = 'Which department or doctor would you like to see, and what date and time work best for you?';
    } else if (missing.includes('department_or_specialty') && missing.includes('appointment_date')) {
      question = 'Which medical department or doctor do you need, and what date would you prefer?';
    } else if (missing.includes('department_or_specialty') && missing.includes('time_preference')) {
      question = 'Which department or doctor would you like to see, and do you prefer morning or afternoon?';
    } else if (missing.includes('department_or_specialty')) {
      question = 'Which medical department or specialty would you like to book with?';
    } else if (missing.includes('appointment_date') && missing.includes('time_preference')) {
      question = 'What date and time of day work best for your visit?';
    } else if (missing.includes('appointment_date')) {
      question = 'What date would you like to schedule this appointment for?';
    } else if (missing.includes('time_preference')) {
      question = 'Do you prefer a morning or afternoon time slot, or a specific time?';
    } else {
      question = 'Could you share any additional preferences so I can find the best available doctor?';
    }

    const reply = `${ackPrefix}${question}`;
    return {
      stage: 'collecting_requirements' as const,
      reply,
      spokenReply: reply,
      shouldContinueListening: true,
      nodeTrace: trace(state, 'collect_missing_information'),
    };
  };

  // --------------------------------------------------------------------------
  // NODE 4: identify_specialty
  // Resolves canonical specialty from requirements, symptoms, or named doctor.
  // --------------------------------------------------------------------------
  const identify_specialty = async (state: VoiceBookingGraphState) => {
    const req = { ...state.requirements };

    if (req.specialty) {
      const canonical = identifyCanonicalSpecialty(req.specialty) || req.specialty;
      req.specialty = canonical;
      req.department = canonical;
    } else if (req.reason) {
      const inferred = identifyCanonicalSpecialty(req.reason);
      if (inferred) {
        req.specialty = inferred;
        req.department = inferred;
      }
    }

    return {
      requirements: req,
      nodeTrace: trace(state, 'identify_specialty'),
    };
  };

  // --------------------------------------------------------------------------
  // NODE 5: search_doctors
  // Queries live Supabase `silver_doctors` and `silver_feedback`.
  // Supports specific doctor lookup + same-specialty peer fallback.
  // Transparently handles gender preference without ever fabricating gender.
  // --------------------------------------------------------------------------
  const search_doctors = async (state: VoiceBookingGraphState) => {
    const req = { ...state.requirements };
    const allActiveDoctors = await repository.listActiveDoctors();

    let matchedPreferredDoctor: SilverDoctorRow | null = null;
    let preferredDoctorUnavailableReason: string | null = null;
    let genderNotice: string | null = null;
    let candidates: SilverDoctorRow[] = [];

    if (req.preferredDoctorName) {
      matchedPreferredDoctor = findDoctorByName(allActiveDoctors, req.preferredDoctorName);
      if (matchedPreferredDoctor) {
        // Fill specialty from the verified doctor record if patient only named the doctor
        if (!req.specialty) {
          const docSpec = matchedPreferredDoctor.specialization || matchedPreferredDoctor.specialty;
          if (docSpec) {
            req.specialty = docSpec;
            req.department = matchedPreferredDoctor.department_name || docSpec;
          }
        }
        // Include named doctor PLUS same-specialty peers in case the named doctor is unavailable
        const sameSpecPeers = allActiveDoctors.filter(
          (d) =>
            d.doctor_id !== matchedPreferredDoctor!.doctor_id &&
            doesDoctorMatchSpecialty(d, req.specialty)
        );
        candidates = [matchedPreferredDoctor, ...sameSpecPeers];
      } else {
        preferredDoctorUnavailableReason = `I couldn't find an active doctor named Dr. ${req.preferredDoctorName} in our hospital directory.`;
        // Fall back to specialty doctors if a specialty is known
        candidates = req.specialty
          ? allActiveDoctors.filter((d) => doesDoctorMatchSpecialty(d, req.specialty))
          : [];
      }
    } else if (req.specialty) {
      candidates = allActiveDoctors.filter((d) => doesDoctorMatchSpecialty(d, req.specialty));
    } else {
      candidates = allActiveDoctors;
    }

    // Gender preference: inspect ONLY real DB gender field if present — never fabricate!
    if (req.genderPreference && candidates.length > 0) {
      const hasGenderData = candidates.some(
        (d) => typeof d.gender === 'string' && d.gender.trim().length > 0
      );
      if (hasGenderData) {
        const genderFiltered = candidates.filter(
          (d) => (d.gender || '').trim().toLowerCase() === req.genderPreference
        );
        if (genderFiltered.length > 0) {
          candidates = genderFiltered;
        } else {
          genderNotice = `No ${req.genderPreference} doctors were found in ${req.specialty || 'that specialty'} on that date, so I am showing the highest-rated available specialist instead.`;
        }
      } else {
        genderNotice =
          'Our physician directory does not list doctor gender metadata, so I ranked available specialists strictly by verified specialty, availability, ratings, and experience.';
      }
    }

    const feedbackRows: SilverFeedbackRow[] =
      candidates.length > 0
        ? await repository.listFeedbackForDoctors(candidates.map((d) => d.doctor_id))
        : [];

    return {
      requirements: req,
      rawDoctors: candidates,
      matchedPreferredDoctor,
      preferredDoctorUnavailableReason,
      genderNotice,
      feedbackRows,
      nodeTrace: trace(state, 'search_doctors'),
    };
  };

  // --------------------------------------------------------------------------
  // NODE 6: check_availability
  // Queries live `silver_appointments` conflicts and evaluates each doctor's
  // real `availability` / `availability_schedule` + hospital working hours.
  // --------------------------------------------------------------------------
  const check_availability = async (state: VoiceBookingGraphState) => {
    const dateStr = state.requirements.appointmentDate;
    const doctors = state.rawDoctors || [];
    const slotsByDoctorId: Record<string, string[]> = {};

    if (!dateStr || doctors.length === 0) {
      return {
        slotsByDoctorId,
        nodeTrace: trace(state, 'check_availability'),
      };
    }

    const doctorIds = doctors.map((d) => d.doctor_id);
    const [doctorAppointments, patientAppointments] = await Promise.all([
      repository.listActiveAppointmentsOnDate(dateStr, doctorIds),
      repository.listPatientActiveAppointmentsOnDate(state.patientId, dateStr),
    ]);

    const bookedByDoctor = new Map<string, Set<string>>();
    for (const apt of doctorAppointments) {
      const timeKey = String(apt.appointment_time || '').slice(0, 5);
      if (!timeKey) continue;
      let set = bookedByDoctor.get(apt.doctor_id);
      if (!set) {
        set = new Set<string>();
        bookedByDoctor.set(apt.doctor_id, set);
      }
      set.add(timeKey);
    }

    const patientBookedTimes = new Set<string>(
      patientAppointments.map((a) => String(a.appointment_time || '').slice(0, 5)).filter(Boolean)
    );
    const patientBookedDoctorIds = new Set<string>(
      patientAppointments.map((a) => a.doctor_id)
    );

    for (const doc of doctors) {
      // Prevent recommending a doctor the patient already booked on the exact same date
      if (patientBookedDoctorIds.has(doc.doctor_id)) {
        slotsByDoctorId[doc.doctor_id] = [];
        continue;
      }

      const openSlots = computeDoctorAvailableSlotsForDate({
        doctor: doc,
        dateStr,
        doctorBookedTimes: bookedByDoctor.get(doc.doctor_id) || new Set<string>(),
        patientBookedTimes,
        hospitalTz,
        referenceDate,
      });
      slotsByDoctorId[doc.doctor_id] = openSlots;
    }

    return {
      slotsByDoctorId,
      nodeTrace: trace(state, 'check_availability'),
    };
  };

  // --------------------------------------------------------------------------
  // NODE 7: rank_doctors
  // Scores and sorts available doctors using configurable weights and real DB data.
  // --------------------------------------------------------------------------
  const rank_doctors = async (state: VoiceBookingGraphState) => {
    const slotsMap = new Map<string, string[]>(Object.entries(state.slotsByDoctorId || {}));
    const ranked = rankDoctorCandidates({
      doctors: state.rawDoctors || [],
      feedbackRows: state.feedbackRows || [],
      slotsByDoctorId: slotsMap,
      requirements: state.requirements,
      rejectedDoctorIds: state.rejectedDoctorIds || [],
      weights: rankingWeights,
    });

    return {
      rankedDoctors: ranked,
      nodeTrace: trace(state, 'rank_doctors'),
    };
  };

  // --------------------------------------------------------------------------
  // NODE 8: recommend_doctor
  // Selects the strongest available match (honoring explicit doctor request
  // when available, or explaining unavailability and offering alternatives).
  // --------------------------------------------------------------------------
  const recommend_doctor = async (state: VoiceBookingGraphState) => {
    const req = state.requirements;
    const ranked = state.rankedDoctors || [];
    const dateLabel = req.dateLabel || (req.appointmentDate ? formatDateForSpeech(req.appointmentDate) : 'your requested date');
    const availableRanked = ranked.filter((d) => d.available_slots.length > 0);

    // Handle validation/concurrency conflict re-entry
    if (state.bookingConflict || state.validationError) {
      // Re-fetch availability for the requested date to present fresh open slots
      const dateStr = req.appointmentDate;
      if (dateStr && state.recommendedDoctor) {
        const [docApts, patApts] = await Promise.all([
          repository.listActiveAppointmentsOnDate(dateStr, [state.recommendedDoctor.doctor_id]),
          repository.listPatientActiveAppointmentsOnDate(state.patientId, dateStr),
        ]);
        const freshDoc = await repository.getDoctorById(state.recommendedDoctor.doctor_id);
        const freshSlots = freshDoc
          ? computeDoctorAvailableSlotsForDate({
              doctor: freshDoc,
              dateStr,
              doctorBookedTimes: new Set(docApts.map((a) => String(a.appointment_time || '').slice(0, 5))),
              patientBookedTimes: new Set(patApts.map((a) => String(a.appointment_time || '').slice(0, 5))),
              hospitalTz,
              referenceDate,
            })
          : [];

        if (freshSlots.length > 0) {
          const nextSlot = freshSlots[0];
          const updatedDoc: RankedDoctorCandidate = {
            ...state.recommendedDoctor,
            available_slots: freshSlots,
            matching_slots: freshSlots,
            recommended_slot: nextSlot,
          };
          const notice = `${state.validationError || 'That time slot is no longer available.'} However, ${updatedDoc.doctor_name} still has an opening at ${formatSlotForSpeech(nextSlot)} on ${dateLabel}.`;
          return {
            recommendedDoctor: updatedDoc,
            selectedSlot: nextSlot,
            stage: 'awaiting_confirmation' as const,
            awaitingConfirmation: true,
            bookingConflict: false,
            validationError: null,
            reply: notice,
            spokenReply: notice,
            shouldContinueListening: true,
            nodeTrace: trace(state, 'recommend_doctor'),
          };
        }
      }

      const fallbackMsg = `${state.validationError || 'That slot is no longer available.'} Would you like to try a different time or date?`;
      return {
        recommendedDoctor: null,
        selectedSlot: null,
        pendingConfirmation: null,
        awaitingConfirmation: false,
        stage: 'unavailable' as const,
        bookingConflict: false,
        validationError: null,
        reply: fallbackMsg,
        spokenReply: fallbackMsg,
        shouldContinueListening: true,
        nodeTrace: trace(state, 'recommend_doctor'),
      };
    }

    // Case A: No available doctors at all for this specialty/date
    if (availableRanked.length === 0) {
      let msg = '';
      if (state.preferredDoctorUnavailableReason) {
        msg = `${state.preferredDoctorUnavailableReason} There are also no open ${req.specialty || ''} slots on ${dateLabel}. Would you like to check another date or specialty?`.replace(/\s+/g, ' ');
      } else if (state.matchedPreferredDoctor) {
        msg = `${state.matchedPreferredDoctor.doctor_name} has no available slots on ${dateLabel}, and no other ${req.specialty || 'matching'} specialists are free on that date. Would you like me to check a different date?`;
      } else if ((state.rejectedDoctorIds || []).length > 0) {
        msg = `There are no other available ${req.specialty || ''} doctors left on ${dateLabel}. Would you like to try another date or reconsider one of the previous options?`;
      } else {
        msg = `I checked live schedules for ${req.specialty || 'your requested department'} on ${dateLabel}, and no doctors have open slots that day. Would you like to check a different date?`;
      }

      return {
        recommendedDoctor: null,
        alternativeDoctors: [],
        selectedSlot: null,
        awaitingConfirmation: false,
        pendingConfirmation: null,
        stage: 'unavailable' as const,
        reply: msg,
        spokenReply: msg,
        shouldContinueListening: true,
        nodeTrace: trace(state, 'recommend_doctor'),
      };
    }

    // Case B: Patient requested a specific doctor by name
    let chosen: RankedDoctorCandidate = availableRanked[0];
    let explanationPrefix = '';

    if (state.matchedPreferredDoctor) {
      const preferredEntry = availableRanked.find(
        (d) => d.doctor_id === state.matchedPreferredDoctor!.doctor_id
      );

      if (preferredEntry && preferredEntry.recommended_slot) {
        chosen = preferredEntry;
        if (req.preferredTime && preferredEntry.matching_slots.length === 0) {
          explanationPrefix = `${preferredEntry.doctor_name} isn't free at ${formatSlotForSpeech(req.preferredTime)} on ${dateLabel}, but has an opening at ${formatSlotForSpeech(preferredEntry.recommended_slot)}. `;
        } else {
          explanationPrefix = `Good news — ${describeDoctorCredentials(preferredEntry)} is available on ${dateLabel}. `;
        }
      } else {
        // Preferred doctor has zero open slots on that date -> recommend strongest available peer
        chosen = availableRanked[0];
        explanationPrefix = `${state.matchedPreferredDoctor.doctor_name} is not available on ${dateLabel}. As the strongest available ${chosen.specialty} alternative, I recommend ${describeDoctorCredentials(chosen)}. `;
      }
    } else {
      // Intelligent recommendation mode
      chosen = availableRanked[0];
      const genderNote = state.genderNotice ? `${state.genderNotice} ` : '';
      const timeFallbackNote =
        (req.preferredTime || (req.timePeriod && req.timePeriod !== 'any')) &&
        chosen.matching_slots.length === 0 &&
        chosen.recommended_slot
          ? `There weren't exact openings in your preferred time window, so the closest available slot is ${formatSlotForSpeech(chosen.recommended_slot)}. `
          : '';
      const unfoundNote = state.preferredDoctorUnavailableReason
        ? `${state.preferredDoctorUnavailableReason} `
        : '';

      explanationPrefix = `${unfoundNote}${genderNote}I recommend ${describeDoctorCredentials(chosen)}. ${timeFallbackNote}`;
    }

    const alternatives = availableRanked
      .filter((d) => d.doctor_id !== chosen.doctor_id)
      .slice(0, 3);

    return {
      recommendedDoctor: chosen,
      alternativeDoctors: alternatives,
      selectedSlot: chosen.recommended_slot,
      stage: 'awaiting_confirmation' as const,
      reply: explanationPrefix.trim(),
      spokenReply: explanationPrefix.trim(),
      shouldContinueListening: true,
      nodeTrace: trace(state, 'recommend_doctor'),
    };
  };

  // --------------------------------------------------------------------------
  // NODE 9: collect_patient_confirmation
  // Summarizes exact appointment details and requests explicit verbal confirmation.
  // --------------------------------------------------------------------------
  const collect_patient_confirmation = async (state: VoiceBookingGraphState) => {
    const doc = state.recommendedDoctor;
    const slot = state.selectedSlot;
    const dateStr = state.requirements.appointmentDate;

    if (!doc || !slot || !dateStr) {
      return {
        awaitingConfirmation: false,
        pendingConfirmation: null,
        stage: 'unavailable' as const,
        nodeTrace: trace(state, 'collect_patient_confirmation'),
      };
    }

    const dateLabel = formatDateForSpeech(dateStr);
    const timeLabel = formatSlotForSpeech(slot);
    const reasonText = state.requirements.reason ? ` for ${state.requirements.reason}` : '';

    const summary: VoiceBookingConfirmationSummary = {
      doctorId: doc.doctor_id,
      doctorName: doc.doctor_name,
      specialty: doc.specialty,
      departmentName: doc.department_name,
      hospitalBranch: doc.hospital_branch,
      appointmentDate: dateStr,
      appointmentTime: slot,
      consultationType: state.requirements.consultationType || 'In-Person',
      reason: state.requirements.reason,
      rating: doc.rating,
      experienceYears: doc.experience_years,
      feedbackCount: doc.feedback_count,
    };

    const altNote =
      state.alternativeDoctors.length > 0
        ? ' You can say "yes, confirm" to book, or ask for another doctor.'
        : ' Would you like me to confirm and book this appointment?';

    const prefix = state.reply ? `${state.reply} ` : '';
    const fullReply = `${prefix}To confirm: an appointment with ${doc.doctor_name} in ${doc.specialty} on ${dateLabel} at ${timeLabel}${reasonText}.${altNote}`;

    return {
      awaitingConfirmation: true,
      pendingConfirmation: summary,
      stage: 'awaiting_confirmation' as const,
      reply: fullReply,
      spokenReply: fullReply,
      shouldContinueListening: true,
      nodeTrace: trace(state, 'collect_patient_confirmation'),
    };
  };

  // --------------------------------------------------------------------------
  // NODE 10: validate_booking
  // Server-side authoritative validation before any DB write:
  //   - Authenticated patientId present
  //   - Explicit unambiguous confirmation verified
  //   - Active doctor verified in DB
  //   - Date & time validated in hospital timezone
  //   - Live schedule & slot availability re-validated against silver_appointments
  // --------------------------------------------------------------------------
  const validate_booking = async (state: VoiceBookingGraphState) => {
    const pc = state.pendingConfirmation;

    if (!state.patientId) {
      return {
        validationValid: false,
        validationError: 'No verified patient identity found for this session.',
        nodeTrace: trace(state, 'validate_booking'),
      };
    }

    if (!state.awaitingConfirmation || !state.parsed?.isUnambiguousConfirmation || !pc) {
      return {
        validationValid: false,
        validationError: 'Explicit verbal confirmation is required before creating an appointment.',
        nodeTrace: trace(state, 'validate_booking'),
      };
    }

    // Re-validate date and time in hospital timezone
    const dateCheck = validateAppointmentDate(pc.appointmentDate, hospitalTz, referenceDate);
    if (!dateCheck.valid) {
      return {
        validationValid: false,
        validationError: dateCheck.message || 'Invalid appointment date.',
        nodeTrace: trace(state, 'validate_booking'),
      };
    }

    const timeCheck = validateAppointmentTimeSlot(
      pc.appointmentTime,
      pc.appointmentDate,
      hospitalTz,
      referenceDate
    );
    if (!timeCheck.valid) {
      return {
        validationValid: false,
        validationError: timeCheck.message || 'Invalid appointment time slot.',
        nodeTrace: trace(state, 'validate_booking'),
      };
    }

    // Verify active doctor & live slot availability directly against Supabase
    const doctor = await repository.getDoctorById(pc.doctorId);
    if (!doctor || doctor.is_active === false) {
      return {
        validationValid: false,
        validationError: `${pc.doctorName} is no longer accepting appointments.`,
        bookingConflict: true,
        nodeTrace: trace(state, 'validate_booking'),
      };
    }

    const [docApts, patApts] = await Promise.all([
      repository.listActiveAppointmentsOnDate(pc.appointmentDate, [pc.doctorId]),
      repository.listPatientActiveAppointmentsOnDate(state.patientId, pc.appointmentDate),
    ]);

    const openSlots = computeDoctorAvailableSlotsForDate({
      doctor,
      dateStr: pc.appointmentDate,
      doctorBookedTimes: new Set(docApts.map((a) => String(a.appointment_time || '').slice(0, 5))),
      patientBookedTimes: new Set(patApts.map((a) => String(a.appointment_time || '').slice(0, 5))),
      hospitalTz,
      referenceDate,
    });

    const normalizedSlot = timeCheck.normalizedTime;
    if (!openSlots.includes(normalizedSlot)) {
      return {
        validationValid: false,
        validationError: `The ${formatSlotForSpeech(normalizedSlot)} slot with ${pc.doctorName} on ${formatDateForSpeech(pc.appointmentDate)} was just taken or conflicts with an existing booking.`,
        bookingConflict: true,
        nodeTrace: trace(state, 'validate_booking'),
      };
    }

    return {
      validationValid: true,
      validationError: null,
      bookingConflict: false,
      nodeTrace: trace(state, 'validate_booking'),
    };
  };

  // --------------------------------------------------------------------------
  // NODE 11: execute_booking
  // Performs concurrency-safe insertion into public.silver_appointments
  // using authoritative server-derived patient_id.
  // --------------------------------------------------------------------------
  const execute_booking = async (state: VoiceBookingGraphState) => {
    const pc = state.pendingConfirmation;
    if (!pc || !state.validationValid) {
      return {
        confirmedAppointment: null,
        bookingConflict: true,
        validationError: 'Booking validation did not pass.',
        nodeTrace: trace(state, 'execute_booking'),
      };
    }

    // Idempotency check: never double-book if already booked in this session
    if (state.confirmedAppointment) {
      return {
        confirmedAppointment: state.confirmedAppointment,
        nodeTrace: trace(state, 'execute_booking'),
      };
    }

    const result = await repository.createAppointment({
      patientId: state.patientId,
      doctorId: pc.doctorId,
      appointmentDate: pc.appointmentDate,
      appointmentTime: pc.appointmentTime,
      consultationType: (pc.consultationType as any) || 'In-Person',
      reason: pc.reason || `Voice-booked ${pc.specialty} consultation`,
      notes: `Booked via MediAI Autonomous Voice Agent (Session ${state.sessionId})`,
    });

    if (!result.success || !result.appointment) {
      return {
        confirmedAppointment: null,
        bookingConflict: Boolean(result.conflict || result.duplicatePatientBooking),
        validationError: result.error || 'Could not complete booking due to a scheduling conflict.',
        nodeTrace: trace(state, 'execute_booking'),
      };
    }

    return {
      confirmedAppointment: result.appointment,
      awaitingConfirmation: false,
      bookingConflict: false,
      validationError: null,
      nodeTrace: trace(state, 'execute_booking'),
    };
  };

  // --------------------------------------------------------------------------
  // NODE 12: send_dashboard_notification
  // Creates a deduplicated patient dashboard notification keyed by appointment_id.
  // --------------------------------------------------------------------------
  const send_dashboard_notification = async (state: VoiceBookingGraphState) => {
    if (!state.confirmedAppointment) {
      return {
        notification: null,
        nodeTrace: trace(state, 'send_dashboard_notification'),
      };
    }

    const notification = upsertPatientBookingNotification(
      state.patientId,
      state.confirmedAppointment
    );

    return {
      notification,
      nodeTrace: trace(state, 'send_dashboard_notification'),
    };
  };

  // --------------------------------------------------------------------------
  // NODE 13: booking_completed
  // Produces final spoken & structured confirmation with real appointment ID.
  // --------------------------------------------------------------------------
  const booking_completed = async (state: VoiceBookingGraphState) => {
    const apt = state.confirmedAppointment;
    if (!apt) {
      const errMsg = 'Unable to confirm appointment creation. Please try again.';
      return {
        stage: 'unavailable' as const,
        reply: errMsg,
        spokenReply: errMsg,
        shouldContinueListening: false,
        nodeTrace: trace(state, 'booking_completed'),
      };
    }

    const dateLabel = formatDateForSpeech(apt.appointment_date);
    const timeLabel = formatSlotForSpeech(apt.appointment_time);
    const dept = apt.specialty || apt.specialization || apt.department_name || 'your department';

    const finalMsg = `Your appointment is confirmed! You are booked with ${apt.doctor_name} in ${dept} on ${dateLabel} at ${timeLabel}. Your appointment ID is ${apt.appointment_id}, and your Patient Dashboard has been updated.`;

    return {
      stage: 'booked' as const,
      awaitingConfirmation: false,
      pendingConfirmation: null,
      reply: finalMsg,
      spokenReply: finalMsg,
      shouldContinueListening: false,
      nodeTrace: trace(state, 'booking_completed'),
    };
  };

  // --------------------------------------------------------------------------
  // WIRE LANGGRAPH STATEGRAPH + CONDITIONAL ROUTING
  // --------------------------------------------------------------------------
  const workflow = new StateGraph(VoiceBookingStateAnnotation)
    .addNode('understand_patient_request', understand_patient_request)
    .addNode('extract_requirements', extract_requirements)
    .addNode('collect_missing_information', collect_missing_information)
    .addNode('identify_specialty', identify_specialty)
    .addNode('search_doctors', search_doctors)
    .addNode('check_availability', check_availability)
    .addNode('rank_doctors', rank_doctors)
    .addNode('recommend_doctor', recommend_doctor)
    .addNode('collect_patient_confirmation', collect_patient_confirmation)
    .addNode('validate_booking', validate_booking)
    .addNode('execute_booking', execute_booking)
    .addNode('send_dashboard_notification', send_dashboard_notification)
    .addNode('booking_completed', booking_completed)
    .addEdge(START, 'understand_patient_request')
    .addEdge('understand_patient_request', 'extract_requirements')
    .addConditionalEdges(
      'extract_requirements',
      (state: VoiceBookingGraphState) => {
        if (
          state.intent === 'confirm_booking' &&
          state.awaitingConfirmation &&
          state.pendingConfirmation &&
          state.parsed?.isUnambiguousConfirmation
        ) {
          return 'validate_booking';
        }
        if (
          state.intent === 'decline_booking' ||
          state.intent === 'cancel_flow' ||
          state.intent === 'general_help' ||
          (state.awaitingConfirmation && state.parsed?.isAmbiguousConfirmation)
        ) {
          return 'collect_missing_information';
        }
        // Reject past dates immediately before searching
        if (state.requirements.appointmentDate) {
          const check = validateAppointmentDate(
            state.requirements.appointmentDate,
            hospitalTz,
            referenceDate
          );
          if (!check.valid) {
            return 'collect_missing_information';
          }
        }
        if (state.missingFields.length > 0) {
          return 'collect_missing_information';
        }
        return 'identify_specialty';
      },
      {
        validate_booking: 'validate_booking',
        collect_missing_information: 'collect_missing_information',
        identify_specialty: 'identify_specialty',
      }
    )
    .addEdge('collect_missing_information', END)
    .addEdge('identify_specialty', 'search_doctors')
    .addConditionalEdges(
      'search_doctors',
      (state: VoiceBookingGraphState) => {
        if (!state.rawDoctors || state.rawDoctors.length === 0) {
          return 'recommend_doctor';
        }
        return 'check_availability';
      },
      {
        check_availability: 'check_availability',
        recommend_doctor: 'recommend_doctor',
      }
    )
    .addEdge('check_availability', 'rank_doctors')
    .addEdge('rank_doctors', 'recommend_doctor')
    .addConditionalEdges(
      'recommend_doctor',
      (state: VoiceBookingGraphState) => {
        if (
          state.stage === 'awaiting_confirmation' &&
          state.recommendedDoctor &&
          state.selectedSlot
        ) {
          return 'collect_patient_confirmation';
        }
        return END;
      },
      {
        collect_patient_confirmation: 'collect_patient_confirmation',
        [END]: END,
      }
    )
    .addEdge('collect_patient_confirmation', END)
    .addConditionalEdges(
      'validate_booking',
      (state: VoiceBookingGraphState) => {
        if (state.validationValid) {
          return 'execute_booking';
        }
        return 'recommend_doctor';
      },
      {
        execute_booking: 'execute_booking',
        recommend_doctor: 'recommend_doctor',
      }
    )
    .addConditionalEdges(
      'execute_booking',
      (state: VoiceBookingGraphState) => {
        if (state.confirmedAppointment) {
          return 'send_dashboard_notification';
        }
        return 'recommend_doctor';
      },
      {
        send_dashboard_notification: 'send_dashboard_notification',
        recommend_doctor: 'recommend_doctor',
      }
    )
    .addEdge('send_dashboard_notification', 'booking_completed')
    .addEdge('booking_completed', END);

  return workflow.compile();
}

// ============================================================================
// SERVER-SIDE PATIENT-OWNED SESSION MANAGER
// Enforces strict patientId + userId ownership on every turn & lookup.
// ============================================================================
interface StoredVoiceBookingSession {
  sessionId: string;
  patientId: string;
  userId: string;
  language: string;
  requirements: VoiceBookingRequirements;
  rejectedDoctorIds: string[];
  recommendedDoctor: RankedDoctorCandidate | null;
  alternativeDoctors: RankedDoctorCandidate[];
  selectedSlot: string | null;
  awaitingConfirmation: boolean;
  pendingConfirmation: VoiceBookingConfirmationSummary | null;
  confirmedAppointment: AppointmentRecord | null;
  stage: VoiceBookingTurnResponse['stage'];
  messages: VoiceBookingMessage[];
  createdAt: string;
  updatedAt: string;
}

const SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour
const voiceSessions = new Map<string, StoredVoiceBookingSession>();

function pruneExpiredSessions(): void {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [id, sess] of voiceSessions.entries()) {
    if (new Date(sess.updatedAt).getTime() < cutoff) {
      voiceSessions.delete(id);
    }
  }
}

export function createVoiceBookingSession(params: {
  patientId: string;
  userId: string;
  language?: string;
}): { session: VoiceBookingSessionSnapshot; greeting: string } {
  pruneExpiredSessions();
  const sessionId = `vb-${crypto.randomUUID()}`;
  const language = (params.language || 'en-US').trim() || 'en-US';
  const nowIso = new Date().toISOString();
  const greeting =
    'Hello! I am your MediAI Voice Booking Assistant. Tell me which department or doctor you would like to see, along with your preferred date and time.';

  const stored: StoredVoiceBookingSession = {
    sessionId,
    patientId: params.patientId,
    userId: params.userId,
    language,
    requirements: createEmptyRequirements(),
    rejectedDoctorIds: [],
    recommendedDoctor: null,
    alternativeDoctors: [],
    selectedSlot: null,
    awaitingConfirmation: false,
    pendingConfirmation: null,
    confirmedAppointment: null,
    stage: 'collecting_requirements',
    messages: [
      {
        id: `vb-msg-${Date.now()}`,
        sender: 'assistant',
        text: greeting,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      },
    ],
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  voiceSessions.set(sessionId, stored);

  return {
    session: toSessionSnapshot(stored),
    greeting,
  };
}

export function getOwnedVoiceBookingSession(
  sessionId: string,
  owner: { patientId: string; userId: string }
): { status: 'ok'; session: VoiceBookingSessionSnapshot } | { status: 'not_found' | 'forbidden' } {
  const stored = voiceSessions.get(sessionId);
  if (!stored) return { status: 'not_found' };
  if (stored.patientId !== owner.patientId || stored.userId !== owner.userId) {
    return { status: 'forbidden' };
  }
  return { status: 'ok', session: toSessionSnapshot(stored) };
}

export function deleteOwnedVoiceBookingSession(
  sessionId: string,
  owner: { patientId: string; userId: string }
): { status: 'ok' | 'not_found' | 'forbidden' } {
  const stored = voiceSessions.get(sessionId);
  if (!stored) return { status: 'not_found' };
  if (stored.patientId !== owner.patientId || stored.userId !== owner.userId) {
    return { status: 'forbidden' };
  }
  voiceSessions.delete(sessionId);
  return { status: 'ok' };
}

export function clearAllVoiceBookingSessionsForTest(): void {
  voiceSessions.clear();
}

function toSessionSnapshot(s: StoredVoiceBookingSession): VoiceBookingSessionSnapshot {
  return {
    sessionId: s.sessionId,
    language: s.language,
    stage: s.stage,
    requirements: s.requirements,
    recommendedDoctor: s.recommendedDoctor,
    alternativeDoctors: s.alternativeDoctors,
    pendingConfirmation: s.pendingConfirmation,
    confirmedAppointment: s.confirmedAppointment,
    messages: s.messages,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

/**
 * Executes a single conversational turn through the compiled LangGraph workflow
 * for a strictly authenticated & verified patient session.
 */
export async function runVoiceBookingTurn(params: {
  sessionId: string;
  patientId: string;
  userId: string;
  utterance: string;
  inputMode?: 'voice' | 'text';
  language?: string;
  options: VoiceBookingRuntimeOptions;
}): Promise<
  | { status: 'ok'; response: VoiceBookingTurnResponse }
  | { status: 'not_found' | 'forbidden' | 'invalid'; message: string }
> {
  const cleanUtterance = (params.utterance || '').trim();
  if (!cleanUtterance) {
    return { status: 'invalid', message: 'Please speak or enter a message.' };
  }
  if (cleanUtterance.length > 1500) {
    return { status: 'invalid', message: 'Message exceeds maximum allowed length of 1500 characters.' };
  }

  let stored = voiceSessions.get(params.sessionId);
  if (!stored) {
    return { status: 'not_found', message: 'Voice booking session not found or expired.' };
  }
  if (stored.patientId !== params.patientId || stored.userId !== params.userId) {
    return { status: 'forbidden', message: 'Access denied: This voice booking session belongs to another patient.' };
  }

  // If the previous booking already completed and the patient starts a new request, reset cleanly
  if (stored.confirmedAppointment) {
    stored.requirements = createEmptyRequirements();
    stored.rejectedDoctorIds = [];
    stored.recommendedDoctor = null;
    stored.alternativeDoctors = [];
    stored.selectedSlot = null;
    stored.awaitingConfirmation = false;
    stored.pendingConfirmation = null;
    stored.confirmedAppointment = null;
    stored.stage = 'collecting_requirements';
  }

  if (params.language && params.language.trim()) {
    stored.language = params.language.trim();
  }

  const graph = createVoiceBookingWorkflow(params.options);

  const finalState = await graph.invoke({
    sessionId: stored.sessionId,
    patientId: stored.patientId,
    userId: stored.userId,
    language: stored.language,
    utterance: cleanUtterance,
    inputMode: params.inputMode || 'voice',
    requirements: stored.requirements,
    parsed: null,
    intent: 'provide_info',
    missingFields: [],
    rawDoctors: [],
    matchedPreferredDoctor: null,
    preferredDoctorUnavailableReason: null,
    genderNotice: null,
    feedbackRows: [],
    slotsByDoctorId: {},
    rankedDoctors: [],
    rejectedDoctorIds: stored.rejectedDoctorIds,
    recommendedDoctor: stored.recommendedDoctor,
    alternativeDoctors: stored.alternativeDoctors,
    selectedSlot: stored.selectedSlot,
    awaitingConfirmation: stored.awaitingConfirmation,
    pendingConfirmation: stored.pendingConfirmation,
    validationValid: false,
    validationError: null,
    bookingConflict: false,
    confirmedAppointment: stored.confirmedAppointment,
    notification: null,
    stage: stored.stage,
    reply: '',
    spokenReply: '',
    shouldContinueListening: true,
    nodeTrace: [],
  });

  // Persist updated state back to owned session
  const timeLabel = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  stored.requirements = finalState.requirements;
  stored.rejectedDoctorIds = finalState.rejectedDoctorIds;
  stored.recommendedDoctor = finalState.recommendedDoctor;
  stored.alternativeDoctors = finalState.alternativeDoctors;
  stored.selectedSlot = finalState.selectedSlot;
  stored.awaitingConfirmation = finalState.awaitingConfirmation;
  stored.pendingConfirmation = finalState.pendingConfirmation;
  stored.confirmedAppointment = finalState.confirmedAppointment;
  stored.stage = finalState.stage;
  stored.updatedAt = new Date().toISOString();

  stored.messages.push(
    {
      id: `vb-pat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      sender: 'patient',
      text: cleanUtterance,
      timestamp: timeLabel,
      inputMode: params.inputMode || 'voice',
    },
    {
      id: `vb-ai-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      sender: 'assistant',
      text: finalState.reply,
      timestamp: timeLabel,
      nodeTrace: finalState.nodeTrace,
    }
  );

  // Keep last 40 messages in session memory
  if (stored.messages.length > 40) {
    stored.messages = stored.messages.slice(-40);
  }

  return {
    status: 'ok',
    response: {
      success: true,
      sessionId: stored.sessionId,
      language: stored.language,
      reply: finalState.reply,
      spokenReply: finalState.spokenReply || finalState.reply,
      stage: finalState.stage,
      intent: finalState.intent,
      requirements: finalState.requirements,
      missingFields: finalState.missingFields,
      recommendedDoctor: finalState.recommendedDoctor,
      alternativeDoctors: finalState.alternativeDoctors,
      pendingConfirmation: finalState.pendingConfirmation,
      confirmedAppointment: finalState.confirmedAppointment,
      notification: finalState.notification,
      nodeTrace: finalState.nodeTrace,
      shouldContinueListening: finalState.shouldContinueListening,
    },
  };
}
