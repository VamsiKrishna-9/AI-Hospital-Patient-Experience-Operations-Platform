/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  LogIn,
  KeyRound,
  RefreshCw,
  Wrench,
  CheckCircle2,
  ExternalLink,
} from 'lucide-react';
import { RegistrationDiagnostic } from '../types/auth';

interface RegistrationErrorAlertProps {
  diagnostic: RegistrationDiagnostic | null;
  fallbackMessage?: string | null;
  onSignIn?: () => void;
  onResetPassword?: () => void;
  onRestartGoogleOAuth?: () => void;
  onRetry?: () => void;
}

export const RegistrationErrorAlert: React.FC<RegistrationErrorAlertProps> = ({
  diagnostic,
  fallbackMessage,
  onSignIn,
  onResetPassword,
  onRestartGoogleOAuth,
  onRetry,
}) => {
  const [showAdminDetails, setShowAdminDetails] = useState(false);

  if (!diagnostic && !fallbackMessage) {
    return null;
  }

  const resolved: RegistrationDiagnostic = diagnostic || {
    code: 'REGISTRATION_ERROR',
    title: 'Registration could not be completed',
    reason: fallbackMessage || 'An unexpected issue prevented completing your registration.',
    resolutionSteps: [
      'Review your details above and try submitting again.',
    ],
    category: 'validation',
  };

  const actions = resolved.suggestedActions || [];
  const isInIframe = typeof window !== 'undefined' && window.self !== window.top;
  const showOpenFullTab = resolved.code === 'PREVIEW_COOKIE_BLOCKED' && isInIframe;
  const hasQuickActions =
    showOpenFullTab ||
    (actions.includes('sign_in') && Boolean(onSignIn)) ||
    (actions.includes('reset_password') && Boolean(onResetPassword)) ||
    (actions.includes('restart_google_oauth') && Boolean(onRestartGoogleOAuth)) ||
    (actions.includes('retry') && Boolean(onRetry));

  return (
    <div
      role="alert"
      className="mb-5 p-4 rounded-xl bg-rose-950/60 border border-rose-500/40 text-xs text-rose-100 animate-in fade-in duration-200 space-y-3"
    >
      {/* Problem Headline & Plain-Language Cause */}
      <div className="flex items-start gap-2.5">
        <AlertCircle size={17} className="text-rose-400 shrink-0 mt-0.5" />
        <div className="space-y-1 flex-1 min-w-0">
          <div className="font-semibold text-sm text-rose-100 leading-snug">
            {resolved.title}
          </div>
          <p className="text-xs text-rose-200/90 leading-relaxed">
            {resolved.reason}
          </p>
        </div>
      </div>

      {/* Numbered Remediation Steps */}
      {resolved.resolutionSteps && resolved.resolutionSteps.length > 0 && (
        <div className="pl-6 space-y-1.5">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-rose-300/90 flex items-center gap-1.5">
            <CheckCircle2 size={12} className="text-teal-400 shrink-0" />
            <span>How to fix this</span>
          </div>
          <ol className="list-decimal list-inside space-y-1 text-xs text-slate-200 leading-relaxed">
            {resolved.resolutionSteps.map((step, idx) => (
              <li key={idx}>{step}</li>
            ))}
          </ol>
        </div>
      )}

      {/* Quick Recovery Actions */}
      {hasQuickActions && (
        <div className="pl-6 pt-0.5 flex flex-wrap items-center gap-2">
          {showOpenFullTab && (
            <a
              href={window.location.href}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[36px] rounded-lg bg-teal-400 hover:bg-teal-300 text-slate-950 font-semibold text-xs transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-300"
            >
              <ExternalLink size={13} />
              <span>Open in Full Browser Tab</span>
            </a>
          )}
          {actions.includes('sign_in') && onSignIn && (
            <button
              type="button"
              onClick={onSignIn}
              className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[36px] rounded-lg bg-teal-400 hover:bg-teal-300 text-slate-950 font-semibold text-xs transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-300"
            >
              <LogIn size={13} />
              <span>Sign In Instead</span>
            </button>
          )}
          {actions.includes('reset_password') && onResetPassword && (
            <button
              type="button"
              onClick={onResetPassword}
              className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[36px] rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-100 font-medium text-xs transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-400"
            >
              <KeyRound size={13} className="text-teal-400" />
              <span>Reset Password</span>
            </button>
          )}
          {actions.includes('restart_google_oauth') && onRestartGoogleOAuth && (
            <button
              type="button"
              onClick={onRestartGoogleOAuth}
              className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[36px] rounded-lg bg-teal-400 hover:bg-teal-300 text-slate-950 font-semibold text-xs transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-300"
            >
              <RefreshCw size={13} />
              <span>Sign In with Google Again</span>
            </button>
          )}
          {actions.includes('retry') && onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[36px] rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 font-medium text-xs transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-400"
            >
              <RefreshCw size={13} className="text-teal-400" />
              <span>Dismiss &amp; Retry</span>
            </button>
          )}
        </div>
      )}

      {/* Expandable Admin & Setup Details Toggle */}
      {resolved.adminDetails && (
        <div className="pl-6 pt-1 border-t border-rose-500/20">
          <button
            type="button"
            aria-expanded={showAdminDetails}
            onClick={() => setShowAdminDetails((prev) => !prev)}
            className="inline-flex items-center gap-1.5 py-1.5 text-[11px] font-medium text-rose-300 hover:text-rose-100 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 rounded"
          >
            {showAdminDetails ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <Wrench size={12} />
            <span>Admin &amp; Setup Details</span>
          </button>

          {showAdminDetails && (
            <div className="mt-2 p-3 rounded-lg bg-slate-950/80 border border-slate-800 space-y-2 text-[11px] text-slate-300">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-slate-200">Diagnostic Summary</span>
                {resolved.adminDetails.technicalCode && (
                  <span className="font-mono text-amber-300">
                    Code: {resolved.adminDetails.technicalCode}
                  </span>
                )}
              </div>
              <p className="text-slate-300 leading-relaxed">
                {resolved.adminDetails.summary}
              </p>

              {resolved.adminDetails.missingEnvVars && resolved.adminDetails.missingEnvVars.length > 0 && (
                <div className="space-y-1">
                  <div className="font-semibold text-amber-300">Missing Server Variables:</div>
                  <div className="font-mono text-amber-200">
                    {resolved.adminDetails.missingEnvVars.join(' · ')}
                  </div>
                </div>
              )}

              {resolved.adminDetails.checklist && resolved.adminDetails.checklist.length > 0 && (
                <div className="space-y-1">
                  <div className="font-semibold text-slate-200">Administrator Checklist:</div>
                  <ol className="list-decimal list-inside space-y-1 text-slate-300">
                    {resolved.adminDetails.checklist.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ol>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
