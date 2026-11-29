const { after, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { FIRESTORE_DATABASE_ID, messagingV1 } = require('../lib/index.js');
const { RATE_PER_MINUTE, conversationIdFor } = require('../lib/messaging.js');

assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/);
assert.equal(process.env.GCLOUD_PROJECT, 'demo-heyroq');
const db = getFirestore(FIRESTORE_DATABASE_ID);
const control = db.doc('messagingControl/v1');

const call = (uid, action, data = {}, provider = 'password') => messagingV1.run({
  auth: { uid, token: { firebase: { sign_in_provider: provider } } },
  data: { action, ...data },
});
const send = (from, to, text = 'Hello there', clientMessageId = 'msg-' + randomUUID()) =>
  call(from, 'send', { otherUid: to, clientMessageId, text });

async function rejects(promise, code, reason) {
  await assert.rejects(promise, error => {
    assert.equal(error.code, code);
    if (reason) assert.equal(error.details?.reason, reason);
    return true;
  });
}

async function profile() {
  const uid = 'u' + randomUUID().replace(/-/g, '');
  await db.doc('users/' + uid).create({ displayName: uid });
  return uid;
}

async function follow(a, b) {
  await db.batch()
    .set(db.doc(`users/${a}/following/${b}`), { createdAt: Timestamp.now(), targetUserId: b })
    .set(db.doc(`users/${b}/followers/${a}`), { createdAt: Timestamp.now(), followerId: a })
    .commit();
}

async function mutualPair() {
  const [a, b] = await Promise.all([profile(), profile()]);
  await follow(a, b);
  await follow(b, a);
  return [a, b];
}

const state = (uid, cid) => db.doc(`users/${uid}/conversationState/${cid}`).get();
const inbox = uid => db.doc(`users/${uid}/messagingState/inbox`).get();

beforeEach(async () => {
  await control.set({ enabled: true });
});
after(async () => {
  await control.delete();
});

test('send creates the message, conversation, both states and the recipient badge', async () => {
  const [a, b] = await mutualPair();
  const result = await send(a, b, '  Γεια σου!\r\nTi kaneis;  ');
  const cid = conversationIdFor(a, b);
  assert.equal(result.conversationId, cid);
  assert.equal(result.duplicate, false);

  const conversation = await db.doc('conversations/' + cid).get();
  assert.deepEqual(conversation.get('participants'), [a, b].sort());
  assert.equal(conversation.get('lastSenderId'), a);
  assert.equal(conversation.get('lastMessageId'), result.messageId);

  const message = await db.doc(`conversations/${cid}/messages/${result.messageId}`).get();
  assert.equal(message.get('text'), 'Γεια σου!\nTi kaneis;');
  assert.equal(message.get('senderId'), a);
  assert.ok(message.get('createdAt') instanceof Timestamp);

  const [mine, theirs] = await Promise.all([state(a, cid), state(b, cid)]);
  assert.equal(mine.get('otherUid'), b);
  assert.equal(mine.get('unread'), 0);
  assert.equal(theirs.get('otherUid'), a);
  assert.equal(theirs.get('unread'), 1);
  assert.equal(theirs.get('hidden'), false);
  assert.equal(theirs.get('lastMessagePreview'), 'Γεια σου! Ti kaneis;');
  assert.equal((await inbox(b)).get('unreadConversations'), 1);
  assert.equal((await inbox(a)).exists, false);
});

test('unread counts per conversation, badge counts conversations, and replies clear the sender side', async () => {
  const [a, b] = await mutualPair();
  const c = await profile();
  await follow(c, b);
  await follow(b, c);
  const cid = conversationIdFor(a, b);
  await send(a, b, 'one');
  await send(a, b, 'two');
  await send(c, b, 'from c');
  assert.equal((await state(b, cid)).get('unread'), 2);
  assert.equal((await inbox(b)).get('unreadConversations'), 2);

  await send(b, a, 'reply');
  assert.equal((await state(b, cid)).get('unread'), 0, 'replying reads the conversation');
  assert.equal((await inbox(b)).get('unreadConversations'), 1);
  assert.equal((await state(a, cid)).get('unread'), 1);
  assert.equal((await inbox(a)).get('unreadConversations'), 1);

  await call(a, 'markRead', { conversationId: cid });
  assert.equal((await state(a, cid)).get('unread'), 0);
  assert.equal((await inbox(a)).get('unreadConversations'), 0);
  await call(a, 'markRead', { conversationId: cid });
  assert.equal((await inbox(a)).get('unreadConversations'), 0, 'markRead is idempotent');
});

test('a retried send with the same client id does not duplicate the message', async () => {
  const [a, b] = await mutualPair();
  const clientMessageId = 'retry-' + randomUUID();
  const first = await send(a, b, 'once', clientMessageId);
  const second = await send(a, b, 'once', clientMessageId);
  assert.equal(second.messageId, first.messageId);
  assert.equal(second.duplicate, true);
  const cid = conversationIdFor(a, b);
  assert.equal((await db.collection(`conversations/${cid}/messages`).get()).size, 1);
  assert.equal((await state(b, cid)).get('unread'), 1);
});

test('only mutual followers can message, and history stays after an unfollow', async () => {
  const [a, b] = await Promise.all([profile(), profile()]);
  await follow(a, b);
  await rejects(send(a, b), 'failed-precondition', 'not-mutual');
  await rejects(send(b, a), 'failed-precondition', 'not-mutual');

  await follow(b, a);
  await send(a, b, 'now mutual');
  await db.doc(`users/${b}/following/${a}`).delete();
  await rejects(send(a, b), 'failed-precondition', 'not-mutual');
  const cid = conversationIdFor(a, b);
  assert.equal((await db.collection(`conversations/${cid}/messages`).get()).size, 1);
});

