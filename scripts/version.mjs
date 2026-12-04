/**
 * Heyroq version tool. One version for the whole product, kept in root package.json.
 * Every change merged to main gets a new version (see docs/VERSIONING.md).
 *
 *   node scripts/version.mjs current
 *   node scripts/version.mjs bump <prerelease|patch|minor|major|rc|stable> [--date=YYYY-MM-DD]
 *   node scripts/version.mjs check [--base=origin/main]
 *
 * bump  updates package.json, package-lock.json, docs/VERSIONING.md and moves the
 *       CHANGELOG "Unreleased" entries into a new dated section. It never commits,
 *       tags or pushes.
 * check verifies that the version is consistent across those files and, with --base,
 *       that it is higher than the version on the base branch. CI runs it on every PR.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BUMP_TYPES = ['prerelease', 'patch', 'minor', 'major', 'rc', 'stable'];
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function parse(version) {
  const match = SEMVER.exec(String(version).trim());
  if (!match) throw new Error(`Invalid version "${version}" (expected MAJOR.MINOR.PATCH[-prerelease]).`);
  return { major: +match[1], minor: +match[2], patch: +match[3], pre: match[4] ? match[4].split('.') : [] };
}

export const format = ({ major, minor, patch, pre }) => `${major}.${minor}.${patch}${pre.length ? `-${pre.join('.')}` : ''}`;

/** SemVer 2.0.0 precedence: negative when a < b. */
export function compare(a, b) {
  const x = parse(a), y = parse(b);
  for (const key of ['major', 'minor', 'patch']) if (x[key] !== y[key]) return x[key] - y[key];
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn && +p !== +q) return +p - +q;
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/**
 * Next version for a change type. Pre-1.0 Heyroq stays on the beta channel:
 *   prerelease  0.2.0-beta.1 -> 0.2.0-beta.2   docs, tests, tooling, chores, small tweaks
 *   patch       0.2.0-beta.2 -> 0.2.1-beta.1   bug fixes, security hardening, performance
 *   minor       0.2.1-beta.1 -> 0.3.0-beta.1   new user-facing features
 *   major       0.3.0-beta.1 -> 1.0.0-beta.1   incompatible changes (after GA)
 *   rc          0.9.0-beta.3 -> 0.9.0-rc.1      feature freeze before a stable release
 *   stable      1.0.0-rc.2   -> 1.0.0           general availability
 * On a stable version, patch/minor/major produce stable versions (1.0.0 -> 1.0.1).
 */
export function nextVersion(current, type) {
  const v = parse(current);
  const channel = v.pre.length ? v.pre[0] : null;
  const fresh = channel ? [channel, '1'] : [];
  switch (type) {
    case 'prerelease': {
      if (!channel) throw new Error(`${current} is stable; use patch, minor or major.`);
      const counter = v.pre[1];
      if (v.pre.length !== 2 || !/^\d+$/.test(counter)) throw new Error(`Cannot increment prerelease of ${current}.`);
      return format({ ...v, pre: [channel, String(+counter + 1)] });
    }
    case 'patch': return format({ ...v, patch: v.patch + 1, pre: fresh });
    case 'minor': return format({ ...v, minor: v.minor + 1, patch: 0, pre: fresh });
    case 'major': return format({ major: v.major + 1, minor: 0, patch: 0, pre: fresh });
    case 'rc':
      if (channel === 'rc') return nextVersion(current, 'prerelease');
      return format({ ...v, pre: ['rc', '1'] });
    case 'stable':
      if (!channel) throw new Error(`${current} is already stable.`);
      return format({ ...v, pre: [] });
    default:
      throw new Error(`Unknown bump type "${type}". Use one of: ${BUMP_TYPES.join(', ')}.`);
  }
}

const UNRELEASED = /^## \[Unreleased\][^\n]*\n/m;

