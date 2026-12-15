# SK-VAULT: Firestore legacy records migration (review draft)

Baseline: repair/security-2026-12-15 @
`061406590be02120e2e2a1f4fe76b8bd1a62fea9`, before-repair
`dba8d4a567d336cc8746ef066a0e9b35b6dd2719`.
This is an additive offline planner, NOT an authorized production change.
No cloud importer, updater, deletion command, credentials, deployment or
automatic workflow is included. Never commit backup/plan/ownership data.

## Why ownership is a release gate

- Old service wrote `files/{id}`; old Firestore rules allowed all clients.
  The `VaultFile` interface has no owner UID. A legacy owner field, email,
  filename, seeded ID, checksum alone, or the current logged-in user is
  not reliable proof. Do not assign all old documents to the founder.
- Repair uses `users/{uid}/files/{id}` and checks auth UID in rules.
  Admin/server SDKs bypass those rules; do not use a privileged migration
  process as a substitute for checking ownership.
- The app config selects a **named database** in `src/lib/firebase.ts`.
  Confirm exact project ID and database ID from the deployed configuration
  and console after explicit authorization; never default blindly to
  `(default)`. There may be other databases/environment instances.
- SQL is a separate store. A trusted authenticated upload log, independent
  original backup with verified owner identity, or independently verified
  SQL/auth provenance must bind the **whole metadata record** to an active
  Firebase UID. A SQL file ID, current SQL owner alone, or the prior
  global document's contents are insufficient. Two reviewers must confirm
  evidence, including whether old metadata could have been tampered with.
  Evidence references and hashes in the manifest are human attestations;
  the offline program cannot verify the underlying evidence.
- Check `src/data/initialFiles.ts` against legacy records: seeded sample
  records are not proof of user ownership. If genuinely samples, keep
  them in restricted backup, not a user's private collection.
- Inventory other Firestore shapes/subcollections and actual object
  storage independently: `firebase-blueprint.json` uses another schema;
  the planner accepts only compatible `VaultFile` documents and blocks
  unknown or incompatible data, preserving the raw snapshot untouched.
  This patch does not migrate binary media, SQL rows, auth accounts,
  indexes, rules versions, or subcollections.

## Stage 0: permissions and freeze (NOT executed)

Obtain separate written approvals for (a) access/budget for inventory and
backup, (b) exact migration write plan, (c) deployment. A source-code
approval is NOT approval to read or change real records. No paid plan,
cloud service, billing change or usage beyond approved limits. Managed
Firestore export/import requires billing and incurs reads; do not enable
it. Even a read-only manual snapshot can consume quota and incur charges.
See https://firebase.google.com/docs/firestore/manage-data/export-import .

Before any authorized production inventory, arrange maintenance with
old clients, background writers, admins, SQL sync and uploads paused;
restrict legacy collection access without reopening insecure access.
Approve that configuration/deployment separately. Keep writes frozen
through backup, review, copy verification and cutover. If no reliable
freeze is possible, halt; a paginated export without a stable snapshot
is not safe. Confirm deployed rules independently rather than assume
the branch reflects production. Obtain named DB ID, project, read budget,
least-privilege operator identity, retention and protected backup location.

## Stage 1: complete protected backup and input files (not executed)

Use an approved read-only capture, outside this patch, on a controlled
operator machine. It must paginate to completion and retain full raw
Firestore REST Document JSON (`name`, typed `fields`, `updateTime`,
`createTime` when present), including unknown legacy fields. Record one
consistent inventory/capture time and scope:

1. All top-level `files/*` source documents (and inventory descendants
   separately; if they exist, block cutover until reviewed).
2. All existing `users/*/files/*` target documents, including UID paths
   outside the current auth inventory; reconcile collection-group
   results/path types, not only documents under known users. Inventory
   destination descendants and other collections if present. Do not
   silently discard or overwrite existing documents.
3. Auth UID inventory (active, not disabled, not deleted); record the
   actual project/tenant and completeness. Avoid copying tokens or
   password hashes. Check that UID scope corresponds to deployed auth.
   Preserve necessary evidence in a separate private folder.
4. Independently backed-up SQL/objects and current deployment, rules,
   indexes if relevant. Record source and destination counts and hashes,
   evidence artifact hashes and operator review; if any scope is
   incomplete, stop. No plaintext data in chat, repository or logs.

Prepare local `snapshot.json` (illustrative empty shape, not real data):
```json
{
  "format": "skvault-firestore-snapshot-v1",
  "projectId": "demo-skvault-migration",
  "databaseId": "migration-test",
  "capturedAt": "2026-12-16T00:00:00Z",
  "attestations": {
    "writesFrozen": true,
    "legacyComplete": true,
    "destinationComplete": true,
    "authInventoryComplete": true,
    "reviewer": "synthetic-operator"
  },
  "activeUids": ["alice", "bob"],
  "legacy": [],
  "destination": []
}
```

