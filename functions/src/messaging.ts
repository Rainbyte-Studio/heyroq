import { createHash } from 'node:crypto';
import { Timestamp, type DocumentSnapshot, type Firestore } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';

/**
 * Direct messaging, Phase 1 (one-to-one, text only, mutual followers).
 *
 * Every write is server-authoritative: Firestore rules let clients read only
 * their own conversations and state, and deny all client writes. This callable
 * enforces account state, mutual follow, blocks, a kill switch, rate limits,
 * text validation and idempotency inside a single transaction per action.
 * Message text is never logged.
 */

export const MESSAGE_MAX_LENGTH = 2000;
export const PREVIEW_MAX_LENGTH = 120;
export const RATE_PER_MINUTE = 20;
export const RATE_PER_DAY = 300;

const MINUTE = 60_000;
const DAY = 86_400_000;

const UID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const CLIENT_MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const CONVERSATION_ID_PATTERN = /^dm_[a-f0-9]{64}$/;
// C0 controls except tab (\u0009) and newline (\u000A), plus DEL and C1 controls.
const DISALLOWED_CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

export type MessagingFailure = 'disabled' | 'unavailable' | 'not-mutual' | 'blocked' | 'rate-limited';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const safeCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;

export function validUid(value: unknown): value is string {
  return typeof value === 'string' && UID_PATTERN.test(value);
}

export function conversationIdFor(a: string, b: string): string {
  const [first, second] = [a, b].sort();
  return 'dm_' + sha256(first + ':' + second);
}

export function messageIdFor(senderId: string, clientMessageId: string): string {
  return sha256(senderId + ':' + clientMessageId);
}

/** Returns the stored form of a message, or null if it is empty or too long. */
export function normalizeMessageText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/\r\n?/g, '\n').replace(DISALLOWED_CONTROL, '').trim();
  const length = [...text].length;
  return length >= 1 && length <= MESSAGE_MAX_LENGTH ? text : null;
}

/** Single-line preview for the conversation list, counted in code points. */
export function previewOf(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const chars = [...flat];
  return chars.length <= PREVIEW_MAX_LENGTH ? flat : chars.slice(0, PREVIEW_MAX_LENGTH - 1).join('') + '…';
}

/** Fixed per-minute and per-day windows. Returns the next counters, or null when over a limit. */
export function nextRate(current: Record<string, unknown> | undefined, nowMs: number) {
  const minuteWindow = Math.floor(nowMs / MINUTE);
  const dayWindow = Math.floor(nowMs / DAY);
  const minuteCount = current?.minuteWindow === minuteWindow ? safeCount(current?.minuteCount) : 0;
  const dayCount = current?.dayWindow === dayWindow ? safeCount(current?.dayCount) : 0;
  if (minuteCount >= RATE_PER_MINUTE || dayCount >= RATE_PER_DAY) return null;
  return { minuteWindow, minuteCount: minuteCount + 1, dayWindow, dayCount: dayCount + 1 };
}

function allowedAccount(user: DocumentSnapshot, lock: DocumentSnapshot) {
  return user.exists && !lock.exists && user.get('deletionStatus') !== 'deleting';
}

function fail(reason: MessagingFailure): never {
  const code = reason === 'rate-limited' ? 'resource-exhausted'
    : reason === 'unavailable' ? 'permission-denied' : 'failed-precondition';
  const message = {
    disabled: 'Messaging is not available right now.',
    unavailable: 'This conversation is unavailable.',
    'not-mutual': 'You can message people who follow you back.',
    blocked: 'You cannot message this person.',
    'rate-limited': 'You are sending messages too quickly. Try again shortly.',
  }[reason];
  throw new HttpsError(code, message, { reason });
}

const invalid = () => new HttpsError('invalid-argument', 'Invalid messaging request.');

function hasExactly(data: Record<string, unknown>, keys: string[]) {
  const actual = Object.keys(data);
  return actual.length === keys.length && keys.every(key => Object.hasOwn(data, key));
}

