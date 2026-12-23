/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { RegistrationDiagnostic } from '../types/auth';
import { sanitizeError, SupabaseConfig } from './supabase';

export function buildValidationDiagnostic(
  fieldErrors: Record<string, string>,
  summaryReason?: string
): RegistrationDiagnostic {
  const entries = Object.entries(fieldErrors).filter(([, msg]) => Boolean(msg));
  const resolutionSteps = entries.slice(0, 4).map(([, msg]) => msg);

  return {
    code: 'VALIDATION_ERROR',
    title: entries.length === 1 ? 'One field needs your attention' : `${entries.length} fields need your attention`,
    reason:
      summaryReason ||
      (entries.length === 1
        ? entries[0][1]
        : 'Some required registration details are missing or formatted incorrectly.'),
    resolutionSteps:
      resolutionSteps.length > 0
        ? resolutionSteps
        : ['Review the highlighted form fields and correct the reported issues.'],
    category: 'validation',
    fieldErrors,
  };
}

export function buildServerConfigDiagnostic(
  config: SupabaseConfig,
  isDbConnected: boolean
): RegistrationDiagnostic {
  const missingEnvVars: string[] = [];
  if (!config.supabaseUrl) missingEnvVars.push('SUPABASE_URL');
  if (!config.hasAnonKey) missingEnvVars.push('SUPABASE_ANON_KEY');
  if (!config.hasServiceRoleKey) missingEnvVars.push('SUPABASE_SERVICE_ROLE_KEY');

  const checklist: string[] = [];
  if (missingEnvVars.length > 0) {
    checklist.push(
      `Configure ${missingEnvVars.join(', ')} in your Google AI Studio environment variables or server .env file.`
    );
  }
  if (!isDbConnected && missingEnvVars.length === 0) {
    checklist.push(
      'Verify that the Supabase PostgreSQL project is active and reachable from the server.'
    );
    checklist.push(
      'Ensure the canonical SQL migrations (creating public.app_users and silver_* tables) have been applied in Supabase SQL Editor.'
    );
  }
  checklist.push('Restart the MediAI server after updating environment variables or running migrations.');

  return {
    code: missingEnvVars.length > 0 ? 'DATABASE_NOT_CONFIGURED' : 'DATABASE_UNAVAILABLE',
    title: 'Registration service temporarily unavailable',
    reason:
      'MediAI cannot currently reach the hospital database to create your account. Your information was not saved.',
    resolutionSteps: [
      'Wait a moment and try submitting your registration again.',
      'If this error continues, expand "Admin & Setup Details" below and share it with your MediAI administrator.',
    ],
    category: 'server_config',
    suggestedActions: ['retry'],
    adminDetails: {
      summary:
        missingEnvVars.length > 0
          ? `Server-side Supabase credentials are missing or contain placeholder values (${missingEnvVars.join(', ')}).`
          : 'Supabase credentials are present, but the startup/health probe against public.app_users failed.',
      missingEnvVars: missingEnvVars.length > 0 ? missingEnvVars : undefined,
      technicalCode: missingEnvVars.length > 0 ? 'MISSING_SERVER_ENV' : 'DB_HEALTH_PROBE_FAILED',
      checklist,
    },
  };
}

export function buildDuplicateEmailDiagnostic(params: {
  email: string;
  accountStatus?: 'active' | 'pending_approval' | 'inactive';
  role?: string;
}): RegistrationDiagnostic {
  const cleanEmail = params.email.trim().toLowerCase();
  const roleLabel = params.role ? params.role.charAt(0).toUpperCase() + params.role.slice(1) : 'Hospital';

  if (params.accountStatus === 'pending_approval') {
    return {
      code: 'ACCOUNT_PENDING_APPROVAL',
      title: `${roleLabel} application already pending approval`,
      reason: `An application for ${cleanEmail} is already in the verification queue awaiting Hospital Administration approval.`,
      resolutionSteps: [
        'No new registration is needed — wait for Hospital Governance or Nursing Operations to activate your profile.',
        'If you already received approval confirmation, sign in or reset your password below.',
      ],
      category: 'conflict',
      fieldErrors: {
        email: 'An account application with this email is already pending approval.',
      },
      suggestedActions: ['sign_in', 'reset_password'],
    };
  }

  if (params.accountStatus === 'inactive') {
    return {
      code: 'ACCOUNT_DEACTIVATED',
      title: 'Existing account is currently inactive',
      reason: `An account for ${cleanEmail} exists in MediAI but is currently deactivated.`,
      resolutionSteps: [
        'Contact MediAI Hospital Administration to reactivate your existing profile.',
        'Or register using a different email address if you are creating a separate personal patient account.',
      ],
      category: 'conflict',
      fieldErrors: {
        email: 'This email belongs to a deactivated account. Contact Hospital Administration.',
      },
      suggestedActions: ['sign_in'],
    };
  }

  return {
    code: 'EMAIL_ALREADY_EXISTS',
    title: 'An account with this email already exists',
    reason: `${cleanEmail} is already registered in MediAI (via password login or Google Sign-In).`,
    resolutionSteps: [
      'Click "Sign In Instead" below to access your existing account.',
      'If you do not remember your password, click "Reset Password" or sign in with Google if your email matches.',
      'Or enter a different email address if you intended to register a separate user.',
    ],
    category: 'conflict',
    fieldErrors: {
      email: 'This email is already registered. Sign in or reset your password instead.',
    },
    suggestedActions: ['sign_in', 'reset_password'],
  };
}

