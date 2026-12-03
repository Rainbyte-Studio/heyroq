import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { resolveBetaAccess } from '../src/services/betaAccessPolicy.ts';

test('open mode or an approved entry grants access', () => {
  assert.equal(resolveBetaAccess('open', null), 'allowed');
  assert.equal(resolveBetaAccess('waitlist', { status: 'approved' }), 'allowed');
  assert.equal(resolveBetaAccess('closed', { status: 'approved' }), 'allowed');
});

test('waitlist mode asks for a request, then shows it as pending or declined', () => {
  assert.equal(resolveBetaAccess('waitlist', null), 'request');
  assert.equal(resolveBetaAccess('waitlist', { status: 'pending' }), 'pending');
  assert.equal(resolveBetaAccess('waitlist', { status: 'declined' }), 'declined');
});

test('closed mode refuses new requests but keeps existing pending ones visible', () => {
  assert.equal(resolveBetaAccess('closed', null), 'closed');
  assert.equal(resolveBetaAccess('closed', { status: 'pending' }), 'pending');
});

test('profile creation is gated by the waitlist in the Firestore rules', () => {
  const rules = readFileSync('firestore.rules', 'utf8');
  assert.match(rules, /hasSignupAccess\(userId\) &&/);
  assert.match(rules, /match \/waitlist\/\{userId\}/);
  assert.match(rules, /get\(settings\)\.data\.get\('mode', 'waitlist'\) : 'waitlist'/);
});
