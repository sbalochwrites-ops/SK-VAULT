// Safe local Firebase Emulator test runner for SK-VAULT firestore.rules
const http = require('http');

const PROJECT_ID = 'demo-sk-vault';
const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8088';
const [host, portStr] = EMULATOR_HOST.split(':');
const port = parseInt(portStr, 10);

const ALICE_UID = 'alice_123';
const BOB_UID = 'bob_456';

// Helper to create an unsigned mock JWT accepted by Firebase Auth & Firestore Emulator
function createMockJwt(uid, email = `${uid}@test.com`) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    sub: uid,
    user_id: uid,
    uid: uid,
    email: email,
    aud: PROJECT_ID,
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
    auth_time: Math.floor(Date.now() / 1000)
  })).toString('base64url');
  return `${header}.${payload}.`;
}

function firestoreRequest(method, docPath, body = null, token = null) {
  return new Promise((resolve, reject) => {
    const headers = {
      'Content-Type': 'application/json',
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const options = {
      hostname: host,
      port: port,
      path: `/v1/projects/${PROJECT_ID}/databases/(default)/documents/${docPath}`,
      method: method,
      headers: headers,
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => data += chunk);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (e) {}
        resolve({
          statusCode: res.statusCode,
          body: json || data
        });
      });
    });

    req.on('error', reject);
    if (body) {
      req.write(JSON.stringify(body));
    }
    req.end();
  });
}

// Convert JSON object into Firestore document format
function toFirestoreDocument(fields) {
  const formatted = {};
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === 'string') {
      formatted[key] = { stringValue: value };
    } else if (typeof value === 'number') {
      if (Number.isInteger(value)) {
        formatted[key] = { integerValue: value.toString() };
      } else {
        formatted[key] = { doubleValue: value };
      }
    } else if (typeof value === 'boolean') {
      formatted[key] = { booleanValue: value };
    } else if (value === null) {
      formatted[key] = { nullValue: null };
    }
  }
  return { fields: formatted };
}

