/**
 * Automated Test Suite: Hybrid RAG + Live Supabase Silver Database Queries
 * Covers intent detection, exact patient/doctor counts, doctor availability
 * business logic, server-side RBAC authorization, database failure handling,
 * and live POST /api/ai/chat integration.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  classifyChatIntent,
  authorizeLiveMetric,
  evaluateDoctorScheduleAvailability,
  executeLiveHospitalQueries,
  combineHybridResponses,
  VerifiedChatUserContext,
} from '../src/server/hybridRagQuery';

const SERVER_URL = 'http://localhost:3000';

/**
 * Lightweight mock Supabase query builder for deterministic unit tests
 * (verifies exact table names, count/head options, filters, and error paths).
 */
interface MockQueryCall {
  table: string;
  selectCols: string;
  options?: any;
  filters: Array<{ op: string; col: string; val: any }>;
  range?: [number, number];
}

function createMockSupabaseClient(
  handler: (call: MockQueryCall) => { data?: any[] | null; count?: number | null; error?: any }
): { client: SupabaseClient; calls: MockQueryCall[] } {
  const calls: MockQueryCall[] = [];

  const client = {
    from(table: string) {
      const call: MockQueryCall = {
        table,
        selectCols: '',
        filters: [],
      };
      const builder: any = {
        select(cols: string, options?: any) {
          call.selectCols = cols;
          call.options = options;
          return builder;
        },
        eq(col: string, val: any) {
          call.filters.push({ op: 'eq', col, val });
          return builder;
        },
        neq(col: string, val: any) {
          call.filters.push({ op: 'neq', col, val });
          return builder;
        },
        in(col: string, val: any) {
          call.filters.push({ op: 'in', col, val });
          return builder;
        },
        not(col: string, op: string, val: any) {
          call.filters.push({ op: `not:${op}`, col, val });
          return builder;
        },
        range(from: number, to: number) {
          call.range = [from, to];
          return builder;
        },
        then(resolve: any, reject: any) {
          calls.push(call);
          try {
            const res = handler(call);
            return Promise.resolve({
              data: res.data ?? null,
              count: res.count ?? null,
              error: res.error ?? null,
            }).then(resolve, reject);
          } catch (err) {
            return Promise.reject(err).then(resolve, reject);
          }
        },
      };
      return builder;
    },
  } as unknown as SupabaseClient;

  return { client, calls };
}

function makePreviewToken(payload: Record<string, any>): string {
  return `mediai_test_${Buffer.from(JSON.stringify(payload)).toString('base64')}`;
}

// --- TEST GROUP 1: Intent Classification (Live DB vs Static RAG vs Hybrid) ---

test('Intent Detection: Routes live operational count questions strictly to live_db', () => {
  const q1 = classifyChatIntent('How many patients are registered in the hospital?');
  assert.equal(q1.mode, 'live_db');
  assert.deepEqual(q1.metrics, ['registered_patients']);

  const q2 = classifyChatIntent('How many doctors are available?');
  assert.equal(q2.mode, 'live_db');
  assert.deepEqual(q2.metrics, ['available_doctors']);

  const q3 = classifyChatIntent('How many doctors are registered?');
  assert.equal(q3.mode, 'live_db');
  assert.deepEqual(q3.metrics, ['registered_doctors']);

  const q4 = classifyChatIntent('How many appointments are scheduled today?');
  assert.equal(q4.mode, 'live_db');
  assert.deepEqual(q4.metrics, ['todays_appointments']);

  const q5 = classifyChatIntent('How many staff members are assigned to doctors?');
  assert.equal(q5.mode, 'live_db');
  assert.deepEqual(q5.metrics, ['staff_assigned_to_doctors']);
});

