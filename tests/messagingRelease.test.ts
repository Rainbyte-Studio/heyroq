import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error -- plain ESM operator script without type declarations
import { EXPECTED_DATABASE_ID, controlUpdate, describeControl, parseCommand } from '../scripts/messaging-release.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative: string) => readFileSync(path.join(ROOT_DIR, relative), 'utf8');
const env = { FIRESTORE_DATABASE_ID: EXPECTED_DATABASE_ID, GOOGLE_CLOUD_PROJECT: 'rainbyte-studio' };
const confirm = ['--apply', '--confirm-project=rainbyte-studio'];
const marker = { delete: () => 'DELETE' };

test('the release tool refuses the wrong target and unconfirmed writes', () => {
  assert.throws(() => parseCommand(['status'], {}), /named database/);
  assert.throws(() => parseCommand(['status'], { ...env, GOOGLE_CLOUD_PROJECT: 'other' }), /rainbyte-studio/);
  assert.throws(() => parseCommand(['enable', '--apply'], env), /confirm-project/);
  assert.throws(() => parseCommand(['status', ...confirm], env), /read-only/);
  assert.throws(() => parseCommand(['delete-everything'], env), /Unknown command/);
});

test('commands default to a dry run', () => {
  assert.deepEqual(parseCommand(['status'], env), { command: 'status', apply: false });
  assert.deepEqual(parseCommand(['enable'], env), { command: 'enable', apply: false, enabled: true });
  assert.deepEqual(parseCommand(['disable', ...confirm], env), { command: 'disable', apply: true, enabled: false });
});

test('tester lists are validated, de-duplicated and need two people', () => {
  assert.deepEqual(parseCommand(['testers', 'uidA, uidB,uidA'], env).testerUids, ['uidA', 'uidB']);
  assert.throws(() => parseCommand(['testers', 'onlyOne'], env), /at least two/);
  assert.throws(() => parseCommand(['testers', 'ok1,bad/uid'], env), /invalid uid/);
  assert.throws(() => parseCommand(['testers', Array.from({ length: 51 }, (_, i) => 'u' + i).join(',')], env), /at most 50/);
  assert.equal(parseCommand(['testers', '--clear'], env).testerUids, null);
  assert.throws(() => parseCommand(['grant-admin'], env), /one valid uid/);
  assert.equal(parseCommand(['grant-admin', 'owner1'], env).uid, 'owner1');
});

test('control updates touch only the intended field', () => {
  assert.deepEqual(controlUpdate({ command: 'enable', enabled: true }, marker), { enabled: true });
  assert.deepEqual(controlUpdate({ command: 'testers', testerUids: ['a', 'b'] }, marker), { testerUids: ['a', 'b'] });
  assert.deepEqual(controlUpdate({ command: 'testers', testerUids: null }, marker), { testerUids: 'DELETE' });
  assert.equal(controlUpdate({ command: 'status' }, marker), null);
  assert.equal(describeControl(undefined).sending, 'nobody');
  assert.equal(describeControl({ enabled: false, testerUids: ['a', 'b'] }).sending, 'testers only');
  assert.equal(describeControl({ enabled: true }).sending, 'everyone');
});

test('messaging legal text renders only with the feature flag', () => {
  const privacy = read('src/components/Legal/PrivacyPolicyPage.tsx');
  const terms = read('src/components/Legal/TermsOfServicePage.tsx');
  assert.ok(privacy.includes("import { messagingEnabled } from '../../config/messaging';"));
  assert.match(privacy, /\{messagingEnabled && \(\s*<div id="privacy-direct-messages"/);
  assert.ok(privacy.includes('not end-to-end encrypted'));
  assert.ok(privacy.includes('up to 10 earlier messages'));
  assert.match(privacy, /\{messagingEnabled && \(\s*<li>\s*<strong[^>]*>Direct Messages:<\/strong>/);
  assert.match(terms, /\{messagingEnabled && \(\s*<li id="terms-direct-messages">/);
  // Without the flag, the existing statement about blocking stays unchanged.
  assert.ok(terms.includes("', nor does it currently provide user-to-user blocking in the client UI.'"));
});

test('the release runbook covers every gated production step', () => {
  const doc = read('docs/MESSAGING_RELEASE.md');
  for (const step of ['firestore:rules,firestore:indexes', 'messagingV1', 'grant-admin', 'testers', 'enable',
    'VITE_MESSAGING_ENABLED', 'disable', 'Rollback']) {
    assert.ok(doc.includes(step), step);
  }
});
