/** Offline only. No Firebase SDK, credentials, HTTP calls or apply/delete mode. */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const hex = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonempty = v => typeof v === 'string' && v.trim().length > 0;
const segment = v => nonempty(v) && v === v.trim() && !/[\/\x00-\x1f\x7f]/.test(v) &&
  v !== '.' && v !== '..' && !/^__.*__$/.test(v) && Buffer.byteLength(v) <= 1500;
const uidValid = v => segment(v) && v.length <= 128;
const timeValid = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/.test(v) &&
  Number.isFinite(Date.parse(v));
const need = (condition, message) => { if (!condition) throw new Error(message); };

// Canonical encoding for Firestore REST JSON fields: integerValue stays a string.
export const canonical = v => {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (object(v)) return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v);
};
export const fieldHash = fields => sha(canonical(fields));
const scalar = (f, key) => object(f) && Object.keys(f).length === 1 && Object.hasOwn(f, key);
const stringValue = f => scalar(f, 'stringValue') && typeof f.stringValue === 'string';
const integerValue = f => scalar(f, 'integerValue') && typeof f.integerValue === 'string' &&
  /^(0|[1-9]\d*)$/.test(f.integerValue) && Number.isSafeInteger(Number(f.integerValue));
const nullValue = f => scalar(f, 'nullValue') && f.nullValue === null;
const enumValue = (f, values) => stringValue(f) && values.includes(f.stringValue);
const stringFields = ['id', 'name', 'size', 'date', 'retention'];
const allowedFields = new Set([...stringFields, 'sizeBytes', 'timestamp', 'category',
  'retentionColor', 'thumb', 'icon', 'checksum', 'mimeType']);

// Preserve compatible VaultFile values exactly; quarantine unexpected fields/shapes.
export function validVaultFields(fields, id) {
  return object(fields) && Object.keys(fields).every(k => allowedFields.has(k)) &&
    stringFields.every(k => stringValue(fields[k]) && nonempty(fields[k].stringValue)) &&
    fields.id.stringValue === id &&
    ['sizeBytes', 'timestamp'].every(k => integerValue(fields[k])) &&
    enumValue(fields.category, ['photos', 'videos', 'documents']) &&
    enumValue(fields.retentionColor, ['forever', 'long', 'medium', 'short']) &&
    enumValue(fields.icon, ['photo', 'video', 'doc']) &&
    (stringValue(fields.thumb) || nullValue(fields.thumb)) &&
    ['checksum', 'mimeType'].every(k => !Object.hasOwn(fields, k) || stringValue(fields[k]));
}

const approvedEvidence = new Set(['authenticated-upload-log', 'verified-original-backup',
  'independently-verified-sql-provenance']);
function verified(row, sourceHash, activeUids) {
  // A human-reviewed assertion, NOT cryptographic proof of historical ownership.
  return object(row) && row.approved === true && uidValid(row.uid) && activeUids.has(row.uid) &&
    row.sourceHash === sourceHash && nonempty(row.reviewer) && nonempty(row.secondReviewer) &&
    row.reviewer.trim().toLowerCase() !== row.secondReviewer.trim().toLowerCase() &&
    approvedEvidence.has(row.evidenceType) && hex(row.evidenceSha256) &&
    nonempty(row.evidenceRef);
}

function indexDocs(docs, root, pathValid) {
  need(Array.isArray(docs), 'Document inventory must be an array');
  const map = new Map();
  for (const d of docs) {
    need(object(d) && typeof d.name === 'string' && d.name.startsWith(root) &&
      object(d.fields) && timeValid(d.updateTime), 'Invalid document or database identity');
    const path = d.name.slice(root.length);
    need(pathValid(path.split('/')), 'Unexpected document path');
    need(!map.has(path), 'Duplicate document path');
    map.set(path, d);
  }
  return map;
}

