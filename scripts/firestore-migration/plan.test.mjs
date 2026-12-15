import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fieldHash, makePlan } from './plan.mjs';

const project = 'demo-skvault-migration';
const database = 'migration-test';
const root = `projects/${project}/databases/${database}/documents/`;
const now = '2026-12-16T00:00:00.000000Z';
const s = stringValue => ({ stringValue });
const doc = (id, path = 'files/' + id) => ({
  name: root + path, updateTime: now, fields: {
    id: s(id), name: s('Synthetic-' + id), size: s('1 KB'),
    sizeBytes: { integerValue: '1000' }, date: s('Dec 16, 2026'),
    timestamp: { integerValue: '1797379200000' }, category: s('documents'),
    retention: s('25 Years'), retentionColor: s('long'), thumb: { nullValue: null },
    icon: s('doc'), checksum: s('synthetic-checksum'), mimeType: s('application/pdf')
  }
});
const proof = (d, uid) => ({
  id: d.fields.id.stringValue, uid, sourceHash: fieldHash(d.fields),
  approved: true, reviewer: 'synthetic-reviewer-1', secondReviewer: 'synthetic-reviewer-2',
  evidenceType: 'authenticated-upload-log', evidenceRef: 'synthetic-proof',
  evidenceSha256: 'a'.repeat(64)
});
function fixture() {
  const a = doc('alpha'), b = doc('beta');
  return {
    snapshot: { format: 'skvault-firestore-snapshot-v1', projectId: project, databaseId: database,
      capturedAt: now, attestations: { writesFrozen: true, legacyComplete: true,
        destinationComplete: true, authInventoryComplete: true, reviewer: 'synthetic-operator' },
      activeUids: ['alice', 'bob'], legacy: [a, b], destination: [] },
    approvals: [proof(a, 'alice'), proof(b, 'bob')]
  };
}
const pack = f => {
  const snapshot = Buffer.from(JSON.stringify(f.snapshot));
  const ownership = Buffer.from(JSON.stringify({ format: 'skvault-ownership-v1',
    snapshotSha256: createHash('sha256').update(snapshot).digest('hex'), approvals: f.approvals }));
  return [snapshot, ownership];
};
const plan = f => makePlan(...pack(f), project, database);
const row = (p, id) => p.records.find(r => r.sourcePath === 'files/' + id);

