/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Dedicated Patient AI Assistant Experience
 * - Scoped exclusively to the Patient dashboard and verified Patient role.
 * - Server enforces patients + common RAG categories and patient-authorized live DB access.
 * - Maintains an isolated conversation list owned by the signed-in patient account.
 */

import React from 'react';
import { AiHospitalAssistant } from '../AiHospitalAssistant';
import { AiHospitalAssistantLauncher } from '../AiHospitalAssistantLauncher';
import type { AuthUser } from '../../types/auth';

interface PatientAiAssistantProps {
  user?: AuthUser | null;
  mode?: 'floating' | 'fullpage';
  isOpen?: boolean;
  onClose?: () => void;
  onMinimize?: () => void;
  onOpenBookingWizard?: () => void;
  onNavigateTab?: (tab: string) => void;
  onRemoveChatbot?: () => void;
}

export const PatientAiAssistant: React.FC<PatientAiAssistantProps> = ({
  user,
  ...props
}) => {
  return (
    <AiHospitalAssistant
      key={`patient-ai-${user?.id || 'unauth'}`}
      user={user}
      assistantRole="patient"
      {...props}
    />
  );
};

interface PatientAiAssistantLauncherProps {
  user?: AuthUser | null;
  onOpenBookingWizard?: () => void;
  onNavigateTab?: (tab: string) => void;
  onDisabledStateChange?: (enabled: boolean) => void;
}

export const PatientAiAssistantLauncher: React.FC<PatientAiAssistantLauncherProps> = ({
  user,
  ...props
}) => {
  return (
    <AiHospitalAssistantLauncher
      key={`patient-ai-launcher-${user?.id || 'unauth'}`}
      user={user}
      assistantRole="patient"
      {...props}
    />
  );
};
