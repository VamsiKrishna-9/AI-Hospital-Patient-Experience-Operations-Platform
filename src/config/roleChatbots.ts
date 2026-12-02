/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Distinct Role-Specific AI Chatbot Profiles for MediAI.
 * Each authenticated hospital role (Patient, Doctor, Staff, Admin) receives its own
 * chatbot identity, welcome message, suggested questions, visual accent, and isolated
 * conversation space — while server-side authentication strictly enforces actual RAG
 * category permissions and live database access.
 */

import type { HospitalRole } from '../types/auth';

export type AssistantRoleKey = HospitalRole | 'guest';

export interface RoleChatbotProfile {
  role: AssistantRoleKey;
  name: string;
  shortLabel: string;
  subtitle: string;
  welcomeHeading: string;
  welcomeMessage: string;
  placeholder: string;
  knowledgeScopeNote: string;
  headerGradientClass: string;
  launcherGradientClass: string;
  launcherTextClass: string;
  userBubbleGradientClass: string;
  accentBorderClass: string;
  suggestedQuestions: string[];
}

export const ROLE_CHATBOT_PROFILES: Record<AssistantRoleKey, RoleChatbotProfile> = {
  patient: {
    role: 'patient',
    name: 'Patient AI Assistant',
    shortLabel: 'Patient AI',
    subtitle: 'Appointments, Visit Prep & Care Guide',
    welcomeHeading: 'Hello, how can I help with your care?',
    welcomeMessage:
      'Ask about booking or managing appointments, checking available doctors, preparing for visits, or hospital patient policies.',
    placeholder: 'Ask Patient AI about appointments, visits, or doctors...',
    knowledgeScopeNote: 'Patients & Common hospital guides · Your schedule & doctor availability',
    headerGradientClass: 'from-[#08444B] via-[#0B6470] to-[#0B7F8F]',
    launcherGradientClass: 'from-[#00C9A7] to-[#00D4FF]',
    launcherTextClass: 'text-[#06131F]',
    userBubbleGradientClass: 'from-[#0B7E74] to-[#0B6D93]',
    accentBorderClass: 'border-[#00C9A7]/25',
    suggestedQuestions: [
      'How can patients book appointments?',
      'How many doctors are available?',
      'How many appointments are scheduled today?',
      'What are the hospital visiting hours and check-in guidelines?',
    ],
  },
  doctor: {
    role: 'doctor',
    name: 'Doctor AI Assistant',
    shortLabel: 'Doctor AI',
    subtitle: 'Clinical Workflows & Physician Support',
    welcomeHeading: 'Doctor AI Assistant ready',
    welcomeMessage:
      'Access physician protocols, clinical documentation guidelines, your daily appointment schedule, and assigned support staff.',
    placeholder: 'Ask Doctor AI about clinical workflows, schedules, or staff...',
    knowledgeScopeNote: 'Doctors & Common clinical guides · Your schedule & assigned staff',
    headerGradientClass: 'from-[#0B2C59] via-[#0E4A7B] to-[#0C6E99]',
    launcherGradientClass: 'from-[#38BDF8] to-[#22D3EE]',
    launcherTextClass: 'text-[#06131F]',
    userBubbleGradientClass: 'from-[#0F5E9C] to-[#0B7A9E]',
    accentBorderClass: 'border-sky-400/25',
    suggestedQuestions: [
      'What are the responsibilities of doctors?',
      'How many appointments are scheduled today?',
      'How many staff members are assigned to doctors?',
      'How many doctors are available?',
    ],
  },
  staff: {
    role: 'staff',
    name: 'Staff AI Assistant',
    shortLabel: 'Staff AI',
    subtitle: 'Care Operations & Shift Coordination',
    welcomeHeading: 'Staff AI Assistant ready',
    welcomeMessage:
      'Find hospital staff SOPs, triage and coordination guidelines, live staff-to-doctor assignments, and daily appointment counts.',
    placeholder: 'Ask Staff AI about operations, assignments, or SOPs...',
    knowledgeScopeNote: 'Staff & Common operational guides · Daily appointments & staffing',
    headerGradientClass: 'from-[#1B2B5E] via-[#1B4A73] to-[#0F697D]',
    launcherGradientClass: 'from-[#2DD4BF] to-[#60A5FA]',
    launcherTextClass: 'text-[#06131F]',
    userBubbleGradientClass: 'from-[#1D5B8A] to-[#0F766E]',
    accentBorderClass: 'border-teal-400/25',
    suggestedQuestions: [
      'What are the responsibilities of hospital staff?',
      'How many staff members are assigned to doctors?',
      'How many appointments are scheduled today?',
      'How many doctors are available?',
    ],
  },
  admin: {
    role: 'admin',
    name: 'Admin AI Assistant',
    shortLabel: 'Admin AI',
    subtitle: 'Hospital Operations, Governance & Analytics',
    welcomeHeading: 'Admin AI Assistant ready',
    welcomeMessage:
      'Query hospital-wide live metrics and search across Patients, Doctors, Staff, Common, and Admin governance knowledge.',
    placeholder: 'Ask Admin AI about hospital counts, governance, or policies...',
    knowledgeScopeNote: 'All 5 knowledge categories · Live hospital-wide database analytics',
    headerGradientClass: 'from-[#102544] via-[#134E5E] to-[#0E7490]',
    launcherGradientClass: 'from-[#34D399] to-[#06B6D4]',
    launcherTextClass: 'text-[#06131F]',
    userBubbleGradientClass: 'from-[#0D6E6E] to-[#0E5A8A]',
    accentBorderClass: 'border-emerald-400/25',
    suggestedQuestions: [
      'How many patients are registered in the hospital?',
      'How many doctors are registered?',
      'What is the purpose and scope of Admin?',
      'What are the responsibilities of doctors?',
    ],
  },
  guest: {
    role: 'guest',
    name: 'MediAI Hospital Guide',
    shortLabel: 'Hospital Guide',
    subtitle: 'Public Directory & General Information',
    welcomeHeading: 'Welcome to MediAI Hospital',
    welcomeMessage:
      'Ask general hospital questions or check doctor availability. Sign in to access your dedicated Patient, Doctor, Staff, or Admin AI Assistant.',
    placeholder: 'Ask general hospital questions...',
    knowledgeScopeNote: 'Common hospital guide · Sign in for role-specific assistance',
    headerGradientClass: 'from-[#0A3D4C] via-[#0B5E6D] to-[#0B7A91]',
    launcherGradientClass: 'from-[#00C9A7] to-[#00D4FF]',
    launcherTextClass: 'text-[#06131F]',
    userBubbleGradientClass: 'from-[#0B7E74] to-[#0B6D93]',
    accentBorderClass: 'border-[#00C9A7]/20',
    suggestedQuestions: [
      'How many doctors are available?',
      'How many doctors are registered?',
      'What are the hospital visiting hours?',
    ],
  },
};

export function getRoleChatbotProfile(role?: string | null): RoleChatbotProfile {
  const normalized = (role || '').toLowerCase().trim();
  if (normalized === 'patient') return ROLE_CHATBOT_PROFILES.patient;
  if (normalized === 'doctor') return ROLE_CHATBOT_PROFILES.doctor;
  if (normalized === 'staff' || normalized === 'nurse') return ROLE_CHATBOT_PROFILES.staff;
  if (normalized === 'admin' || normalized === 'administrator' || normalized === 'super_admin') {
    return ROLE_CHATBOT_PROFILES.admin;
  }
  return ROLE_CHATBOT_PROFILES.guest;
}