test('two synthetic owners map to isolated target paths, same source IDs and zero writes', () => {
  const f = fixture(), before = JSON.stringify(f);
  const p = plan(f);
  assert.deepEqual(p.counts, { create: 2, identical: 0, blocked: 0 });
  assert.equal(row(p, 'alpha').targetPath, 'users/alice/files/alpha');
  assert.equal(row(p, 'beta').targetPath, 'users/bob/files/beta');
  assert.equal(p.writes, 0);
  assert.equal(JSON.stringify(f), before);
  assert.equal(JSON.stringify(p).includes('Synthetic-alpha'), false);
});
test('no evidence means quarantine, never assign to first user', () => {
  const f = fixture(); f.approvals.shift();
  const p = plan(f);
  assert.equal(row(p, 'alpha').status, 'blocked');
  assert.equal(row(p, 'alpha').targetPath, undefined);
  assert.equal(p.reviewStatus, 'BLOCKED');
});
test('nonexistent or disabled UID cannot be assigned', () => {
  const f = fixture(); f.approvals[0].uid = 'unknown';
  assert.equal(row(plan(f), 'alpha').reason, 'ownership-not-verified');
});
test('forged/self-declared owner without accepted independent evidence is blocked', () => {
  const f = fixture(); f.approvals[0].evidenceType = 'self-claimed-uid';
  assert.equal(row(plan(f), 'alpha').reason, 'ownership-not-verified');
});
test('second reviewer must be distinct', () => {
  const f = fixture(); f.approvals[0].secondReviewer = ' Synthetic-Reviewer-1 ';
  assert.equal(row(plan(f), 'alpha').status, 'blocked');
});
test('modified source fields invalidate earlier proof', () => {
  const f = fixture(); f.snapshot.legacy[0].fields.name = s('Changed');
  assert.equal(row(plan(f), 'alpha').reason, 'ownership-not-verified');
});
test('duplicate ownership approval aborts even for two otherwise active users', () => {
  const f = fixture(); f.approvals.push(proof(f.snapshot.legacy[0], 'bob'));
  assert.throws(() => plan(f), /Ambiguous ownership/);
});
test('path traversal UID is blocked', () => {
  const f = fixture(); f.approvals[0].uid = 'alice/files/alpha';
  assert.equal(row(plan(f), 'alpha').status, 'blocked');
});
test('body ID mismatch is not silently rewritten', () => {
  const f = fixture(); f.snapshot.legacy[0].fields.id = s('other');
  assert.equal(row(plan(f), 'alpha').reason, 'unsupported-schema-or-id');
});
test('older blueprint / unknown fields remain in source, quarantined', () => {
  const f = fixture(); f.snapshot.legacy[0].fields.rawBytes = { integerValue: '23' };
  assert.equal(row(plan(f), 'alpha').reason, 'unsupported-schema-or-id');
});
test('existing same-owner identical record is idempotently skipped', () => {
  const f = fixture(); f.snapshot.destination.push(doc('alpha', 'users/alice/files/alpha'));
  assert.equal(row(plan(f), 'alpha').status, 'identical');
  assert.deepEqual(plan(f).counts, { create: 1, identical: 1, blocked: 0 });
});
test('existing same-owner modified destination is never overwritten', () => {
  const f = fixture(); const target = doc('alpha', 'users/alice/files/alpha');
  target.fields.size = s('2 KB'); f.snapshot.destination.push(target);
  assert.equal(row(plan(f), 'alpha').reason, 'destination-conflict');
});
test('same ID under Bob is investigated, not copied to Alice', () => {
  const f = fixture(); f.snapshot.destination.push(doc('alpha', 'users/bob/files/alpha'));
  assert.equal(row(plan(f), 'alpha').reason, 'same-id-under-another-user');
});
test('wrong project or named database is rejected, not defaulted', () => {
  const bytes = pack(fixture());
  assert.throws(() => makePlan(...bytes, 'other-project', database), /mismatch/);
  assert.throws(() => makePlan(...bytes, project, '(default)'), /mismatch/);
});
test('snapshot modification after approval invalidates approval manifest', () => {
  const [snapshot, ownership] = pack(fixture());
  assert.throws(() => makePlan(Buffer.concat([snapshot, Buffer.from(' ')]), ownership, project, database), /bind/);
});
test('incomplete inventory or unfrozen writes stops the plan', () => {
  const f = fixture(); f.snapshot.attestations.writesFrozen = false;
  assert.throws(() => plan(f), /Frozen complete/);
  f.snapshot.attestations.writesFrozen = true;
  f.snapshot.attestations.destinationComplete = false;
  assert.throws(() => plan(f), /Frozen complete/);
});
test('destination from different database or duplicate source ID aborts', () => {
  const f = fixture(); const wrong = doc('alpha', 'users/alice/files/alpha');
  wrong.name = wrong.name.replace(database, 'other-database');
  f.snapshot.destination.push(wrong);
  assert.throws(() => plan(f), /database identity/);
  f.snapshot.destination = []; f.snapshot.legacy.push(f.snapshot.legacy[0]);
  assert.throws(() => plan(f), /Duplicate document/);
});
test('integer precision is not silently lost', () => {
  const f = fixture(); f.snapshot.legacy[0].fields.sizeBytes.integerValue = '9007199254740993';
  assert.equal(row(plan(f), 'alpha').reason, 'unsupported-schema-or-id');
});
test('CLI applies nothing, generates private plan once, leaves inputs intact and rejects apply', () => {
  const dir = mkdtempSync(join(tmpdir(), 'skvault-synthetic-'));
  const [snapshot, ownership] = pack(fixture());
  const src = join(dir, 'snapshot.json'), owners = join(dir, 'owners.json'), out = join(dir, 'plan.json');
  writeFileSync(src, snapshot, { mode: 0o600 }); writeFileSync(owners, ownership, { mode: 0o600 });
  const script = fileURLToPath(new URL('./plan.mjs', import.meta.url));
  const run = mode => spawnSync(process.execPath, [script, mode, project, database, src, owners, out], { encoding: 'utf8' });
  assert.equal(run('--apply').status, 1); assert.equal(existsSync(out), false);
  const dry = run('--dry-run'); assert.equal(dry.status, 0, dry.stderr);
  const saved = readFileSync(out);
  assert.equal(JSON.parse(saved).writes, 0);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.equal(run('--dry-run').status, 1);
  assert.deepEqual(readFileSync(out), saved);
  assert.deepEqual(readFileSync(src), snapshot);
  assert.deepEqual(readFileSync(owners), ownership);
});
test('CLI returns explicit blocked exit status and never writes destinations', () => {
  const f = fixture(); f.approvals = [];
  const [snapshot, ownership] = pack(f);
  const dir = mkdtempSync(join(tmpdir(), 'skvault-blocked-'));
  const a = join(dir, 'a.json'), b = join(dir, 'b.json'), c = join(dir, 'plan.json');
  writeFileSync(a, snapshot, {mode: 0o600}); writeFileSync(b, ownership, {mode: 0o600});
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('./plan.mjs', import.meta.url)),
    '--dry-run', project, database, a, b, c], {encoding: 'utf8'});
  assert.equal(run.status, 2);
  const p = JSON.parse(readFileSync(c));
  assert.equal(p.counts.blocked, 2); assert.equal(p.writes, 0);
});
