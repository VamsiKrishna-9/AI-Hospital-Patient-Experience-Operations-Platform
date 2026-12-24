/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { test } from 'node:test';
import assert from 'node:assert';
import {
  buildValidationDiagnostic,
  buildServerConfigDiagnostic,
  buildDuplicateEmailDiagnostic,
  classifyAuthCreationError,
  classifyDatabaseProvisioningError,
} from '../src/server/registrationDiagnostics';
import { parseJsonOrDiagnoseResponse } from '../src/utils/httpResponseDiagnostics';

test('buildValidationDiagnostic aggregates multiple field errors into actionable steps', () => {
  const diag = buildValidationDiagnostic({
    email: 'Enter a valid email address (for example, name@example.com).',
    password: 'Password must be at least 6 characters.',
  });

  assert.strictEqual(diag.code, 'VALIDATION_ERROR');
  assert.strictEqual(diag.category, 'validation');
  assert.strictEqual(diag.title, '2 fields need your attention');
  assert.strictEqual(diag.resolutionSteps.length, 2);
  assert.ok(diag.fieldErrors?.email);
  assert.ok(diag.fieldErrors?.password);
});

test('buildServerConfigDiagnostic identifies missing server env vars without leaking secrets', () => {
  const diag = buildServerConfigDiagnostic(
    {
      supabaseUrl: 'https://abcdefghijklmnop.supabase.co',
      hasAnonKey: true,
      hasServiceRoleKey: false,
      configured: false,
    },
    false
  );

  assert.strictEqual(diag.code, 'DATABASE_NOT_CONFIGURED');
  assert.strictEqual(diag.category, 'server_config');
  assert.ok(diag.suggestedActions?.includes('retry'));
  assert.deepStrictEqual(diag.adminDetails?.missingEnvVars, ['SUPABASE_SERVICE_ROLE_KEY']);
  assert.strictEqual(diag.adminDetails?.technicalCode, 'MISSING_SERVER_ENV');
  assert.ok(
    !JSON.stringify(diag).includes('abcdefghijklmnop.supabase.co'),
    'Must never leak raw project URLs into diagnostic payload'
  );
});

test('buildServerConfigDiagnostic distinguishes DB probe failure when all env vars exist', () => {
  const diag = buildServerConfigDiagnostic(
    {
      supabaseUrl: 'https://abcdefghijklmnop.supabase.co',
      hasAnonKey: true,
      hasServiceRoleKey: true,
      configured: false,
    },
    false
  );

  assert.strictEqual(diag.code, 'DATABASE_UNAVAILABLE');
  assert.strictEqual(diag.adminDetails?.technicalCode, 'DB_HEALTH_PROBE_FAILED');
  assert.strictEqual(diag.adminDetails?.missingEnvVars, undefined);
});

test('buildDuplicateEmailDiagnostic returns Sign In and Reset Password quick actions for active and pending accounts', () => {
  const activeDiag = buildDuplicateEmailDiagnostic({
    email: 'Patient@Example.com',
    accountStatus: 'active',
    role: 'patient',
  });
  assert.strictEqual(activeDiag.code, 'EMAIL_ALREADY_EXISTS');
  assert.deepStrictEqual(activeDiag.suggestedActions, ['sign_in', 'reset_password']);
  assert.ok(activeDiag.reason.includes('patient@example.com'));
  assert.ok(activeDiag.fieldErrors?.email);

  const pendingDiag = buildDuplicateEmailDiagnostic({
    email: 'dr.smith@hospital.org',
    accountStatus: 'pending_approval',
    role: 'doctor',
  });
  assert.strictEqual(pendingDiag.code, 'ACCOUNT_PENDING_APPROVAL');
  assert.deepStrictEqual(pendingDiag.suggestedActions, ['sign_in', 'reset_password']);
  assert.ok(pendingDiag.title.includes('Doctor'));

  const inactiveDiag = buildDuplicateEmailDiagnostic({
    email: 'old.user@hospital.org',
    accountStatus: 'inactive',
    role: 'patient',
  });
  assert.strictEqual(inactiveDiag.code, 'ACCOUNT_DEACTIVATED');
  assert.deepStrictEqual(inactiveDiag.suggestedActions, ['sign_in']);
});