async function runTests() {
  console.log('====================================================');
  console.log('  SK-VAULT Firestore Security Rules Verification   ');
  console.log('  Target Project:', PROJECT_ID);
  console.log('  Emulator:', `${host}:${port}`);
  console.log('====================================================\n');

  const aliceToken = createMockJwt(ALICE_UID);
  const bobToken = createMockJwt(BOB_UID);

  let passed = 0;
  let failed = 0;

  function assert(condition, message) {
    if (condition) {
      console.log(`  [PASS] ${message}`);
      passed++;
    } else {
      console.error(`  [FAIL] ${message}`);
      failed++;
    }
  }

  const validAliceScopedFile = {
    id: 'vault_file_1',
    name: 'SecretBlueprint.pdf',
    size: '4.2 MB',
    sizeBytes: 4200000,
    category: 'documents',
    date: 'Dec 16, 2026',
    timestamp: 1797379200000,
    userId: ALICE_UID,
    retention: 'forever',
    retentionColor: 'forever',
    icon: 'doc',
    mimeType: 'application/pdf'
  };

  const validAliceRootFile = {
    id: 'root_file_alice',
    name: 'FinancialLedger.pdf',
    size: '1.5 MB',
    sizeBytes: 1500000,
    category: 'documents',
    date: 'Dec 16, 2026',
    timestamp: 1797379200000,
    userId: ALICE_UID,
    retention: 'forever',
    retentionColor: 'forever',
    icon: 'doc',
    mimeType: 'application/pdf'
  };

  // --- Suite 1: Unauthenticated Access Denied ---
  console.log('--- Test Suite 1: Unauthenticated Access Denied ---');
  const res1 = await firestoreRequest('GET', `users/${ALICE_UID}/files/vault_file_1`);
  assert(res1.statusCode === 403, 'Unauthenticated user cannot read /users/{userId}/files');

  const res2 = await firestoreRequest('PATCH', `users/${ALICE_UID}/files/vault_file_1`, toFirestoreDocument(validAliceScopedFile));
  assert(res2.statusCode === 403, 'Unauthenticated user cannot write to /users/{userId}/files');

  const res3 = await firestoreRequest('GET', `files/root_file_alice`);
  assert(res3.statusCode === 403, 'Unauthenticated user cannot read /files/{fileId}');

  const res4 = await firestoreRequest('PATCH', `files/root_file_alice`, toFirestoreDocument(validAliceRootFile));
  assert(res4.statusCode === 403, 'Unauthenticated user cannot write to /files/{fileId}');

  // --- Suite 2: Authorized User Operations on /users/{userId}/files ---
  console.log('\n--- Test Suite 2: Scoped Collection /users/{userId}/files (Alice) ---');
  const res5 = await firestoreRequest('PATCH', `users/${ALICE_UID}/files/vault_file_1`, toFirestoreDocument(validAliceScopedFile), aliceToken);
  assert(res5.statusCode === 200, `Alice successfully creates file in /users/alice/files (Status: ${res5.statusCode})`);

  const res6 = await firestoreRequest('GET', `users/${ALICE_UID}/files/vault_file_1`, null, aliceToken);
  assert(res6.statusCode === 200, `Alice successfully reads file from /users/alice/files (Status: ${res6.statusCode})`);

  const updatedAliceScoped = { ...validAliceScopedFile, name: 'SecretBlueprint_v2.pdf' };
  const res7 = await firestoreRequest('PATCH', `users/${ALICE_UID}/files/vault_file_1`, toFirestoreDocument(updatedAliceScoped), aliceToken);
  assert(res7.statusCode === 200, `Alice successfully updates file in /users/alice/files (Status: ${res7.statusCode})`);

  // --- Suite 3: Cross-User Isolation on /users/{userId}/files ---
  console.log('\n--- Test Suite 3: Cross-User Isolation on /users/{userId}/files ---');
  const res8 = await firestoreRequest('GET', `users/${ALICE_UID}/files/vault_file_1`, null, bobToken);
  assert(res8.statusCode === 403, `Bob cannot read Alice's scoped file (Status: ${res8.statusCode} PERMISSION_DENIED)`);

  const bobTamperScoped = { ...validAliceScopedFile, name: 'TamperedByBob.pdf' };
  const res9 = await firestoreRequest('PATCH', `users/${ALICE_UID}/files/vault_file_1`, toFirestoreDocument(bobTamperScoped), bobToken);
  assert(res9.statusCode === 403, `Bob cannot modify Alice's scoped file (Status: ${res9.statusCode} PERMISSION_DENIED)`);

  const res10 = await firestoreRequest('DELETE', `users/${ALICE_UID}/files/vault_file_1`, null, bobToken);
  assert(res10.statusCode === 403, `Bob cannot delete Alice's scoped file (Status: ${res10.statusCode} PERMISSION_DENIED)`);

  // --- Suite 4: Authorized User Operations on root /files/{fileId} ---
  console.log('\n--- Test Suite 4: Root Collection /files/{fileId} (Alice) ---');
  const res11 = await firestoreRequest('PATCH', `files/root_file_alice`, toFirestoreDocument(validAliceRootFile), aliceToken);
  assert(res11.statusCode === 200, `Alice successfully creates file in /files/{fileId} (Status: ${res11.statusCode})`);

  const res12 = await firestoreRequest('GET', `files/root_file_alice`, null, aliceToken);
  assert(res12.statusCode === 200, `Alice successfully reads her file in /files/{fileId} (Status: ${res12.statusCode})`);

  const updatedAliceRoot = { ...validAliceRootFile, name: 'FinancialLedger_2026.pdf' };
  const res13 = await firestoreRequest('PATCH', `files/root_file_alice`, toFirestoreDocument(updatedAliceRoot), aliceToken);
  assert(res13.statusCode === 200, `Alice successfully updates her file in /files/{fileId} (Status: ${res13.statusCode})`);

  // --- Suite 5: Cross-User Isolation on root /files/{fileId} ---
  console.log('\n--- Test Suite 5: Cross-User Isolation on root /files/{fileId} ---');
  const res14 = await firestoreRequest('GET', `files/root_file_alice`, null, bobToken);
  assert(res14.statusCode === 403, `Bob cannot read Alice's root file (Status: ${res14.statusCode} PERMISSION_DENIED)`);

  const bobTamperRoot = { ...validAliceRootFile, name: 'RootTamperedByBob.pdf' };
  const res15 = await firestoreRequest('PATCH', `files/root_file_alice`, toFirestoreDocument(bobTamperRoot), bobToken);
  assert(res15.statusCode === 403, `Bob cannot modify Alice's root file (Status: ${res15.statusCode} PERMISSION_DENIED)`);

  const res16 = await firestoreRequest('DELETE', `files/root_file_alice`, null, bobToken);
  assert(res16.statusCode === 403, `Bob cannot delete Alice's root file (Status: ${res16.statusCode} PERMISSION_DENIED)`);

  // --- Suite 6: Schema Validation & Anti-Tampering ---
  console.log('\n--- Test Suite 6: Schema Validation & Anti-Tampering ---');
  
  // 6a. Alice cannot spoof userId in scoped collection
  const spoofedScoped = { ...validAliceScopedFile, id: 'spoofed_1', userId: BOB_UID };
  const res17 = await firestoreRequest('PATCH', `users/${ALICE_UID}/files/spoofed_1`, toFirestoreDocument(spoofedScoped), aliceToken);
  assert(res17.statusCode === 403, 'Rejected scoped creation with spoofed userId');

  // 6b. Alice cannot spoof userId in root collection
  const spoofedRoot = { ...validAliceRootFile, id: 'spoofed_root', userId: BOB_UID };
  const res18 = await firestoreRequest('PATCH', `files/spoofed_root`, toFirestoreDocument(spoofedRoot), aliceToken);
  assert(res18.statusCode === 403, 'Rejected root creation with spoofed userId');

  // 6c. Missing required fields
  const incompleteFile = {
    id: 'incomplete_1',
    name: 'test.jpg',
    size: '1 MB',
    category: 'photos',
    date: 'Dec 16, 2026',
    timestamp: 1797379200000,
    userId: ALICE_UID
  };
  const res19 = await firestoreRequest('PATCH', `users/${ALICE_UID}/files/incomplete_1`, toFirestoreDocument(incompleteFile), aliceToken);
  assert(res19.statusCode === 403, 'Rejected creation with missing required fields (sizeBytes)');

  // 6d. Invalid category enum
  const invalidCatFile = { ...validAliceScopedFile, id: 'bad_cat_1', category: 'malicious_category' };
  const res20 = await firestoreRequest('PATCH', `users/${ALICE_UID}/files/bad_cat_1`, toFirestoreDocument(invalidCatFile), aliceToken);
  assert(res20.statusCode === 403, 'Rejected creation with invalid category enum');

  // --- Suite 7: Default Deny on Undefined Collections ---
  console.log('\n--- Test Suite 7: Catch-All Default Deny ---');
  const res21 = await firestoreRequest('GET', `system/config`, null, aliceToken);
  assert(res21.statusCode === 403, 'Catch-all denies read to unlisted system collection');

  const res22 = await firestoreRequest('PATCH', `admin/secrets`, toFirestoreDocument({ secret: 'data' }), aliceToken);
  assert(res22.statusCode === 403, 'Catch-all denies write to unlisted admin collection');

  // --- Suite 8: Teardown & Clean Deletion ---
  console.log('\n--- Test Suite 8: Authorized Deletion & Cleanup ---');
  const res23 = await firestoreRequest('DELETE', `users/${ALICE_UID}/files/vault_file_1`, null, aliceToken);
  assert(res23.statusCode === 200, `Alice successfully deletes her own scoped file (Status: ${res23.statusCode})`);

  const res24 = await firestoreRequest('DELETE', `files/root_file_alice`, null, aliceToken);
  assert(res24.statusCode === 200, `Alice successfully deletes her own root file (Status: ${res24.statusCode})`);

  console.log('\n====================================================');
  console.log(`Results: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
  console.log('====================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Test execution error:', err);
  process.exit(1);
});
