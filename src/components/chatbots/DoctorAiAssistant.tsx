/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Dedicated Doctor AI Assistant Experience
 * - Scoped exclusively to the Doctor dashboard and verified Doctor role.
 * - Server enforces doctors + common RAG categories and physician-authorized live DB access.
 * - Maintains an isolated conversation list owned by the signed-in doctor account.
 */

import React from 'react';
import { AiHospitalAssistant } from '../AiHospitalAssistant';
import { AiHospitalAssistantLauncher } from '../AiHospitalAssistantLauncher';
import type { AuthUser } from '../../types/auth';

interface DoctorAiAssistantProps {
  user?: AuthUser | null;
  mode?: 'floating' | 'fullpage';
  isOpen?: boolean;
  onClose?: () => void;
  onMinimize?: () => void;
  onNavigateTab?: (tab: string) => void;
}

export const DoctorAiAssistant: React.FC<DoctorAiAssistantProps> = ({
  user,
  ...props
}) => {
  return (
    <AiHospitalAssistant
      key={`doctor-ai-${user?.id || 'unauth'}`}
      user={user}
      assistantRole="doctor"
      {...props}
    />
  );
};

interface DoctorAiAssistantLauncherProps {
  user?: AuthUser | null;
  onNavigateTab?: (tab: string) => void;
  onDisabledStateChange?: (enabled: boolean) => void;
}

export const DoctorAiAssistantLauncher: React.FC<DoctorAiAssistantLauncherProps> = ({
  user,
  ...props
}) => {
  return (
    <AiHospitalAssistantLauncher
      key={`doctor-ai-launcher-${user?.id || 'unauth'}`}
      user={user}
      assistantRole="doctor"
      {...props}
    />
  );
};
