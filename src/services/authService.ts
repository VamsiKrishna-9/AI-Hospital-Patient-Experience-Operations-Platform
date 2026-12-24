/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AuthResponse,
  AuthUser,
  HospitalRole,
  LoginFormData,
  RegistrationDiagnostic,
  SignupFormData,
} from '../types/auth';
import { supabase } from './supabaseClient';
import { parseJsonOrDiagnoseResponse } from '../utils/httpResponseDiagnostics';

export interface OAuthResolveResult {
  success: boolean;
  status?: 'authenticated' | 'needs_profile' | 'inactive';
  user?: AuthUser;
  role?: HospitalRole;
  authUser?: { id: string; email: string; name?: string };
  message?: string;
  statusCode?: number;
  diagnostic?: RegistrationDiagnostic;
}

export interface GoogleOAuthLaunchResult {
  completed: boolean;
  redirecting?: boolean;
  cancelled?: boolean;
  status?: 'authenticated' | 'needs_profile';
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  user?: AuthUser;
  role?: HospitalRole;
  authUser?: { id: string; email: string; name?: string };
  error?: string;
  diagnostic?: RegistrationDiagnostic;
  statusCode?: number;
}

class AuthService {
  private static readonly ACCESS_TOKEN_KEY = 'mediai_access_token';
  private static readonly REFRESH_TOKEN_KEY = 'mediai_refresh_token';
  private static readonly EXPIRES_AT_KEY = 'mediai_token_expires_at';
  private static readonly SESSION_USER_KEY = 'mediai_session_user';
  private static readonly LEGACY_TOKEN_KEY = 'mediai_patient_auth_token';
  private static readonly CURRENT_PATIENT_KEY = 'mediai_current_patient_id';

  private refreshPromise: Promise<boolean> | null = null;

  /**
   * Safe storage helper - stores only remembered user identifier, NEVER plaintext passwords
   */
  public saveRememberedIdentity(role: HospitalRole, emailOrId: string): void {
    try {
      localStorage.setItem('mediai_remembered_identity', JSON.stringify({ role, email: emailOrId }));
    } catch {
      // Storage unavailable or disabled
    }
  }

  public getRememberedIdentity(): { role: HospitalRole; email: string } | null {
    try {
      const data = localStorage.getItem('mediai_remembered_identity');
      return data ? JSON.parse(data) : null;
    } catch {
      return null;
    }
  }

  public clearRememberedIdentity(): void {
    try {
      localStorage.removeItem('mediai_remembered_identity');
    } catch {
      // Storage unavailable
    }
  }

  /**
   * Centralized token and session storage across all roles
   */
  public saveSession(token: string, user: any, refreshToken?: string, expiresAt?: number): void {
    try {
      sessionStorage.setItem(AuthService.ACCESS_TOKEN_KEY, token);
      sessionStorage.setItem(AuthService.LEGACY_TOKEN_KEY, token);
      if (user) {
        sessionStorage.setItem(AuthService.SESSION_USER_KEY, JSON.stringify(user));
      }
      if (refreshToken) {
        sessionStorage.setItem(AuthService.REFRESH_TOKEN_KEY, refreshToken);
      } else {
        sessionStorage.removeItem(AuthService.REFRESH_TOKEN_KEY);
      }
      if (expiresAt) {
        sessionStorage.setItem(AuthService.EXPIRES_AT_KEY, String(expiresAt));
      } else {
        sessionStorage.removeItem(AuthService.EXPIRES_AT_KEY);
      }
      if (user?.patient_id) {
        sessionStorage.setItem(AuthService.CURRENT_PATIENT_KEY, user.patient_id);
      } else {
        sessionStorage.removeItem(AuthService.CURRENT_PATIENT_KEY);
      }

      // Keep the Supabase browser client session synchronized with backend-issued JWT sessions
      if (
        token &&
        refreshToken &&
        !refreshToken.startsWith('refresh_') &&
        token.split('.').length === 3
      ) {
        supabase.auth
          .getSession()
          .then(({ data }) => {
            if (data?.session?.access_token !== token) {
              return supabase.auth.setSession({ access_token: token, refresh_token: refreshToken });
            }
            return undefined;
          })
          .catch(() => {});
      }
    } catch {
      // session storage disabled
    }
  }

  public getActiveUser(): any | null {
    try {
      const data = sessionStorage.getItem(AuthService.SESSION_USER_KEY);
      return data ? JSON.parse(data) : null;
    } catch {
      return null;
    }
  }

