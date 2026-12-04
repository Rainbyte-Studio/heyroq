# Heyroq Versioning Architecture

Heyroq uses **Semantic Versioning 2.0.0** (`MAJOR.MINOR.PATCH[-prerelease][+build]`) with a single canonical source of truth in the root `package.json`.

---

## 1. Canonical Version Source

- **File:** `/package.json`
- **Package Name:** `"heyroq"`
- **Current Version:** `"0.2.0-beta.3"`

All UI surfaces—including the **About Heyroq** modal, navigation dropdown, user profile footer, and desktop status bar—read version data exclusively through `src/config/version.ts` (`APP_VERSION`).

**Rule:** Never hardcode version numbers (such as `v0.1.0` or `v1.0.4`) inside React components, HTML templates, or CSS files.

---

## 2. Every Change Gets a Version

Each pull request merged to `main` raises the version, including documentation, tooling
and backend-only changes. The version therefore identifies an exact state of the product:
the app shows it, the served page carries it, and the changelog says what it contains.

### How to version a change

1. Describe the change under `## [Unreleased]` in `CHANGELOG.md` (`Added`, `Changed`,
   `Fixed`, `Security`, `Removed`).
2. Pick the bump type and run it in the PR branch:

   ```bash
   npm run version:bump -- <type>            # date defaults to today (UTC)
   npm run version:bump -- patch --date=2026-12-05
   ```

   | Type | Use for | Example |
   | :--- | :--- | :--- |
   | `prerelease` | Docs, tests, tooling, CI, refactors, chores, small copy or style tweaks | `0.2.0-beta.1` → `0.2.0-beta.2` |
   | `patch` | Bug fixes, security hardening, performance, accessibility fixes, backend-only fixes | `0.2.0-beta.2` → `0.2.1-beta.1` |
   | `minor` | New user-facing features or product modules | `0.2.1-beta.1` → `0.3.0-beta.1` |
   | `major` | Incompatible data or contract changes (after `1.0.0`) | `1.4.2` → `2.0.0` |
   | `rc` | Feature freeze before a stable release | `0.9.0-beta.3` → `0.9.0-rc.1` |
   | `stable` | General availability | `1.0.0-rc.2` → `1.0.0` |

   The command updates `package.json`, `package-lock.json`, the "Current Version" line
   above, and moves the Unreleased notes into `## [<version>] - <date>`. It never commits,
   tags or pushes.
3. Commit the result with the change.

When several bump types apply, use the highest (a PR with a feature and a fix is `minor`).
If another PR merged first with the same version, rebase and bump again.

### Enforcement

- **CI:** `.github/workflows/version-check.yml` runs `node scripts/version.mjs check
  --base=origin/main` on every pull request. It fails when the version is not higher than
  `main`, the lockfile or this document disagree with `package.json`, or the changelog has
  no non-empty section for the version.
- **Locally:** `npm run version:check` (consistency only) or
  `node scripts/version.mjs check --base=origin/main`.
- The check only protects changes that go through pull requests. Branch protection on
  `main` (require PRs and the `version` status check) closes the gap for direct pushes.

### Where the version appears

| Place | How |
| :--- | :--- |
| App UI | Navbar version badge, About Heyroq (version, channel, build identifier), profile footer, footer of `/about`, `/privacy`, `/terms`, `/support`; all read `APP_VERSION` from `src/config/version.ts`. |
| Served page | `<meta name="heyroq-version">` and `<meta name="heyroq-build-date">` in `index.html`, added at build time by `vite.config.ts`. |
| Release manifest | `scripts/release-manifest.mjs` reports the served version against the repository version (`OK` or `BEHIND`). `--require-frontend` makes `BEHIND` fail `--check`. |
| Cloud Functions | Deploys add `--update-labels=heyroq-version=<version with dots as dashes>` (for example `0-2-0-beta-2`). The manifest counts the functions carrying the current label. |
| Changelog | `CHANGELOG.md`, one dated section per version. |
| Project docs | `PROJECT_STATUS.md` records the version on `main` and the version live on heyroq.com. |

The live frontend can lag behind `main`, because publishing in AI Studio is a separate
step. The manifest makes that visible instead of hiding it.

---

## 3. Semantic Versioning Policy

Version numbers follow `MAJOR.MINOR.PATCH` plus an optional pre-release suffix:

