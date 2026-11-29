const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  MESSAGE_MAX_LENGTH, PREVIEW_MAX_LENGTH, RATE_PER_MINUTE, RATE_PER_DAY,
  conversationIdFor, messageIdFor, normalizeMessageText, previewOf, nextRate, validUid,
  REPORT_REASON_MAX_LENGTH, reportIdFor, normalizeReportReason, isAdminToken,
} = require('../lib/messaging.js');

test('conversation ids are deterministic and order-independent', () => {
  const id = conversationIdFor('alice', 'bob');
  assert.match(id, /^dm_[a-f0-9]{64}$/);
  assert.equal(id, conversationIdFor('bob', 'alice'));
  assert.notEqual(id, conversationIdFor('alice', 'carol'));
});

test('message ids are deterministic per sender and client id', () => {
  assert.equal(messageIdFor('alice', 'client-0001'), messageIdFor('alice', 'client-0001'));
  assert.notEqual(messageIdFor('alice', 'client-0001'), messageIdFor('bob', 'client-0001'));
  assert.match(messageIdFor('alice', 'client-0001'), /^[a-f0-9]{64}$/);
});

test('message text is normalised and bounded', () => {
  assert.equal(normalizeMessageText('  Γεια σου!  '), 'Γεια σου!');
  assert.equal(normalizeMessageText('line one\r\nline two\rthree'), 'line one\nline two\nthree');
  assert.equal(normalizeMessageText('a\u0000b\u0007c‮d'), 'abc‮d');
  assert.equal(normalizeMessageText('tab\there'), 'tab\there');
  assert.equal(normalizeMessageText('   '), null);
  assert.equal(normalizeMessageText(''), null);
  assert.equal(normalizeMessageText(42), null);
  assert.equal(normalizeMessageText(undefined), null);
  assert.equal(normalizeMessageText('x'.repeat(MESSAGE_MAX_LENGTH)), 'x'.repeat(MESSAGE_MAX_LENGTH));
  assert.equal(normalizeMessageText('x'.repeat(MESSAGE_MAX_LENGTH + 1)), null);
  // Length is counted in code points, so emoji count once.
  assert.equal(normalizeMessageText('😀'.repeat(MESSAGE_MAX_LENGTH)), '😀'.repeat(MESSAGE_MAX_LENGTH));
});

test('previews are single-line and capped', () => {
  assert.equal(previewOf('Hello\n\n  there'), 'Hello there');
  const long = previewOf('word '.repeat(100));
  assert.equal([...long].length, PREVIEW_MAX_LENGTH);
  assert.ok(long.endsWith('…'));
  assert.equal(previewOf('short'), 'short');
});

test('rate windows allow up to the limits and reset with the window', () => {
  const now = Date.UTC(2026, 10, 29, 12, 0, 30);
  let current;
  for (let i = 0; i < RATE_PER_MINUTE; i++) {
    current = nextRate(current, now);
    assert.ok(current, `message ${i + 1} allowed`);
  }
  assert.equal(nextRate(current, now), null, 'minute limit reached');
  const nextMinute = nextRate(current, now + 60_000);
  assert.equal(nextMinute.minuteCount, 1);
  assert.equal(nextMinute.dayCount, RATE_PER_MINUTE + 1);
  const dayFull = { minuteWindow: 0, minuteCount: 0, dayWindow: Math.floor(now / 86_400_000), dayCount: RATE_PER_DAY };
  assert.equal(nextRate(dayFull, now), null, 'day limit reached');
  assert.equal(nextRate(dayFull, now + 86_400_000).dayCount, 1);
  assert.equal(nextRate({ minuteCount: -5, dayCount: 'x' }, now).minuteCount, 1);
});

test('uids are validated', () => {
  assert.ok(validUid('JgFLsiWTzFdEkzYB6YfHIhSUw2u2'));
  assert.ok(!validUid(''));
  assert.ok(!validUid('a/b'));
  assert.ok(!validUid('x'.repeat(129)));
  assert.ok(!validUid(7));
});

test('message report ids are deterministic per reporter and message', () => {
  const id = reportIdFor('alice', 'dm_x', 'm1');
  assert.match(id, /^msg_[a-f0-9]{64}$/);
  assert.equal(id, reportIdFor('alice', 'dm_x', 'm1'));
  assert.notEqual(id, reportIdFor('bob', 'dm_x', 'm1'));
  assert.notEqual(id, reportIdFor('alice', 'dm_x', 'm2'));
});

test('report reasons are single-line and bounded', () => {
  assert.equal(normalizeReportReason('  spam\n\tand  abuse '), 'spam and abuse');
  assert.equal(normalizeReportReason('a\u0000b'), 'a b');
  assert.equal(normalizeReportReason('x'.repeat(REPORT_REASON_MAX_LENGTH)), 'x'.repeat(REPORT_REASON_MAX_LENGTH));
  assert.equal(normalizeReportReason('x'.repeat(REPORT_REASON_MAX_LENGTH + 1)), null);
  assert.equal(normalizeReportReason('   '), null);
  assert.equal(normalizeReportReason(null), null);
});

test('moderator access requires an admin custom claim', () => {
  assert.equal(isAdminToken({ admin: true }), true);
  assert.equal(isAdminToken({ role: 'admin' }), true);
  assert.equal(isAdminToken({ admin: 'true' }), false);
  assert.equal(isAdminToken({ role: 'moderator' }), false);
  assert.equal(isAdminToken({}), false);
  assert.equal(isAdminToken(undefined), false);
});