  public getAuthToken(): string | null {
    try {
      return (
        sessionStorage.getItem(AuthService.ACCESS_TOKEN_KEY) ||
        sessionStorage.getItem(AuthService.LEGACY_TOKEN_KEY) ||
        null
      );
    } catch {
      return null;
    }
  }

  public getToken(): string | null {
    return this.getAuthToken();
  }

  public getRefreshToken(): string | null {
    try {
      return sessionStorage.getItem(AuthService.REFRESH_TOKEN_KEY) || null;
    } catch {
      return null;
    }
  }

  public isTokenExpired(): boolean {
    try {
      let expiresAtSec: number | null = null;
      const expiresAtStr = sessionStorage.getItem(AuthService.EXPIRES_AT_KEY);
      if (expiresAtStr) {
        expiresAtSec = parseInt(expiresAtStr, 10);
      }

      if (!expiresAtSec || isNaN(expiresAtSec)) {
        const token = this.getAuthToken();
        if (token && token.includes('.')) {
          const parts = token.split('.');
          if (parts.length >= 2) {
            try {
              const decodedStr = atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'));
              const payload = JSON.parse(decodedStr);
              if (payload?.exp && typeof payload.exp === 'number') {
                expiresAtSec = payload.exp;
                sessionStorage.setItem(AuthService.EXPIRES_AT_KEY, String(payload.exp));
              }
            } catch {
              // Ignore payload decode failure
            }
          }
        }
      }

      if (!expiresAtSec || isNaN(expiresAtSec)) return false;
      const nowSec = Math.floor(Date.now() / 1000);
      return nowSec >= (expiresAtSec - 60);
    } catch {
      return false;
    }
  }

  public async refreshToken(): Promise<boolean> {
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    this.refreshPromise = (async () => {
      const refreshToken = this.getRefreshToken();
      if (!refreshToken) return false;

      try {
        const response = await fetch('/api/auth/refresh', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          credentials: 'same-origin',
          body: JSON.stringify({ refreshToken }),
        });

        const parsed = await parseJsonOrDiagnoseResponse(response, '/api/auth/refresh');
        const data = parsed.data || {};
        if (!response.ok || !data.success || !data.token) {
          return false;
        }

        const activeUser = data.user || this.getActiveUser();
        this.saveSession(data.token, activeUser, data.refreshToken, data.expiresAt);
        return true;
      } catch {
        return false;
      } finally {
        this.refreshPromise = null;
      }
    })();

