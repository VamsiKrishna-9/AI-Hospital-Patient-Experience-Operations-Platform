/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Dedicated Admin AI Assistant Experience
 * - Scoped exclusively to the Admin dashboard and verified Admin role.
 * - Server enforces full 5-category RAG access (patients, doctors, staff, common, admin)
 *   and hospital-wide live Supabase operational statistics.
 * - Maintains an isolated conversation list owned by the signed-in admin account.
 */

import React from 'react';
import { AiHospitalAssistant } from '../AiHospitalAssistant';
import { AiHospitalAssistantLauncher } from '../AiHospitalAssistantLauncher';
import type { AuthUser } from '../../types/auth';

interface AdminAiAssistantProps {
  user?: AuthUser | null;
  mode?: 'floating' | 'fullpage';
  isOpen?: boolean;
  onClose?: () => void;
  onMinimize?: () => void;
  onNavigateTab?: (tab: string) => void;
}

export const AdminAiAssistant: React.FC<AdminAiAssistantProps> = ({
  user,
  ...props
}) => {
  return (
    <AiHospitalAssistant
      key={`admin-ai-${user?.id || 'unauth'}`}
      user={user}
      assistantRole="admin"
      {...props}
    />
  );
};

interface AdminAiAssistantLauncherProps {
  user?: AuthUser | null;
  onNavigateTab?: (tab: string) => void;
  onDisabledStateChange?: (enabled: boolean) => void;
}

export const AdminAiAssistantLauncher: React.FC<AdminAiAssistantLauncherProps> = ({
  user,
  ...props
}) => {
  return (
    <AiHospitalAssistantLauncher
      key={`admin-ai-launcher-${user?.id || 'unauth'}`}
      user={user}
      assistantRole="admin"
      {...props}
    />
  );
};
