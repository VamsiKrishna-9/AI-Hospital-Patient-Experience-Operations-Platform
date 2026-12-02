/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Dedicated Staff AI Assistant Experience
 * - Scoped exclusively to the Staff dashboard and verified Staff role.
 * - Server enforces staff + common RAG categories and operational live DB access.
 * - Maintains an isolated conversation list owned by the signed-in staff account.
 */

import React from 'react';
import { AiHospitalAssistant } from '../AiHospitalAssistant';
import { AiHospitalAssistantLauncher } from '../AiHospitalAssistantLauncher';
import type { AuthUser } from '../../types/auth';

interface StaffAiAssistantProps {
  user?: AuthUser | null;
  mode?: 'floating' | 'fullpage';
  isOpen?: boolean;
  onClose?: () => void;
  onMinimize?: () => void;
  onNavigateTab?: (tab: string) => void;
}

export const StaffAiAssistant: React.FC<StaffAiAssistantProps> = ({
  user,
  ...props
}) => {
  return (
    <AiHospitalAssistant
      key={`staff-ai-${user?.id || 'unauth'}`}
      user={user}
      assistantRole="staff"
      {...props}
    />
  );
};

interface StaffAiAssistantLauncherProps {
  user?: AuthUser | null;
  onNavigateTab?: (tab: string) => void;
  onDisabledStateChange?: (enabled: boolean) => void;
}

export const StaffAiAssistantLauncher: React.FC<StaffAiAssistantLauncherProps> = ({
  user,
  ...props
}) => {
  return (
    <AiHospitalAssistantLauncher
      key={`staff-ai-launcher-${user?.id || 'unauth'}`}
      user={user}
      assistantRole="staff"
      {...props}
    />
  );
};