Do not assert true until verified. Paths must be fully qualified:
`projects/PROJECT/databases/DATABASE/documents/files/ID` or
`projects/PROJECT/databases/DATABASE/documents/users/UID/files/ID`.
Use REST typed values (`integerValue` is a decimal string); do not
convert the backup to lossy JavaScript data. Unknown schema, non-safe
integers, mismatched body/document IDs, or ambiguous records are blocked.

For each verified source document, prepare local `ownership.json`:
```json
{
  "format": "skvault-ownership-v1",
  "snapshotSha256": "REPLACE_WITH_SHA256_OF_EXACT_SNAPSHOT_FILE",
  "approvals": [
    {
      "id": "synthetic-file-id",
      "uid": "alice",
      "sourceHash": "REPLACE_WITH_CANONICAL_FIELDS_SHA256",
      "evidenceType": "authenticated-upload-log",
      "evidenceRef": "private-evidence-reference",
      "evidenceSha256": "REPLACE_WITH_EVIDENCE_ARTIFACT_SHA256",
      "approved": true,
      "reviewer": "reviewer-one",
      "secondReviewer": "reviewer-two"
    }
  ]
}
```

Use one row per exact source ID only when both reviewers confirmed UID,
full metadata digest and independently trustworthy provenance. Evidence
type is one of `authenticated-upload-log`, `verified-original-backup`,
`independently-verified-sql-provenance`. Leave ambiguous claims out (or
set approved false); never fabricate a second reviewer or treat this
manifest as signed proof. Revoke/re-review stale or contradictory claims.

Hash the exact snapshot and evidence files with `sha256sum`. Obtain
canonical source field digests locally using the script's exported
`fieldHash(document.fields)`; JSON key order normalized, typed values
preserved. Keep mapping and evidence off Git and out of user-facing logs.

### Encrypted backup and restore check (operator checklist)

After authorized capture, place snapshot.json, ownership.json, evidence,
inventory/counts, prior rules/index exports and relevant backup
references in a protected directory outside the repo, e.g. `private-input`.
Set restrictive access before creating files. Use trusted existing local
GPG; no installation/paid cloud activation is required by this draft.
On a trusted encrypted disk, run only after backup approval:
```sh
umask 077
# Include all required inputs; use a fresh path to prevent overwrite.
test ! -e skvault-pre-migration.tar.gpg && \
  tar -C private-input -cf - . | gpg --symmetric --cipher-algo AES256 \
  --output skvault-pre-migration.tar.gpg
sha256sum skvault-pre-migration.tar.gpg > skvault-pre-migration.tar.gpg.sha256
sha256sum -c skvault-pre-migration.tar.gpg.sha256
# Verify decryption and archive structure (no plaintext on screen):
gpg --decrypt skvault-pre-migration.tar.gpg | tar -tf - > archive-list.private.txt
```
Use Bash with `set -o pipefail`, a new private output directory, a strong
unique passphrase entered via pinentry (never a command-line argument),
secure offline key recovery and separate protected copy. Verify exact
ciphertext digest independently on both copies. Rehearse decryption
into a fresh protected directory (no overwrite) and compare all restored
files against an independently retained manifest of original file hashes
and document counts. A successful archive listing is not sufficient.
Retain immutable copies under an approved retention policy; no deletion.
Keep the passphrase and hashes protected separately. Do not upload
production data/backup to ChatGPT, GitHub, or public storage.

## Stage 2: run offline dry-run only

Node >= 20, no package installation, Firebase login or connection:
```sh
umask 077
node scripts/firestore-migration/plan.mjs --dry-run PROJECT DATABASE \
  /protected/snapshot.json /protected/ownership.json /protected/plan.json
```
Exit 0 = complete plan ready for human review ONLY, 2 = records blocked,
1 = invalid/mismatched input or output exists. Zero writes always; plan
file created exclusively with mode 0600. No apply mode is supported.
Run on a trusted offline workstation, verify paths and hashes; keep
plan private because source IDs and target UID paths are sensitive.
The planner works in memory and expects the captured data to fit RAM;
for large inventories design a bounded streaming version before access.

Plan actions: `create` only if target absent; `identical` if exact
same fields already present; `blocked` for missing evidence, unexpected
schema, different target contents, or same ID under a different UID.
The last check is intentionally conservative even when identical IDs
could be legitimate. No guessing, cross-user copying, merging, overwriting,
deletion or auto-seeding. Validate counts (create + identical + blocked
= number of unique legacy documents). The old global source is untouched.
No cutover if any blocked records or discrepancies remain; resolve or
explicitly approve a reviewed quarantine/exclusion policy separately.
Seal reviewed plan and backup hashes in the authorization record.

## Stage 3: synthetic tests (no live credentials)

```sh
node --test scripts/firestore-migration/plan.test.mjs
```
This tests mapping safety, input/hash validation, collisions, idempotent
skip, CLI behavior and no writes. It is NOT a Firestore security-rule
execution or a whole-app isolation test.

