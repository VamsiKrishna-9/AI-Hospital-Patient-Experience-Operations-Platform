/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useRef, useState } from 'react';
import { Loader2, AlertCircle, ArrowLeft, CheckCircle2, ShieldCheck } from 'lucide-react';
import { HospitalRole, ScreenState, AuthUser, RegistrationDiagnostic } from '../types/auth';
import { supabase } from '../services/supabaseClient';
import { authService } from '../services/authService';
import { patientService } from '../services/patientService';
import { RegistrationErrorAlert } from './RegistrationErrorAlert';

interface AuthCallbackProps {
  onNavigate: (
    screen: ScreenState,
    role?: HospitalRole,
    extra?: {
      user?: AuthUser;
      token?: string;
      onboardingData?: { authUser: any; token: string };
    }
  ) => void;
}

interface OAuthCallbackOutcome {
  status: 'authenticated' | 'needs_profile' | 'error';
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  user?: AuthUser;
  role?: HospitalRole;
  authUser?: { id: string; email: string; name?: string };
  errorMessage?: string;
  diagnostic?: RegistrationDiagnostic;
}

// Single-flight PKCE exchange cache keyed by authorization code so StrictMode
// double-mounts or re-renders never exchange an OAuth code more than once.
const inFlightCodeExchanges = new Map<string, Promise<OAuthCallbackOutcome>>();

function cleanCallbackUrl(): void {
  try {
    const cleanUrl = window.location.pathname.replace(/\/auth\/callback\/?$/, '') || '/';
    window.history.replaceState({}, document.title, cleanUrl);
  } catch {
    // Ignore history state restriction
  }
}

async function processOAuthCallbackOnce(params: {
  code: string | null;
  urlError: string | null;
  urlErrorDescription: string | null;
  hashAccessToken: string | null;
  hashRefreshToken?: string;
  hashExpiresAt?: number;
  onStatus: (text: string) => void;
}): Promise<OAuthCallbackOutcome> {
  const {
    code,
    urlError,
    urlErrorDescription,
    hashAccessToken,
    hashRefreshToken,
    hashExpiresAt,
    onStatus,
  } = params;

  if (urlError) {
    cleanCallbackUrl();
    const formatted = urlErrorDescription
      ? decodeURIComponent(urlErrorDescription).replace(/\+/g, ' ')
      : 'Authentication was cancelled or declined.';
    return {
      status: 'error',
      errorMessage: formatted,
      diagnostic: {
        code: 'OAUTH_PROVIDER_ERROR',
        title: 'Google sign-in was not completed',
        reason: formatted,
        resolutionSteps: [
          'Click "Sign In with Google Again" and grant access to your Google account.',
          'If you see a redirect_uri_mismatch error, ensure this callback URL is registered in Supabase Redirect URLs.',
        ],
        category: 'oauth_session',
        suggestedActions: ['restart_google_oauth'],
      },
    };
  }

  let accessToken = hashAccessToken;
  let refreshToken = hashRefreshToken;
  let expiresAt = hashExpiresAt;
  let exchangeErrorMessage: string | null = null;

  // 1. Single-owner PKCE authorization code exchange
  if (code) {
    onStatus('Exchanging authorization credentials...');
    const { data, error } = await supabase.auth.exchangeCodeForSession(code);
    // Strip the single-use ?code= from the URL immediately after exchange
    // so browser refreshes never re-attempt a consumed PKCE code.
    cleanCallbackUrl();

    if (error) {
      exchangeErrorMessage = error.message || 'Authorization code exchange failed.';
      console.error('Error exchanging PKCE code:', error);
    } else if (data?.session) {
      accessToken = data.session.access_token;
      refreshToken = data.session.refresh_token;
      expiresAt = data.session.expires_at;
    }
  } else if (hashAccessToken) {
    cleanCallbackUrl();
  }

  // 2. Fallback to existing Supabase session if already persisted (e.g. direct callback navigation)
  if (!accessToken) {
    onStatus('Validating security session...');
    const { data } = await supabase.auth.getSession();
    if (data?.session) {
      accessToken = data.session.access_token;
      refreshToken = data.session.refresh_token;
      expiresAt = data.session.expires_at;
    }
  }

  if (!accessToken) {
    cleanCallbackUrl();
    const reason =
      exchangeErrorMessage ||
      'Unable to retrieve an authenticated session from Google. Please return to the sign in page and try again.';
    return {
      status: 'error',
      errorMessage: reason,
      diagnostic: {
        code: 'OAUTH_SESSION_EXPIRED',
        title: 'Google sign-in session could not be verified',
        reason,
        resolutionSteps: [
          'Click "Sign In with Google Again" below to start a fresh Google sign-in.',
          'Ensure browser storage/cookies are enabled and avoid refreshing mid-redirect.',
        ],
        category: 'oauth_session',
        suggestedActions: ['restart_google_oauth'],
      },
    };
  }

  // 3. Resolve user identity and authoritative role strictly from PostgreSQL backend
  onStatus('Resolving your MediAI profile and clinical credentials...');
  const resolveData = await authService.resolveOAuthSession(accessToken);
  cleanCallbackUrl();

  if (!resolveData.success) {
    return {
      status: 'error',
      errorMessage: resolveData.message || 'Unable to resolve your MediAI account profile.',
      diagnostic: resolveData.diagnostic,
    };
  }

  if (resolveData.status === 'needs_profile') {
    return {
      status: 'needs_profile',
      accessToken,
      refreshToken,
      expiresAt,
      authUser: resolveData.authUser,
    };
  }

  if (resolveData.status === 'authenticated' && resolveData.user) {
    return {
      status: 'authenticated',
      accessToken,
      refreshToken,
      expiresAt,
      user: resolveData.user,
      role: resolveData.role || resolveData.user.role,
    };
  }

  return {
    status: 'error',
    errorMessage: 'Unexpected response status from authentication server.',
  };
}