test('Intent Detection: Preserves static_rag routing for hospital knowledge & policy questions', () => {
  for (const staticQuestion of [
    'What are the hospital visiting hours?',
    'How do I register as a patient?',
    'What is the appointment cancellation policy?',
    'What insurance plans does MediAI accept?',
    'Explain the clinical sepsis triage protocol.',
    'What is the purpose and scope of Admin?',
    'How can patients book appointments?',
    'What are the responsibilities of doctors?',
    'How are staff assigned to doctors?',
    'What insurance facilities are supported?',
  ]) {
    const res = classifyChatIntent(staticQuestion);
    assert.equal(
      res.mode,
      'static_rag',
      `Expected static_rag for "${staticQuestion}", got ${res.mode} (${res.metrics.join(',')})`
    );
    assert.deepEqual(res.metrics, []);
  }
});

test('Intent Detection: Identifies hybrid questions and isolates static RAG clause', () => {
  const hybrid = classifyChatIntent(
    'How many doctors are available today, and what is the appointment cancellation policy?'
  );
  assert.equal(hybrid.mode, 'hybrid');
  assert.deepEqual(hybrid.metrics, ['available_doctors']);
  assert.match(hybrid.ragQuestion.toLowerCase(), /cancellation policy/);
});

// --- TEST GROUP 2: Exact Patient & Doctor Counts (No Full-Table Downloads) ---

test('Patient Count Query: Uses exact head:true DB count on public.silver_patients', async () => {
  const { client, calls } = createMockSupabaseClient((call) => {
    if (call.table === 'silver_patients') {
      return { count: 2485 };
    }
    return { count: 0 };
  });

  const adminUser: VerifiedChatUserContext = { authenticated: true, role: 'admin' };
  const result = await executeLiveHospitalQueries(client, ['registered_patients'], adminUser, {
    timezone: 'America/Los_Angeles',
    referenceDate: new Date('2026-12-01T18:30:00Z'), // Tue 10:30 PST
  });

  assert.equal(result.hasAnySuccess, true);
  assert.equal(result.outcomes.length, 1);
  assert.equal(result.outcomes[0].status, 'ok');
  assert.equal(result.outcomes[0].data?.totalRegisteredPatients, 2485);
  assert.match(result.formattedReply, /2,485/);
  assert.match(result.formattedReply, /As of 2026-12-01 10:30 America\/Los_Angeles/);

  // Verify count-only head:true query was executed (never downloaded entire table)
  assert.equal(calls.length, 1);
  assert.equal(calls[0].table, 'silver_patients');
  assert.deepEqual(calls[0].options, { count: 'exact', head: true });
});

test('Doctor Count Query: Uses exact head:true counts for total and active doctors on public.silver_doctors', async () => {
  const { client, calls } = createMockSupabaseClient((call) => {
    if (call.table === 'silver_doctors') {
      const hasActiveFilter = call.filters.some((f) => f.op === 'eq' && f.col === 'is_active' && f.val === true);
      return { count: hasActiveFilter ? 1012 : 1040 };
    }
    return { count: 0 };
  });

  const patientUser: VerifiedChatUserContext = {
    authenticated: true,
    role: 'patient',
    patientId: 'P1001',
  };
  const result = await executeLiveHospitalQueries(client, ['registered_doctors'], patientUser, {
    timezone: 'America/Los_Angeles',
    referenceDate: new Date('2026-12-01T18:30:00Z'),
  });

  assert.equal(result.hasAnySuccess, true);
  assert.equal(result.outcomes[0].data?.totalRegisteredDoctors, 1040);
  assert.equal(result.outcomes[0].data?.activeDoctors, 1012);
  assert.equal(result.outcomes[0].data?.inactiveDoctors, 28);
  assert.match(result.formattedReply, /1,040/);
  assert.match(result.formattedReply, /1,012/);
  assert.ok(calls.every((c) => c.options?.count === 'exact' && c.options?.head === true));
});

// --- TEST GROUP 3: Doctor Availability Business Logic (Does NOT Equate Total with Available) ---