Real rules suite (free local emulator; only if Firebase CLI, compatible
Java and emulator binaries are already available). The configuration
explicitly declares the named synthetic database; implicit emulator
databases have open rules and would invalidate this check.
Documentation: https://firebase.google.com/docs/emulator-suite/connect_firestore .

```sh
firebase emulators:exec --project demo-skvault-migration \
  --config firebase.migration-emulator.json --only auth,firestore \
  'SKV_RUN_EMULATOR_TESTS=1 GCLOUD_PROJECT=demo-skvault-migration FIRESTORE_EMULATOR_HOST=127.0.0.1:18080 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:19099 node --test scripts/firestore-migration/rules.emulator.test.mjs'
```
Run only in disposable local environment with no external services.
No production login or real data. Test must pass, not skip.
Check two distinct synthetic signed-in users with same file ID, own
create/read/list, both-direction cross-read/write/list denial, denied
cross-delete against nonexistent synthetic paths, anonymous denial
and disabled legacy access. It uses the repo's actual firestore.rules.
There is no automatic deletion of any existing document.

Additional release blockers outside this migration-only diff:
- `App.tsx` starts with INITIAL_FILES and ignores empty snapshot or
  logout resets; asynchronous SQL fetch can write stale previous-user
  data after auth changes. Clear UI, selection, preview, uploads and
  optimistic data on identity change; ignore old listener/SQL results
  with UID/session guards; bind in-flight writes to original UID and
  reject after auth change. Test A -> logout -> B with B empty and a
  delayed A result; no old data shown or written. Test A/B upload
  callbacks and both source stores. Do not enable sample seeding for
  private accounts. Keep actions disabled until authenticated/synced.
- SQL `vaultFiles.id` is a global primary key; the repair scopes
  updates by user but matching IDs across users still conflict. Do not
  deduce legacy owner from file ID. Reconcile SQL source-of-truth and
  separately review composite-key migration if appropriate.
- Explicitly confirm auth, named database rules, storage access,
  backup/ownership evidence and whole-app isolation; planner green
  tests alone do not authorize deploying or copying production data.

## Stage 4: later execution design (needs another exact diff + approval)

No production apply implementation is present. After separately agreed
operator, budget and exact plan, build a bounded privileged writer that
checks plan/manifest hashes and pinned project/database, source
updateTime and full fields digest on every source; in a transaction
recheck target absent and use create-only precondition. For identical
target, re-read and compare fields/hash/updateTime; skip without write.
Any changed source/target, permission/quota error or ambiguity stops
further copying. Record per-item success, resulting updateTime, target
hash, run ID and original preconditions in a protected immutable journal.
No retry that overwrites or silently treats a different target as
identical. Copy-only; no deleting old records. Verify exact destination
counts/digests for each approved UID and no cross-user copies; test
rules and UI with synthetic users before releasing writes. Reconcile SQL
separately. Any discrepancy blocks cutover. Do not rely on
server SDK rules, because those SDKs are privileged via IAM:
https://firebase.google.com/docs/firestore/security/get-started .

## Rollback (non-destructive first)

1. If a dry-run is blocked: no Firestore changes exist from this tool;
   preserve the old secured data, review evidence, generate a fresh
   snapshot/approval plan only if authorized. No data rollback needed.
2. If a later authorized copy stops partway: keep writers paused,
   disable exposure of new app, restrict client access to both
   migration paths using a separately approved safe policy; keep all
   legacy and destination documents and journal. Export post-copy
   read-only inventory under separate access approval. Compare hashes
   and counts against the encrypted pre-copy backup/manifest.
3. Do NOT restore the old insecure globally accessible rules or old
   application that reads shared `files`. Keep old collection denied
   to clients; use restricted maintenance until a secure release.
   Roll back app/service only to a proven authenticated-isolated version.
4. Restore-test encrypted backups to an isolated, disposable emulator
   or approved restricted recovery database (never overwrite live
   records or recreate the old open access). Compare restored records,
   types and exact digests. Reconcile destination writes since cutover
   before considering any restore; a blind restore may lose new data.
5. If removal of mistakenly copied docs is ever necessary, require
   explicit per-record deletion approval in a separate task, verify
   journal that the destination was absent before this run, exact
   post-copy updateTime/hash and no subsequent writes, and use guarded
   precondition. Never remove pre-existing or changed docs. This draft
   includes no removal/restore writer; rollback presently freezes and
   retains rather than deletes records.
6. Resume only once reconciliation, ownership, rules, UI and rollback
   rehearsal are signed off. Retain encrypted originals and journal.

Approval gates: source patch review -> explicit GitHub change approval
-> separate synthetic emulator/UI test acceptance -> separate real
read/backup and budget approval -> reviewed exact copy implementation
and plan approval -> separate deployment approval. No automatic step.
