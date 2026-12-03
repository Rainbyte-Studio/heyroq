# Private beta and waitlist

Heyroq is in private beta. New accounts join a waitlist; an administrator approves them before they can create a profile (and claim a username), post pins, like, comment, follow or message.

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
