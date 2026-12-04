import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error -- plain ESM operator script without type declarations
import { compare, nextVersion, releaseChangelog, changelogSection, consistencyProblems } from '../scripts/version.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative: string) => readFileSync(path.join(ROOT_DIR, relative), 'utf8');

test('bump types follow the documented beta scheme', () => {
  assert.equal(nextVersion('0.2.0-beta.1', 'prerelease'), '0.2.0-beta.2');
  assert.equal(nextVersion('0.2.0-beta.9', 'prerelease'), '0.2.0-beta.10');
  assert.equal(nextVersion('0.2.0-beta.2', 'patch'), '0.2.1-beta.1');
  assert.equal(nextVersion('0.2.1-beta.3', 'minor'), '0.3.0-beta.1');
  assert.equal(nextVersion('0.9.4-beta.2', 'major'), '1.0.0-beta.1');
  assert.equal(nextVersion('0.9.0-beta.3', 'rc'), '0.9.0-rc.1');
  assert.equal(nextVersion('1.0.0-rc.1', 'rc'), '1.0.0-rc.2');
  assert.equal(nextVersion('1.0.0-rc.2', 'stable'), '1.0.0');
  assert.equal(nextVersion('1.0.0', 'patch'), '1.0.1');
  assert.equal(nextVersion('1.0.1', 'minor'), '1.1.0');
  assert.throws(() => nextVersion('1.0.0', 'prerelease'), /stable/);
  assert.throws(() => nextVersion('1.0.0', 'stable'), /already stable/);
  assert.throws(() => nextVersion('0.2.0-beta.1', 'feature'), /Unknown bump type/);
});

test('every bump produces a higher version (SemVer precedence)', () => {
  for (const [from, type] of [['0.2.0-beta.1', 'prerelease'], ['0.2.0-beta.9', 'prerelease'], ['0.2.0-beta.2', 'patch'],
    ['0.2.1-beta.1', 'minor'], ['0.9.0-beta.3', 'rc'], ['1.0.0-rc.1', 'stable'], ['1.0.0', 'patch']]) {
    assert.ok(compare(nextVersion(from, type), from) > 0, `${type} from ${from}`);
  }
  assert.ok(compare('0.2.0-beta.10', '0.2.0-beta.9') > 0);
  assert.ok(compare('0.2.0', '0.2.0-rc.1') > 0);
  assert.ok(compare('0.2.0-rc.1', '0.2.0-beta.5') > 0);
  assert.equal(compare('0.2.0-beta.2', '0.2.0-beta.2'), 0);
});

test('releasing the changelog moves Unreleased notes into a dated section', () => {
  const before = '# Changelog\n\n## [Unreleased]\n\n### Fixed\n- A bug.\n\n## [0.2.0-beta.1] - 2026-12-03\n\n### Added\n- Old.\n';
  const after = releaseChangelog(before, '0.2.1-beta.1', '2026-12-05');
  assert.equal(changelogSection(after, 'Unreleased'), '');
  assert.equal(changelogSection(after, '0.2.1-beta.1'), '### Fixed\n- A bug.');
  assert.equal(changelogSection(after, '0.2.0-beta.1'), '### Added\n- Old.');
  assert.match(after, /## \[0\.2\.1-beta\.1\] - 2026-12-05/);
  assert.throws(() => releaseChangelog(after, '0.2.1-beta.2', '2026-12-05'), /Unreleased" is empty/);
  assert.throws(() => releaseChangelog(before, '0.2.0-beta.1', '2026-12-05'), /already has a section/);
});

test('the repository version files are consistent', () => {
  const problems = consistencyProblems({
    pkg: JSON.parse(read('package.json')),
    lock: JSON.parse(read('package-lock.json')),
    changelog: read('CHANGELOG.md'),
    versioningDoc: read('docs/VERSIONING.md'),
  });
  assert.deepEqual(problems, []);
});

test('consistency check reports a stale lockfile, a missing changelog section and a stale doc', () => {
  const problems = consistencyProblems({
    pkg: { version: '0.3.0-beta.1' },
    lock: { version: '0.2.0-beta.2', packages: { '': { version: '0.2.0-beta.2' } } },
    changelog: '## [Unreleased]\n',
    versioningDoc: '- **Current Version:** `"0.2.0-beta.2"`',
  });
  assert.equal(problems.length, 3);
});

test('the build stamps the version into index.html and CI enforces the bump on pull requests', () => {
  const vite = read('vite.config.ts');
  assert.match(vite, /name: 'heyroq-version'/);
  assert.doesNotMatch(vite, /'\d+\.\d+\.\d+-beta\.\d+'/, 'vite.config.ts must not hardcode a release version');
  const workflow = read('.github/workflows/version-check.yml');
  assert.match(workflow, /scripts\/version\.mjs check --base=origin\//);
  assert.match(workflow, /fetch-depth: 0/);
});