test('Doctor Availability Schedule Parser: Evaluates actual Silver availability formats accurately', () => {
  // Tuesday (2) at 10:30 AM (630 min)
  assert.equal(evaluateDoctorScheduleAvailability('24x7 On Call', 2, 630).availableNow, true);
  assert.equal(evaluateDoctorScheduleAvailability('Anytime', 2, 630).availableNow, true);
  assert.equal(evaluateDoctorScheduleAvailability('Mon-Fri 9AM-1PM', 2, 630).availableNow, true);
  assert.equal(evaluateDoctorScheduleAvailability('Mon-Fri 2PM-6PM', 2, 630).availableNow, false);
  assert.equal(evaluateDoctorScheduleAvailability('Mon-Fri 2PM-6PM', 2, 630).availableToday, true);
  assert.equal(evaluateDoctorScheduleAvailability('Weekends Only', 2, 630).availableToday, false);
  assert.equal(evaluateDoctorScheduleAvailability('Weekends Only', 6, 630).availableToday, true);
  assert.equal(evaluateDoctorScheduleAvailability('Mon-Fri: 9:00 AM - 5:00 PM', 2, 630).availableNow, true);
  assert.equal(evaluateDoctorScheduleAvailability('****', 2, 630).hasValidSchedule, false);
  assert.equal(evaluateDoctorScheduleAvailability('', 2, 630).hasValidSchedule, false);
  assert.equal(evaluateDoctorScheduleAvailability('On Leave', 2, 630).hasValidSchedule, false);
});

test('Doctor Availability Query: Distinguishes availableNow, availableToday, active, and total registered doctors', async () => {
  const activeDoctorRows = [
    { doctor_id: 'DOC1', availability: '24x7 On Call', availability_schedule: '24x7 On Call' },
    { doctor_id: 'DOC2', availability: 'Mon-Fri 9AM-1PM', availability_schedule: 'Mon-Fri 9AM-1PM' },
    { doctor_id: 'DOC3', availability: 'Mon-Fri 2PM-6PM', availability_schedule: 'Mon-Fri 2PM-6PM' },
    { doctor_id: 'DOC4', availability: 'Weekends Only', availability_schedule: 'Weekends Only' },
    { doctor_id: 'DOC5', availability: '****', availability_schedule: '****' },
  ];

  const { client } = createMockSupabaseClient((call) => {
    if (call.table === 'silver_doctors') {
      if (call.options?.head) {
        const isActiveOnly = call.filters.some((f) => f.col === 'is_active' && f.val === true);
        return { count: isActiveOnly ? 5 : 8 }; // 3 inactive doctors out of 8 total
      }
      return { data: activeDoctorRows };
    }
    return { data: [], count: 0 };
  });

  // Tuesday 2026-12-01 at 10:30 AM PST (18:30Z)
  const result = await executeLiveHospitalQueries(
    client,
    ['available_doctors'],
    { authenticated: true, role: 'patient', patientId: 'P1001' },
    {
      timezone: 'America/Los_Angeles',
      referenceDate: new Date('2026-12-01T18:30:00Z'),
    }
  );

  assert.equal(result.hasAnySuccess, true);
  const data = result.outcomes[0].data!;
  assert.equal(data.totalRegisteredDoctors, 8);
  assert.equal(data.activeDoctors, 5);
  assert.equal(data.availableNow, 2); // DOC1 (24x7) + DOC2 (9AM-1PM)
  assert.equal(data.availableToday, 3); // DOC1 + DOC2 + DOC3 (2PM-6PM)
  assert.equal(data.unscheduledOrInvalidActiveDoctors, 1); // DOC5 ("****")
  assert.notEqual(data.availableNow, data.totalRegisteredDoctors);
  assert.match(result.formattedReply, /As of 2026-12-01 10:30 America\/Los_Angeles/);
});

// --- TEST GROUP 4: Server-Side Role Authorization Enforcement ---