export function makePlan(snapshotBytes, ownershipBytes, expectedProject, expectedDatabase) {
  need(segment(expectedProject) && segment(expectedDatabase), 'Explicit project and database required');
  const snapshot = JSON.parse(snapshotBytes.toString('utf8'));
  const ownership = JSON.parse(ownershipBytes.toString('utf8'));
  const snapshotSha256 = sha(snapshotBytes);
  need(snapshot?.format === 'skvault-firestore-snapshot-v1' &&
    snapshot.projectId === expectedProject && snapshot.databaseId === expectedDatabase &&
    timeValid(snapshot.capturedAt), 'Snapshot format/project/database mismatch');
  need(snapshot.attestations?.writesFrozen === true && snapshot.attestations?.legacyComplete === true &&
    snapshot.attestations?.destinationComplete === true && snapshot.attestations?.authInventoryComplete === true &&
    nonempty(snapshot.attestations?.reviewer), 'Frozen complete inventories must be attested');
  need(ownership?.format === 'skvault-ownership-v1' && ownership.snapshotSha256 === snapshotSha256 &&
    Array.isArray(ownership.approvals), 'Ownership manifest does not bind to this snapshot');
  need(Array.isArray(snapshot.activeUids) && snapshot.activeUids.every(uidValid) &&
    new Set(snapshot.activeUids).size === snapshot.activeUids.length, 'Invalid or duplicate active UID');
  const activeUids = new Set(snapshot.activeUids);
  const root = `projects/${expectedProject}/databases/${expectedDatabase}/documents/`;
  const legacy = indexDocs(snapshot.legacy, root, p => p.length === 2 && p[0] === 'files' && segment(p[1]));
  const destinations = indexDocs(snapshot.destination, root, p =>
    p.length === 4 && p[0] === 'users' && uidValid(p[1]) && p[2] === 'files' && segment(p[3]));
  const destinationPathsById = new Map();
  for (const path of destinations.keys()) {
    const id = path.split('/')[3];
    if (!destinationPathsById.has(id)) destinationPathsById.set(id, []);
    destinationPathsById.get(id).push(path);
  }
  const approvals = new Map();
  for (const row of ownership.approvals) {
    need(object(row) && segment(row.id) && legacy.has('files/' + row.id), 'Unknown ownership record');
    need(!approvals.has(row.id), 'Ambiguous ownership: duplicate record approval');
    approvals.set(row.id, row);
  }

  const counts = { create: 0, identical: 0, blocked: 0 };
  const records = [];
  for (const [sourcePath, source] of legacy) {
    const id = sourcePath.split('/')[1];
    const sourceHash = fieldHash(source.fields);
    const row = approvals.get(id);
    const entry = { sourcePath, sourceHash, sourceUpdateTime: source.updateTime };
    function block(reason) { counts.blocked++; records.push({ ...entry, status: 'blocked', reason }); }
    if (!validVaultFields(source.fields, id)) { block('unsupported-schema-or-id'); continue; }
    if (!verified(row, sourceHash, activeUids)) { block('ownership-not-verified'); continue; }
    const targetPath = `users/${row.uid}/files/${id}`;
    // A copy under another user's path needs investigation even if our own target is empty.
    const otherOwner = (destinationPathsById.get(id) ?? []).some(path => path !== targetPath);
    if (otherOwner) { block('same-id-under-another-user'); continue; }
    const target = destinations.get(targetPath);
    if (target && fieldHash(target.fields) !== sourceHash) { block('destination-conflict'); continue; }
    const status = target ? 'identical' : 'create';
    counts[status]++;
    records.push({ ...entry, status, targetPath, expectedDestination: target ?
      { updateTime: target.updateTime, fieldHash: sourceHash } : { exists: false } });
  }
  return {
    format: 'skvault-migration-plan-v1', mode: 'offline-dry-run', writes: 0,
    projectId: expectedProject, databaseId: expectedDatabase, snapshotSha256,
    ownershipSha256: sha(ownershipBytes), total: legacy.size, counts,
    reviewStatus: counts.blocked ? 'BLOCKED' : 'READY_FOR_REVIEW_ONLY', records,
  };
}

function main(args) {
  // Deliberately refuse apply, delete, cloud/local SDK credentials and unexpected options.
  if (args.length !== 6 || args[0] !== '--dry-run') {
    console.error('Usage: node plan.mjs --dry-run PROJECT DATABASE SNAPSHOT.json OWNERSHIP.json PLAN.json');
    return 1;
  }
  try {
    const [, project, database, source, owners, out] = args;
    const plan = makePlan(readFileSync(source), readFileSync(owners), project, database);
    writeFileSync(out, JSON.stringify(plan, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    console.log(JSON.stringify({ reviewStatus: plan.reviewStatus, total: plan.total, ...plan.counts, writes: 0 }));
    return plan.counts.blocked ? 2 : 0;
  } catch {
    // Do not leak document metadata, UIDs or local filesystem paths into logs.
    console.error('Dry-run rejected: malformed input, mismatched inventory/approval, or output already exists.');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
