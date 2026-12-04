# `onAuthUserDeleted` (Gen 1, outside the repository)

Verified read-only on 2026-12-04 from Cloud Shell (`gcloud functions describe`, the deployed
source archive, Cloud Logging and a Firestore read).

## Deployed configuration

| Field | Value |
| --- | --- |
| Resource | `projects/rainbyte-studio/locations/europe-west2/functions/onAuthUserDeleted` |
| Generation | Gen 1, version 2, `ACTIVE` |
| Trigger | `providers/firebase.auth/eventTypes/user.delete` on `projects/rainbyte-studio` |
| Failure policy | empty (`{}`), with no `retry` field (read as: failed events are not retried) |
| Runtime | nodejs22, 256 MB, 60 s, entry point `onAuthUserDeleted` |
| Runtime identity | the App Engine default service account |
| Last update | 2026-11-19 18:27 UTC, via `firebase` CLI (`deployment-tool: cli-firebase`) |
| Dependencies | `firebase-admin ^14.5.1`, `firebase-functions ^7.4.0` (`firebase-functions/v1` API) |
| Source archive | `f9bc138d…e9b6cb.zip` in the Gen 1 sources bucket |

## What it does

For each Firebase Auth user deletion it writes one receipt and nothing else:

- Rejects malformed events (bad uid, missing event id or timestamp).
- Receipt id: `sha256(JSON.stringify([uid, eventId]))` in `accountAuthDeletionReceipts`.
  A repeated event returns `duplicate` without writing.
- In one transaction it reads `accountDeletionLocks/{uid}` and creates the receipt with
  `uid`, `eventId`, `eventTime`, `authCreatedAt` and `disposition`:
  - `existing-lock`: the deletion came through `deleteUserAccount` (managed deletion).
  - `review-required`: the Auth user was deleted some other way (Console, Admin SDK)
    and needs a manual check. Nothing else is cleaned up automatically.
- It does not delete profiles, pins, images or Auth users and does not enqueue jobs.

## Observed activity

- Logs (30 days): 3 invocations, 2026-11-19 (2) and 2026-11-21 (1), all `recorded`, status `ok`.
- `accountAuthDeletionReceipts`: 3 documents, all `existing-lock`. No `review-required`
  receipts exist.

## Assessment

- The function is legitimate, small and side-effect safe. It belongs to the account-deletion
  pipeline (the worker's single-uid Auth delete triggers it).
- Its source has **never been in the repository**. It was deployed directly with the
  Firebase CLI, so its provenance is the deployed archive only.
- Release tooling keeps it outside deploy, rollback and deletion selectors, and the release
  manifest lists it as a known out-of-repo function.

## Recommendations (proposed, not done)

1. Bring the source into the repository (for example `functions-gen1/auth-delete/`) as an
   exact copy of the deployed archive, with a unit test for `recordAuthDeletion`. No deploy.
2. Add a periodic check (or a manifest field) for `review-required` receipts, since nobody
   is alerted when one appears.
3. Later, consider replacing it with a Gen 2 blocking or Identity Platform trigger only if
   the Gen 1 runtime is deprecated. Not needed now.