| Segment | When to Increment | Example |
| :--- | :--- | :--- |
| **MAJOR** (`X.0.0`) | Public GA milestone (`1.0.0`) or incompatible architectural/data contract changes after `1.0.0`. | `0.9.2` → `1.0.0` |
| **MINOR** (`0.Y.0` / `1.Y.0`) | Backwards-compatible user-facing features, major discovery enhancements, or new product modules. | `0.1.0-beta.2` → `0.2.0-beta.1` |
| **PATCH** (`0.1.Z` / `1.0.Z`) | Backwards-compatible bug fixes, performance/read-efficiency improvements, accessibility fixes, or security hardening. | `0.1.0` → `0.1.1` |
| **PRE-RELEASE** (`-alpha.N`, `-beta.N`, `-rc.N`) | Iterative pre-release milestones prior to promoting a version to `Stable`. | `0.1.0-beta.1` → `0.1.0-beta.2` → `0.1.0-rc.1` |

---

## 4. Release Channels

`deriveReleaseChannel()` in `src/config/version.ts` automatically resolves the active channel from the SemVer string in `package.json` (with optional typed override via `HEYROQ_PUBLIC_CONFIG.releaseChannelOverride` in `src/config/publicConfig.ts`):

1. **`Alpha`**: Version contains `-alpha` (e.g., `0.1.0-alpha.1`) — internal verification builds.
2. **`Beta`**: Version contains `-beta` (e.g., `0.1.0-beta.1`) or any pre-`1.0.0` (`0.x.y`) version without an `alpha`/`rc` tag — public/closed beta testing.
3. **`RC`**: Version contains `-rc` (e.g., `1.0.0-rc.1`) — feature-frozen release candidate undergoing final regression checks.
4. **`Stable`**: Version is `>= 1.0.0` with no pre-release suffix (e.g., `1.0.0`, `1.2.1`) — general availability production release.

---

## 5. Build Metadata & Git Fallback Behavior

During `vite dev` and `vite build`, `vite.config.ts` populates four non-sensitive compile-time constants:

| Constant | Source | Fallback when Git / CI is Unavailable |
| :--- | :--- | :--- |
| `__HEYROQ_PACKAGE_NAME__` | `package.json` → `name` | `"heyroq"` |
| `__HEYROQ_APP_VERSION__` | `package.json` → `version` | `"0.0.0-unknown"` if `package.json` cannot be read |
| `__HEYROQ_BUILD_DATE__` | `SOURCE_DATE_EPOCH` (if set) or current UTC ISO timestamp | `null` (renders `"Local workspace"`) |
| `__HEYROQ_GIT_COMMIT_SHA__` | `GITHUB_SHA` / `COMMIT_SHA` / `REVISION_ID` or `git rev-parse --short=7 HEAD` | `null` (renders `"Not available"`) |

### Deterministic Build Identifier (`APP_VERSION.buildId`)
- **With build date + Git SHA:** `0.1.0-beta.1+20261117.a1b2c3d`
- **Without Git metadata (e.g. AI Studio container or exported tarball):** `0.1.0-beta.1+20261117`
- **Unit test / zero-metadata environment:** `0.1.0-beta.1+local`

Production builds (`npm run build`) are guaranteed to succeed even when `.git` is absent or the `git` binary is unavailable.

---

## 6. Security & Zero-Secret Guarantee

- `vite.config.ts` **never** serializes `process.env` into client bundles.
- Only `package.json` version/name, UTC timestamp, and a regex-validated 7-character hexadecimal commit hash (`/^[0-9a-f]{7,40}$/i`) are injected.
- API keys (`GEMINI_API_KEY`, service account credentials, private tokens) are never read or exposed by `src/config/version.ts` or `src/config/brandConfig.ts`.

---

## 7. Integrated Legal Routes & Support Mailbox Confirmation

`src/config/brandConfig.ts` uses Heyroq's verified internal SPA routes by default:

- **About Heyroq:** `/about`
- **Privacy Policy:** `/privacy`
- **Terms of Service:** `/terms`
- **Help & Support:** `/support`

Public non-secret configuration values (internal legal/support routes, `help@rainbyte.studio` mailbox status, optional release channel override, and optional hosted changelog URL) are defined centrally in `src/config/publicConfig.ts` (`HEYROQ_PUBLIC_CONFIG`) so preview and production builds never require public-metadata environment variables.