test('Authorization Matrix: Enforces strict server-side role permissions across all roles', () => {
  const admin: VerifiedChatUserContext = { authenticated: true, role: 'admin' };
  const doctorLinked: VerifiedChatUserContext = {
    authenticated: true,
    role: 'doctor',
    doctorId: 'DOC1001',
  };
  const doctorUnlinked: VerifiedChatUserContext = {
    authenticated: true,
    role: 'doctor',
    doctorId: null,
  };
  const staff: VerifiedChatUserContext = {
    authenticated: true,
    role: 'staff',
    staffId: 'STF1001',
  };
  const patientLinked: VerifiedChatUserContext = {
    authenticated: true,
    role: 'patient',
    patientId: 'P1001',
  };
  const guest: VerifiedChatUserContext = { authenticated: false, role: null };

  // Admin: full hospital-wide access
  for (const m of [
    'registered_patients',
    'registered_doctors',
    'available_doctors',
    'todays_appointments',
    'staff_assigned_to_doctors',
    'registered_staff',
  ] as const) {
    assert.deepEqual(authorizeLiveMetric(m, admin), { allowed: true, scope: 'hospital' });
  }

  // Hospital-wide patient registry is strictly Admin-only
  assert.equal(authorizeLiveMetric('registered_patients', doctorLinked).allowed, false);
  assert.equal(authorizeLiveMetric('registered_patients', staff).allowed, false);
  assert.equal(authorizeLiveMetric('registered_patients', patientLinked).allowed, false);
  assert.equal(authorizeLiveMetric('registered_patients', guest).allowed, false);

  // Doctor scoping: self-scoped for appointments & staff assignments; denied if unlinked
  assert.deepEqual(authorizeLiveMetric('todays_appointments', doctorLinked), {
    allowed: true,
    scope: 'self',
  });
  assert.deepEqual(authorizeLiveMetric('staff_assigned_to_doctors', doctorLinked), {
    allowed: true,
    scope: 'self',
  });
  assert.equal(authorizeLiveMetric('todays_appointments', doctorUnlinked).allowed, false);
  assert.equal(authorizeLiveMetric('staff_assigned_to_doctors', doctorUnlinked).allowed, false);

  // Patient scoping: public doctor info + own appointments only; no staff assignments
  assert.equal(authorizeLiveMetric('available_doctors', patientLinked).allowed, true);
  assert.deepEqual(authorizeLiveMetric('todays_appointments', patientLinked), {
    allowed: true,
    scope: 'self',
  });
  assert.equal(authorizeLiveMetric('staff_assigned_to_doctors', patientLinked).allowed, false);

  // Staff: operational coordination aggregates allowed, hospital-wide patient census denied
  assert.deepEqual(authorizeLiveMetric('todays_appointments', staff), {
    allowed: true,
    scope: 'hospital',
  });
  assert.deepEqual(authorizeLiveMetric('staff_assigned_to_doctors', staff), {
    allowed: true,
    scope: 'hospital',
  });

  // Guest: public doctor info only
  assert.equal(authorizeLiveMetric('available_doctors', guest).allowed, true);
  assert.equal(authorizeLiveMetric('todays_appointments', guest).allowed, false);
});

test('Scoped Queries: Doctor appointments and staff-to-doctor queries filter strictly by doctor_id', async () => {
  const { client, calls } = createMockSupabaseClient((call) => {
    if (call.table === 'silver_appointments') {
      const hasDocFilter = call.filters.some((f) => f.col === 'doctor_id' && f.val === 'DOC900');
      assert.equal(hasDocFilter, true, 'Doctor appointment query must filter by doctor_id');
      return { count: 4 };
    }
    if (call.table === 'silver_staff_assignment') {
      const hasDocFilter = call.filters.some((f) => f.col === 'doctor_id' && f.val === 'DOC900');
      assert.equal(hasDocFilter, true, 'Doctor staff assignment query must filter by doctor_id');
      if (call.options?.head) return { count: 3 };
      return {
        data: [
          { staff_id: 'STF1', doctor_id: 'DOC900' },
          { staff_id: 'STF2', doctor_id: 'DOC900' },
          { staff_id: 'STF1', doctor_id: 'DOC900' }, // duplicate staff_id -> 2 distinct staff
        ],
      };
    }
    return { count: 0, data: [] };
  });

  const doctorUser: VerifiedChatUserContext = {
    authenticated: true,
    role: 'doctor',
    doctorId: 'DOC900',
  };
  const result = await executeLiveHospitalQueries(
    client,
    ['todays_appointments', 'staff_assigned_to_doctors'],
    doctorUser,
    { timezone: 'America/Los_Angeles', referenceDate: new Date('2026-12-01T18:30:00Z') }
  );

  assert.equal(result.hasAnySuccess, true);
  assert.equal(result.outcomes[0].data?.scheduledOrConfirmedToday, 4);
  assert.equal(result.outcomes[1].data?.distinctActiveStaffAssigned, 2);
  assert.equal(result.outcomes[1].data?.activeDoctorAssignments, 3);
  assert.ok(calls.length >= 4);
});