test('classifyAuthCreationError classifies duplicate, weak password, invalid email, rate limit, and disabled signups', () => {
  const dup = classifyAuthCreationError('User already registered', 'taken@example.com');
  assert.strictEqual(dup.httpStatus, 409);
  assert.strictEqual(dup.diagnostic.code, 'EMAIL_ALREADY_EXISTS');
  assert.deepStrictEqual(dup.diagnostic.suggestedActions, ['sign_in', 'reset_password']);

  const weak = classifyAuthCreationError('Password should be at least 8 characters');
  assert.strictEqual(weak.httpStatus, 400);
  assert.strictEqual(weak.diagnostic.code, 'WEAK_PASSWORD_POLICY');
  assert.ok(weak.diagnostic.fieldErrors?.password);

  const invalidEmail = classifyAuthCreationError('Unable to validate email address: invalid format');
  assert.strictEqual(invalidEmail.httpStatus, 400);
  assert.strictEqual(invalidEmail.diagnostic.code, 'INVALID_EMAIL');
  assert.ok(invalidEmail.diagnostic.fieldErrors?.email);

  const rateLimited = classifyAuthCreationError('For security purposes, rate limit exceeded (429)');
  assert.strictEqual(rateLimited.httpStatus, 429);
  assert.strictEqual(rateLimited.diagnostic.code, 'RATE_LIMITED');

  const disabled = classifyAuthCreationError('Signups not allowed for this instance');
  assert.strictEqual(disabled.httpStatus, 403);
  assert.strictEqual(disabled.diagnostic.code, 'SIGNUP_DISABLED');
  assert.ok(disabled.diagnostic.adminDetails?.checklist?.length);
});

test('classifyDatabaseProvisioningError maps PostgREST/PostgreSQL error codes to precise diagnostics', () => {
  const schemaErr = classifyDatabaseProvisioningError(
    { code: 'PGRST204', message: "Could not find the 'phone_number' column of 'silver_patients' in the schema cache" },
    'register'
  );
  assert.strictEqual(schemaErr.httpStatus, 500);
  assert.strictEqual(schemaErr.diagnostic.code, 'SCHEMA_MISMATCH');
  assert.ok(schemaErr.diagnostic.adminDetails?.checklist?.some((line) => line.includes('NOTIFY pgrst')));

  const missingTableErr = classifyDatabaseProvisioningError(
    { code: '42P01', message: 'relation "public.app_users" does not exist' },
    'oauth_onboarding'
  );
  assert.strictEqual(missingTableErr.httpStatus, 500);
  assert.strictEqual(missingTableErr.diagnostic.code, 'MISSING_DATABASE_TABLE');

  const dupEmailErr = classifyDatabaseProvisioningError(
    { code: '23505', message: 'duplicate key value violates unique constraint "app_users_email_key"' },
    'register',
    'dup@example.com'
  );
  assert.strictEqual(dupEmailErr.httpStatus, 409);
  assert.strictEqual(dupEmailErr.diagnostic.code, 'EMAIL_ALREADY_EXISTS');

  const badDateErr = classifyDatabaseProvisioningError(
    { code: '22007', message: 'invalid input syntax for type date: "1990-99-99"' },
    'oauth_onboarding'
  );
  assert.strictEqual(badDateErr.httpStatus, 400);
  assert.strictEqual(badDateErr.diagnostic.code, 'INVALID_DATE_FORMAT');
  assert.ok(badDateErr.diagnostic.fieldErrors?.dateOfBirth);

  const notNullErr = classifyDatabaseProvisioningError(
    { code: '23502', message: 'null value in column "phone_number" violates not-null constraint' },
    'register'
  );
  assert.strictEqual(notNullErr.httpStatus, 400);
  assert.strictEqual(notNullErr.diagnostic.code, 'MISSING_REQUIRED_FIELD');
  assert.ok(notNullErr.diagnostic.fieldErrors?.phone);

  const fkErr = classifyDatabaseProvisioningError(
    { code: '23503', message: 'insert or update on table "silver_patients" violates foreign key constraint' },
    'oauth_onboarding'
  );
  assert.strictEqual(fkErr.httpStatus, 500);
  assert.strictEqual(fkErr.diagnostic.code, 'RELATIONAL_LINK_ERROR');
  assert.ok(fkErr.diagnostic.suggestedActions?.includes('restart_google_oauth'));

  const timeoutErr = classifyDatabaseProvisioningError(
    { message: 'FetchError: request timed out (ETIMEDOUT)' },
    'oauth_onboarding'
  );
  assert.strictEqual(timeoutErr.httpStatus, 503);
  assert.strictEqual(timeoutErr.diagnostic.code, 'DATABASE_UNREACHABLE');
  assert.ok(timeoutErr.diagnostic.suggestedActions?.includes('retry'));
  assert.ok(timeoutErr.diagnostic.suggestedActions?.includes('restart_google_oauth'));
});