    return this.refreshPromise;
  }

  public handleSessionExpired(): void {
    this.clearSession();
    supabase.auth.signOut().catch(() => {});
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mediai:session-expired'));
    }
  }

  public clearSession(): void {
    try {
      sessionStorage.removeItem(AuthService.ACCESS_TOKEN_KEY);
      sessionStorage.removeItem(AuthService.LEGACY_TOKEN_KEY);
      sessionStorage.removeItem(AuthService.REFRESH_TOKEN_KEY);
      sessionStorage.removeItem(AuthService.EXPIRES_AT_KEY);
      sessionStorage.removeItem(AuthService.SESSION_USER_KEY);
      sessionStorage.removeItem(AuthService.CURRENT_PATIENT_KEY);
      localStorage.removeItem('mediai_remembered_token');

      // Clear any client-side AI chat history or session IDs so the next account starts isolated
      const keysToRemove: string[] = [];
      for (let i = 0; i < sessionStorage.length; i++) {
        const key = sessionStorage.key(i);
        if (key && key.startsWith('mediai_ai_')) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) {
        sessionStorage.removeItem(key);
      }
    } catch {
      // storage unavailable
    }
  }

  public async logout(): Promise<void> {
    const token = this.getAuthToken();
    try {
      if (token) {
        await fetch('/api/auth/logout', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        }).catch(() => {});
      }
      await supabase.auth.signOut().catch(() => {});
    } finally {
      this.clearSession();
    }
  }

  /**
   * Resolve authenticated Supabase JWT against MediAI PostgreSQL profile registry.
   */
  public async resolveOAuthSession(accessToken: string): Promise<OAuthResolveResult> {
    try {
      const res = await fetch('/api/auth/oauth/resolve', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: 'same-origin',
        body: JSON.stringify({ token: accessToken }),
      });

      const parsed = await parseJsonOrDiagnoseResponse(res, '/api/auth/oauth/resolve');
      const data = parsed.data;
      const isOk = Boolean(res.ok && parsed.okJson && data?.success);

      let diagnostic: RegistrationDiagnostic | undefined = data?.diagnostic || parsed.diagnostic;
      if (!isOk && !diagnostic) {
        if (!data) {
          diagnostic = parsed.diagnostic;
        } else if (res.status === 503 || data.errorType === 'DATABASE_NOT_CONFIGURED') {
          diagnostic = {
            code: data.errorType || 'DATABASE_NOT_CONFIGURED',
            title: 'Hospital database connection is unavailable',
            reason: data.message || 'MediAI cannot reach the hospital database to verify your account.',
            resolutionSteps: [
              'Wait a moment and try again.',
              'If this persists, expand "Admin & Setup Details" below.',
            ],
            category: 'server_config',
            suggestedActions: ['retry'],
            adminDetails: {
              summary: data.message || 'Database service unavailable (HTTP 503).',
              technicalCode: 'DATABASE_NOT_CONFIGURED',
              checklist: [
                'Verify SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY are configured on the server.',
                'Check /api/db/health and restart the MediAI server.',
              ],
            },
          };
        } else if (res.status === 401) {
          diagnostic = {
            code: 'OAUTH_SESSION_EXPIRED',
            title: 'Google sign-in session could not be verified',
            reason: data.message || 'Your Google session expired or was rejected. Please sign in again.',
            resolutionSteps: ['Click "Continue with Google" again to obtain a fresh session.'],
            category: 'oauth_session',
            suggestedActions: ['restart_google_oauth', 'retry'],
          };
        } else {
          diagnostic = {
            code: 'OAUTH_RESOLVE_ERROR',
            title: 'Unable to resolve your MediAI profile',
            reason: data.message || 'Unable to resolve your MediAI account profile.',
            resolutionSteps: [
              'Try signing in with Google again.',
              'If the issue continues, check "Admin & Setup Details" or contact MediAI support.',
            ],
            category: 'database',
            suggestedActions: ['retry'],
          };
        }
      }

      return {
        success: isOk,
        status: data?.status,
        user: data?.user,
        role: data?.role,
        authUser: data?.authUser,
        message: data?.message || diagnostic?.reason,
        statusCode: res.status,
        diagnostic,
      };
    } catch (err: any) {
      const reason = err?.message || 'Unable to reach authentication server.';
      return {
        success: false,
        statusCode: 0,
        message: reason,
        diagnostic: {
          code: 'NETWORK_UNREACHABLE',
          title: 'Cannot reach the MediAI authentication server',
          reason,
          resolutionSteps: [
            'Check your internet connection and verify the MediAI server is running.',
            'Try clicking "Continue with Google" again.',
          ],
          category: 'network',
          suggestedActions: ['retry'],
        },
      };
    }
  }

  /**
   * Initiate Google OAuth using Supabase's standard full-page OAuth redirect flow.
   * Clears any stale local session state before starting so account switching stays isolated.
   */
  public async startGoogleOAuth(): Promise<GoogleOAuthLaunchResult> {
    this.clearSession();
    try {
      await supabase.auth.signOut({ scope: 'local' });
    } catch {
      // ignore local cleanup failure
    }

    const redirectTo = `${window.location.origin}/auth/callback`;
    const { data, error: oauthError } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo,
        queryParams: {
          prompt: 'select_account',
        },
      },
    });

    if (oauthError) {
      const rawMsg = oauthError.message || 'Failed to start Google sign-in.';
      const isProviderDisabled = /unsupported provider|provider is not enabled/i.test(rawMsg);
      const friendlyMsg = isProviderDisabled
        ? `Google OAuth provider is not enabled in your Supabase project. Enable Google under Authentication -> Providers in the Supabase Dashboard and add ${redirectTo} to Redirect URLs.`
        : rawMsg;
      return {
        completed: false,
        error: friendlyMsg,
        diagnostic: {
          code: isProviderDisabled ? 'GOOGLE_PROVIDER_DISABLED' : 'GOOGLE_OAUTH_INIT_FAILED',
          title: isProviderDisabled
            ? 'Google Sign-In is not enabled in Supabase'
            : 'Could not start Google Sign-In',
          reason: friendlyMsg,
          resolutionSteps: isProviderDisabled
            ? [
                'Use email & password registration or sign-in while Google Sign-In is being configured.',
                'Expand "Admin & Setup Details" for Supabase Google provider configuration steps.',
              ]
            : ['Try clicking "Continue with Google" again or register using email below.'],
          category: isProviderDisabled ? 'server_config' : 'oauth_session',
          suggestedActions: ['retry'],
          adminDetails: {
            summary: rawMsg,
            technicalCode: isProviderDisabled ? 'SUPABASE_GOOGLE_PROVIDER_DISABLED' : 'OAUTH_INIT_ERROR',
            checklist: [
              'Enable Google under Supabase Dashboard -> Authentication -> Providers -> Google with Client ID and Secret.',
              `Add ${redirectTo} to Supabase Dashboard -> Authentication -> URL Configuration -> Redirect URLs.`,
            ],
          },
        },
      };
    }

    if (!data?.url) {
      const msg = 'Failed to retrieve authentication URL from Supabase.';
      return {
        completed: false,
        error: msg,
        diagnostic: {
          code: 'GOOGLE_OAUTH_URL_MISSING',
          title: 'Could not obtain Google authentication URL',
          reason: msg,
          resolutionSteps: ['Retry in a moment or verify Supabase client configuration.'],
          category: 'server_config',
          suggestedActions: ['retry'],
        },
      };
    }

    // supabase.auth.signInWithOAuth handles full-page browser redirection automatically.
    return { completed: false, redirecting: true };
  }

  /**
   * Common Unified Login for all 4 roles (Patient, Doctor, Staff, Admin)
   */
  public async commonLogin(params: {
    identifier: string;
    password: string;
    rememberMe?: boolean;
  }): Promise<AuthResponse> {
    try {
      const response = await fetch('/api/auth/common-login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        credentials: 'same-origin',
        body: JSON.stringify({
          identifier: params.identifier,
          password: params.password,
        }),
      });

      const parsed = await parseJsonOrDiagnoseResponse(response, '/api/auth/common-login');
      const result = parsed.data;

      if (!response.ok || !parsed.okJson || !result?.success) {
        const diagnostic: RegistrationDiagnostic | undefined =
          result?.diagnostic || parsed.diagnostic;
        return {
          success: false,
          isDemoMode: false,
          statusCode: response.status,
          message:
            result?.message ||
            diagnostic?.reason ||
            'Invalid credentials. Please check your email address or ID.',
          errors: result?.errors,
          diagnostic,
        };
      }

      if (result.token && result.user) {
        this.saveSession(result.token, result.user, result.refreshToken, result.expiresAt);
      }

      if (params.rememberMe && result.role) {
        this.saveRememberedIdentity(result.role, params.identifier);
      } else {
        this.clearRememberedIdentity();
      }

      return {
        success: true,
        isDemoMode: Boolean(result.isDemoMode),
        message: result.message || 'Authenticated successfully.',
        user: result.user,
        patient: result.patient,
        patientId: result.patientId || result.user?.patient_id,
        doctorId: result.doctorId || result.user?.doctor_id,
        staffId: result.staffId || result.user?.staff_id,
        role: result.role || result.user?.role,
        token: result.token,
        refreshToken: result.refreshToken,
        expiresAt: result.expiresAt,
        mustChangePassword: result.mustChangePassword,
        tempToken: result.tempToken,
      };
    } catch (err) {
      return {
        success: false,
        message: 'Network error connecting to hospital services.',
      };
    }
  }

  /**
   * Authenticate user with role-based credentials.
   * Dispatches to server-side authentication API.
   * No hardcoded demo credentials or fake success shortcuts.
   */
  public async login(data: LoginFormData): Promise<AuthResponse> {
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: data.role,
          email: data.email,
          password: data.password,
        }),
      });

      const result = await response.json().catch(() => ({}));

      if (!response.ok || !result.success) {
        return {
          success: false,
          isDemoMode: false,
          message: result.message || 'Database not configured. Connect Supabase to load this information.',
          errors: result.errors,
        };
      }

      if (data.rememberMe && data.role) {
        this.saveRememberedIdentity(data.role, data.email || data.identifier || '');
      } else {
        this.clearRememberedIdentity();
      }

      return {
        success: true,
        isDemoMode: false,
        message: result.message || 'Authenticated successfully.',
        user: result.user,
        token: result.token,
      };
    } catch {
      return {
        success: false,
        isDemoMode: false,
        message: 'Database not configured. Connect Supabase to load this information.',
      };
    }
  }



  /**
   * Elevate or switch role dynamically ("after first login i will update my self as platform admin role")
   */
  public async updateRole(newRole: HospitalRole): Promise<AuthResponse> {
    try {
      const token = this.getToken();
      const currentUser = this.getActiveUser();

      const response = await fetch('/api/auth/update-role', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          newRole,
          email: currentUser?.email,
          patientId: currentUser?.patient_id,
        }),
      });

      const result = await response.json().catch(() => ({}));

      if (!response.ok || !result.success) {
        return {
          success: false,
          message: result.message || 'Failed to update account role.',
        };
      }

      if (result.token && result.user) {
        this.saveSession(result.token, result.user, result.refreshToken, result.expiresAt);
      }

      return {
        success: true,
        message: result.message || `Role updated to ${newRole.toUpperCase()}.`,
        user: result.user,
        token: result.token,
        refreshToken: result.refreshToken,
        expiresAt: result.expiresAt,
      };
    } catch {
      return {
        success: false,
        message: 'Network error updating user role.',
      };
    }
  }

  /**
   * Register a new user with default "patient" role or privileged clinical role.
   */
  public async signup(data: SignupFormData): Promise<AuthResponse> {
    try {
      const response = await fetch('/api/auth/common-register', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        credentials: 'same-origin',
        body: JSON.stringify(data),
      });

      const parsed = await parseJsonOrDiagnoseResponse(response, '/api/auth/common-register');
      const result = parsed.data;

      if (!response.ok || !parsed.okJson || !result?.success) {
        const diagnostic: RegistrationDiagnostic =
          result?.diagnostic ||
          parsed.diagnostic || {
            code: response.status >= 500 ? 'SERVER_ERROR' : 'REGISTRATION_ERROR',
            title:
              response.status === 503
                ? 'Registration service temporarily unavailable'
                : 'Registration could not be completed',
            reason:
              result?.message ||
              (response.status >= 500
                ? 'The MediAI server returned an unexpected error while processing your registration.'
                : 'Your registration details could not be accepted as submitted.'),
            resolutionSteps: result?.errors
              ? ['Review any highlighted fields and try submitting again.']
              : [
                  'Verify your submitted details and try submitting again.',
                  'If the error persists, wait a moment and retry or contact MediAI support.',
                ],
            category: response.status >= 500 ? 'server_config' : 'validation',
            fieldErrors: result?.errors,
            suggestedActions: ['retry'],
          };

        return {
          success: false,
          isDemoMode: false,
          statusCode: response.status,
          message: result?.message || diagnostic.reason,
          errors: result?.errors || diagnostic.fieldErrors,
          diagnostic,
        };
      }

      if (result.token && result.user) {
        this.saveSession(result.token, result.user, result.refreshToken, result.expiresAt);
      }

      return {
        success: true,
        isDemoMode: false,
        statusCode: response.status,
        message: result.message || 'Registration successful.',
        user: result.user,
        patientId: result.patientId || result.user?.patient_id,
        doctorId: result.doctorId || result.user?.doctor_id,
        staffId: result.staffId || result.user?.staff_id,
        role: result.role || result.user?.role,
        token: result.token,
        refreshToken: result.refreshToken,
        expiresAt: result.expiresAt,
        requiresEmailConfirmation: result.requiresEmailConfirmation,
        requiresApproval: Boolean(result.requiresApproval),
        status: result.status,
      };
    } catch {
      const networkDiagnostic: RegistrationDiagnostic = {
        code: 'NETWORK_UNREACHABLE',
        title: 'Cannot reach the MediAI registration server',
        reason:
          'A network interruption or server outage prevented your registration request from reaching MediAI.',
        resolutionSteps: [
          'Check your internet connection and verify the MediAI server is running.',
          'Click "Dismiss & Retry" below to submit your registration again.',
        ],
        category: 'network',
        suggestedActions: ['retry'],
      };

      return {
        success: false,
        isDemoMode: false,
        statusCode: 0,
        message: networkDiagnostic.reason,
        diagnostic: networkDiagnostic,
      };
    }
  }

  /**
   * Complete Google OAuth patient onboarding profile with structured diagnostic support.
   */
  public async completeGoogleProfile(params: {
    token: string;
    fullName: string;
    phone: string;
    dateOfBirth: string;
  }): Promise<AuthResponse> {
    try {
      const response = await fetch('/api/auth/oauth/complete-profile', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${params.token}`,
        },
        credentials: 'same-origin',
        body: JSON.stringify({
          token: params.token,
          fullName: params.fullName,
          phone: params.phone,
          dateOfBirth: params.dateOfBirth,
          requestedRole: 'patient',
        }),
      });

      const parsed = await parseJsonOrDiagnoseResponse(
        response,
        '/api/auth/oauth/complete-profile'
      );
      const result = parsed.data;

      if (!response.ok || !parsed.okJson || !result?.success) {
        const diagnostic: RegistrationDiagnostic =
          result?.diagnostic ||
          parsed.diagnostic || {
            code: response.status === 401 ? 'OAUTH_SESSION_EXPIRED' : 'ONBOARDING_ERROR',
            title:
              response.status === 401
                ? 'Google sign-in session expired'
                : response.status === 503
                ? 'Registration service temporarily unavailable'
                : 'Could not complete your Google profile',
            reason:
              result?.message || 'Unable to save your patient onboarding profile.',
            resolutionSteps:
              response.status === 401
                ? ['Click "Sign In with Google Again" below to refresh your Google session.']
                : ['Check the error reason above and try submitting again.'],
            category:
              response.status === 401
                ? 'oauth_session'
                : response.status >= 500
                ? 'server_config'
                : 'database',
            fieldErrors: result?.errors,
            suggestedActions:
              response.status === 401 ? ['restart_google_oauth'] : ['retry'],
          };

        return {
          success: false,
          statusCode: response.status,
          message: result?.message || diagnostic.reason,
          errors: result?.errors || diagnostic.fieldErrors,
          diagnostic,
        };
      }

      return {
        success: true,
        statusCode: response.status,
        message: result.message || 'Patient profile created.',
        user: result.user,
        role: result.role || result.user?.role || 'patient',
      };
    } catch {
      const networkDiagnostic: RegistrationDiagnostic = {
        code: 'NETWORK_UNREACHABLE',
        title: 'Cannot reach the MediAI server',
        reason:
          'A network interruption prevented saving your Google onboarding profile.',
        resolutionSteps: [
          'Verify your internet connection and click "Dismiss & Retry" below.',
        ],
        category: 'network',
        suggestedActions: ['retry'],
      };

      return {
        success: false,
        statusCode: 0,
        message: networkDiagnostic.reason,
        diagnostic: networkDiagnostic,
      };
    }
  }

  /**
   * Request password reset link / verification code.
   */
  public async requestPasswordReset(role: HospitalRole, email: string): Promise<AuthResponse> {
    try {
      const response = await fetch('/api/auth/forgot-password', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        credentials: 'same-origin',
        body: JSON.stringify({ role, email }),
      });

      const result = await response.json().catch(() => ({}));

      if (!response.ok || !result.success) {
        return {
          success: false,
          isDemoMode: false,
          message: result.message || 'Database not configured. Connect Supabase to load this information.',
        };
      }

      return {
        success: true,
        isDemoMode: false,
        message: result.message || 'Password reset instructions dispatched.',
      };
    } catch {
      return {
        success: false,
        isDemoMode: false,
        message: 'Database not configured. Connect Supabase to load this information.',
      };
    }
  }

  /**
   * Verify verification code in password recovery flow.
   */
  public async verifyResetCode(email: string, code: string): Promise<AuthResponse> {
    try {
      const response = await fetch('/api/auth/verify-code', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        credentials: 'same-origin',
        body: JSON.stringify({ email, code }),
      });

      const result = await response.json().catch(() => ({}));

      if (!response.ok || !result.success) {
        return {
          success: false,
          isDemoMode: false,
          message: result.message || 'Database not configured. Connect Supabase to load this information.',
        };
      }

      return {
        success: true,
        isDemoMode: false,
        message: result.message || 'Verification code confirmed.',
      };
    } catch {
      return {
        success: false,
        isDemoMode: false,
        message: 'Database not configured. Connect Supabase to load this information.',
      };
    }
  }

  /**
   * Complete password reset
   */
  public async resetPassword(email: string, newPassword: string): Promise<AuthResponse> {
    try {
      const response = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        credentials: 'same-origin',
        body: JSON.stringify({ email, newPassword }),
      });

      const result = await response.json().catch(() => ({}));

      if (!response.ok || !result.success) {
        return {
          success: false,
          isDemoMode: false,
          message: result.message || 'Database not configured. Connect Supabase to load this information.',
        };
      }

      return {
        success: true,
        isDemoMode: false,
        message: result.message || 'Password updated successfully.',
      };
    } catch {
      return {
        success: false,
        isDemoMode: false,
        message: 'Database not configured. Connect Supabase to load this information.',
      };
    }
  }
}

export const authService = new AuthService();
