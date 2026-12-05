# Changelog

All notable changes to **Heyroq** (`heyroq`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.1-beta.1] - 2026-12-05

### Fixed
- **Profile setup could fail right after it succeeded** with "Your profile could not be loaded. Sign in again to continue." The profile transaction had committed, but the follow-up read came from the local cache, which did not have the new profile yet (transactions are not latency-compensated). `completeProfile` now re-reads the profile from the server, and the profile listener loads a profile that appears after it attached instead of ignoring it. Found through the browser-test diagnostics added in 0.2.0-beta.3.

## [0.2.0-beta.4] - 2026-12-05

### Changed
- **Site icons use the orange app icon** (cream mark on Solaris Orange #E87924): `favicon.svg`, `favicon.ico` (16–256), PNG favicons (`public/icons/`), `apple-touch-icon.png` (180×180, square) and a new `site.webmanifest` with 192/512 and maskable icons, all linked from `index.html`. In-app logos are unchanged.

## [0.2.0-beta.3] - 2026-12-04

### Fixed
- Browser test (`tests/browser/run.mjs`): profile setup steps wait for a ready, stable form and for the dialog to close (up to 45 s), instead of failing intermittently on "User menu". The three "signed in" waits (UI sign-up, approved waitlist setup, resumed setup) allow 45 s. A failure now reports the open dialogs and recent console warnings.

## [0.2.0-beta.2] - 2026-12-04

### Added
- **Versioning on every change**: each change merged to `main` gets a new version in `package.json`, made with `npm run version:bump -- <prerelease|patch|minor|major>`, which also moves these notes into a dated section. CI (`version-check`) rejects a pull request that does not raise the version or leaves the version files inconsistent. The served page carries `<meta name="heyroq-version">`, and the release manifest compares it with the repository. See `docs/VERSIONING.md`.
- **Release manifest** (`scripts/release-manifest.mjs`): a read-only comparison of live Firestore/Storage rules, indexes, Cloud Functions and the frontend with the repository. See `docs/RELEASE_MANIFEST.md`.

### Security
- Cloud Functions dependencies: `firebase-admin` 14 and `firebase-functions` 7, with a `uuid` override; 0 advisories in `functions/`. Applies to each function at its next deploy.

## [0.2.0-beta.1] - 2026-12-03

### Added
- **Direct messages (Phase 1)**: private one-to-one text conversations between mutual followers.
  - Messages window, a navbar unread badge, and a profile "Message" button.
  - Mark read, hide, block/unblock, and report a message.
  - Moderators see a reported message plus up to 10 earlier ones, and every view is audited.
  - Account deletion removes the account's conversations for both people.
  - All writes go through the `messagingV1` callable, which enforces mutual follow, blocks, a 2000-character limit and rate limits (20 per minute, 300 per day).
  - Gated by the build flag `VITE_MESSAGING_ENABLED` and the server switch `messagingControl/v1`.
  - Privacy and Terms sections describe it (not end-to-end encrypted).
  - See `docs/MESSAGING_RELEASE.md`.
- **Private beta waitlist**: new accounts request access (`waitlist/{uid}`, private to the owner and administrators) and can create their profile and claim a username only after an administrator approves them. Sign-up mode in `platformSettings/signup`: `waitlist` (default when unset), `open` or `closed`. Enforced in `firestore.rules`; existing profiles are unaffected. Administrators switch the mode and approve or decline requests in the Moderation Dashboard. Account deletion removes the waitlist entry. See `docs/PRIVATE_BETA.md`.

### Changed
- **Mobile performance**: vendor chunks; per-country geography chunks, so the geography picker drops from about 653 kB to 7 kB gzip plus the chosen country; lazy-loaded overlays.
- **About Heyroq** opens as a centered window on mobile.
- **Mobile search close control** uses the shared close button.

### Security
- **Firestore rules hardening**: an allowlist and size caps for profile fields, user deletion only through the account-deletion flow, and server-bounded `createdAt` on pins and comments.
- Updated the lockfile to resolve high and critical dependency advisories (no direct dependency changes). 10 moderate advisories remain in `functions/` pending a breaking `firebase-admin` 14 upgrade.

### Pending Legal & Operator Confirmation
- Complete pre-publication legal review of statutory entity details, postal address, data retention schedules, minimum age threshold, and governing jurisdiction flagged inside `/privacy` and `/terms` (operational support mailbox `help@rainbyte.studio` and public routes are configured in `src/config/publicConfig.ts`).

---

## [0.1.0-beta.1] - 2026-11-17

### Added
- **Official Informational & Legal Pages (`/about`, `/privacy`, `/terms`, `/support`)**:
  - Added zero-dependency HTML5 History SPA routing (`src/utils/appRoutes.tsx`) supporting direct URL entry, browser refresh, Back/Forward history navigation, and unauthenticated public access across desktop, tablet, and mobile viewports.
  - Added shared accessible editorial page shell (`src/components/Legal/InfoPageLayout.tsx`) with skip-to-content keyboard navigation, strict 3-zone top bar, `Back to Map` primary action, sticky desktop section table of contents, and Rainbyte Studio operator attribution footer.
  - Added **About Heyroq** (`/about`), **Privacy Policy** (`/privacy`), **Terms of Service** (`/terms`), and **Help & Support** (`/support`) tailored to Heyroq's verified Firebase & Google Maps Platform implementation.
- **Confirmed Operator Identity (`Rainbyte Studio`)**:
  - Integrated operator attribution (`"Heyroq — A social discovery platform by Rainbyte Studio."`, `https://rainbyte.studio`, proposed support mailbox `help@rainbyte.studio` gated on operational confirmation) across `brandConfig.ts`, `AboutHeyroqModal`, `AuthModal`, `UserProfileModal`, `Navbar`, `App.tsx`, and all informational/legal pages.
- **Application Identity & Centralized SemVer Architecture**:
  - Standardized package name to `heyroq` and canonical version to `0.1.0-beta.1` (`Beta` channel) in root `package.json`.
  - Added `src/config/version.ts` (`APP_VERSION`, `createAppVersionConfig`, `parseSemVer`, `deriveReleaseChannel`, `formatBuildIdentifier`) and build-time metadata injection in `vite.config.ts` with graceful fallback when Git metadata is absent.
- **Brand & Typography System (`src/config/brandConfig.ts`, `src/index.css`)**:
  - Configured `Plus Jakarta Sans` (`400`–`800`) paired with `Manrope` (`400`–`800`) for complete Latin + Greek character support and a metric-adjusted `Plus Jakarta Sans Fallback` `@font-face` to prevent CLS.
- **Release Documentation & Automated Tests**:
  - Added `CHANGELOG.md`, `docs/VERSIONING.md`, `docs/RELEASE_PROCESS.md`, `tests/versionAndBrandFoundation.test.ts`, and `tests/legalAndInfoPagesRegression.test.ts`.