test('blocks stop messaging in both directions and hide the conversation for the blocker', async () => {
  const [a, b] = await mutualPair();
  const cid = conversationIdFor(a, b);
  await send(a, b, 'before block');
  assert.equal((await inbox(b)).get('unreadConversations'), 1);

  await call(b, 'block', { otherUid: a });
  assert.ok((await db.doc(`users/${b}/blocks/${a}`).get()).exists);
  assert.equal((await state(b, cid)).get('hidden'), true);
  assert.equal((await state(b, cid)).get('unread'), 0);
  assert.equal((await inbox(b)).get('unreadConversations'), 0);
  await rejects(send(a, b), 'failed-precondition', 'blocked');
  await rejects(send(b, a), 'failed-precondition', 'blocked');

  await call(b, 'unblock', { otherUid: a });
  assert.equal((await db.doc(`users/${b}/blocks/${a}`).get()).exists, false);
  await send(a, b, 'after unblock');
  assert.equal((await state(b, cid)).get('hidden'), false, 'a new message un-hides the conversation');
});

test('hide is per user and a new message brings the conversation back', async () => {
  const [a, b] = await mutualPair();
  const cid = conversationIdFor(a, b);
  await send(a, b, 'hello');
  await call(b, 'hide', { conversationId: cid });
  assert.equal((await state(b, cid)).get('hidden'), true);
  assert.equal((await state(a, cid)).get('hidden'), false);
  assert.equal((await inbox(b)).get('unreadConversations'), 0);
  await send(a, b, 'again');
  assert.equal((await state(b, cid)).get('hidden'), false);
  assert.equal((await state(b, cid)).get('unread'), 1);
});

test('the kill switch disables sending only', async () => {
  const [a, b] = await mutualPair();
  const cid = conversationIdFor(a, b);
  await send(a, b, 'enabled');
  await control.set({ enabled: false });
  await rejects(send(a, b), 'failed-precondition', 'disabled');
  await control.delete();
  await rejects(send(a, b), 'failed-precondition', 'disabled');
  await call(b, 'markRead', { conversationId: cid });
  await call(b, 'block', { otherUid: a });
  assert.ok((await db.doc(`users/${b}/blocks/${a}`).get()).exists);
});

test('accounts under deletion cannot send or receive', async () => {
  const [a, b] = await mutualPair();
  await db.doc('accountDeletionLocks/' + b).set({ status: 'deleting' });
  await rejects(send(a, b), 'permission-denied', 'unavailable');
  await rejects(send(b, a), 'permission-denied', 'unavailable');
  await rejects(call(b, 'markRead', { conversationId: conversationIdFor(a, b) }), 'permission-denied', 'unavailable');
  await db.doc('accountDeletionLocks/' + b).delete();
  await db.doc('users/' + b).update({ deletionStatus: 'deleting' });
  await rejects(send(a, b), 'permission-denied', 'unavailable');
});

test('the per-minute rate limit applies and does not count rejected sends', async () => {
  const [a, b] = await mutualPair();
  const now = Date.now();
  await db.doc('messagingRate/' + a).set({
    minuteWindow: Math.floor(now / 60_000), minuteCount: RATE_PER_MINUTE,
    dayWindow: Math.floor(now / 86_400_000), dayCount: RATE_PER_MINUTE,
  });
  // Skip the test near a minute boundary so the stored window stays current.
  if (now % 60_000 > 55_000) return;
  await rejects(send(a, b), 'resource-exhausted', 'rate-limited');
  assert.equal((await db.doc('messagingRate/' + a).get()).get('minuteCount'), RATE_PER_MINUTE);
});

test('requests are authenticated and strictly validated', async () => {
  const [a, b] = await mutualPair();
  await assert.rejects(messagingV1.run({ data: { action: 'send' } }), { code: 'unauthenticated' });
  await assert.rejects(call(a, 'send', { otherUid: b, clientMessageId: 'msg-00000001', text: 'x' }, 'anonymous'),
    { code: 'unauthenticated' });
  const bad = [
    { action: 'send', otherUid: b, clientMessageId: 'msg-00000001', text: '   ' },
    { action: 'send', otherUid: b, clientMessageId: 'msg-00000001', text: 'x'.repeat(2001) },
    { action: 'send', otherUid: a, clientMessageId: 'msg-00000001', text: 'to myself' },
    { action: 'send', otherUid: b, clientMessageId: 'short', text: 'x' },
    { action: 'send', otherUid: 'a/b', clientMessageId: 'msg-00000001', text: 'x' },
    { action: 'send', otherUid: b, clientMessageId: 'msg-00000001', text: 'x', extra: true },
    { action: 'markRead', conversationId: 'not-an-id' },
    { action: 'hide' },
    { action: 'block', otherUid: a },
    { action: 'delete', conversationId: conversationIdFor(a, b) },
  ];
  for (const data of bad) {
    await assert.rejects(messagingV1.run({
      auth: { uid: a, token: { firebase: { sign_in_provider: 'password' } } }, data,
    }), { code: 'invalid-argument' }, JSON.stringify(data).slice(0, 80));
  }
  assert.equal((await db.collection('conversations').where('participants', 'array-contains', a).get()).size, 0);
});
