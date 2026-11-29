const { after, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { FIRESTORE_DATABASE_ID, messagingV1 } = require('../lib/index.js');
const { RATE_PER_MINUTE, REVIEW_CONTEXT_MESSAGES, buildMessaging, conversationIdFor } = require('../lib/messaging.js');

assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/);
assert.equal(process.env.GCLOUD_PROJECT, 'demo-heyroq');
const db = getFirestore(FIRESTORE_DATABASE_ID);
const control = db.doc('messagingControl/v1');

const call = (uid, action, data = {}, provider = 'password', claims = {}) => messagingV1.run({
  auth: { uid, token: { firebase: { sign_in_provider: provider }, ...claims } },
  data: { action, ...data },
});
const moderator = (uid, data) => call(uid, 'reviewReport', data, 'password', { admin: true });
const deletion = buildMessaging(db, 'europe-west2');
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

test('participants can report the other person\'s message once; the report holds no text', async () => {
  const [a, b] = await mutualPair();
  const outsider = await profile();
  const cid = conversationIdFor(a, b);
  const mine = await send(a, b, 'my own words');
  const theirs = await send(b, a, 'something abusive');

  const first = await call(a, 'report', { conversationId: cid, messageId: theirs.messageId, reason: ' harassment ' });
  assert.equal(first.duplicate, false);
  const again = await call(a, 'report', { conversationId: cid, messageId: theirs.messageId, reason: 'harassment' });
  assert.deepEqual(again, { reportId: first.reportId, duplicate: true });

  const report = await db.doc('reports/' + first.reportId).get();
  assert.equal(report.get('reporterId'), a);
  assert.equal(report.get('targetType'), 'message');
  assert.equal(report.get('targetId'), theirs.messageId);
  assert.equal(report.get('targetUserId'), b);
  assert.equal(report.get('conversationId'), cid);
  assert.equal(report.get('reason'), 'harassment');
  assert.equal(report.get('status'), 'pending');
  assert.equal(typeof report.get('createdAt'), 'string');
  assert.ok(!JSON.stringify(report.data()).includes('abusive'));

  await rejects(call(a, 'report', { conversationId: cid, messageId: mine.messageId, reason: 'spam' }),
    'permission-denied', 'unavailable');
  await rejects(call(outsider, 'report', { conversationId: cid, messageId: theirs.messageId, reason: 'spam' }),
    'permission-denied', 'unavailable');
  await rejects(call(a, 'report', { conversationId: cid, messageId: 'f'.repeat(64), reason: 'spam' }),
    'permission-denied', 'unavailable');
  for (const data of [
    { conversationId: cid, messageId: theirs.messageId, reason: '  ' },
    { conversationId: cid, messageId: theirs.messageId, reason: 'x'.repeat(201) },
    { conversationId: cid, messageId: 'short', reason: 'spam' },
    { conversationId: cid, messageId: theirs.messageId },
  ]) await rejects(call(a, 'report', data), 'invalid-argument');
});

test('moderators see the reported message and up to ten earlier ones, and every view is audited', async () => {
  const [a, b] = await mutualPair();
  const cid = conversationIdFor(a, b);
  for (let index = 0; index < 12; index++) await send(index % 2 ? b : a, index % 2 ? a : b, 'context ' + index);
  const reported = await send(b, a, 'the reported one');
  const { reportId } = await call(a, 'report', { conversationId: cid, messageId: reported.messageId, reason: 'abuse' });

  await rejects(call(a, 'reviewReport', { reportId }), 'permission-denied');
  await rejects(moderator('mod-1', { reportId: 'missing-report' }), 'not-found');
  await rejects(moderator('mod-1', { reportId, extra: 1 }), 'invalid-argument');

  const view = await moderator('mod-1', { reportId });
  assert.equal(view.available, true);
  assert.equal(view.messages.length, REVIEW_CONTEXT_MESSAGES + 1);
  assert.deepEqual(view.messages.map(message => message.text),
    [...Array.from({ length: 10 }, (_, index) => 'context ' + (index + 2)), 'the reported one']);
  assert.deepEqual(view.messages.map(message => message.reported), [...Array(10).fill(false), true]);
  assert.equal(view.messages.at(-1).senderId, b);

  const audit = await db.collection('messagingAudit').where('reportId', '==', reportId).get();
  assert.equal(audit.size, 1);
  assert.equal(audit.docs[0].get('adminUid'), 'mod-1');
  assert.equal(audit.docs[0].get('conversationId'), cid);
  assert.equal(audit.docs[0].get('messageCount'), 11);
  assert.ok(!JSON.stringify(audit.docs[0].data()).includes('context'));
});