// --- TEST GROUP 5: Database Failure Handling (Zero Fabricated Counts) ---

test('Database Failure Handling: Explains outage cleanly when Supabase client is null without fabricating counts', async () => {
  const adminUser: VerifiedChatUserContext = { authenticated: true, role: 'admin' };
  const result = await executeLiveHospitalQueries(null, ['registered_patients'], adminUser, {
    timezone: 'America/Los_Angeles',
    referenceDate: new Date('2026-12-01T18:30:00Z'),
  });

  assert.equal(result.hasAnySuccess, false);
  assert.equal(result.hasAnyError, true);
  assert.equal(result.outcomes[0].status, 'error');
  assert.match(result.formattedReply, /currently unavailable/i);
  assert.match(result.formattedReply, /cannot provide a verified count/i);
  assert.match(result.formattedReply, /2026-12-01 10:30 America\/Los_Angeles/);
  assert.equal(result.sources.length, 0);
});

test('Database Failure Handling: Surfaces query errors honestly without falling back to 0', async () => {
  const { client } = createMockSupabaseClient(() => ({
    error: { message: 'upstream postgres timeout' },
  }));

  const adminUser: VerifiedChatUserContext = { authenticated: true, role: 'admin' };
  const result = await executeLiveHospitalQueries(
    client,
    ['registered_patients', 'available_doctors'],
    adminUser,
    { timezone: 'America/Los_Angeles', referenceDate: new Date('2026-12-01T18:30:00Z') }
  );

  assert.equal(result.hasAnySuccess, false);
  assert.equal(result.hasAnyError, true);
  assert.equal(result.outcomes.every((o) => o.status === 'error'), true);
  assert.match(result.formattedReply, /Unable to retrieve/i);
  assert.equal(/\*\*0\*\*/.test(result.formattedReply), false);
});

test('Hybrid Response Combiner: Preserves verified live stats even when RAG returns "I Don\'t Know"', async () => {
  const { client } = createMockSupabaseClient(() => ({ count: 550 }));
  const liveBundle = await executeLiveHospitalQueries(
    client,
    ['registered_patients'],
    { authenticated: true, role: 'admin' },
    { timezone: 'America/Los_Angeles', referenceDate: new Date('2026-12-01T18:30:00Z') }
  );

  const combinedWithRag = combineHybridResponses(
    liveBundle,
    'Patients must present a government photo ID during registration.'
  );
  assert.match(combinedWithRag, /550/);
  assert.match(combinedWithRag, /Hospital Knowledge Base Guidance/);
  assert.match(combinedWithRag, /government photo ID/);

  const combinedFallback = combineHybridResponses(
    liveBundle,
    "I Don't Know",
    'No additional policy documents matched.'
  );
  assert.match(combinedFallback, /550/);
  assert.equal(/I Don't Know/i.test(combinedFallback), false);
  assert.match(combinedFallback, /No additional policy documents matched/);
});

// --- TEST GROUP 6: Live Express Endpoint End-to-End Verification ---

test('Live Endpoint: Admin gets exact live patient count from Supabase via POST /api/ai/chat', async () => {
  const adminToken = makePreviewToken({ email: 'admin@mediai.test', role: 'admin' });
  const res = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({
      message: 'How many patients are registered in the hospital?',
      session_id: `mediai-hybrid-admin-pat-${Date.now()}`,
    }),
  });

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.success, true);
  assert.equal(data.queryMode, 'live_db');
  assert.ok(typeof data.asOf === 'string' && data.asOf.length > 0);
  assert.equal(/i don'?t know/i.test(data.reply), false);
  assert.match(data.reply, /As of /i);
  assert.match(data.reply, /Registered Patients/i);
  assert.ok(
    Array.isArray(data.sources) && data.sources.some((s: any) => s.title === 'public.silver_patients')
  );
});

