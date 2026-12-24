/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { supabase, getSupabaseClientStatus } from './supabaseClient';

export interface AppointmentAgentRequest {
  message: string;
  sessionId: string;
  language?: string;
  mode?: 'voice' | 'text';
}

export interface AppointmentAgentResponse {
  success: boolean;
  reply?: string;
  sessionId?: string;
  appointment?: Record<string, unknown>;
  cancelledAppointment?: Record<string, unknown>;
  error?: string;
  statusCode?: number;
}

export const DEFAULT_FASTAPI_BASE_URL = 'https://mediai-intelligent-appointment-agent.onrender.com';
const CHAT_REQUEST_TIMEOUT_MS = 70000;
const TOKEN_EXPIRY_BUFFER_SECONDS = 30;
const BASE64URL_SEGMENT_REGEX = /^[A-Za-z0-9_-]+$/;

type TokenInspectionReason = 'valid' | 'expired' | 'invalid_format' | 'non_user_token' | 'missing';
type AuthFailureCategory =
  | 'none'
  | 'supabase_not_configured'
  | 'no_supabase_session'
  | 'non_supabase_preview_token'
  | 'session_expired_refresh_failed'
  | 'invalid_jwt'
  | 'supabase_session_error'
  | 'backend_unauthorized'
  | 'backend_unreachable';

interface DecodedJwtPayload {
  exp?: number;
  sub?: string;
  role?: string;
  [key: string]: unknown;
}

interface TokenInspectionResult {
  valid: boolean;
  expired: boolean;
  token: string | null;
  segmentCount: number;
  reason: TokenInspectionReason;
}

interface SupabaseTokenResult {
  token: string | null;
  error?: string;
  segmentCount: number;
  failureCategory: AuthFailureCategory;
}

function logAuthDiagnostic(
  level: 'info' | 'warn',
  event: string,
  details: Record<string, string | number | boolean | null | undefined>
): void {
  const logger = level === 'warn' ? console.warn : console.info;
  logger(`[MediAI][AppointmentAgentAuth] ${event}`, details);
}

const DEFAULT_ASSISTANT_ENDPOINT = '/api/appointment-agent/assistant';

