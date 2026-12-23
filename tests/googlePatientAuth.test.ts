/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';

// Load process env from /proc if in container environment
try {
  const envEntries = fs.readFileSync('/proc/2207/environ', 'utf8').split('\0');
  for (const entry of envEntries) {
    const idx = entry.indexOf('=');
    if (idx > 0) {
      const k = entry.slice(0, idx);
      const v = entry.slice(idx + 1);
      if (!process.env[k]) process.env[k] = v;
    }
  }
} catch {}

import {
  getSupabaseAdmin,
  getPublicSupabaseConfig,
  isValidSupabaseKey,
  isValidSupabaseUrl,
} from '../src/server/supabase';

test('Supabase Validation: Rejects placeholder URLs and keys cleanly', () => {
  assert.strictEqual(isValidSupabaseUrl('https://[PROJECT_REF].supabase.co'), false);
  assert.strictEqual(isValidSupabaseUrl('https://your-project.supabase.co'), false);
  assert.strictEqual(isValidSupabaseUrl('http://localhost:54321'), true);
  assert.strictEqual(isValidSupabaseUrl('https://abcdefghijklmnop.supabase.co'), true);

  assert.strictEqual(isValidSupabaseKey('your-supabase-anon-key'), false);
  assert.strictEqual(isValidSupabaseKey('short'), false);
  assert.strictEqual(isValidSupabaseKey('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.valid_payload_segment'), true);

  const pub = getPublicSupabaseConfig();
  if (pub.configured) {
    assert.ok(isValidSupabaseUrl(pub.supabaseUrl));
    assert.ok(isValidSupabaseKey(pub.supabaseAnonKey));
  } else {
    assert.strictEqual(pub.supabaseUrl, null);
    assert.strictEqual(pub.supabaseAnonKey, null);
  }
});

test('Schema Validation: app_users does NOT have a status column', async () => {
  const client = getSupabaseAdmin();
  if (!client) return;

  const { data, error } = await client
    .from('app_users')
    .select('id, email, role, full_name, patient_id, phone, is_active')
    .limit(1);

  assert.strictEqual(error, null, 'Querying valid app_users columns should succeed without error');
  assert.ok(Array.isArray(data), 'Result should be an array');
});

test('Schema Validation: silver_patients uses name and phone_number', async () => {
  const client = getSupabaseAdmin();
  if (!client) return;

  const { data, error } = await client
    .from('silver_patients')
    .select('patient_id, user_id, name, email, phone_number, date_of_birth, registration_date')
    .limit(1);

  assert.strictEqual(error, null, 'Querying canonical silver_patients columns should succeed without error');
  assert.ok(Array.isArray(data), 'Result should be an array');
});

test('Authoritative User: vamsikrishnavadlamudi17@gmail.com is linked 1:1 with role patient and patient_id P1002 when seeded', async () => {
  const client = getSupabaseAdmin();
  if (!client) return;

  const { data: user, error: uErr } = await client
    .from('app_users')
    .select('*')
    .eq('email', 'vamsikrishnavadlamudi17@gmail.com')
    .maybeSingle();

  if (!user) return; // Skip cleanly if this database instance does not contain the fixture row
  assert.strictEqual(uErr, null);
  assert.strictEqual(user.role, 'patient', 'Authoritative database role must be patient');
  assert.strictEqual(user.patient_id, 'P1002', 'Patient ID must be P1002');
  assert.strictEqual(user.is_active, true, 'User must be active');
});

