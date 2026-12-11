/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AppointmentRecord, NotificationItem } from './patient';

export type VoiceAgentIntent =
  | 'booking_request'
  | 'provide_info'
  | 'request_recommendation'
  | 'select_doctor'
  | 'reject_doctor'
  | 'change_requirements'
  | 'confirm_booking'
  | 'decline_booking'
  | 'cancel_flow'
  | 'general_help';

export type TimePreferencePeriod = 'morning' | 'afternoon' | 'evening' | 'any';

export interface VoiceBookingRequirements {
  specialty: string | null;
  department: string | null;
  appointmentDate: string | null; // YYYY-MM-DD in hospital timezone
  dateLabel: string | null; // Human readable label e.g. "Friday, Dec 12, 2026"
  timePeriod: TimePreferencePeriod | null;
  preferredTime: string | null; // Exact HH:MM if specified (e.g. "10:30")
  preferredTimeWindowStart: string | null; // HH:MM
  preferredTimeWindowEnd: string | null; // HH:MM
  preferredDoctorName: string | null;
  genderPreference: 'female' | 'male' | null;
  reason: string | null;
  consultationType: 'In-Person' | 'Online' | 'Video' | 'Telehealth';
}

export interface RankedDoctorCandidate {
  doctor_id: string;
  doctor_name: string;
  specialty: string;
  department_name: string;
  qualification: string;
  experience_years: number | null;
  hospital_branch: string;
  consultation_fee: number | null;
  availability_schedule: string;
  rating: number | null; // Verified DB rating (silver_doctors.rating or aggregated silver_feedback)
  feedback_count: number; // Verified count from silver_feedback
  positive_feedback_ratio: number | null; // Verified ratio from silver_feedback when available
  gender?: string | null; // Only populated if present in DB schema
  available_slots: string[]; // Verified open HH:MM slots for requested date
  matching_slots: string[]; // Slots matching requested time window/preference
  recommended_slot: string | null;
  score: number; // Configurable weighted recommendation score (0-100)
  score_breakdown: {
    specialtyMatch: number;
    availabilityFit: number;
    ratingScore: number;
    experienceScore: number;
    feedbackVolumeScore: number;
  };
}

export interface DoctorRankingWeights {
  specialtyMatch: number;
  availabilityFit: number;
  ratingScore: number;
  experienceScore: number;
  feedbackVolumeScore: number;
}

export interface VoiceBookingMessage {
  id: string;
  sender: 'patient' | 'assistant';
  text: string;
  timestamp: string;
  inputMode?: 'voice' | 'text';
  nodeTrace?: string[];
}

export interface VoiceBookingConfirmationSummary {
  doctorId: string;
  doctorName: string;
  specialty: string;
  departmentName: string;
  hospitalBranch: string;
  appointmentDate: string;
  appointmentTime: string;
  consultationType: string;
  reason: string | null;
  rating: number | null;
  experienceYears: number | null;
  feedbackCount: number;
}

export interface VoiceBookingTurnResponse {
  success: boolean;
  sessionId: string;
  language: string;
  reply: string;
  spokenReply: string;
  stage:
    | 'collecting_requirements'
    | 'recommending_doctor'
    | 'awaiting_confirmation'
    | 'booked'
    | 'declined'
    | 'unavailable';
  intent: VoiceAgentIntent;
  requirements: VoiceBookingRequirements;
  missingFields: string[];
  recommendedDoctor: RankedDoctorCandidate | null;
  alternativeDoctors: RankedDoctorCandidate[];
  pendingConfirmation: VoiceBookingConfirmationSummary | null;
  confirmedAppointment: AppointmentRecord | null;
  notification: NotificationItem | null;
  nodeTrace: string[];
  shouldContinueListening: boolean;
  message?: string;
}

export interface VoiceBookingSessionSnapshot {
  sessionId: string;
  language: string;
  stage: VoiceBookingTurnResponse['stage'];
  requirements: VoiceBookingRequirements;
  recommendedDoctor: RankedDoctorCandidate | null;
  alternativeDoctors: RankedDoctorCandidate[];
  pendingConfirmation: VoiceBookingConfirmationSummary | null;
  confirmedAppointment: AppointmentRecord | null;
  messages: VoiceBookingMessage[];
  createdAt: string;
  updatedAt: string;
}
