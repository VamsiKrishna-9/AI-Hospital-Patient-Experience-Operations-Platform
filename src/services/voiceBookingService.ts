/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { authService } from './authService';
import type {
  VoiceBookingSessionSnapshot,
  VoiceBookingTurnResponse,
} from '../types/voiceBooking';
import type { NotificationItem } from '../types/patient';

interface CreateSessionResponse {
  success: boolean;
  session?: VoiceBookingSessionSnapshot;
  greeting?: string;
  spokenGreeting?: string;
  message?: string;
  errorType?: string;
}

class VoiceBookingService {
  private getAuthHeaders(): Record<string, string> {
    const token = authService.getAuthToken();
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }

  private async authenticatedFetch(url: string, init?: RequestInit): Promise<Response> {
    if (authService.isTokenExpired()) {
      await authService.refreshToken().catch(() => {});
    }

    const headers: Record<string, string> = {
      ...this.getAuthHeaders(),
      ...((init?.headers as Record<string, string>) || {}),
    };

    let res = await fetch(url, { ...init, headers });

    if (res.status === 401) {
      const refreshed = await authService.refreshToken().catch(() => false);
      if (refreshed) {
        const retryHeaders: Record<string, string> = {
          ...this.getAuthHeaders(),
          ...((init?.headers as Record<string, string>) || {}),
        };
        res = await fetch(url, { ...init, headers: retryHeaders });
      }
    }

    return res;
  }

  public async createSession(language: string = 'en-US'): Promise<CreateSessionResponse> {
    try {
      const res = await this.authenticatedFetch('/api/voice-booking/session', {
        method: 'POST',
        body: JSON.stringify({ language }),
      });

      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        return {
          success: false,
          errorType: 'UNAUTHORIZED',
          message: data.message || 'Your session has expired. Please sign in again.',
        };
      }
      if (res.status === 403) {
        return {
          success: false,
          errorType: 'FORBIDDEN',
          message: data.message || 'Only authenticated patients can use the voice booking agent.',
        };
      }
      if (!res.ok || !data.success) {
        return {
          success: false,
          errorType: data.errorType || 'SESSION_ERROR',
          message: data.message || 'Unable to start a voice booking session right now.',
        };
      }

      return {
        success: true,
        session: data.session,
        greeting: data.greeting,
        spokenGreeting: data.spokenGreeting,
      };
    } catch {
      return {
        success: false,
        errorType: 'NETWORK_ERROR',
        message: 'Could not reach the MediAI appointment service. Please check your connection and try again.',
      };
    }
  }

  public async sendTurn(params: {
    sessionId?: string | null;
    utterance: string;
    inputMode: 'voice' | 'text';
    language?: string;
  }): Promise<VoiceBookingTurnResponse> {
    try {
      const res = await this.authenticatedFetch('/api/voice-booking/turn', {
        method: 'POST',
        body: JSON.stringify({
          sessionId: params.sessionId || undefined,
          utterance: params.utterance,
          inputMode: params.inputMode,
          language: params.language || 'en-US',
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        return {
          success: false,
          sessionId: params.sessionId || '',
          language: params.language || 'en-US',
          reply:
            data.message ||
            'I encountered a temporary issue processing your request. Please try again or type your message.',
          spokenReply:
            data.message ||
            'I encountered a temporary issue processing your request. Please try again.',
          stage: 'collecting_requirements',
          intent: 'general_help',
          requirements: {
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
          },
          missingFields: [],
          recommendedDoctor: null,
          alternativeDoctors: [],
          pendingConfirmation: null,
          confirmedAppointment: null,
          notification: null,
          nodeTrace: [],
          shouldContinueListening: false,
          message: data.message,
        };
      }

      return data as VoiceBookingTurnResponse;
    } catch {
      return {
        success: false,
        sessionId: params.sessionId || '',
        language: params.language || 'en-US',
        reply: 'Network error communicating with the MediAI booking agent. Please retry.',
        spokenReply: 'I lost connection to the booking service. Please try again.',
        stage: 'collecting_requirements',
        intent: 'general_help',
        requirements: {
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
        },
        missingFields: [],
        recommendedDoctor: null,
        alternativeDoctors: [],
        pendingConfirmation: null,
        confirmedAppointment: null,
        notification: null,
        nodeTrace: [],
        shouldContinueListening: false,
        message: 'Network error',
      };
    }
  }

  public async getSession(sessionId: string): Promise<VoiceBookingSessionSnapshot | null> {
    try {
      const res = await this.authenticatedFetch(
        `/api/voice-booking/session/${encodeURIComponent(sessionId)}`,
        { method: 'GET' }
      );
      const data = await res.json().catch(() => ({}));
      return res.ok && data.success ? (data.session as VoiceBookingSessionSnapshot) : null;
    } catch {
      return null;
    }
  }

  public async closeSession(sessionId: string): Promise<void> {
    try {
      await this.authenticatedFetch(
        `/api/voice-booking/session/${encodeURIComponent(sessionId)}`,
        { method: 'DELETE' }
      );
    } catch {
      // Non-fatal cleanup
    }
  }

  public async getNotifications(): Promise<NotificationItem[]> {
    try {
      const res = await this.authenticatedFetch('/api/voice-booking/notifications', {
        method: 'GET',
      });
      const data = await res.json().catch(() => ({}));
      return res.ok && data.success && Array.isArray(data.notifications) ? data.notifications : [];
    } catch {
      return [];
    }
  }
}

export const voiceBookingService = new VoiceBookingService();
