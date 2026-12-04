import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error -- plain ESM operator script without type declarations
import * as manifest from '../scripts/release-manifest.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative: string) => readFileSync(path.join(ROOT_DIR, relative), 'utf8');

test('reads every deployable function export and drops constants', () => {
  const names = manifest.exportedFunctionNames(read('functions/lib/index.js'));
  assert.equal(names.length, 30);
  assert.ok(names.includes('messagingV1'));
  assert.ok(names.includes('deleteUserAccount'));
  assert.ok(!names.includes('FUNCTION_REGION'));
  assert.ok(!names.includes('FIRESTORE_DATABASE_ID'));
});

test('index comparison matches repo indexes against API indexes with the implicit __name__ field', () => {
  const local = JSON.parse(read('firestore.indexes.json')).indexes;
  const live = local.map((index: { collectionGroup: string; fields: object[] }, i: number) => ({
    ...index,
    name: `projects/p/databases/d/collectionGroups/${index.collectionGroup}/indexes/i${i}`,
    collectionGroup: undefined,
    fields: [...index.fields, { fieldPath: '__name__', order: 'ASCENDING' }],
    state: 'READY',
  }));
  const same = manifest.compareIndexes(local, live);
  assert.equal(same.inSync, true);
  assert.equal(same.live, 19);

  const drift = manifest.compareIndexes(local, [...live.slice(1), { ...live[1], state: 'CREATING' }]);
  assert.equal(drift.inSync, false);
  assert.equal(drift.missingLive.length, 1);
  assert.equal(drift.notReady.length, 1);
});

test('function comparison flags missing and unexpected functions but tolerates the documented Gen 1 trigger', () => {
  const fn = (name: string, extra = {}) => ({ name: `projects/p/locations/europe-west2/functions/${name}`, environment: 'GEN_2', state: 'ACTIVE', ...extra });
  const ok = manifest.compareFunctions(['a', 'b'], [fn('a'), fn('b'), fn('onAuthUserDeleted', { environment: 'GEN_1', state: undefined })]);
  assert.equal(ok.inSync, true);
  assert.deepEqual(ok.extraLive, ['onAuthUserDeleted']);

  const bad = manifest.compareFunctions(['a', 'b'], [fn('a', { state: 'FAILED' }), fn('stray')]);
  assert.equal(bad.inSync, false);
  assert.deepEqual(bad.missingLive, ['b']);
  assert.deepEqual(bad.unexpectedExtra, ['stray']);
  assert.deepEqual(bad.notActive, ['a']);
});

test('rules comparison detects the "frontend shipped, rules did not" gap', () => {
  const release = { name: 'projects/p/releases/cloud.firestore/db', rulesetName: 'projects/p/rulesets/r1', updateTime: 't' };
  const rules = read('firestore.rules');
  assert.equal(manifest.compareRules(rules, { source: { files: [{ content: rules }] } }, release).inSync, true);
  const stale = manifest.compareRules(rules, { source: { files: [{ content: rules.replace('hasSignupAccess', 'x') }] } }, release);
  assert.equal(stale.inSync, false);
  assert.equal(stale.ruleset, 'r1');
  const reindented = manifest.compareRules(rules, { source: { files: [{ content: rules.replace(/^ +/gm, '').replace(/\n/g, '\r\n') + '\n' }] } }, release);
  assert.equal(reindented.inSync, true);
  assert.equal(reindented.exactMatch, false);
});

test('finds the hashed entry bundle in the served page', () => {
  assert.equal(manifest.entryBundle('<script type="module" src="/assets/index-dZLEAAab.js"></script>'), 'index-dZLEAAab.js');
  assert.equal(manifest.entryBundle('<html></html>'), null);
});

test('the tool is read-only and targets the Heyroq project and database', () => {
  const source = read('scripts/release-manifest.mjs');
  assert.equal(manifest.PROJECT_ID, 'rainbyte-studio');
  assert.equal(manifest.DATABASE_ID, JSON.parse(read('firebase.json')).firestore.database);
  assert.doesNotMatch(source, /method:\s*'(POST|PUT|PATCH|DELETE)'/);
  assert.doesNotMatch(source, /firebase-admin/);
});

test('reads the served app version and the function version label', () => {
  assert.equal(manifest.servedVersion('<head><meta name="heyroq-version" content="0.2.0-beta.2"></head>'), '0.2.0-beta.2');
  assert.equal(manifest.servedVersion('<head></head>'), null);
  assert.equal(manifest.versionLabel('0.2.0-beta.2'), '0-2-0-beta-2');
  const [fn] = manifest.compareFunctions(['a'], [{ name: 'projects/p/locations/r/functions/a', environment: 'GEN_2', state: 'ACTIVE', labels: { 'heyroq-version': '0-2-0-beta-2' } }]).functions;
  assert.equal(fn.versionLabel, '0-2-0-beta-2');
});