/** Moves the Unreleased entries under a new "## [version] - date" heading and leaves Unreleased empty. */
export function releaseChangelog(changelog, version, date) {
  const match = UNRELEASED.exec(changelog);
  if (!match) throw new Error('CHANGELOG.md has no "## [Unreleased]" section.');
  if (changelogSection(changelog, version) !== null) throw new Error(`CHANGELOG.md already has a section for ${version}.`);
  const start = match.index + match[0].length;
  const rest = changelog.slice(start);
  const next = rest.search(/^(## \[|---\s*$)/m);
  const body = (next === -1 ? rest : rest.slice(0, next)).trim();
  if (!body) throw new Error('CHANGELOG.md "Unreleased" is empty: describe the change before bumping.');
  const after = next === -1 ? '' : rest.slice(next);
  return `${changelog.slice(0, start)}\n## [${version}] - ${date}\n\n${body}\n\n${after.replace(/^\n+/, '')}`;
}

/** Body of "## [version]" (null when missing). */
export function changelogSection(changelog, version) {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^## \\[${escaped}\\][^\\n]*\\n`, 'm').exec(changelog);
  if (!match) return null;
  const rest = changelog.slice(match.index + match[0].length);
  const next = rest.search(/^(## \[|---\s*$)/m);
  return (next === -1 ? rest : rest.slice(0, next)).trim();
}

/** Problems with the version files as they are now (empty when consistent). */
export function consistencyProblems({ pkg, lock, changelog, versioningDoc }) {
  const problems = [];
  const version = pkg.version;
  try { parse(version); } catch (error) { return [error.message]; }
  if (lock.version !== version || lock.packages?.['']?.version !== version) {
    problems.push(`package-lock.json version does not match package.json (${version}). Run npm install --package-lock-only.`);
  }
  const section = changelogSection(changelog, version);
  if (section === null) problems.push(`CHANGELOG.md has no "## [${version}] - YYYY-MM-DD" section.`);
  else if (!section) problems.push(`CHANGELOG.md section for ${version} is empty.`);
  if (!versioningDoc.includes(`**Current Version:** \`"${version}"\``)) {
    problems.push(`docs/VERSIONING.md "Current Version" is not ${version}.`);
  }
  return problems;
}

const read = file => readFileSync(path.join(ROOT_DIR, file), 'utf8');
const readJson = file => JSON.parse(read(file));
const writeJson = (file, value) => writeFileSync(path.join(ROOT_DIR, file), JSON.stringify(value, null, 2) + '\n');

function repoFiles() {
  return { pkg: readJson('package.json'), lock: readJson('package-lock.json'), changelog: read('CHANGELOG.md'), versioningDoc: read('docs/VERSIONING.md') };
}

function baseVersion(ref) {
  const raw = execFileSync('git', ['show', `${ref}:package.json`], { cwd: ROOT_DIR, encoding: 'utf8' });
  return JSON.parse(raw).version;
}

function main(argv) {
  const [command, type] = argv.filter(arg => !arg.startsWith('--'));
  const option = name => argv.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const files = repoFiles();
  const current = files.pkg.version;

  if (command === 'current') {
    console.log(current);
    return;
  }

  if (command === 'bump') {
    const next = nextVersion(current, type);
    const date = option('date') || new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('--date must be YYYY-MM-DD.');
    const changelog = releaseChangelog(files.changelog, next, date);
    files.pkg.version = next;
    files.lock.version = next;
    files.lock.packages[''].version = next;
    writeJson('package.json', files.pkg);
    writeJson('package-lock.json', files.lock);
    writeFileSync(path.join(ROOT_DIR, 'CHANGELOG.md'), changelog);
    writeFileSync(path.join(ROOT_DIR, 'docs/VERSIONING.md'),
      files.versioningDoc.replace(/\*\*Current Version:\*\* `"[^"]+"`/, `**Current Version:** \`"${next}"\``));
    console.log(`${current} -> ${next} (${type}). Updated package.json, package-lock.json, CHANGELOG.md, docs/VERSIONING.md.`);
    return;
  }

  if (command === 'check') {
    const problems = consistencyProblems(files);
    const base = option('base');
    if (base) {
      const previous = baseVersion(base);
      if (compare(current, previous) <= 0) {
        problems.push(`Version ${current} is not higher than ${previous} on ${base}. Run: npm run version:bump -- <prerelease|patch|minor|major>`);
      }
    }
    if (problems.length) {
      console.error(`Version check failed for ${current}:\n- ${problems.join('\n- ')}`);
      process.exitCode = 1;
      return;
    }
    console.log(`Version ${current} is consistent${base ? ` and higher than ${base}` : ''}.`);
    return;
  }

  throw new Error('Usage: node scripts/version.mjs <current | bump <type> [--date=YYYY-MM-DD] | check [--base=<ref>]>');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
