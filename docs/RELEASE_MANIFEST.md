# Release manifest

`scripts/release-manifest.mjs` takes a read-only snapshot of production and compares it
with the repository at the current commit. It exists because on 2026-12-03 the private-beta
frontend was live while the matching Firestore rules and `deleteUserAccount` were not. A
release is complete only when the manifest reports no drift.

## What it compares

| Component | Live source | Repository source | Drift when |
| --- | --- | --- | --- |
| Firestore rules | Rules API release `cloud.firestore/<named database>` | `firestore.rules` | SHA-256 differs |
| Storage rules | Rules API release `firebase.storage/rainbyte-studio.firebasestorage.app` | `storage.rules` | SHA-256 differs |
| Indexes | Firestore Admin API, named database | `firestore.indexes.json` | an index is missing, extra or not `READY` |
| Functions | Cloud Functions v2 API (Gen 1 and Gen 2) | exports of `functions/lib/index.js` | an export is not deployed, an unknown function is deployed, or a Gen 2 function is not `ACTIVE` |
| Frontend | `https://heyroq.com/` entry bundle and `Last-Modified` | none (AI Studio publishes without a git commit) | reported only |

Function revisions and update times are recorded but not compared. The source of a
function is not compared either: the manifest proves *what is deployed*, not *which
commit built it*. Use the deploy record (revision, time, commit) in the release log for
that.

`onAuthUserDeleted` is a known Gen 1 function outside `functions/` (see
[ON_AUTH_USER_DELETED.md](ON_AUTH_USER_DELETED.md)). It is listed under `extraLive` and does
not count as drift. Any other unknown function does.

## Running it

In Cloud Shell, from a clean clone of the commit being released (the same clone used for
the deploy):

```bash
cd ~/rel/repo && git fetch -q && git checkout <commit>
node scripts/release-manifest.mjs --check --out=docs/releases/$(date -u +%F).json
```

- It uses `gcloud auth print-access-token`, so the operator needs read access to Firebase
  Rules, Firestore indexes and Cloud Functions in `rainbyte-studio`.
- It only sends GET and HEAD requests. It needs no Admin SDK and prints no emails or uids.
- `--check` exits 1 on drift. Errors exit 2.
- Commit the JSON file with the release notes if you want a durable record.

## Release checklist

1. Before deploying, run the manifest and keep the output (the baseline).
2. Deploy each component (rules in the Console, functions in Cloud Shell, frontend in AI Studio).
3. Run the manifest again with `--check`. Every compared row must show `OK`.
4. Write the result (ruleset id, function revisions, bundle name) in the release log of
   `PROJECT_STATUS.md` or the feature's release doc.

A frontend change that depends on rules or functions should not be published in AI Studio
until step 3 passes for the backend parts.
