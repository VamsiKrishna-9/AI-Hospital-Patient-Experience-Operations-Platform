/**
 * Automated Test Suite: Four Distinct Role-Specific AI Chatbot Experiences,
 * Strict Per-Account/Per-Role Conversation Isolation, Cross-Account Rejection,
 * RAG Category Permissions, and Role-Authorized Live Database Queries.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ROLE_CHATBOT_PROFILES,
  getRoleChatbotProfile,
  type AssistantRoleKey,
} from '../src/config/roleChatbots';
import {
  generateUniqueRoleSessionId,
  createUserConversation,
  listUserConversations,
  verifyConversationOwnership,
  getUserConversationWithMessages,
  appendConversationTurn,
  deleteUserConversation,
  isSessionOwnedByAnotherUser,
  _clearInMemoryConversationStoreForTests,
} from '../src/server/aiConversations';

const SERVER_URL = 'http://localhost:3000';

function makeTestToken(payload: Record<string, any>): string {
  return `mediai_test_${Buffer.from(JSON.stringify(payload)).toString('base64')}`;
}

// ============================================================================
// 1. UNIT TESTS: FOUR DISTINCT ROLE-SPECIFIC CHATBOT PROFILES
// ============================================================================

test('Role Chatbot Profiles: Four distinct role-specific experiences with unique identities, welcomes, and prompts', () => {
  const roles: AssistantRoleKey[] = ['patient', 'doctor', 'staff', 'admin'];
  const names = new Set<string>();
  const subtitles = new Set<string>();
  const welcomeMessages = new Set<string>();
  const placeholders = new Set<string>();

  for (const role of roles) {
    const profile = getRoleChatbotProfile(role);
    assert.equal(profile.role, role);
    assert.ok(profile.name.length > 0, `Missing name for ${role}`);
    assert.ok(profile.welcomeMessage.length > 20, `Missing welcomeMessage for ${role}`);
    assert.ok(profile.suggestedQuestions.length >= 3, `Expected >= 3 suggested questions for ${role}`);

    names.add(profile.name);
    subtitles.add(profile.subtitle);
    welcomeMessages.add(profile.welcomeMessage);
    placeholders.add(profile.placeholder);
  }

  // Must be 4 genuinely distinct chatbot experiences, not a renamed shared profile
  assert.equal(names.size, 4, 'All 4 roles must have distinct chatbot names');
  assert.equal(subtitles.size, 4, 'All 4 roles must have distinct subtitles');
  assert.equal(welcomeMessages.size, 4, 'All 4 roles must have distinct welcome messages');
  assert.equal(placeholders.size, 4, 'All 4 roles must have distinct input placeholders');

  assert.equal(ROLE_CHATBOT_PROFILES.patient.name, 'Patient AI Assistant');
  assert.equal(ROLE_CHATBOT_PROFILES.doctor.name, 'Doctor AI Assistant');
  assert.equal(ROLE_CHATBOT_PROFILES.staff.name, 'Staff AI Assistant');
  assert.equal(ROLE_CHATBOT_PROFILES.admin.name, 'Admin AI Assistant');
  assert.equal(getRoleChatbotProfile(null).role, 'guest');
});

test('Session ID Generation: Generates unique role-scoped session IDs that never collide', () => {
  const generated = new Set<string>();
  const roles: Array<'patient' | 'doctor' | 'staff' | 'admin' | 'guest'> = [
    'patient',
    'doctor',
    'staff',
    'admin',
    'guest',
  ];

  for (const role of roles) {
    for (let i = 0; i < 10; i++) {
      const sid = generateUniqueRoleSessionId(role);
      assert.ok(
        sid.startsWith(`mediai-${role}-`),
        `Session ID ${sid} must start with role prefix mediai-${role}-`
      );
      assert.equal(generated.has(sid), false, `Duplicate session ID generated: ${sid}`);
      generated.add(sid);
    }
  }
});

// ============================================================================
// 2. UNIT TESTS: SERVER-SIDE CONVERSATION STORE ISOLATION & OWNERSHIP
// ============================================================================

test('Conversation Store Isolation: Enforces strict userId + role ownership and blocks cross-account & cross-role access', async () => {
  _clearInMemoryConversationStoreForTests();

  const adminOwner = { userId: 'unit-admin-1', role: 'admin' as const };
  const patientOwner = { userId: 'unit-patient-1', role: 'patient' as const };
  const doctorOwner = { userId: 'unit-doctor-1', role: 'doctor' as const };
  const staffOwner = { userId: 'unit-staff-1', role: 'staff' as const };

  // Admin creates conversation and saves a turn
  const adminConvRes = await createUserConversation(null, adminOwner, 'Hospital Governance Audit');
  assert.equal(adminConvRes.success, true);
  const adminConv = adminConvRes.conversation!;
  assert.ok(adminConv.session_id.startsWith('mediai-admin-'));

  await appendConversationTurn(null, adminConv, adminOwner, {
    userContent: 'What is the purpose and scope of Admin?',
    assistantContent: 'Admin governs hospital-wide operations and RAG categories.',
    queryMode: 'static_rag',
  });

  // Patient, Doctor, Staff list their conversations -> must see 0 Admin conversations
  assert.equal((await listUserConversations(null, patientOwner)).conversations.length, 0);
  assert.equal((await listUserConversations(null, doctorOwner)).conversations.length, 0);
  assert.equal((await listUserConversations(null, staffOwner)).conversations.length, 0);

  // Cross-account ownership checks must strictly return 'forbidden'
  assert.equal((await verifyConversationOwnership(null, adminConv.id, patientOwner)).status, 'forbidden');
  assert.equal((await getUserConversationWithMessages(null, adminConv.id, doctorOwner)).status, 'forbidden');
  assert.equal((await deleteUserConversation(null, adminConv.id, staffOwner)).status, 'forbidden');

  // Same userId with a different role must also be blocked
  const sameUserDifferentRole = { userId: adminOwner.userId, role: 'patient' as const };
  assert.equal(
    (await verifyConversationOwnership(null, adminConv.id, sameUserDifferentRole)).status,
    'forbidden'
  );

  // Session hijack check must detect that Admin owns the session_id
  assert.equal(
    await isSessionOwnedByAnotherUser(null, adminConv.session_id, { authenticated: true, ...patientOwner }),
    true
  );
  assert.equal(
    await isSessionOwnedByAnotherUser(null, adminConv.session_id, { authenticated: false }),
    true
  );
  assert.equal(
    await isSessionOwnedByAnotherUser(null, adminConv.session_id, { authenticated: true, ...adminOwner }),
    false
  );

  // Owner can still read and delete their own conversation
  const ownedRead = await getUserConversationWithMessages(null, adminConv.id, adminOwner);
  assert.equal(ownedRead.status, 'ok');
  assert.equal(ownedRead.messages?.length, 2);

  const ownedDel = await deleteUserConversation(null, adminConv.id, adminOwner);
  assert.equal(ownedDel.status, 'ok');
  assert.equal((await listUserConversations(null, adminOwner)).conversations.length, 0);

  _clearInMemoryConversationStoreForTests();
});

// ============================================================================
// 3. LIVE END-TO-END HTTP TESTS: MULTI-ROLE ACCOUNT SWITCHING & ISOLATION
// ============================================================================

test('Live End-to-End Multi-Role Chatbot Isolation: Admin -> Patient -> Doctor -> Staff switching, RAG categories, cross-account 403, and role-authorized live DB', async () => {
  const runSuffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;

  const adminToken = makeTestToken({
    id: `iso-admin-${runSuffix}`,
    role: 'admin',
    email: `iso.admin.${runSuffix}@mediai.test`,
    patient_id: 'ADM_ISO',
  });
  const patientToken = makeTestToken({
    id: `iso-patient-${runSuffix}`,
    role: 'patient',
    email: `iso.patient.${runSuffix}@mediai.test`,
    patient_id: 'P1001',
  });
  const doctorToken = makeTestToken({
    id: `iso-doctor-${runSuffix}`,
    role: 'doctor',
    email: `iso.doctor.${runSuffix}@mediai.test`,
    doctor_id: 'D1001',
  });
  const staffToken = makeTestToken({
    id: `iso-staff-${runSuffix}`,
    role: 'staff',
    email: `iso.staff.${runSuffix}@mediai.test`,
    staff_id: 'S1001',
  });

  // 0. Unauthenticated conversation access must return 401
  const unauthListRes = await fetch(`${SERVER_URL}/api/ai/conversations`);
  assert.equal(unauthListRes.status, 401, 'Unauthenticated GET /api/ai/conversations must return 401');

  const unauthCreateRes = await fetch(`${SERVER_URL}/api/ai/conversations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Unauthorized thread' }),
  });
  assert.equal(unauthCreateRes.status, 401, 'Unauthenticated POST /api/ai/conversations must return 401');

  const seenSessionIds = new Set<string>();

  // --------------------------------------------------------------------------
  // STEP 1: ADMIN logs in, creates conversations, tests 5 RAG categories + live DB
  // --------------------------------------------------------------------------
  const adminCreateRes = await fetch(`${SERVER_URL}/api/ai/conversations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({ title: 'Admin Governance Check' }),
  });
  assert.equal(adminCreateRes.status, 201);
  const adminCreateData = await adminCreateRes.json();
  const adminConv1Id = adminCreateData.conversation.id as string;
  const adminSession1 = adminCreateData.conversation.session_id as string;
  assert.ok(adminConv1Id, 'Admin conversation ID must be created');
  assert.ok(adminSession1.startsWith('mediai-admin-'), 'Admin session ID must be role-scoped');
  seenSessionIds.add(adminSession1);

  // Admin asks Admin RAG question in conversation 1
  const adminRagRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({
      message: 'What is the purpose and scope of Admin?',
      conversation_id: adminConv1Id,
    }),
  });
  assert.equal(adminRagRes.status, 200);
  const adminRagData = await adminRagRes.json();
  assert.equal(adminRagData.userRole, 'admin');
  assert.equal(adminRagData.conversationId, adminConv1Id);
  assert.equal(adminRagData.sessionId, adminSession1);
  assert.deepEqual(adminRagData.authorizedCategories, [
    'patients',
    'doctors',
    'staff',
    'common',
    'admin',
  ]);

  // Admin asks authorized hospital-wide live DB query with auto_create_conversation=true
  const adminLiveRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({
      message: 'How many patients are registered in the hospital?',
      auto_create_conversation: true,
    }),
  });
  assert.equal(adminLiveRes.status, 200);
  const adminLiveData = await adminLiveRes.json();
  const adminConv2Id = adminLiveData.conversationId as string;
  const adminSession2 = adminLiveData.sessionId as string;
  assert.ok(adminConv2Id && adminConv2Id !== adminConv1Id, 'Second Admin conversation must have distinct ID');
  assert.equal(seenSessionIds.has(adminSession2), false, 'Second Admin conversation must have unique session_id');
  seenSessionIds.add(adminSession2);
  assert.equal(adminLiveData.queryMode, 'live_db', 'Admin hospital-wide patient count must use live_db');
  assert.equal(
    /access restricted/i.test(String(adminLiveData.reply || '')),
    false,
    'Admin must be authorized for hospital-wide patient count'
  );

  // Admin lists conversations -> sees both Admin conversations
  const adminListRes = await fetch(`${SERVER_URL}/api/ai/conversations`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(adminListRes.status, 200);
  const adminListData = await adminListRes.json();
  const adminIds = (adminListData.conversations || []).map((c: any) => c.id);
  assert.ok(adminIds.includes(adminConv1Id));
  assert.ok(adminIds.includes(adminConv2Id));

  // Verify messages were persisted inside Admin conversation 1
  const adminConv1DetailRes = await fetch(`${SERVER_URL}/api/ai/conversations/${adminConv1Id}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(adminConv1DetailRes.status, 200);
  const adminConv1Detail = await adminConv1DetailRes.json();
  assert.ok((adminConv1Detail.messages || []).length >= 2, 'Admin conversation must persist user + assistant messages');

  // --------------------------------------------------------------------------
  // STEP 2: LOGOUT -> PATIENT logs in; must see ZERO Admin conversations
  // --------------------------------------------------------------------------
  const patInitialListRes = await fetch(`${SERVER_URL}/api/ai/conversations`, {
    headers: { Authorization: `Bearer ${patientToken}` },
  });
  assert.equal(patInitialListRes.status, 200);
  const patInitialList = await patInitialListRes.json();
  assert.equal(
    (patInitialList.conversations || []).length,
    0,
    'Patient must see ZERO conversations from prior Admin session'
  );

  // Patient creates a Patient conversation while attempting to spoof Admin role/categories
  const patChatRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${patientToken}`,
    },
    body: JSON.stringify({
      message: 'How can patients book appointments?',
      auto_create_conversation: true,
      role: 'admin',
      allowed_categories: ['patients', 'doctors', 'staff', 'common', 'admin'],
    }),
  });
  assert.equal(patChatRes.status, 200);
  const patChatData = await patChatRes.json();
  const patientConvId = patChatData.conversationId as string;
  const patientSessionId = patChatData.sessionId as string;
  assert.ok(patientConvId, 'Patient conversation must be auto-created');
  assert.ok(patientSessionId.startsWith('mediai-patient-'), 'Patient session must be patient-scoped');
  assert.equal(seenSessionIds.has(patientSessionId), false, 'Patient must not reuse any prior session_id');
  seenSessionIds.add(patientSessionId);
  assert.equal(patChatData.userRole, 'patient', 'Server must ignore spoofed client role');
  assert.deepEqual(
    patChatData.authorizedCategories,
    ['patients', 'common'],
    'Patient must strictly receive patients + common categories'
  );

  // Patient live DB authorization: hospital-wide patient count MUST be denied
  const patDeniedLiveRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${patientToken}`,
    },
    body: JSON.stringify({
      message: 'How many patients are registered in the hospital?',
      conversation_id: patientConvId,
    }),
  });
  assert.equal(patDeniedLiveRes.status, 200);
  const patDeniedLiveData = await patDeniedLiveRes.json();
  assert.match(
    String(patDeniedLiveData.reply || ''),
    /access restricted|not authorized|only available to/i,
    'Patient must NOT access hospital-wide patient totals'
  );

  // Patient sees ONLY Patient conversations
  const patListAfterRes = await fetch(`${SERVER_URL}/api/ai/conversations`, {
    headers: { Authorization: `Bearer ${patientToken}` },
  });
  const patListAfter = await patListAfterRes.json();
  assert.deepEqual(
    (patListAfter.conversations || []).map((c: any) => c.id),
    [patientConvId],
    'Patient list must contain strictly Patient conversations'
  );

  // --------------------------------------------------------------------------
  // STEP 3: LOGOUT -> DOCTOR logs in; must see ZERO Admin/Patient conversations
  // --------------------------------------------------------------------------
  const docInitialListRes = await fetch(`${SERVER_URL}/api/ai/conversations`, {
    headers: { Authorization: `Bearer ${doctorToken}` },
  });
  assert.equal(docInitialListRes.status, 200);
  const docInitialList = await docInitialListRes.json();
  assert.equal((docInitialList.conversations || []).length, 0, 'Doctor must start with 0 conversations');

  const docChatRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${doctorToken}`,
    },
    body: JSON.stringify({
      message: 'What are the responsibilities of doctors?',
      auto_create_conversation: true,
      role: 'admin',
      allowed_categories: ['admin', 'patients'],
    }),
  });
  assert.equal(docChatRes.status, 200);
  const docChatData = await docChatRes.json();
  const doctorConvId = docChatData.conversationId as string;
  const doctorSessionId = docChatData.sessionId as string;
  assert.ok(doctorConvId);
  assert.ok(doctorSessionId.startsWith('mediai-doctor-'));
  assert.equal(seenSessionIds.has(doctorSessionId), false);
  seenSessionIds.add(doctorSessionId);
  assert.equal(docChatData.userRole, 'doctor');
  assert.deepEqual(docChatData.authorizedCategories, ['doctors', 'common']);

  // Doctor live DB authorization: today's appointments is authorized for Doctor
  const docLiveRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${doctorToken}`,
    },
    body: JSON.stringify({
      message: 'How many appointments are scheduled today?',
      conversation_id: doctorConvId,
    }),
  });
  assert.equal(docLiveRes.status, 200);
  const docLiveData = await docLiveRes.json();
  assert.equal(docLiveData.queryMode, 'live_db');

  // --------------------------------------------------------------------------
  // STEP 4: LOGOUT -> STAFF logs in; must see ZERO Admin/Patient/Doctor conversations
  // --------------------------------------------------------------------------
  const staffInitialListRes = await fetch(`${SERVER_URL}/api/ai/conversations`, {
    headers: { Authorization: `Bearer ${staffToken}` },
  });
  assert.equal(staffInitialListRes.status, 200);
  const staffInitialList = await staffInitialListRes.json();
  assert.equal((staffInitialList.conversations || []).length, 0, 'Staff must start with 0 conversations');

  const staffChatRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${staffToken}`,
    },
    body: JSON.stringify({
      message: 'What are the responsibilities of hospital staff?',
      auto_create_conversation: true,
      role: 'admin',
      allowed_categories: ['admin', 'doctors'],
    }),
  });
  assert.equal(staffChatRes.status, 200);
  const staffChatData = await staffChatRes.json();
  const staffConvId = staffChatData.conversationId as string;
  const staffSessionId = staffChatData.sessionId as string;
  assert.ok(staffConvId);
  assert.ok(staffSessionId.startsWith('mediai-staff-'));
  assert.equal(seenSessionIds.has(staffSessionId), false);
  seenSessionIds.add(staffSessionId);
  assert.equal(staffChatData.userRole, 'staff');
  assert.deepEqual(staffChatData.authorizedCategories, ['staff', 'common']);

  // Staff live DB authorization: staff assignments authorized, hospital-wide patient count denied
  const staffLiveRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${staffToken}`,
    },
    body: JSON.stringify({
      message: 'How many staff members are assigned to doctors?',
      conversation_id: staffConvId,
    }),
  });
  assert.equal(staffLiveRes.status, 200);
  const staffLiveData = await staffLiveRes.json();
  assert.equal(staffLiveData.queryMode, 'live_db');

  const staffDeniedRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${staffToken}`,
    },
    body: JSON.stringify({
      message: 'How many patients are registered in the hospital?',
      conversation_id: staffConvId,
    }),
  });
  assert.equal(staffDeniedRes.status, 200);
  const staffDeniedData = await staffDeniedRes.json();
  assert.match(
    String(staffDeniedData.reply || ''),
    /access restricted|not authorized|only available to/i,
    'Staff must NOT access hospital-wide patient totals'
  );

  // --------------------------------------------------------------------------
  // STEP 5: CROSS-ACCOUNT & SESSION-HIJACK REJECTION (ALL MUST RETURN 403)
  // --------------------------------------------------------------------------
  // Patient attempts to read Admin's conversation
  const patReadAdminRes = await fetch(`${SERVER_URL}/api/ai/conversations/${adminConv1Id}`, {
    headers: { Authorization: `Bearer ${patientToken}` },
  });
  assert.equal(patReadAdminRes.status, 403, 'Patient reading Admin conversation must return 403');

  // Doctor attempts to delete Admin's conversation
  const docDelAdminRes = await fetch(`${SERVER_URL}/api/ai/conversations/${adminConv1Id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${doctorToken}` },
  });
  assert.equal(docDelAdminRes.status, 403, 'Doctor deleting Admin conversation must return 403');

  // Staff attempts to send a message into Admin's conversation_id
  const staffChatAdminConvRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${staffToken}`,
    },
    body: JSON.stringify({
      message: 'Hijack attempt',
      conversation_id: adminConv1Id,
    }),
  });
  assert.equal(
    staffChatAdminConvRes.status,
    403,
    'Staff posting into Admin conversation_id must return 403'
  );

  // Patient attempts to reuse Admin's session_id directly
  const patHijackSessionRes = await fetch(`${SERVER_URL}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${patientToken}`,
    },
    body: JSON.stringify({
      message: 'Reuse Admin session attempt',
      session_id: adminSession1,
    }),
  });
  assert.equal(
    patHijackSessionRes.status,
    403,
    'Patient reusing Admin session_id must return 403'
  );

  // Doctor attempts to reset Admin's session_id
  const docDeleteAdminSessionRes = await fetch(
    `${SERVER_URL}/api/ai/session/${encodeURIComponent(adminSession1)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${doctorToken}` },
    }
  );
  assert.equal(
    docDeleteAdminSessionRes.status,
    403,
    'Doctor deleting Admin session_id must return 403'
  );

  // Even Admin cannot read another user's private Patient conversation
  const adminReadPatRes = await fetch(`${SERVER_URL}/api/ai/conversations/${patientConvId}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(
    adminReadPatRes.status,
    403,
    'Admin reading another user private Patient conversation must return 403'
  );

  // --------------------------------------------------------------------------
  // STEP 6: CLEANUP BY EACH CONVERSATION OWNER
  // --------------------------------------------------------------------------
  const cleanupTargets: Array<{ token: string; id: string }> = [
    { token: adminToken, id: adminConv1Id },
    { token: adminToken, id: adminConv2Id },
    { token: patientToken, id: patientConvId },
    { token: doctorToken, id: doctorConvId },
    { token: staffToken, id: staffConvId },
  ];

  for (const target of cleanupTargets) {
    const delRes = await fetch(`${SERVER_URL}/api/ai/conversations/${target.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${target.token}` },
    });
    assert.equal(delRes.status, 200, `Owner deleting conversation ${target.id} must succeed`);
  }
});
