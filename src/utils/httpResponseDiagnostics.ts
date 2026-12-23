/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { RegistrationDiagnostic } from '../types/auth';

export interface ParsedApiResponse<T = any> {
  okJson: boolean;
  data: T | null;
  diagnostic?: RegistrationDiagnostic;
}

/**
 * Safely parses a Fetch API Response as JSON. When a gateway redirect,
 * preview cookie check, SPA HTML fallback, or proxy error returns non-JSON
 * (even with HTTP 200), returns a precise, actionable RegistrationDiagnostic
 * without leaking raw HTML or sensitive internals.
 */
export async function parseJsonOrDiagnoseResponse<T = any>(
  response: Response,
  endpoint: string
): Promise<ParsedApiResponse<T>> {
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const rawText = await response.text().catch(() => '');
  const trimmed = rawText.trim();

  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === 'object') {
        return { okJson: true, data: parsed as T };
      }
    } catch {
      // Fall through to structured non-JSON diagnostics
    }
  }

  const responseUrl = String(response.url || '');
  const lowerSnippet = trimmed.slice(0, 1500).toLowerCase();

  const isPreviewCookieGate =
    responseUrl.includes('__cookie_check') ||
    lowerSnippet.includes('__cookie_check') ||
    lowerSnippet.includes('_aistudio-iframe.js') ||
    lowerSnippet.includes('aistudio_auth_flow') ||
    (response.redirected &&
      contentType.includes('text/html') &&
      /accounts\.google\.com|__cookie_check/i.test(responseUrl));

  if (isPreviewCookieGate) {
    return {
      okJson: false,
      data: null,
      diagnostic: {
        code: 'PREVIEW_COOKIE_BLOCKED',
        title: 'Browser preview session cookie needs refresh',
        reason:
          'Your browser blocked or lost the preview authentication cookie inside the embedded frame, so the preview gateway redirected the request to a cookie-verification page instead of reaching the MediAI server.',
        resolutionSteps: [
          'Click "Open in Full Browser Tab" below (or enable site/partitioned cookies for this preview domain).',
          'Wait for the page to load once in the full tab, then submit your registration again — your details are preserved.',
          'If you are an administrator, expand "Admin & Setup Details" below for gateway and backend diagnostics.',
        ],
        category: 'server_config',
        suggestedActions: ['retry'],
        adminDetails: {
          summary: `${endpoint} was intercepted by the preview gateway cookie check (HTTP ${response.status}, redirected=${Boolean(
            response.redirected
          )}) instead of reaching Express.`,
          technicalCode: 'PREVIEW_COOKIE_CHECK_REDIRECT',
          checklist: [
            'Open the Development App URL directly in a first-party browser tab to refresh the *.run.app preview cookie.',
            'Ensure third-party/partitioned cookies are not blocked by browser privacy shields inside the AI Studio iframe.',
            'Ensure SUPABASE_SERVICE_ROLE_KEY is configured on the Express server once requests reach the backend.',
          ],
        },
      },
    };
  }

  const isSpaHtmlFallback =
    contentType.includes('text/html') ||
    lowerSnippet.startsWith('<!doctype html') ||
    lowerSnippet.includes('<html');

  const isFrontendAppShell =
    isSpaHtmlFallback &&
    (lowerSnippet.includes('id="root"') ||
      lowerSnippet.includes('/src/main.tsx') ||
      lowerSnippet.includes('mediai'));

  if (isFrontendAppShell) {
    return {
      okJson: false,
      data: null,
      diagnostic: {
        code: 'API_ROUTE_HTML_FALLBACK',
        title: 'Request did not reach the MediAI Express backend',
        reason: `The request to ${endpoint} returned the frontend webpage (HTTP ${response.status} HTML) instead of the MediAI backend API.`,
        resolutionSteps: [
          'Refresh the page and try submitting again.',
          'If this keeps happening, expand "Admin & Setup Details" below so your administrator can check Express /api/* routing.',
        ],
        category: 'server_config',
        suggestedActions: ['retry'],
        adminDetails: {
          summary: `${endpoint} returned frontend SPA HTML with HTTP ${response.status} instead of JSON.`,
          technicalCode: `HTTP_${response.status}_SPA_HTML_FALLBACK`,
          checklist: [
            'Confirm the Express server (server.ts) is running on port 3000 rather than a static-only Vite preview.',
            `Verify ${endpoint} is routed to Express and not rewritten to index.html by a proxy or static host.`,
          ],
        },
      },
    };
  }

  return {
    okJson: false,
    data: null,
    diagnostic: {
      code: 'SERVER_UNEXPECTED_RESPONSE',
      title: 'Server returned an unexpected response',
      reason: `MediAI received an unexpected non-JSON response (HTTP ${response.status}) from ${endpoint}.`,
      resolutionSteps: [
        'Wait a moment and click "Dismiss & Retry" below.',
        'If this persists, expand "Admin & Setup Details" below and share it with your MediAI administrator.',
      ],
      category: 'server_config',
      suggestedActions: ['retry'],
      adminDetails: {
        summary: `${endpoint} returned non-JSON payload (${contentType || 'unknown content-type'}) with HTTP ${response.status}.`,
        technicalCode: `HTTP_${response.status}_NON_JSON`,
        checklist: [
          `Ensure ${endpoint} reaches the Express server rather than an HTML fallback or gateway error page.`,
          'Verify SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY are configured on the server.',
        ],
      },
    },
  };
}
