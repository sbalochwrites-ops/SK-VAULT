/**
 * Real rules integration test, not a rules simulation.
 * Only run against the explicit, disposable named local emulator database.
 * No credentials, Admin SDK, production endpoints or real records.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const project = 'demo-skvault-migration';
const authHost = '127.0.0.1:19099';
const firestoreHost = '127.0.0.1:18080';
const base = `http://${firestoreHost}/v1/projects/${project}/databases/migration-test/documents`;
const authBase = `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-key`;
const enabled = process.env.SKV_RUN_EMULATOR_TESTS === '1';

const localFetch = (url, options = {}) => fetch(url, {
  ...options, redirect: 'error', signal: AbortSignal.timeout(15000)
});
async function signup() {
  const r = await localFetch(authBase, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ returnSecureToken: true }) });
  assert.equal(r.status, 200, 'Auth emulator signup failed');
  const { localId: uid, idToken: token } = await r.json();
  assert.ok(uid && token);
  return { uid, token };
}
const call = (path, method = 'GET', user, body) => localFetch(base + '/' + path, {
  method, headers: { 'Content-Type': 'application/json', ...(user ? { Authorization: 'Bearer ' + user.token } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {})
});
const denied = async r => {
  assert.equal(r.status, 403, 'Expected Firestore PERMISSION_DENIED (fail if emulator rules are open)');
  assert.equal((await r.json()).error.status, 'PERMISSION_DENIED');
};
const ok = async r => {
  assert.equal(r.status, 200, 'Expected operation allowed under actual Firestore rules');
  return r.json();
};

test('actual named DB rules isolate two authenticated users and deny legacy/anonymous access',
  { skip: enabled ? false : 'requires explicitly started local Firestore + Auth emulators' }, async t => {
    assert.equal(process.env.FIRESTORE_EMULATOR_HOST, firestoreHost, 'Refusing non-local Firestore');
    assert.equal(process.env.FIREBASE_AUTH_EMULATOR_HOST, authHost, 'Refusing non-local Auth');
    assert.equal(process.env.GCLOUD_PROJECT, project, 'Refusing non-demo project');
    const a = await signup(), b = await signup();
    assert.notEqual(a.uid, b.uid);
    const id = 'synthetic-' + randomUUID();
    const aPath = `users/${a.uid}/files/${id}`;
    const bPath = `users/${b.uid}/files/${id}`;
    const aFields = { fields: { id: { stringValue: id }, name: { stringValue: 'Alice synthetic' } } };
    const bFields = { fields: { id: { stringValue: id }, name: { stringValue: 'Bob synthetic' } } };
    await t.test('own creates / reads, same ID independently scoped', async () => {
      await ok(await call(aPath, 'PATCH', a, aFields));
      await ok(await call(bPath, 'PATCH', b, bFields));
      assert.equal((await ok(await call(aPath, 'GET', a))).fields.name.stringValue, 'Alice synthetic');
      assert.equal((await ok(await call(bPath, 'GET', b))).fields.name.stringValue, 'Bob synthetic');
    });
    await t.test('own list and cross-user document/list denied both directions', async () => {
      const own = await ok(await call(`users/${a.uid}/files`, 'GET', a));
      assert.ok(own.documents.some(d => d.name.endsWith(aPath)));
      await denied(await call(bPath, 'GET', a));
      await denied(await call(aPath, 'GET', b));
      await denied(await call(`users/${b.uid}/files`, 'GET', a));
      await denied(await call(`users/${a.uid}/files`, 'GET', b));
    });
    await t.test('cross-user overwrite / create blocked; contents unchanged', async () => {
      await denied(await call(bPath, 'PATCH', a, aFields));
      await denied(await call(aPath, 'PATCH', b, bFields));
      await denied(await call(`users/${b.uid}/files/new-${id}`, 'PATCH', a, aFields));
      assert.equal((await ok(await call(bPath, 'GET', b))).fields.name.stringValue, 'Bob synthetic');
      assert.equal((await ok(await call(aPath, 'GET', a))).fields.name.stringValue, 'Alice synthetic');
    });
    await t.test('cross-user delete requests denied against nonexistent synthetic target', async () => {
      await denied(await call(`users/${b.uid}/files/absent-${id}`, 'DELETE', a));
      await denied(await call(`users/${a.uid}/files/absent-${id}`, 'DELETE', b));
    });
    await t.test('anonymous client denied; old global collection closed', async () => {
      await denied(await call(aPath));
      await denied(await call(aPath, 'PATCH', undefined, aFields));
      await denied(await call(`files/${id}`, 'GET', a));
      await denied(await call('files', 'GET', b));
      await denied(await call(`files/${id}`, 'PATCH', a, aFields));
    });
  });