export function buildMessaging(db: Firestore, region: string) {
  const user = (uid: string) => db.collection('users').doc(uid);
  const lock = (uid: string) => db.collection('accountDeletionLocks').doc(uid);
  const state = (uid: string, conversationId: string) => user(uid).collection('conversationState').doc(conversationId);
  const inbox = (uid: string) => user(uid).collection('messagingState').doc('inbox');
  const block = (owner: string, target: string) => user(owner).collection('blocks').doc(target);
  const following = (owner: string, target: string) => user(owner).collection('following').doc(target);
  const conversation = (conversationId: string) => db.collection('conversations').doc(conversationId);
  const control = db.doc('messagingControl/v1');
  const rate = (uid: string) => db.collection('messagingRate').doc(uid);

  async function send(uid: string, otherUid: string, clientMessageId: string, text: string) {
    const conversationId = conversationIdFor(uid, otherUid);
    const messageId = messageIdFor(uid, clientMessageId);
    const conversationRef = conversation(conversationId);
    const messageRef = conversationRef.collection('messages').doc(messageId);

    return db.runTransaction(async tx => {
      const [
        settings, me, myLock, other, otherLock, iFollow, theyFollow, iBlocked, theyBlocked,
        existing, current, rateDoc, myState, theirState, myInbox, theirInbox,
      ] = await tx.getAll(
        control, user(uid), lock(uid), user(otherUid), lock(otherUid),
        following(uid, otherUid), following(otherUid, uid), block(uid, otherUid), block(otherUid, uid),
        messageRef, conversationRef, rate(uid), state(uid, conversationId), state(otherUid, conversationId),
        inbox(uid), inbox(otherUid),
      );

      if (settings.get('enabled') !== true) fail('disabled');
      if (!allowedAccount(me, myLock) || !allowedAccount(other, otherLock)) fail('unavailable');
      // A retried send with the same client id returns the original message without new writes.
      if (existing.exists) {
        if (existing.get('senderId') !== uid) fail('unavailable');
        return { conversationId, messageId, duplicate: true };
      }
      if (!iFollow.exists || !theyFollow.exists) fail('not-mutual');
      if (iBlocked.exists || theyBlocked.exists) fail('blocked');

      const now = Timestamp.now();
      const counters = nextRate(rateDoc.data(), now.toMillis());
      if (!counters) fail('rate-limited');

      const preview = previewOf(text);
      const participants = [uid, otherUid].sort();
      const summary = { lastMessageAt: now, lastMessagePreview: preview, lastSenderId: uid, schemaVersion: 1 };

      tx.create(messageRef, { senderId: uid, text, createdAt: now, schemaVersion: 1 });
      tx.set(conversationRef, {
        participants, schemaVersion: 1, lastMessageAt: now, lastMessageId: messageId, lastSenderId: uid,
        ...(current.exists ? {} : { createdAt: now }),
      }, { merge: true });

      // Sending counts as reading the conversation for the sender.
      const myUnread = safeCount(myState.get('unread'));
      tx.set(myState.ref, {
        ...summary, otherUid, unread: 0, hidden: false, lastReadAt: now, lastReadMessageId: messageId,
      }, { merge: true });
      if (myUnread > 0) {
        tx.set(myInbox.ref, {
          unreadConversations: Math.max(0, safeCount(myInbox.get('unreadConversations')) - 1),
          revision: safeCount(myInbox.get('revision')) + 1,
        }, { merge: true });
      }

      const theirUnread = safeCount(theirState.get('unread'));
      tx.set(theirState.ref, { ...summary, otherUid: uid, unread: theirUnread + 1, hidden: false }, { merge: true });
      tx.set(theirInbox.ref, {
        unreadConversations: safeCount(theirInbox.get('unreadConversations')) + (theirUnread === 0 ? 1 : 0),
        revision: safeCount(theirInbox.get('revision')) + 1,
      }, { merge: true });

      tx.set(rateDoc.ref, counters);
      return { conversationId, messageId, duplicate: false };
    });
  }

  /** Marks a conversation read, optionally hiding it for the caller only. */
  async function settle(uid: string, conversationId: string, hide: boolean) {
    await db.runTransaction(async tx => {
      const [me, myLock, myState, myInbox] = await tx.getAll(user(uid), lock(uid), state(uid, conversationId), inbox(uid));
      if (!allowedAccount(me, myLock)) fail('unavailable');
      if (!myState.exists) return;
      const unread = safeCount(myState.get('unread'));
      if (unread === 0 && (!hide || myState.get('hidden') === true)) return;
      tx.set(myState.ref, {
        unread: 0, lastReadAt: Timestamp.now(), ...(hide ? { hidden: true } : {}),
      }, { merge: true });
      if (unread > 0) {
        tx.set(myInbox.ref, {
          unreadConversations: Math.max(0, safeCount(myInbox.get('unreadConversations')) - 1),
          revision: safeCount(myInbox.get('revision')) + 1,
        }, { merge: true });
      }
    });
  }

  async function setBlock(uid: string, otherUid: string, blocked: boolean) {
    await db.runTransaction(async tx => {
      const conversationId = conversationIdFor(uid, otherUid);
      const [me, myLock, existing, myState, myInbox] = await tx.getAll(
        user(uid), lock(uid), block(uid, otherUid), state(uid, conversationId), inbox(uid),
      );
      if (!allowedAccount(me, myLock)) fail('unavailable');
      if (!blocked) {
        if (existing.exists) tx.delete(existing.ref);
        return;
      }
      if (!existing.exists) tx.create(existing.ref, { createdAt: Timestamp.now() });
      // Blocking also hides the conversation for the blocker.
      if (myState.exists) {
        const unread = safeCount(myState.get('unread'));
        tx.set(myState.ref, { hidden: true, unread: 0 }, { merge: true });
        if (unread > 0) {
          tx.set(myInbox.ref, {
            unreadConversations: Math.max(0, safeCount(myInbox.get('unreadConversations')) - 1),
            revision: safeCount(myInbox.get('revision')) + 1,
          }, { merge: true });
        }
      }
    });
  }

  const api = onCall({ region, maxInstances: 10 }, async request => {
    const uid = request.auth?.uid;
    const identity = request.auth?.token.firebase;
    if (!uid || !identity?.sign_in_provider || identity.sign_in_provider === 'anonymous' || identity.tenant) {
      throw new HttpsError('unauthenticated', 'Sign in to continue.');
    }
    const data = request.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw invalid();
    const fields = data as Record<string, unknown>;

    switch (fields.action) {
      case 'send': {
        if (!hasExactly(fields, ['action', 'otherUid', 'clientMessageId', 'text'])) throw invalid();
        const { otherUid, clientMessageId } = fields;
        const text = normalizeMessageText(fields.text);
        if (!validUid(otherUid) || otherUid === uid || typeof clientMessageId !== 'string' ||
            !CLIENT_MESSAGE_ID_PATTERN.test(clientMessageId) || text === null) throw invalid();
        return send(uid, otherUid, clientMessageId, text);
      }
      case 'markRead':
      case 'hide': {
        if (!hasExactly(fields, ['action', 'conversationId'])) throw invalid();
        const { conversationId } = fields;
        if (typeof conversationId !== 'string' || !CONVERSATION_ID_PATTERN.test(conversationId)) throw invalid();
        await settle(uid, conversationId, fields.action === 'hide');
        return { ok: true };
      }
      case 'block':
      case 'unblock': {
        if (!hasExactly(fields, ['action', 'otherUid'])) throw invalid();
        const { otherUid } = fields;
        if (!validUid(otherUid) || otherUid === uid) throw invalid();
        await setBlock(uid, otherUid, fields.action === 'block');
        return { ok: true };
      }
      default:
        throw invalid();
    }
  });

  return { api };
}