test('HTTP Registration Endpoints: Return structured diagnostics on invalid inputs and unconfigured/missing session states', async () => {
  let serverReachable = true;
  try {
    await fetch('http://localhost:3000/api/config');
  } catch {
    serverReachable = false;
  }
  if (!serverReachable) return;

  // 1. Admin self-registration boundary
  const adminRes = await fetch('http://localhost:3000/api/auth/common-register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      role: 'admin',
      fullName: 'Test Admin',
      email: 'admin-attempt@example.com',
      password: 'Password123!',
    }),
  });
  const adminJson = await adminRes.json();
  assert.strictEqual(adminRes.status, 403);
  assert.strictEqual(adminJson.success, false);
  assert.strictEqual(adminJson.diagnostic?.code, 'ROLE_REGISTRATION_RESTRICTED');
  assert.ok(Array.isArray(adminJson.diagnostic?.resolutionSteps) && adminJson.diagnostic.resolutionSteps.length > 0);

  // 2. Doctor multi-field validation error
  const invalidDocRes = await fetch('http://localhost:3000/api/auth/common-register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      role: 'doctor',
      fullName: 'A',
      email: 'bad-email',
      password: '123',
      dateOfBirth: '2999-01-01',
    }),
  });
  const invalidDocJson = await invalidDocRes.json();
  assert.strictEqual(invalidDocRes.status, 400);
  assert.strictEqual(invalidDocJson.diagnostic?.code, 'VALIDATION_ERROR');
  assert.ok(invalidDocJson.errors?.fullName);
  assert.ok(invalidDocJson.errors?.email);
  assert.ok(invalidDocJson.errors?.password);
  assert.ok(invalidDocJson.errors?.dateOfBirth);
  assert.ok(invalidDocJson.errors?.specialization);
  assert.ok(invalidDocJson.errors?.qualifications);
  assert.ok(invalidDocJson.errors?.department);

  // 3. Google OAuth missing token returns OAUTH_SESSION_EXPIRED diagnostic
  const missingTokenRes = await fetch('http://localhost:3000/api/auth/oauth/complete-profile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fullName: 'Eleanor Vance',
      phone: '+15551234567',
      dateOfBirth: '1992-05-10',
    }),
  });
  const missingTokenJson = await missingTokenRes.json();
  assert.strictEqual(missingTokenRes.status, 401);
  assert.strictEqual(missingTokenJson.diagnostic?.code, 'OAUTH_SESSION_EXPIRED');
  assert.ok(missingTokenJson.diagnostic?.suggestedActions?.includes('restart_google_oauth'));

  // 4. Unmatched /api/* route returns JSON 404 instead of SPA HTML
  const notFoundRes = await fetch('http://localhost:3000/api/auth/nonexistent-route', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({}),
  });
  assert.strictEqual(notFoundRes.status, 404);
  assert.ok(
    (notFoundRes.headers.get('content-type') || '').includes('application/json'),
    'Unmatched /api/* route must return application/json'
  );
  const notFoundJson = await notFoundRes.json();
  assert.strictEqual(notFoundJson.diagnostic?.code, 'API_ENDPOINT_NOT_FOUND');

  // 5. Malformed JSON payload returns JSON 400 instead of Express HTML error page
  const badJsonRes = await fetch('http://localhost:3000/api/auth/common-register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: '{"broken":',
  });
  assert.strictEqual(badJsonRes.status, 400);
  assert.ok(
    (badJsonRes.headers.get('content-type') || '').includes('application/json'),
    'Malformed JSON payload must return application/json'
  );
  const badJsonBody = await badJsonRes.json();
  assert.strictEqual(badJsonBody.diagnostic?.code, 'INVALID_JSON_PAYLOAD');
});