test('account deletion removes whole conversations for both people and fixes the other badge', async () => {
  const [a, b] = await mutualPair();
  const c = await profile();
  await follow(a, c);
  await follow(c, a);
  const ab = conversationIdFor(a, b);
  const ac = conversationIdFor(a, c);
  await send(b, a, 'read by a later');
  const theirs = await send(b, a, 'reported before deletion');
  // Sent last so b still has it unread (replying counts as reading).
  await send(a, b, 'unread for b');
  await send(a, c, 'also unread for c');
  await call(c, 'hide', { conversationId: ac });
  const { reportId } = await call(a, 'report', { conversationId: ab, messageId: theirs.messageId, reason: 'spam' });
  // Blocking clears the blocker's own unread count, so only c blocks here; b keeps an unread badge.
  await call(c, 'block', { otherUid: a });
  await call(a, 'block', { otherUid: b });
  assert.equal((await inbox(b)).get('unreadConversations'), 1);

  await db.doc('accountDeletionLocks/' + a).create({ status: 'deleting' });
  await rejects(send(b, a), 'permission-denied', 'unavailable');
  let pages = 0;
  while (await deletion.deleteNextConversation(a)) pages++;
  assert.equal(pages, 2);
  assert.equal(await deletion.deleteNextConversation(a), false);
  while (await deletion.deleteNextBlockedByPage(a));

  for (const cid of [ab, ac]) {
    assert.equal((await db.doc('conversations/' + cid).get()).exists, false);
    assert.equal((await db.collection(`conversations/${cid}/messages`).get()).size, 0);
  }
  for (const [uid, cid] of [[a, ab], [a, ac], [b, ab], [c, ac]]) assert.equal((await state(uid, cid)).exists, false);
  assert.equal((await inbox(b)).get('unreadConversations'), 0);
  assert.equal((await inbox(c)).get('unreadConversations'), 0);
  assert.equal((await db.doc(`users/${c}/blocks/${a}`).get()).exists, false);
  // The departing user's own blocks go with the profile's recursive delete.
  assert.equal((await db.doc(`users/${a}/blocks/${b}`).get()).exists, true);
  assert.equal((await db.doc('messagingRate/' + a).get()).exists, false);
  const report = await db.doc('reports/' + reportId).get();
  assert.equal(report.get('status'), 'resolved');
  assert.equal(report.get('resolvedReason'), 'conversation_deleted');
});

test('a conversation deletion retried after a partial failure still completes', async () => {
  const [a, b] = await mutualPair();
  const cid = conversationIdFor(a, b);
  await send(a, b, 'first');
  // Simulate a crash after the other participant was cleaned up but before the conversation was removed.
  await db.doc(`users/${b}/conversationState/${cid}`).delete();
  await db.doc('accountDeletionLocks/' + a).create({ status: 'deleting' });
  assert.equal(await deletion.deleteNextConversation(a), true);
  assert.equal(await deletion.deleteNextConversation(a), false);
  assert.equal((await db.doc('conversations/' + cid).get()).exists, false);
  assert.equal((await state(a, cid)).exists, false);
});

test('the tester list opens sending only between listed accounts while the switch is off', async () => {
  const [a, b] = await mutualPair();
  const c = await profile();
  await follow(a, c);
  await follow(c, a);
  await control.set({ enabled: false, testerUids: [a, b] });
  const result = await send(a, b, 'staged release');
  assert.equal(result.duplicate, false);
  await send(b, a, 'reply');
  await rejects(send(a, c), 'failed-precondition', 'disabled');
  await rejects(send(c, a), 'failed-precondition', 'disabled');
  await control.set({ testerUids: 'not-a-list' });
  await rejects(send(a, b), 'failed-precondition', 'disabled');
});
