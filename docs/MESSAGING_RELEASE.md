# Direct Messaging, Phase 1 — release runbook

Status: **released.** The backend went live 2026-11-29 and the frontend flag was published by
2026-12-03. See "Release record" at the end of this file.
Code: PRs #67–#71. Design and decisions: the project plan
`claude/MESSAGING_PHASE1_PLAN.md` (decisions D1–D7).

This runbook does **not** deploy anything. Every numbered step below that touches
production needs the owner's explicit approval at the time it is run, and must be run
from a reviewed, immutable commit of `main`.

## What ships

| Part | Where | Default |
| --- | --- | --- |
| Firestore Rules: participant/owner reads, no client writes | `firestore.rules` | Not deployed |
| Indexes: `conversationState` (hidden, lastMessageAt), `messages` (createdAt desc), `blocks` collection group (blockedUid) | `firestore.indexes.json` (19 total) | Not deployed |
| Callable `messagingV1` (europe-west2, maxInstances 10) | `functions/src/messaging.ts` | Not deployed |
| Account deletion phases `conversations` and `blockedBy` in `reconcileAccountDeletion` | `functions/src/index.ts` | Not deployed |
| Server kill switch `messagingControl/v1` `{ enabled, testerUids }` | Firestore document | Missing = sending off |
| Frontend: Messages window, navbar badge, profile button, admin review, Privacy/Terms sections | `src/…` | Hidden unless the build sets `VITE_MESSAGING_ENABLED=true` |
| Operator tool | `scripts/messaging-release.mjs` | Dry run unless `--apply --confirm-project=rainbyte-studio` |

## Data and access

| Path | Purpose | Client access |
| --- | --- | --- |
| `conversations/{dm_sha256}` | Participants and last-message summary | Participant `get` only; no list; no writes |
| `conversations/{id}/messages/{sha256}` | Text (≤ 2000), sender, time | Participants read; no writes |
| `users/{uid}/conversationState/{id}` | The conversation list: preview, unread, hidden | Owner read only |
| `users/{uid}/messagingState/inbox` | Unread-conversations badge | Owner read only |
| `users/{uid}/blocks/{uid}` | Blocks the user made (`blockedUid`) | Owner read only |
| `reports/msg_{sha256}` | Message report, ids only (no text) | Admin (existing rule) |
| `messagingAudit/{auto}` | One entry per moderator review, no text | None |
| `messagingRate/{uid}` | Per-minute/day counters (20/300) | None |
| `messagingControl/v1` | Kill switch and tester list | None |

All writes go through `messagingV1`. Message text is never logged.

## Cost (successful first attempt; excludes retries and index scans)

| Operation | Reads | Writes |
| --- | ---: | ---: |
| Send | 16 | 6–8 |
| Mark read / hide | 4 | 0–2 |
| Block / unblock | 5 | 1–3 |
| Report | 5 | 0–1 |
| Moderator review | 2 + up to 10 earlier messages | 1 |
| Open Messages | 1 listener, ≤ 20 list docs; 1 listener, ≤ 31 messages per open conversation | 0 |
| Badge | 1 listener per signed-in user (only with the flag on) | 0 |
| Account deletion, per conversation | ~4 + the report query | messages + 3–4 |

## Before the release (owner, read-only)

1. Record the current production state: Firestore ruleset id on the named database,
   the index list, the serving `reconcileAccountDeletion` revision and settings,
   the Functions inventory in europe-west2, and the serving frontend build.
2. Confirm `main` at the release commit is green (frontend, rules, functions,
   candidate including `tests/browser/messaging.mjs`).