test('parseJsonOrDiagnoseResponse classifies preview cookie checks, SPA HTML fallbacks, proxy HTML errors, and valid JSON', async () => {
  // 1. Preview cookie check redirect (HTTP 200 HTML from /__cookie_check.html)
  const cookieCheckResponse = new Response(
    '<html><head><script src="/_aistudio-iframe.js"></script></head><body>Cookie check</body></html>',
    {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    }
  );
  Object.defineProperty(cookieCheckResponse, 'redirected', { value: true });
  Object.defineProperty(cookieCheckResponse, 'url', {
    value: 'https://ais-dev-example.run.app/__cookie_check.html?return_url=%2Fapi%2Fauth%2Fcommon-register',
  });
  const cookieDiag = await parseJsonOrDiagnoseResponse(cookieCheckResponse, '/api/auth/common-register');
  assert.strictEqual(cookieDiag.okJson, false);
  assert.strictEqual(cookieDiag.diagnostic?.code, 'PREVIEW_COOKIE_BLOCKED');
  assert.strictEqual(cookieDiag.diagnostic?.adminDetails?.technicalCode, 'PREVIEW_COOKIE_CHECK_REDIRECT');

  // 2. React SPA index.html fallback (HTTP 200 HTML)
  const spaResponse = new Response(
    '<!doctype html><html><head><title>MediAI</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
    {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    }
  );
  const spaDiag = await parseJsonOrDiagnoseResponse(spaResponse, '/api/auth/common-register');
  assert.strictEqual(spaDiag.okJson, false);
  assert.strictEqual(spaDiag.diagnostic?.code, 'API_ROUTE_HTML_FALLBACK');
  assert.strictEqual(spaDiag.diagnostic?.adminDetails?.technicalCode, 'HTTP_200_SPA_HTML_FALLBACK');

  // 3. Proxy / gateway 502 HTML error
  const gatewayResponse = new Response('<html><body><h1>502 Bad Gateway</h1></body></html>', {
    status: 502,
    headers: { 'Content-Type': 'text/html' },
  });
  const gatewayDiag = await parseJsonOrDiagnoseResponse(gatewayResponse, '/api/auth/common-register');
  assert.strictEqual(gatewayDiag.okJson, false);
  assert.strictEqual(gatewayDiag.diagnostic?.code, 'SERVER_UNEXPECTED_RESPONSE');
  assert.strictEqual(gatewayDiag.diagnostic?.adminDetails?.technicalCode, 'HTTP_502_NON_JSON');

  // 4. Valid JSON response
  const jsonResponse = new Response(JSON.stringify({ success: true, patientId: 'P1001' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  const validParsed = await parseJsonOrDiagnoseResponse(jsonResponse, '/api/auth/common-register');
  assert.strictEqual(validParsed.okJson, true);
  assert.strictEqual(validParsed.data?.patientId, 'P1001');
  assert.strictEqual(validParsed.diagnostic, undefined);
});
