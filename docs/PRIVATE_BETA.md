# Private beta and waitlist

Heyroq is in private beta. New accounts join a waitlist; an administrator approves them before they can create a profile (and claim a username), post pins, like, comment, follow or message.

## Status (2026-12-03)

| Item | Evidence |
|---|---|
| PR #73 (`3db5cbd`): waitlist, sign-up modes, Moderation Dashboard → Private beta access, Privacy Policy, browser tests | Merged 2026-12-03; CI green |
| PR #74 (`fc82427`): lockfile-only fix for high/critical dependency advisories | Merged 2026-12-03; CI green |
| Web app (https://heyroq.com) | Live. The bundle from 2026-12-03 19:18 GMT contains the waitlist UI. |
| Firestore rules | **Deployed 2026-12-03 ~22:30 Athens**, published from main `de0424c` in the Firebase Console. The live hash equals main. Before that, a read-only check had found the live rules still at `66a416b`, without the waitlist rules. |
| `deleteUserAccount` (waitlist cleanup) | **Deployed 2026-12-03 20:35 UTC** as `deleteuseraccount-00005-wuw`, built from `de0424c` with identical identity, resources, env and IAM. The previous revision was `-00004-tix`. |
| Signed-out checks | Reading `platformSettings/signup` returns 404, so the read is allowed and the document is missing. Reading `waitlist/{uid}` returns 403. |
| `platformSettings/signup` | Missing, so the mode is `waitlist`. |
| End-to-end test sign-up | Pending. The owner will sign up with a second email, approve it and pick a username. |

Related surface: the Heyroq page on rainbyte.studio links "Join the waitlist" to https://heyroq.com and explains the private beta (rainbyte-studio PRs #6 and #8). Beta sign-ups are product users, not Rainbyte CRM leads.

Open items:
- Approved users are not emailed automatically.
- A never-approved user cannot delete their sign-in account in-app (they can leave the waitlist; deletion by request).
- Functions: firebase-admin 14 / firebase-functions 7 upgrade proposed in `chore/functions-firebase-admin-14` (0 advisories after the upgrade plus a `cloudevents` → `uuid@^11.1.1` override); not deployed until the next Functions release.

## How it works

| Piece | Location |
|---|---|
| Sign-up mode | `platformSettings/signup.mode` — `waitlist` (default when the document is missing), `open`, `closed`. Public read, admin-only write. |
| Waitlist entry | `waitlist/{uid}` — `uid`, optional `email` (must match the sign-in token), `displayName`, `requestedUsername`, `status` (`pending` / `approved` / `declined`), timestamps. Readable by the owner and administrators only. |
| Gate | `users/{uid}` create requires `hasSignupAccess(uid)`: mode `open`, an `approved` entry, or an administrator. Every other write already requires an existing profile (`isActiveUser`), so an account without a profile cannot participate. |

- The owner can create a `pending` entry only while the mode is `waitlist` and only for itself, and can edit its display name or requested username while pending. Only administrators set `approved` / `declined`.
- `closed`: no new entries; approved entries can still finish their profile.
- Usernames are claimed at profile creation (after approval), so the waitlist cannot be used to squat usernames.
- Existing profiles are unaffected in every mode.
- `deleteUserAccount` deletes the waitlist entry together with starting account deletion. A pending user can also **Leave the waitlist** (deletes the entry and signs out).

## Administration

Moderation Dashboard → **Private beta access**: change the sign-up mode; approve or decline pending requests (oldest first). Approved people are not emailed automatically: let them know, then they sign in again and choose their username.

## Notes

- Public, signed-out browsing of public pins and profiles is unchanged by this feature.
- The waitlist stores the email of the request for contact; mention it in the Privacy Policy.

## Deployment

Deploy `firestore.rules` and the functions (`deleteUserAccount`), then the web app. Without a settings document the platform is in `waitlist` mode as soon as the rules are live.