3. Read and approve the Privacy Policy and Terms sections (Privacy §08 "Direct
   Messages" and §09 retention; Terms §07). They render only with the flag on.
   They are drafts for owner and legal review.
4. Decide the tester accounts (owner plus at least one internal account; they must
   follow each other).

## Release sequence

Each step is a separate approval. Stop on any unexpected diff or error.

1. **Indexes, then Rules.** With the reviewed Rules-only Firebase config (see
   [FIREBASE_RELEASE_CHECKLIST.md](FIREBASE_RELEASE_CHECKLIST.md)):

   ```sh
   npx --yes firebase-tools@14.27.0 deploy --project rainbyte-studio --only firestore:rules,firestore:indexes
   ```

   Confirm the CLI targets the named database. Wait until all three new indexes are
   **READY**, especially `blocks` (collection group, `blockedUid`). The new rules only
   add reads of new, empty collections.
2. **Account deletion worker.** Deploy the new `reconcileAccountDeletion` revision
   through the reviewed Gen 2 path in [IDENTITY_RELEASE.md](IDENTITY_RELEASE.md),
   preserving its identity, OIDC Scheduler binding, timeout and settings. Do this
   **after** step 1: the `blockedBy` phase queries the `blocks` collection group, and
   a missing index would make deletion jobs retry every 5 minutes. With no messaging
   data the new phases finish immediately. Verify one disposable account deletion
   completes.
3. **Callable.** Deploy `messagingV1` (europe-west2, maxInstances 10, callable, as in
   [engagement-deployment-manifest.json](engagement-deployment-manifest.json)) with the
   same reviewed Gen 2 path and the runtime identity used for `engagementV1`, unless a
   separate identity is approved. The kill switch document is missing, so sending is off.
   Check: an unauthenticated POST returns Firebase JSON `UNAUTHENTICATED`; a signed-in
   `send` returns `failed-precondition` with reason `disabled`.
4. **Moderator claim.** Give the owner account the `admin` custom claim (the rules'
   `isAdmin()` already lets that account read reports; `reviewReport` checks the claim):

   ```sh
   node scripts/messaging-release.mjs grant-admin <ownerUid>            # dry run
   node scripts/messaging-release.mjs grant-admin <ownerUid> --apply --confirm-project=rainbyte-studio
   ```

   The owner signs out and in again.
5. **Testers only.** Open sending for the tester accounts while the switch stays off:

   ```sh
   node scripts/messaging-release.mjs testers <uidA>,<uidB>             # dry run
   node scripts/messaging-release.mjs testers <uidA>,<uidB> --apply --confirm-project=rainbyte-studio
   node scripts/messaging-release.mjs status
   ```

   Testers use a build with `VITE_MESSAGING_ENABLED=true`. Either publish such a build
   from AI Studio **only if** the owner accepts that every signed-in user then sees the
   Messages UI (sending still fails with "Messaging is not available right now" for
   non-testers), or test with a local/preview build pointed at production. Smoke test
   on desktop and a real iPhone: send, receive, badge, mark read, hide, block/unblock,
   report, admin "Review messages" (check one `messagingAudit` entry), not-mutual state,
   keyboard and Escape, the iOS keyboard with the composer.
6. **Open sending for everyone.**

   ```sh
   node scripts/messaging-release.mjs enable --apply --confirm-project=rainbyte-studio
   ```

7. **Publish the frontend with the flag on.** In AI Studio set `VITE_MESSAGING_ENABLED=true`
   and publish. Confirm the serving build in About Heyroq diagnostics, the Messages button,
   and the Privacy/Terms sections.
8. **Monitor** for the first days: `messagingV1` errors and latency, `resource-exhausted`
   rates, Firestore reads/writes, new message reports, and account deletion jobs.
   Afterwards the tester list can be cleared with `testers --clear`.

## Rollback

- **Stop new messages immediately:** `node scripts/messaging-release.mjs disable --apply
  --confirm-project=rainbyte-studio` (and `testers --clear`). Reading, hiding, blocking and
  reporting keep working.
- **Hide the UI:** publish the frontend with `VITE_MESSAGING_ENABLED` unset.
- Keep `messagingV1`, the deletion phases, the Rules and the indexes deployed. Rolling back
  `reconcileAccountDeletion` while messaging data exists would leave conversations of
  deleted accounts behind. Existing messages stay until the participants delete their
  accounts (D3).

## Known limits (Phase 1)

- Not end-to-end encrypted; Rainbyte Studio can technically access messages (stated in
  the Privacy Policy).
- No push or email notifications, no message requests from non-followers, no images,
  no editing or unsending, no group chats.
- Administrators cannot delete individual messages or restrict messaging per account;
  misuse is handled with account suspension.
- The emulator verifies Rules, the callable and the browser flow. It does not certify
  Enterprise index build state, billing or production IAM.

## Release record

Every step was approved by the owner at the time it ran. Times are Europe/Athens.

| Step | When | Result |
|---|---|---|
| 1. Indexes and Rules | 2026-11-29 ~20:35 | 3 indexes Enabled (19 total). Rules from `66a416b` published in the Console; the live hash was verified after a reload. |
| 2. Deletion worker | 2026-11-29 ~20:57 | `reconcileAccountDeletion` `-00004-xaj` from `66a416b`, previously `-00003-bof` from `6b69b71`. Identity, resources, env and IAM are unchanged; the Scheduler gets 204. |
| 3. Callable | 2026-11-29 ~21:08 | `messagingV1` `-00001-tuk` (SA `hq-rt-engagement`, max 10, `allUsers` invoker). An unauthenticated POST returns 401 `UNAUTHENTICATED`. |
| 4. Moderator claim | 2026-11-29 ~21:16 | The owner account has the `admin` claim. Dry run, then apply; verified by read-back. |
| 5. Testers | — | Skipped by owner decision: the app had 2 users. |
| 6. Kill switch | 2026-11-29 ~21:21 | `messagingControl/v1` = `{enabled: true}`, so sending is open to everyone. |
| 7. Frontend flag | by 2026-12-03 | Published from AI Studio with `VITE_MESSAGING_ENABLED=true`. The live bundle contains the Messages UI. |
| 8. Monitoring | ongoing | 0 conversations as of 2026-12-03. |

Operator notes:
- Functions were deployed from a clean Cloud Shell clone with `gcloud functions deploy --gen2`.
- The arguments were copied from the observed config: `--update-env-vars` keeps the extra variables, and the IAM policy was diffed before and after.
- Cloud Shell's default project may not be `rainbyte-studio`, so always pass `--project`.

