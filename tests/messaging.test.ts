import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MESSAGE_MAX_LENGTH,
  badgeLabel,
  buildTimeline,
  canSend,
  classifyMessagingError,
  conversationIdFor,
  mergeMessages,
  messageIdFor,
  messagesButtonLabel,
  newClientMessageId,
  remainingCharacters,
} from '../src/utils/messaging';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative: string) => readFileSync(path.join(ROOT_DIR, relative), 'utf8');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

test('client ids match the server derivation', async () => {
  assert.equal(await conversationIdFor('bob', 'alice'), 'dm_' + sha('alice:bob'));
  assert.equal(await conversationIdFor('alice', 'bob'), await conversationIdFor('bob', 'alice'));
  assert.equal(await messageIdFor('alice', 'c-0001-abcd'), sha('alice:c-0001-abcd'));
});

test('client message ids satisfy the server pattern', () => {
  for (let index = 0; index < 50; index++) assert.match(newClientMessageId(), /^[A-Za-z0-9_-]{8,64}$/);
  assert.match(newClientMessageId(() => '!!'), /^[A-Za-z0-9_-]{8,64}$/);
  assert.match(newClientMessageId(() => 'x'.repeat(200)), /^[A-Za-z0-9_-]{8,64}$/);
});

test('the composer enforces the 2000 code point limit and shows a counter near it', () => {
  assert.equal(canSend('   '), false);
  assert.equal(canSend(' hi '), true);
  assert.equal(canSend('😀'.repeat(MESSAGE_MAX_LENGTH)), true);
  assert.equal(canSend('x'.repeat(MESSAGE_MAX_LENGTH + 1)), false);
  assert.equal(remainingCharacters('short'), null);
  assert.equal(remainingCharacters('x'.repeat(1900)), 100);
  assert.equal(remainingCharacters('x'.repeat(2010)), -10);
});

test('server failures map to UI states', () => {
  assert.equal(classifyMessagingError({ code: 'functions/failed-precondition', details: { reason: 'not-mutual' } }), 'not-mutual');
  assert.equal(classifyMessagingError({ code: 'functions/failed-precondition', details: { reason: 'blocked' } }), 'blocked');
  assert.equal(classifyMessagingError({ code: 'functions/failed-precondition', details: { reason: 'disabled' } }), 'disabled');
  assert.equal(classifyMessagingError({ code: 'functions/resource-exhausted', details: { reason: 'rate-limited' } }), 'rate-limited');
  assert.equal(classifyMessagingError({ code: 'functions/permission-denied', details: { reason: 'unavailable' } }), 'unavailable');
  assert.equal(classifyMessagingError({ code: 'functions/unavailable' }), 'offline');
  assert.equal(classifyMessagingError({ code: 'functions/invalid-argument' }), 'invalid');
  assert.equal(classifyMessagingError(new Error('boom')), 'unknown');
  assert.equal(classifyMessagingError(null), 'unknown');
});

test('badge and button labels', () => {
  assert.equal(badgeLabel(3), '3');
  assert.equal(badgeLabel(120), '99+');
  assert.equal(messagesButtonLabel(0), 'Messages');
  assert.equal(messagesButtonLabel(2), 'Messages, 2 unread');
});

test('pending messages merge until the stored copy arrives, with day separators', () => {
  const day = new Date(2026, 10, 28, 12).getTime();
  const confirmed = [
    { id: 'a', senderId: 'u1', text: 'one', createdAt: day },
    { id: 'b', senderId: 'u2', text: 'two', createdAt: day + 86_400_000 },
  ];
  const pending = [
    { id: 'b', senderId: 'u2', text: 'two', createdAt: day, pending: true },
    { id: 'c', senderId: 'u1', text: 'three', createdAt: day + 86_400_000 + 60_000, pending: true },
  ];
  const merged = mergeMessages(confirmed, pending);
  assert.deepEqual(merged.map(message => message.id), ['a', 'b', 'c']);
  assert.equal(merged[1].pending, undefined);
  const timeline = buildTimeline(merged, day + 86_400_000 + 120_000);
  assert.deepEqual(timeline.map(item => item.kind), ['day', 'message', 'day', 'message', 'message']);
  assert.equal(timeline[2].kind === 'day' && timeline[2].label, 'Today');
  assert.equal(timeline[0].kind === 'day' && timeline[0].label, 'Yesterday');
});

test('messaging is off unless the build enables it, and every entry point is gated', () => {
  assert.match(read('src/config/messaging.ts'), /VITE_MESSAGING_ENABLED === 'true'/);
  assert.match(read('.env.example'), /^VITE_MESSAGING_ENABLED=""$/m);
  const app = read('src/App.tsx');
  assert.ok(app.includes('const messagingUid = messagingEnabled ? engagementUid : undefined;'));
  assert.ok(app.includes("onOpenMessages={messagingUid ? () => openMessages(null, 'nav-messages-btn') : undefined}"));
  assert.ok(app.includes('onMessage={messagingUid ? (otherUid) => openMessages(otherUid) : undefined}'));
  assert.ok(app.includes('{messagingUid && messagesWindowMounted && ('));
  // The inbox listener starts only for an enabled, signed-in, non-anonymous profile.
  assert.match(app, /if \(!messagingUid\) return;\s+return subscribeToMessagingInbox\(/);
  // The Messages window is code-split, not in the initial bundle.
  assert.ok(app.includes("lazyNamed(() => import('./components/Messages/MessagesWindow'), 'MessagesWindow')"));
});

test('the Messages window keeps the accessibility contract', () => {
  const window = read('src/components/Messages/MessagesWindow.tsx');
  assert.ok(window.includes('role="log"'));
  assert.ok(window.includes('aria-live="polite"'));
  assert.ok(window.includes('useModalViewportLock(isOpen)'));
  assert.ok(window.includes("event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing"));
  assert.ok(window.includes('aria-label="Send message"'));
  assert.ok(window.includes('motion-reduce:animate-none'));
  // Brand CTA colour for own bubbles, no new palette.
  assert.ok(window.includes('bg-[#B95318] text-white'));
});

test('moderator review is explicit and message reports cannot be removed as content', () => {
  const admin = read('src/components/Admin/AdminModal.tsx');
  assert.ok(admin.includes("onClick={() => handleReviewMessage(report.id)}"));
  assert.ok(admin.includes("{report.targetType !== 'message' && ("));
  assert.ok(!/useEffect\([^)]*reviewMessageReport/s.test(admin), 'reviews must not load automatically');
});