export function classifyAuthCreationError(
  rawErrorMessage: string,
  email?: string
): { httpStatus: number; diagnostic: RegistrationDiagnostic } {
  const safeMsg = sanitizeError(rawErrorMessage);
  const lower = safeMsg.toLowerCase();

  if (/already|registered|exists|duplicate/i.test(lower)) {
    return {
      httpStatus: 409,
      diagnostic: buildDuplicateEmailDiagnostic({
        email: email || 'this email address',
        accountStatus: 'active',
      }),
    };
  }

  if (/password|weak|short|character|uppercase|lowercase|digit|symbol/i.test(lower)) {
    return {
      httpStatus: 400,
      diagnostic: {
        code: 'WEAK_PASSWORD_POLICY',
        title: 'Password does not meet security requirements',
        reason: safeMsg || 'Supabase Auth rejected the password because it does not meet the minimum strength policy.',
        resolutionSteps: [
          'Use at least 8 characters including uppercase letters, lowercase letters, and at least one number.',
          'Avoid common words or reusing your email address inside the password.',
        ],
        category: 'auth_policy',
        fieldErrors: {
          password: 'Use at least 8 characters with uppercase, lowercase, and numbers.',
        },
      },
    };
  }

  if (/invalid.*email|unable to validate email|email.*invalid/i.test(lower)) {
    return {
      httpStatus: 400,
      diagnostic: {
        code: 'INVALID_EMAIL',
        title: 'Email address could not be verified',
        reason: 'The email address format was rejected by the authentication service.',
        resolutionSteps: [
          'Double-check your email for extra spaces or missing domain extensions (for example, name@example.com).',
        ],
        category: 'validation',
        fieldErrors: {
          email: 'Enter a valid email address (for example, name@example.com).',
        },
      },
    };
  }

  if (/rate limit|too many|429/i.test(lower)) {
    return {
      httpStatus: 429,
      diagnostic: {
        code: 'RATE_LIMITED',
        title: 'Too many registration attempts',
        reason: 'Authentication rate limits were temporarily triggered for security protection.',
        resolutionSteps: [
          'Wait 1–2 minutes before trying again.',
        ],
        category: 'auth_policy',
        suggestedActions: ['retry'],
      },
    };
  }

  if (/signup.*disabled|signups not allowed|not allowed/i.test(lower)) {
    return {
      httpStatus: 403,
      diagnostic: {
        code: 'SIGNUP_DISABLED',
        title: 'Account registration is currently disabled',
        reason: 'Self-service account creation is disabled in the authentication provider settings.',
        resolutionSteps: [
          'Contact your MediAI administrator or expand "Admin & Setup Details" below.',
        ],
        category: 'server_config',
        adminDetails: {
          summary: 'Supabase Auth rejected account creation because signups are disabled or restricted.',
          technicalCode: 'AUTH_SIGNUP_DISABLED',
          checklist: [
            'In Supabase Dashboard -> Authentication -> Providers -> Email, ensure Email signup is enabled.',
            'Verify SUPABASE_SERVICE_ROLE_KEY is valid for admin provisioning.',
          ],
        },
      },
    };
  }

  return {
    httpStatus: 400,
    diagnostic: {
      code: 'AUTH_PROVIDER_ERROR',
      title: 'Could not create authentication account',
      reason: safeMsg || 'The authentication service could not create your login credentials.',
      resolutionSteps: [
        'Verify your email address and password meet requirements and try again.',
        'If this persists, check "Admin & Setup Details" for provider diagnostics.',
      ],
      category: 'auth_policy',
      suggestedActions: ['retry'],
      adminDetails: {
        summary: `Supabase Auth createUser returned: ${safeMsg}`,
        technicalCode: 'AUTH_CREATE_USER_ERROR',
        checklist: [
          'Verify SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY point to the intended Supabase project.',
          'Check Supabase Auth logs for any custom hook or email domain restriction.',
        ],
      },
    },
  };
}