test('Live Endpoint: Patient cannot spoof Admin role to read hospital-wide patient count', async () => {
  const patientToken = makePreviewToken({
    email: 'patient@mediai.test',
    role: 'patient',
    patient_id: 'P1001',
  });
  const res = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${patientToken}`,
    },
    body: JSON.stringify({
      message: 'How many patients are registered in the hospital?',
      session_id: `mediai-hybrid-spoof-${Date.now()}`,
      role: 'admin',
    }),
  });

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.success, true);
  assert.equal(data.queryMode, 'live_db');
  assert.equal(data.userRole, 'patient');
  assert.match(data.reply, /Access Restricted/i);
  assert.equal(data.sources, undefined);
});

test('Live Endpoint: Doctor availability query returns real schedule-evaluated counts (not "I Don\'t Know")', async () => {
  const patientToken = makePreviewToken({
    email: 'patient@mediai.test',
    role: 'patient',
    patient_id: 'P1001',
  });
  const res = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${patientToken}`,
    },
    body: JSON.stringify({
      message: 'How many doctors are available?',
      session_id: `mediai-hybrid-doc-avail-${Date.now()}`,
    }),
  });

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.success, true);
  assert.equal(data.queryMode, 'live_db');
  assert.equal(/i don'?t know/i.test(data.reply), false);
  assert.match(data.reply, /Available Doctors/i);
  assert.match(data.reply, /As of /i);
  assert.ok(
    Array.isArray(data.sources) && data.sources.some((s: any) => s.title === 'public.silver_doctors')
  );
});

test('Live Endpoint: Admin can query registered doctors, today appointments, and staff assigned to doctors', async () => {
  const adminToken = makePreviewToken({ email: 'admin@mediai.test', role: 'admin' });

  for (const [question, expectedTable] of [
    ['How many doctors are registered?', 'public.silver_doctors'],
    ['How many appointments are scheduled today?', 'public.silver_appointments'],
    ['How many staff members are assigned to doctors?', 'public.silver_staff_assignment'],
  ] as const) {
    const res = await fetch(`${SERVER_URL}/api/ai/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        message: question,
        session_id: `mediai-hybrid-admin-${Date.now()}`,
      }),
    });

    assert.equal(res.status, 200, `Failed for question: ${question}`);
    const data = await res.json();
    assert.equal(data.success, true);
    assert.equal(data.queryMode, 'live_db');
    assert.equal(/i don'?t know/i.test(data.reply), false);
    assert.match(data.reply, /As of /i);
    assert.ok(
      Array.isArray(data.sources) && data.sources.some((s: any) => s.title === expectedTable),
      `Expected source ${expectedTable} for "${question}"`
    );
  }
});

test('Live Endpoint: Hybrid question combines live doctor availability with Railway RAG guidance', async () => {
  const patientToken = makePreviewToken({
    email: 'patient@mediai.test',
    role: 'patient',
    patient_id: 'P1001',
  });
  const res = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${patientToken}`,
    },
    body: JSON.stringify({
      message: 'How many doctors are available today, and what are the hospital visiting hours?',
      session_id: `mediai-hybrid-combined-${Date.now()}`,
    }),
  });

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.success, true);
  assert.equal(data.queryMode, 'hybrid');
  assert.match(data.reply, /Live Hospital Statistics/i);
  assert.match(data.reply, /Available Doctors/i);
  assert.match(data.reply, /Hospital Knowledge Base Guidance/i);
  assert.ok(
    Array.isArray(data.sources) && data.sources.some((s: any) => s.title === 'public.silver_doctors')
  );
});