export const AuthCallback: React.FC<AuthCallbackProps> = ({ onNavigate }) => {
  const [statusText, setStatusText] = useState('Verifying your Google session...');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorDiagnostic, setErrorDiagnostic] = useState<RegistrationDiagnostic | null>(null);
  const [isSuccess, setIsSuccess] = useState(false);
  const [isRestartingOAuth, setIsRestartingOAuth] = useState(false);

  const onNavigateRef = useRef(onNavigate);
  onNavigateRef.current = onNavigate;

  const handleRestartGoogleOAuth = async () => {
    try {
      setIsRestartingOAuth(true);
      setErrorMessage(null);
      setErrorDiagnostic(null);
      setStatusText('Redirecting to Google sign-in...');
      const result = await authService.startGoogleOAuth();
      if (result.redirecting) {
        return;
      }
      setErrorMessage(result.error || 'Could not restart Google sign-in.');
      setErrorDiagnostic(result.diagnostic || null);
      setIsRestartingOAuth(false);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to restart Google sign-in.');
      setIsRestartingOAuth(false);
    }
  };

  useEffect(() => {
    let isCancelled = false;

    const searchParams = new URLSearchParams(window.location.search);
    const hash = window.location.hash;
    const hashParams = new URLSearchParams(hash.startsWith('#') ? hash.substring(1) : hash);

    const urlError = searchParams.get('error') || hashParams.get('error');
    const urlErrorDescription =
      searchParams.get('error_description') || hashParams.get('error_description');
    const code = searchParams.get('code');
    const hashAccessToken = hashParams.get('access_token');
    const hashRefreshToken = hashParams.get('refresh_token') || undefined;
    const expiresInStr = hashParams.get('expires_in');
    const hashExpiresAt = expiresInStr
      ? Math.floor(Date.now() / 1000) + parseInt(expiresInStr, 10)
      : undefined;

    const run = async () => {
      try {
        let outcome: OAuthCallbackOutcome;
        const statusUpdater = (text: string) => {
          if (!isCancelled) setStatusText(text);
        };

        if (code) {
          let pending = inFlightCodeExchanges.get(code);
          if (!pending) {
            pending = processOAuthCallbackOnce({
              code,
              urlError,
              urlErrorDescription,
              hashAccessToken,
              hashRefreshToken,
              hashExpiresAt,
              onStatus: statusUpdater,
            });
            inFlightCodeExchanges.set(code, pending);
            // Keep cache bounded while ensuring same-code re-renders share the single result
            if (inFlightCodeExchanges.size > 10) {
              const oldestKey = inFlightCodeExchanges.keys().next().value;
              if (oldestKey) inFlightCodeExchanges.delete(oldestKey);
            }
          }
          outcome = await pending;
        } else {
          outcome = await processOAuthCallbackOnce({
            code: null,
            urlError,
            urlErrorDescription,
            hashAccessToken,
            hashRefreshToken,
            hashExpiresAt,
            onStatus: statusUpdater,
          });
        }

        if (isCancelled) return;

        if (outcome.status === 'error') {
          setErrorDiagnostic(outcome.diagnostic || null);
          setErrorMessage(
            outcome.errorMessage || 'An unexpected error occurred while finishing Google sign-in.'
          );
          return;
        }

        if (outcome.status === 'needs_profile' && outcome.accessToken) {
          authService.saveSession(
            outcome.accessToken,
            null,
            outcome.refreshToken,
            outcome.expiresAt
          );
          setIsSuccess(true);
          setStatusText('Connecting to patient onboarding...');
          setTimeout(() => {
            onNavigateRef.current('google-onboarding', 'patient', {
              onboardingData: {
                authUser: outcome.authUser,
                token: outcome.accessToken!,
              },
            });
          }, 200);
          return;
        }

        if (outcome.status === 'authenticated' && outcome.user && outcome.accessToken) {
          const user: AuthUser = outcome.user;
          const userRole: HospitalRole = (outcome.role || user.role || 'patient').toLowerCase() as HospitalRole;

          authService.saveSession(
            outcome.accessToken,
            user,
            outcome.refreshToken,
            outcome.expiresAt
          );
          if (userRole === 'patient' && user.patient_id) {
            patientService.setSession(
              outcome.accessToken,
              user.patient_id,
              outcome.refreshToken,
              outcome.expiresAt,
              user
            );
          }

          setIsSuccess(true);
          setStatusText(`Welcome back, ${user.name || 'User'}! Launching portal...`);
          setTimeout(() => {
            const targetDashboard: ScreenState =
              userRole === 'doctor'
                ? 'doctor-dashboard'
                : userRole === 'staff'
                ? 'staff-dashboard'
                : userRole === 'admin'
                ? 'admin-dashboard'
                : 'patient-dashboard';

            onNavigateRef.current(targetDashboard, userRole, {
              user,
              token: outcome.accessToken,
            });
          }, 200);
          return;
        }

        setErrorMessage('Unexpected response status from authentication server.');
      } catch (err: any) {
        console.error('OAuth Callback processing error:', err);
        if (!isCancelled) {
          setErrorMessage(
            err?.message || 'An unexpected error occurred while finishing Google sign-in.'
          );
        }
      }
    };

    run();

    return () => {
      isCancelled = true;
    };
  }, []);

  const hasError = Boolean(errorMessage || errorDiagnostic);

  return (
    <div className="flex flex-col items-center justify-center min-h-[500px] py-12 px-6 sm:px-10 max-w-lg mx-auto w-full text-center">
      <div className="w-full bg-slate-900/90 border border-slate-800 rounded-2xl p-8 shadow-2xl backdrop-blur-xl relative overflow-hidden">
        {/* Subtle accent glow */}
        <div className="pointer-events-none absolute -top-10 -right-10 w-40 h-40 rounded-full bg-teal-500/10 blur-2xl" />

        <div className="flex justify-center mb-6">
          <div className="w-14 h-14 rounded-2xl bg-teal-500/10 border border-teal-500/30 flex items-center justify-center">
            {hasError ? (
              <AlertCircle size={28} className="text-rose-400" />
            ) : isSuccess ? (
              <CheckCircle2 size={28} className="text-teal-400 animate-pulse" />
            ) : (
              <Loader2 size={28} className="text-teal-400 animate-spin" />
            )}
          </div>
        </div>

        <div className="space-y-2 mb-6">
          <div className="flex items-center justify-center gap-1.5 text-xs font-semibold text-teal-400 tracking-wider uppercase">
            <ShieldCheck size={14} />
            <span>Google Institutional Authentication</span>
          </div>
          <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-white">
            {hasError
              ? 'Authentication Failed'
              : isSuccess
              ? 'Verified Successfully'
              : isRestartingOAuth
              ? 'Redirecting to Google...'
              : 'Connecting to MediAI'}
          </h2>
          {!hasError && <p className="text-sm text-slate-400">{statusText}</p>}
        </div>

        {hasError && (
          <div className="text-left space-y-3">
            <RegistrationErrorAlert
              diagnostic={errorDiagnostic}
              fallbackMessage={errorMessage}
              onRestartGoogleOAuth={handleRestartGoogleOAuth}
              onSignIn={() => {
                cleanCallbackUrl();
                onNavigateRef.current('login');
              }}
            />

            <button
              type="button"
              onClick={() => {
                cleanCallbackUrl();
                onNavigateRef.current('login');
              }}
              className="w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl font-medium text-sm text-slate-200 bg-slate-800 hover:bg-slate-700 border border-slate-700 transition-colors cursor-pointer"
            >
              <ArrowLeft size={16} />
              <span>Back to Sign In</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