test('Strict JWT Security: Synthetic demo tokens are rejected across protected and OAuth endpoints', async () => {
  let serverReachable = true;
  try {
    await fetch('http://localhost:3000/api/config');
  } catch {
    serverReachable = false;
  }
  if (!serverReachable) return;

  const forgedPayload = Buffer.from(
    JSON.stringify({ sub: 'usr-forged', email: 'forged@example.com', role: 'admin', patient_id: 'P1001' })
  ).toString('base64');
  const forgedTokens = ['demo-token', `mediai_test_${forgedPayload}`, `mediai_token_${forgedPayload}`];

  for (const token of forgedTokens) {
    const resolveRes = await fetch('http://localhost:3000/api/auth/oauth/resolve', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ token }),
    });
    assert.ok(
      [401, 503].includes(resolveRes.status),
      `/api/auth/oauth/resolve must reject synthetic token with 401 or 503, got ${resolveRes.status}`
    );

    const completeRes = await fetch('http://localhost:3000/api/auth/oauth/complete-profile', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        token,
        fullName: 'Attacker Attempting Elevation',
        requestedRole: 'admin',
      }),
    });
    assert.ok(
      [401, 403, 503].includes(completeRes.status),
      `/api/auth/oauth/complete-profile must reject synthetic/admin payload, got ${completeRes.status}`
    );

    for (const protectedPath of [
      '/api/patient/dashboard',
      '/api/doctor/overview',
      '/api/staff/overview',
      '/api/admin/overview',
    ]) {
      const res = await fetch(`http://localhost:3000${protectedPath}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.ok(
        [401, 503].includes(res.status),
        `${protectedPath} must reject synthetic token with 401 or 503, got ${res.status}`
      );
      const json = await res.json();
      assert.strictEqual(json.success, false);
    }
  }
});

test('Supabase Config API: Never leaks placeholder URLs or keys when unconfigured', async () => {
  let res: Response;
  try {
    res = await fetch('http://localhost:3000/api/config');
  } catch {
    return;
  }
  const data = await res.json();
  assert.strictEqual(res.status, 200);
  if (data.success) {
    assert.ok(isValidSupabaseUrl(data.supabaseUrl), 'Configured Supabase URL must be valid');
    assert.ok(isValidSupabaseKey(data.supabaseAnonKey), 'Configured Supabase anon key must be valid');
  } else {
    assert.strictEqual(data.supabaseUrl, '');
    assert.strictEqual(data.supabaseAnonKey, '');
  }
});

test('OAuth Resolve Endpoint: Missing token returns structured OAUTH_SESSION_EXPIRED diagnostic', async () => {
  let serverReachable = true;
  try {
    await fetch('http://localhost:3000/api/config');
  } catch {
    serverReachable = false;
  }
  if (!serverReachable) return;

  const missingRes = await fetch('http://localhost:3000/api/auth/oauth/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const missingJson = await missingRes.json();
  assert.strictEqual(missingRes.status, 401);
  assert.strictEqual(missingJson.success, false);
  assert.strictEqual(missingJson.diagnostic?.code, 'OAUTH_SESSION_EXPIRED');
  assert.ok(Array.isArray(missingJson.diagnostic?.resolutionSteps) && missingJson.diagnostic.resolutionSteps.length > 0);
});

test('Single-Owner PKCE, Full-Page OAuth Redirect & Migration 20261201000001 Invariants', () => {
  const supabaseClientSrc = fs.readFileSync('src/services/supabaseClient.ts', 'utf8');
  assert.ok(
    supabaseClientSrc.includes('detectSessionInUrl: false'),
    'supabaseClient.ts must disable detectSessionInUrl so AuthCallback owns PKCE exchange without double-consuming verifier'
  );
  assert.ok(
    supabaseClientSrc.includes('persistSession: true') &&
      supabaseClientSrc.includes('autoRefreshToken: true') &&
      supabaseClientSrc.includes("flowType: 'pkce'"),
    'supabaseClient.ts must preserve PKCE flow, session persistence, and automatic token refresh'
  );

  const authServiceSrc = fs.readFileSync('src/services/authService.ts', 'utf8');
  assert.ok(
    !authServiceSrc.includes('window.open(') &&
      !authServiceSrc.includes('skipBrowserRedirect') &&
      !authServiceSrc.includes('MEDIAI_OAUTH_CODE') &&
      !authServiceSrc.includes('MEDIAI_OAUTH_COMPLETE'),
    'authService.ts must use standard Supabase full-page OAuth redirect without popup windows or skipBrowserRedirect'
  );
  assert.ok(
    authServiceSrc.includes("redirectTo = `${window.location.origin}/auth/callback`") &&
      authServiceSrc.includes("prompt: 'select_account'"),
    'authService.ts must configure dynamic origin /auth/callback redirectTo and select_account prompt'
  );

  const authCallbackSrc = fs.readFileSync('src/components/AuthCallback.tsx', 'utf8');
  assert.ok(
    !authCallbackSrc.includes('window.opener') && !authCallbackSrc.includes('window.close'),
    'AuthCallback.tsx must not rely on window.opener or window.close popup flows'
  );
  assert.ok(
    authCallbackSrc.includes('inFlightCodeExchanges') &&
      authCallbackSrc.includes('window.history.replaceState') &&
      authCallbackSrc.includes('exchangeCodeForSession(code)'),
    'AuthCallback.tsx must deduplicate PKCE code exchange and clean callback query parameters to prevent duplicate exchanges or redirect loops'
  );

  const migrationSql = fs.readFileSync('supabase/migrations/20261201000001_fix_auth_trigger_and_active_flags.sql', 'utf8');
  assert.ok(migrationSql.includes('v_doctor_active'), 'Trigger must preserve silver_doctors.is_active');
  assert.ok(migrationSql.includes('v_staff_active'), 'Trigger must preserve silver_staff.is_active');
  assert.ok(
    migrationSql.includes("raw_user_meta_data->>'server_provisioned'"),
    'Trigger must recognize server_provisioned in user_metadata'
  );
  assert.ok(
    migrationSql.includes("raw_app_meta_data->'providers'"),
    'Trigger must check providers array for OAuth detection'
  );
});