function mapColumnToFormField(rawText: string): { field: string; label: string } | null {
  const lower = rawText.toLowerCase();
  if (lower.includes('date_of_birth')) return { field: 'dateOfBirth', label: 'Date of Birth' };
  if (lower.includes('phone_number') || lower.includes('contact_number') || lower.includes('phone')) {
    return { field: 'phone', label: 'Contact Phone Number' };
  }
  if (lower.includes('full_name') || lower.includes('doctor_name') || lower.includes('staff_name') || lower.includes('"name"')) {
    return { field: 'fullName', label: 'Full Legal Name' };
  }
  if (lower.includes('email')) return { field: 'email', label: 'Email Address' };
  if (lower.includes('specialty')) return { field: 'specialization', label: 'Medical Specialization' };
  if (lower.includes('qualification')) return { field: 'qualifications', label: 'Qualifications' };
  if (lower.includes('department')) return { field: 'department', label: 'Department' };
  return null;
}

export function classifyDatabaseProvisioningError(
  err: any,
  context: 'register' | 'oauth_onboarding',
  email?: string
): { httpStatus: number; diagnostic: RegistrationDiagnostic } {
  const code = String(err?.code || '').trim();
  const safeMsg = sanitizeError(err);
  const safeDetails = sanitizeError(err?.details || '');
  const combined = `${safeMsg} ${safeDetails}`.toLowerCase();

  // 1. Network / timeout reaching database
  if (/etimedout|econnrefused|enotfound|fetch failed|network|aborterror|timed out/i.test(combined)) {
    return {
      httpStatus: 503,
      diagnostic: {
        code: 'DATABASE_UNREACHABLE',
        title: 'Hospital database connection timed out',
        reason: 'MediAI could not finish saving your profile because the database did not respond in time.',
        resolutionSteps: [
          'Wait a few seconds and submit the form again.',
          'If this persists, expand "Admin & Setup Details" to verify Supabase connectivity.',
        ],
        category: 'database',
        suggestedActions: context === 'oauth_onboarding' ? ['retry', 'restart_google_oauth'] : ['retry'],
        adminDetails: {
          summary: `Database request failed due to network/timeout (${safeMsg}).`,
          technicalCode: code || 'DB_NETWORK_TIMEOUT',
          checklist: [
            'Check SUPABASE_URL reachability and ensure the Supabase project is not paused.',
            'Inspect server logs for outbound HTTPS or PostgREST errors.',
          ],
        },
      },
    };
  }

  // 2. Missing table / schema cache column mismatch (e.g., PGRST204, 42703, 42P01)
  if (
    code === 'PGRST204' ||
    code === '42703' ||
    code === '42P01' ||
    /does not exist|could not find the .* column|schema cache|relation .* does not exist/i.test(combined)
  ) {
    return {
      httpStatus: 500,
      diagnostic: {
        code: code === '42P01' ? 'MISSING_DATABASE_TABLE' : 'SCHEMA_MISMATCH',
        title: 'Registration database schema needs setup',
        reason:
          'MediAI could not save your hospital profile because a required database table or column is missing in the backend.',
        resolutionSteps: [
          'Your account was not partially created — it is safe to retry once the administrator applies the database setup.',
          'Expand "Admin & Setup Details" below for the exact migration steps.',
        ],
        category: 'database',
        adminDetails: {
          summary: `Database schema mismatch detected (${safeMsg}).`,
          technicalCode: code || 'SCHEMA_MISMATCH',
          checklist: [
            'Run all SQL migrations in supabase/migrations/ (including 20261017000000_medi_ai_canonical_migration.sql and 20261201000000_auth_oauth_profile_linking.sql) in the Supabase SQL Editor.',
            'Reload the PostgREST schema cache in Supabase (or execute: NOTIFY pgrst, \'reload schema\';).',
          ],
        },
      },
    };
  }

  // 3. Unique constraint violation (23505)
  if (code === '23505' || /duplicate key value violates unique constraint/i.test(combined)) {
    if (combined.includes('email') || combined.includes('app_users_email')) {
      return {
        httpStatus: 409,
        diagnostic: buildDuplicateEmailDiagnostic({
          email: email || 'this email address',
          accountStatus: 'active',
        }),
      };
    }

    return {
      httpStatus: 409,
      diagnostic: {
        code: 'DUPLICATE_RECORD',
        title: 'A matching profile record already exists',
        reason: 'One of your submitted identifiers (such as email or assigned hospital ID) conflicts with an existing record.',
        resolutionSteps: [
          'Try signing in if you already registered previously, or submit again so a fresh hospital ID is allocated.',
        ],
        category: 'conflict',
        suggestedActions: ['sign_in', 'retry'],
        adminDetails: {
          summary: `Unique constraint violation during ${context}: ${safeMsg}`,
          technicalCode: code || '23505',
          checklist: [
            'Verify generate_unique_hospital_id RPC and silver_* sequences are synchronized.',
          ],
        },
      },
    };
  }

  // 4. Invalid date/syntax format (22007, 22008)
  if (code === '22007' || code === '22008' || /invalid input syntax for type date/i.test(combined)) {
    return {
      httpStatus: 400,
      diagnostic: {
        code: 'INVALID_DATE_FORMAT',
        title: 'Date of birth format is invalid',
        reason: 'The date of birth could not be saved because it is not a valid calendar date.',
        resolutionSteps: [
          'Select or enter a valid past calendar date (YYYY-MM-DD) in the Date of Birth field.',
        ],
        category: 'validation',
        fieldErrors: {
          dateOfBirth: 'Enter a valid past calendar date (YYYY-MM-DD).',
        },
      },
    };
  }

  // 5. NOT NULL constraint violation (23502)
  if (code === '23502' || /null value in column .* violates not-null constraint/i.test(combined)) {
    const mapped = mapColumnToFormField(combined);
    const fieldErrors = mapped
      ? { [mapped.field]: `${mapped.label} is required to complete your profile.` }
      : undefined;

    return {
      httpStatus: 400,
      diagnostic: {
        code: 'MISSING_REQUIRED_FIELD',
        title: mapped ? `${mapped.label} is required` : 'A required profile field is missing',
        reason: mapped
          ? `Your profile could not be saved because ${mapped.label} cannot be empty.`
          : 'A required field could not be saved to the hospital database.',
        resolutionSteps: [
          mapped
            ? `Fill in the ${mapped.label} field and submit again.`
            : 'Complete all required form fields marked with * and submit again.',
        ],
        category: 'validation',
        fieldErrors,
      },
    };
  }

  // 6. Foreign key violation (23503) — e.g. trigger or FK order mismatch
  if (code === '23503' || /violates foreign key constraint/i.test(combined)) {
    return {
      httpStatus: 500,
      diagnostic: {
        code: 'RELATIONAL_LINK_ERROR',
        title: 'Unable to link your hospital profile records',
        reason:
          'The server could not finish linking your login account with your clinical profile. Any partial record was rolled back.',
        resolutionSteps: [
          'Please try submitting again.',
          'If this repeats, share "Admin & Setup Details" with your MediAI administrator.',
        ],
        category: 'database',
        suggestedActions: context === 'oauth_onboarding' ? ['retry', 'restart_google_oauth'] : ['retry'],
        adminDetails: {
          summary: `Foreign key constraint violation during ${context}: ${safeMsg}`,
          technicalCode: code || '23503',
          checklist: [
            'Ensure the latest trigger migration (20261201000000_auth_oauth_profile_linking.sql) is applied on auth.users.',
            'Confirm silver_* rows are created before or after app_users according to foreign-key definitions.',
          ],
        },
      },
    };
  }

  // 7. Generic DB provisioning error
  return {
    httpStatus: 500,
    diagnostic: {
      code: 'PROVISIONING_FAILED',
      title: 'Could not save your hospital profile',
      reason:
        'Your credentials were checked, but an unexpected error prevented saving your hospital profile. Any partial changes were safely rolled back.',
      resolutionSteps: [
        'Double-check your inputs and submit again.',
        'If the problem continues, expand "Admin & Setup Details" below for the technical diagnostic.',
      ],
      category: 'database',
      suggestedActions: context === 'oauth_onboarding' ? ['retry', 'restart_google_oauth'] : ['retry'],
      adminDetails: {
        summary: `Relational provisioning error during ${context}: ${safeMsg}`,
        technicalCode: code || 'PROVISIONING_FAILED',
        checklist: [
          'Verify SUPABASE_SERVICE_ROLE_KEY is valid and has permission to insert into app_users and silver_* tables.',
          'Check Supabase PostgreSQL logs for constraint or trigger errors.',
        ],
      },
    },
  };
}