function resolveDirectChatEndpoint(): string {
  const configured = ((import.meta as any).env?.VITE_APPOINTMENT_AGENT_URL as string | undefined)?.trim();
  if (!configured) {
    return DEFAULT_ASSISTANT_ENDPOINT;
  }
  const base = configured.replace(/\/+$/, '');
  return base.endsWith('/chat') || base.endsWith('/assistant') ? base : `${base}/chat`;
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  try {
    const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const decoded = atob(padded);
    const parsed = JSON.parse(decoded);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function inspectSupabaseAccessToken(
  rawToken: unknown,
  sessionExpiresAt?: number | null
): TokenInspectionResult {
  if (typeof rawToken !== 'string') {
    return { valid: false, expired: false, token: null, segmentCount: 0, reason: 'missing' };
  }

  const trimmed = rawToken.trim();
  if (!trimmed) {
    return { valid: false, expired: false, token: null, segmentCount: 0, reason: 'missing' };
  }

  const segments = trimmed.split('.');
  const segmentCount = segments.length;

  if (trimmed !== rawToken || /\s/.test(trimmed)) {
    return {
      valid: false,
      expired: false,
      token: null,
      segmentCount,
      reason: 'invalid_format',
    };
  }

  if (
    segmentCount !== 3 ||
    !segments.every((seg) => seg.length > 0 && BASE64URL_SEGMENT_REGEX.test(seg))
  ) {
    return {
      valid: false,
      expired: false,
      token: null,
      segmentCount,
      reason: 'invalid_format',
    };
  }

  const header = decodeBase64UrlJson(segments[0]);
  const payload = decodeBase64UrlJson(segments[1]) as DecodedJwtPayload | null;
  if (!header || !payload) {
    return {
      valid: false,
      expired: false,
      token: null,
      segmentCount,
      reason: 'invalid_format',
    };
  }

  if (typeof header.alg !== 'string' || !header.alg.trim() || header.alg.toLowerCase() === 'none') {
    return {
      valid: false,
      expired: false,
      token: null,
      segmentCount,
      reason: 'invalid_format',
    };
  }

  // Reject Supabase API keys (anon / service_role) and non-user tokens lacking a subject claim
  if (
    payload.role === 'anon' ||
    payload.role === 'service_role' ||
    typeof payload.sub !== 'string' ||
    payload.sub.trim().length === 0
  ) {
    return {
      valid: false,
      expired: false,
      token: null,
      segmentCount,
      reason: 'non_user_token',
    };
  }

  const nowMs = Date.now();
  const isJwtExpired =
    typeof payload.exp === 'number' &&
    Number.isFinite(payload.exp) &&
    nowMs >= (payload.exp - TOKEN_EXPIRY_BUFFER_SECONDS) * 1000;
  const isSessionExpired =
    typeof sessionExpiresAt === 'number' &&
    Number.isFinite(sessionExpiresAt) &&
    nowMs >= (sessionExpiresAt - TOKEN_EXPIRY_BUFFER_SECONDS) * 1000;

  if (isJwtExpired || isSessionExpired) {
    return {
      valid: false,
      expired: true,
      token: null,
      segmentCount,
      reason: 'expired',
    };
  }

  return {
    valid: true,
    expired: false,
    token: trimmed,
    segmentCount,
    reason: 'valid',
  };
}

export function validateSupabaseAccessToken(
  rawToken: unknown,
  sessionExpiresAt?: number | null
): { valid: boolean; expired: boolean; token: string | null } {
  const result = inspectSupabaseAccessToken(rawToken, sessionExpiresAt);
  return {
    valid: result.valid,
    expired: result.expired,
    token: result.token,
  };
}

function readStoredSupabaseCredentials(): {
  accessToken: string | null;
  refreshToken: string | null;
  expiresAt: number | null;
  isPreviewToken: boolean;
} {
  try {
    if (typeof sessionStorage === 'undefined') {
      return { accessToken: null, refreshToken: null, expiresAt: null, isPreviewToken: false };
    }
    const accessToken = sessionStorage.getItem('mediai_access_token');
    const refreshToken = sessionStorage.getItem('mediai_refresh_token');
    const expiresRaw = sessionStorage.getItem('mediai_token_expires_at');
    const parsedExp = expiresRaw ? Number(expiresRaw) : NaN;
    const isPreviewToken = Boolean(
      accessToken && (accessToken.startsWith('mediai_') || accessToken.startsWith('demo-'))
    );
    return {
      accessToken: accessToken || null,
      refreshToken:
        refreshToken && !refreshToken.startsWith('refresh_') ? refreshToken : null,
      expiresAt: Number.isFinite(parsedExp) ? parsedExp : null,
      isPreviewToken,
    };
  } catch {
    return { accessToken: null, refreshToken: null, expiresAt: null, isPreviewToken: false };
  }
}

async function getAuthenticatedSupabaseToken(
  operation: 'chat' | 'transcribe'
): Promise<SupabaseTokenResult> {
  let refreshAttempted = false;
  let refreshSucceeded = false;

  try {
    const clientStatus = await getSupabaseClientStatus();
    const { data, error } = await supabase.auth.getSession();

    if (error) {
      logAuthDiagnostic('warn', 'getSession_error', {
        operation,
        supabaseClientConfigured: clientStatus.configured,
        supabaseProjectHost: clientStatus.projectHost,
        hasSupabaseSession: false,
        hasAccessToken: false,
        tokenSegmentCount: 0,
        refreshAttempted: false,
        refreshSucceeded: false,
        failureCategory: 'supabase_session_error',
      });
      return {
        token: null,
        segmentCount: 0,
        failureCategory: 'supabase_session_error',
        error: 'Unable to verify your Supabase session. Please sign in again to continue.',
      };
    }

    let session = data?.session || null;
    let tokenSource:
      | 'supabase_session'
      | 'hydrated_storage'
      | 'supabase_refreshed'
      | 'stored_jwt_uninitialized_client'
      | 'none' = session ? 'supabase_session' : 'none';

    // If the browser Supabase client has no active session yet (e.g., backend-issued JWT from
    // email/password login before client hydration), hydrate strictly validated Supabase tokens.
    if (!session) {
      const stored = readStoredSupabaseCredentials();
      const storedCheck = inspectSupabaseAccessToken(stored.accessToken, stored.expiresAt);

      if (
        clientStatus.configured &&
        stored.accessToken &&
        stored.refreshToken &&
        (storedCheck.valid || storedCheck.expired)
      ) {
        const { data: hydratedData, error: hydrateError } = await supabase.auth.setSession({
          access_token: stored.accessToken,
          refresh_token: stored.refreshToken,
        });
        if (!hydrateError && hydratedData?.session) {
          session = hydratedData.session;
          tokenSource = 'hydrated_storage';
        }
      }

      if (!session) {
        if (!clientStatus.configured && storedCheck.valid && storedCheck.token) {
          logAuthDiagnostic('info', 'token_ready', {
            operation,
            supabaseClientConfigured: false,
            supabaseProjectHost: null,
            hasSupabaseSession: false,
            hasAccessToken: true,
            tokenSource: 'stored_jwt_uninitialized_client',
            tokenSegmentCount: storedCheck.segmentCount,
            refreshAttempted: false,
            refreshSucceeded: false,
            failureCategory: 'none',
          });
          return {
            token: storedCheck.token,
            segmentCount: storedCheck.segmentCount,
            failureCategory: 'none',
          };
        }

        const failureCategory: AuthFailureCategory = !clientStatus.configured
          ? 'supabase_not_configured'
          : stored.isPreviewToken
          ? 'non_supabase_preview_token'
          : storedCheck.reason === 'invalid_format' || storedCheck.reason === 'non_user_token'
          ? 'invalid_jwt'
          : 'no_supabase_session';

        logAuthDiagnostic('warn', 'session_unavailable', {
          operation,
          supabaseClientConfigured: clientStatus.configured,
          supabaseProjectHost: clientStatus.projectHost,
          hasSupabaseSession: false,
          hasAccessToken: Boolean(stored.accessToken),
          tokenSegmentCount: storedCheck.segmentCount,
          storedTokenReason: storedCheck.reason,
          storedTokenIsPreview: stored.isPreviewToken,
          refreshAttempted: false,
          refreshSucceeded: false,
          failureCategory,
        });

        const message =
          failureCategory === 'supabase_not_configured'
            ? 'Supabase Authentication is not configured in this environment. Connect a live Supabase project (matching the FastAPI backend) to use the Appointment Agent.'
            : failureCategory === 'non_supabase_preview_token'
            ? 'Your current session is a preview token rather than a live Supabase Auth session. Sign in with a live Supabase account to use the Appointment Agent.'
            : 'Authentication required. Please sign in again to continue with the Appointment Agent.';

        return {
          token: null,
          segmentCount: storedCheck.segmentCount,
          failureCategory,
          error: message,
        };
      }
    }

    const initialCheck = inspectSupabaseAccessToken(session.access_token, session.expires_at);
    if (initialCheck.valid && initialCheck.token) {
      logAuthDiagnostic('info', 'token_ready', {
        operation,
        supabaseClientConfigured: clientStatus.configured,
        supabaseProjectHost: clientStatus.projectHost,
        hasSupabaseSession: true,
        hasAccessToken: true,
        tokenSource,
        tokenSegmentCount: initialCheck.segmentCount,
        refreshAttempted: false,
        refreshSucceeded: false,
        failureCategory: 'none',
      });
      return {
        token: initialCheck.token,
        segmentCount: initialCheck.segmentCount,
        failureCategory: 'none',
      };
    }

    // Attempt safe Supabase session refresh when the access token is expired or invalid
    refreshAttempted = true;
    const { data: refreshedData, error: refreshError } = await supabase.auth.refreshSession();
    const refreshedSession = refreshedData?.session;

    if (refreshError || !refreshedSession?.access_token) {
      const failureCategory: AuthFailureCategory = initialCheck.expired
        ? 'session_expired_refresh_failed'
        : 'invalid_jwt';

      logAuthDiagnostic('warn', 'refresh_failed', {
        operation,
        supabaseClientConfigured: clientStatus.configured,
        supabaseProjectHost: clientStatus.projectHost,
        hasSupabaseSession: true,
        hasAccessToken: Boolean(session.access_token),
        tokenSegmentCount: initialCheck.segmentCount,
        refreshAttempted,
        refreshSucceeded: false,
        failureCategory,
      });

      return {
        token: null,
        segmentCount: initialCheck.segmentCount,
        failureCategory,
        error: initialCheck.expired
          ? 'Your session has expired and could not be refreshed. Please sign in again to continue.'
          : 'Your authentication token is invalid. Please sign in again to continue.',
      };
    }

    refreshSucceeded = true;
    const refreshedCheck = inspectSupabaseAccessToken(
      refreshedSession.access_token,
      refreshedSession.expires_at
    );
    if (!refreshedCheck.valid || !refreshedCheck.token) {
      logAuthDiagnostic('warn', 'refreshed_token_invalid', {
        operation,
        supabaseClientConfigured: clientStatus.configured,
        supabaseProjectHost: clientStatus.projectHost,
        hasSupabaseSession: true,
        hasAccessToken: Boolean(refreshedSession.access_token),
        tokenSegmentCount: refreshedCheck.segmentCount,
        refreshAttempted,
        refreshSucceeded,
        failureCategory: 'invalid_jwt',
      });
      return {
        token: null,
        segmentCount: refreshedCheck.segmentCount,
        failureCategory: 'invalid_jwt',
        error: 'Unable to obtain a valid authentication token. Please sign in again to continue.',
      };
    }

    logAuthDiagnostic('info', 'token_ready', {
      operation,
      supabaseClientConfigured: clientStatus.configured,
      supabaseProjectHost: clientStatus.projectHost,
      hasSupabaseSession: true,
      hasAccessToken: true,
      tokenSource: 'supabase_refreshed',
      tokenSegmentCount: refreshedCheck.segmentCount,
      refreshAttempted,
      refreshSucceeded,
      failureCategory: 'none',
    });

    return {
      token: refreshedCheck.token,
      segmentCount: refreshedCheck.segmentCount,
      failureCategory: 'none',
    };
  } catch {
    logAuthDiagnostic('warn', 'unexpected_auth_error', {
      operation,
      refreshAttempted,
      refreshSucceeded,
      failureCategory: 'supabase_session_error',
    });
    return {
      token: null,
      segmentCount: 0,
      failureCategory: 'supabase_session_error',
      error: 'Unable to access your active authentication session. Please sign in again to continue.',
    };
  }
}

function classifyBackendAuthFailure(status: number, data: any): string {
  if (status !== 401 && status !== 403) return 'none';
  const raw = String(data?.detail || data?.message || data?.error || '').toLowerCase();
  if (raw.includes('three segments') || raw.includes('malformed') || raw.includes('idtoken')) {
    return 'malformed_or_non_jwt_token';
  }
  if (raw.includes('expired')) {
    return 'expired_token';
  }
  if (raw.includes('invalid') || raw.includes('unauthorized')) {
    return 'supabase_get_user_rejected';
  }
  return status === 403 ? 'forbidden' : 'unauthorized';
}

function extractAgentReply(data: any): string | null {
  if (!data || typeof data !== 'object') return null;
  const candidate =
    data.reply ??
    data.response ??
    data.message ??
    data.answer ??
    data.output ??
    data?.data?.reply ??
    data?.data?.response;

  if (typeof candidate === 'string' && candidate.trim().length > 0) {
    return candidate.trim();
  }
  return null;
}

const SENSITIVE_KEY_PATTERN =
  /^(authorization|access_?token|refresh_?token|id_?token|token|api_?key|apikey|secret|password|cookie|set-cookie)$/i;

function redactSensitiveText(input: string, maxLength = 500): string {
  const redacted = input
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED_JWT]');
  if (redacted.length <= maxLength) return redacted;
  return `${redacted.slice(0, maxLength)}…(truncated)`;
}

function sanitizeResponseForLog(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSensitiveText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 4) return '[Nested]';
  if (Array.isArray(value)) {
    return value.slice(0, 10).map((item) => sanitizeResponseForLog(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeResponseForLog(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function formatFastApiErrorDetail(data: any, rawText: string): string | null {
  if (data && typeof data === 'object') {
    if (typeof data.detail === 'string' && data.detail.trim()) {
      return redactSensitiveText(data.detail.trim(), 300);
    }
    if (Array.isArray(data.detail) && data.detail.length > 0) {
      const formatted = data.detail
        .slice(0, 3)
        .map((item: any) => {
          if (typeof item === 'string') return redactSensitiveText(item, 150);
          const loc = Array.isArray(item?.loc) ? item.loc.join('.') : '';
          const msg = typeof item?.msg === 'string' ? item.msg : 'Invalid value';
          return loc ? `${loc}: ${msg}` : msg;
        })
        .join('; ');
      if (formatted.trim()) return redactSensitiveText(formatted, 300);
    }
    if (typeof data.message === 'string' && data.message.trim()) {
      return redactSensitiveText(data.message.trim(), 300);
    }
    if (typeof data.error === 'string' && data.error.trim()) {
      return redactSensitiveText(data.error.trim(), 300);
    }
  }
  if (rawText && rawText.trim() && !rawText.trim().startsWith('<')) {
    return redactSensitiveText(rawText.trim(), 240);
  }
  return null;
}

function isLikelyFetchNetworkError(err: unknown): boolean {
  if (!(err instanceof TypeError)) return false;
  const msg = String(err.message || '').toLowerCase();
  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('load failed') ||
    msg.includes('fetch')
  );
}

function logRequestDiagnostic(
  level: 'info' | 'warn' | 'error',
  event: string,
  details: Record<string, unknown>
): void {
  const logger =
    level === 'error' ? console.error : level === 'warn' ? console.warn : console.info;
  logger(`[MediAI][AppointmentAgent] ${event}`, details);
}

interface HttpPostResult {
  ok: boolean;
  status: number;
  statusText: string;
  contentType: string;
  data: any;
  rawText: string;
}

async function postToEndpoint(
  endpoint: string,
  token: string,
  payload: Record<string, any>
): Promise<HttpPostResult> {
  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, CHAT_REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const rawText = await res.text();
    let data: any = null;
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch {
      data = null;
    }

    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText || '',
      contentType: res.headers.get('content-type') || '',
      data,
      rawText,
    };
  } catch (err: any) {
    if (timedOut) {
      const timeoutErr = new Error(`Request timed out after ${CHAT_REQUEST_TIMEOUT_MS / 1000}s`);
      timeoutErr.name = 'TimeoutAbortError';
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function sendAppointmentAgentMessage(
  req: AppointmentAgentRequest
): Promise<AppointmentAgentResponse> {
  const trimmed = req.message.trim();
  if (!trimmed) {
    return { success: false, error: 'Message cannot be empty.' };
  }

  const sessionId = typeof req.sessionId === 'string' ? req.sessionId.trim() : '';
  if (!sessionId) {
    return {
      success: false,
      error: 'Missing chat session ID. Please click Start New Chat and try again.',
    };
  }

  const authResult = await getAuthenticatedSupabaseToken('chat');
  if (!authResult.token) {
    return {
      success: false,
      statusCode: 401,
      error:
        authResult.error ||
        'Authentication required. Please sign in again to continue with the Appointment Agent.',
    };
  }
  const token = authResult.token;

  const requestMode = req.mode || 'text';
  const payload = {
    session_id: sessionId,
    message: trimmed,
  };

  const directEndpoint = resolveDirectChatEndpoint();
  const startedAt = Date.now();

  try {
    const directRes = await postToEndpoint(directEndpoint, token, payload);
    const durationMs = Date.now() - startedAt;
    const backendFailureCategory = classifyBackendAuthFailure(directRes.status, directRes.data);
    const safeResponseBody =
      directRes.data !== null
        ? sanitizeResponseForLog(directRes.data)
        : directRes.rawText
        ? redactSensitiveText(directRes.rawText, 500)
        : '(empty body)';

    logRequestDiagnostic(directRes.ok ? 'info' : 'error', 'chat_response', {
      url: directEndpoint,
      method: 'POST',
      mode: requestMode,
      httpStatus: directRes.status,
      statusText: directRes.statusText,
      contentType: directRes.contentType,
      durationMs,
      hasAuthHeader: true,
      tokenSegmentCount: authResult.segmentCount,
      failureCategory: backendFailureCategory,
      responseBody: safeResponseBody,
    });

    logAuthDiagnostic(directRes.ok ? 'info' : 'warn', 'chat_response', {
      mode: requestMode,
      target: 'direct_fastapi',
      httpStatus: directRes.status,
      tokenSegmentCount: authResult.segmentCount,
      failureCategory: backendFailureCategory,
    });

    if (!directRes.ok) {
      const serverDetail = formatFastApiErrorDetail(directRes.data, directRes.rawText);

      let errorMessage: string;
      if (directRes.status === 401) {
        errorMessage = `Authentication failed (HTTP 401): ${
          serverDetail || 'Your session may have expired. Please sign in again to continue.'
        }`;
      } else if (directRes.status === 403) {
        errorMessage = `Authorization denied (HTTP 403): ${
          serverDetail || 'You do not have permission to access the Appointment Agent.'
        }`;
      } else if (directRes.status === 404) {
        errorMessage = `Appointment Agent endpoint not found (HTTP 404) at ${directEndpoint}. Verify the backend POST /chat route.`;
      } else if (directRes.status === 422) {
        errorMessage = `Invalid request payload (HTTP 422): ${
          serverDetail || 'The request body did not match the backend { session_id, message } schema.'
        }`;
      } else if (directRes.status === 429) {
        errorMessage =
          serverDetail ||
          'The AI appointment assistant has reached its temporary rate limit (HTTP 429). Please wait a moment and try again, or use Voice Chat.';
      } else if (directRes.status === 502 || directRes.status === 503 || directRes.status === 504) {
        errorMessage = `Appointment Agent unavailable (HTTP ${directRes.status}): ${
          serverDetail ||
          'The Render service may be waking up from sleep or restarting. Please wait a moment and retry.'
        }`;
      } else if (directRes.status >= 500) {
        errorMessage = `Backend server error (HTTP ${directRes.status}): ${
          serverDetail ||
          'The FastAPI Appointment Agent encountered an internal error. Check the Render service logs.'
        }`;
      } else {
        errorMessage = `Appointment Agent request failed (HTTP ${directRes.status})${
          serverDetail ? `: ${serverDetail}` : '.'
        }`;
      }

      return {
        success: false,
        statusCode: directRes.status,
        error: errorMessage,
      };
    }

    const reply = extractAgentReply(directRes.data);
    if (!reply) {
      return {
        success: false,
        statusCode: directRes.status,
        error: `Received an empty or unrecognized response from ${directEndpoint} (HTTP ${directRes.status}). Check browser console for "[MediAI][AppointmentAgent] chat_response".`,
      };
    }

    const bookedAppointment =
      directRes.data?.appointment &&
      typeof directRes.data.appointment === 'object' &&
      typeof directRes.data.appointment.appointment_id === 'string'
        ? (directRes.data.appointment as Record<string, unknown>)
        : undefined;

    const cancelledAppointment =
      directRes.data?.cancelledAppointment &&
      typeof directRes.data.cancelledAppointment === 'object' &&
      typeof directRes.data.cancelledAppointment.appointment_id === 'string'
        ? (directRes.data.cancelledAppointment as Record<string, unknown>)
        : undefined;

    return {
      success: true,
      reply,
      sessionId:
        typeof directRes.data?.session_id === 'string'
          ? directRes.data.session_id
          : typeof directRes.data?.sessionId === 'string'
          ? directRes.data.sessionId
          : sessionId,
      ...(bookedAppointment ? { appointment: bookedAppointment } : {}),
      ...(cancelledAppointment ? { cancelledAppointment } : {}),
    };
  } catch (directErr: any) {
    const durationMs = Date.now() - startedAt;
    const errName = String(directErr?.name || 'Error');
    const errMessage = redactSensitiveText(String(directErr?.message || directErr || 'Unknown error'), 240);
    const isTimeout = errName === 'TimeoutAbortError' || errName === 'AbortError';
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    const isNetworkOrCors = isLikelyFetchNetworkError(directErr);

    const failureCategory = isTimeout
      ? 'timeout'
      : isOffline
      ? 'browser_offline'
      : isNetworkOrCors
      ? 'cors_or_network_error'
      : 'client_runtime_error';

    logRequestDiagnostic('error', 'chat_request_failed', {
      url: directEndpoint,
      method: 'POST',
      mode: requestMode,
      durationMs,
      errorName: errName,
      errorMessage: errMessage,
      isTimeout,
      isOffline,
      isNetworkOrCors,
      hasAuthHeader: true,
      tokenSegmentCount: authResult.segmentCount,
      failureCategory,
    });

    logAuthDiagnostic('warn', 'chat_unreachable', {
      mode: requestMode,
      target: 'direct_fastapi',
      httpStatus: isTimeout ? 504 : 503,
      tokenSegmentCount: authResult.segmentCount,
      failureCategory: 'backend_unreachable',
    });

    let userMessage: string;
    if (isTimeout) {
      userMessage = `Request timed out after ${Math.round(
        CHAT_REQUEST_TIMEOUT_MS / 1000
      )}s calling ${directEndpoint}. The Render service may still be waking up from sleep — please try again.`;
    } else if (isOffline) {
      userMessage =
        'Your browser appears to be offline. Reconnect to the internet and try again.';
    } else if (isNetworkOrCors) {
      userMessage = `Browser blocked or failed the POST request to ${directEndpoint} (${errMessage}). If the API root works, this typically means either the FastAPI backend threw an unhandled HTTP 500 error without CORS headers after authentication, a browser/network extension blocked the request, or Render is restarting. Check the browser DevTools Network/Console tab ("[MediAI][AppointmentAgent]") and your Render logs.`;
    } else {
      userMessage = `Unexpected error sending message to ${directEndpoint} (${errName}: ${errMessage}). Check the browser console for details.`;
    }

    return {
      success: false,
      statusCode: isTimeout ? 504 : 503,
      error: userMessage,
    };
  }
}

export interface TranscribeAudioResponse {
  success: boolean;
  transcript?: string;
  error?: string;
  statusCode?: number;
}

function getAudioFilenameForMime(mimeType: string): string {
  const normalized = (mimeType || '').toLowerCase();
  if (normalized.includes('mp4') || normalized.includes('aac')) return 'voice-input.m4a';
  if (normalized.includes('ogg')) return 'voice-input.ogg';
  if (normalized.includes('wav')) return 'voice-input.wav';
  if (normalized.includes('mpeg') || normalized.includes('mp3')) return 'voice-input.mp3';
  return 'voice-input.webm';
}

export async function transcribeAppointmentAudio(
  audioBlob: Blob,
  language: string = 'en-US'
): Promise<TranscribeAudioResponse> {
  if (!audioBlob || audioBlob.size === 0) {
    return {
      success: false,
      error: 'No audio was recorded. Tap the microphone and speak clearly.',
    };
  }

  const authResult = await getAuthenticatedSupabaseToken('transcribe');
  if (!authResult.token) {
    return {
      success: false,
      statusCode: 401,
      error:
        authResult.error ||
        'Authentication required. Please sign in again to continue with the Appointment Agent.',
    };
  }
  const token = authResult.token;

  const formData = new FormData();
  formData.append('audio', audioBlob, getAudioFilenameForMime(audioBlob.type));
  formData.append('language', language);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 30000);

  try {
    const res = await fetch('/api/appointment-agent/transcribe', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: formData,
      signal: controller.signal,
    });

    const text = await res.text();
    let data: any = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = {};
    }

    logAuthDiagnostic(res.ok ? 'info' : 'warn', 'transcribe_response', {
      target: 'express_transcribe',
      httpStatus: res.status,
      tokenSegmentCount: authResult.segmentCount,
      failureCategory: classifyBackendAuthFailure(res.status, data),
    });

    if (!res.ok || !data?.success) {
      return {
        success: false,
        statusCode: res.status,
        error:
          (typeof data?.message === 'string' && data.message) ||
          (typeof data?.error === 'string' && data.error) ||
          'Unable to transcribe voice recording. Please try again or type your message.',
      };
    }

    return {
      success: true,
      transcript: typeof data.transcript === 'string' ? data.transcript.trim() : '',
    };
  } catch (err: any) {
    const isTimeout = err?.name === 'AbortError';
    logAuthDiagnostic('warn', 'transcribe_unreachable', {
      target: 'express_transcribe',
      httpStatus: isTimeout ? 504 : 503,
      tokenSegmentCount: authResult.segmentCount,
      failureCategory: 'backend_unreachable',
    });
    return {
      success: false,
      statusCode: isTimeout ? 504 : 503,
      error: isTimeout
        ? 'Voice transcription timed out. Please try a shorter message or type below.'
        : 'Unable to reach voice transcription service. Check connectivity or type your message below.',
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function getValidAppointmentAuthToken(): Promise<{
  token: string | null;
  error?: string;
}> {
  const result = await getAuthenticatedSupabaseToken('chat');
  return {
    token: result.token,
    error: result.error,
  };
}

export function getAppointmentAgentLiveWsUrl(): string {
  const protocol = typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = typeof window !== 'undefined' ? window.location.host : 'localhost:3000';
  return `${protocol}//${host}/api/appointment-agent/live`;
}
