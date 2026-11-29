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
const MESSAGE_ID_PATTERN = /^[a-f0-9]{64}$/;
const REPORT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export const REPORT_REASON_MAX_LENGTH = 200;
/** Messages shown to a moderator before the reported one (decision D4). */
export const REVIEW_CONTEXT_MESSAGES = 10;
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
export function reportIdFor(reporterId: string, conversationId: string, messageId: string): string {
  return 'msg_' + sha256(reporterId + ':' + conversationId + ':' + messageId);
}

/** Single-line report reason, 1-200 code points, or null. */
export function normalizeReportReason(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const reason = raw.replace(DISALLOWED_CONTROL, ' ').replace(/\s+/g, ' ').trim();
  const length = [...reason].length;
  return length >= 1 && length <= REPORT_REASON_MAX_LENGTH ? reason : null;
}

/** Mirrors the custom-claim part of the Firestore rules' isAdmin(). */
export function isAdminToken(token: Record<string, unknown> | undefined): boolean {
  return token?.admin === true || token?.role === 'admin';
}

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

/**
 * The kill switch: open for everyone when enabled is true. For a staged
 * release, testerUids opens sending only when both people are listed.
 */
export function sendingOpen(settings: DocumentSnapshot, uid: string, otherUid: string) {
  if (settings.get('enabled') === true) return true;
  const testers = settings.get('testerUids');
  return Array.isArray(testers) && testers.includes(uid) && testers.includes(otherUid);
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

      if (!sendingOpen(settings, uid, otherUid)) fail('disabled');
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
      // blockedUid lets account deletion find blocks that point at a deleted user.
      if (!existing.exists) tx.create(existing.ref, { blockedUid: otherUid, createdAt: Timestamp.now() });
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

  /**
   * Reports another participant's message. The report holds ids only, never the
   * text; a moderator reads the message through reviewReport. Idempotent per
   * reporter and message.
   */
  async function report(uid: string, conversationId: string, messageId: string, reason: string) {
    const conversationRef = conversation(conversationId);
    const messageRef = conversationRef.collection('messages').doc(messageId);
    const reportRef = db.collection('reports').doc(reportIdFor(uid, conversationId, messageId));
    return db.runTransaction(async tx => {
      const [me, myLock, current, message, existing] = await tx.getAll(
        user(uid), lock(uid), conversationRef, messageRef, reportRef,
      );
      if (!allowedAccount(me, myLock)) fail('unavailable');
      const participants = current.get('participants');
      if (!current.exists || !Array.isArray(participants) || !participants.includes(uid) ||
          !message.exists || message.get('senderId') === uid) fail('unavailable');
      if (existing.exists) return { reportId: reportRef.id, duplicate: true };
      tx.create(reportRef, {
        reporterId: uid,
        targetType: 'message',
        targetId: messageId,
        targetUserId: message.get('senderId'),
        conversationId,
        reason,
        details: '',
        pinId: '',
        status: 'pending',
        // ISO string, matching client-created reports so the admin list orders them together.
        createdAt: new Date().toISOString(),
        schemaVersion: 1,
      });
      return { reportId: reportRef.id, duplicate: false };
    });
  }

  /**
   * Moderator view of a reported message (decision D4): the message plus up to
   * REVIEW_CONTEXT_MESSAGES earlier messages from the same conversation, nothing
   * else. Every call is recorded in messagingAudit without message text.
   */
  async function reviewReport(adminUid: string, reportId: string) {
    const reportDoc = await db.collection('reports').doc(reportId).get();
    if (!reportDoc.exists || reportDoc.get('targetType') !== 'message') {
      throw new HttpsError('not-found', 'Message report not found.');
    }
    const conversationId = reportDoc.get('conversationId');
    const messageId = reportDoc.get('targetId');
    if (typeof conversationId !== 'string' || !CONVERSATION_ID_PATTERN.test(conversationId) ||
        typeof messageId !== 'string' || !MESSAGE_ID_PATTERN.test(messageId)) {
      throw new HttpsError('not-found', 'Message report not found.');
    }
    const messages = conversation(conversationId).collection('messages');
    const reported = await messages.doc(messageId).get();
    let context: DocumentSnapshot[] = [];
    if (reported.exists) {
      const before = await messages.where('createdAt', '<', reported.get('createdAt'))
        .orderBy('createdAt', 'desc').limit(REVIEW_CONTEXT_MESSAGES).get();
      context = before.docs.reverse();
    }
    const view = (doc: DocumentSnapshot) => ({
      id: doc.id,
      senderId: doc.get('senderId'),
      text: doc.get('text'),
      createdAt: (doc.get('createdAt') as Timestamp).toMillis(),
      reported: doc.id === messageId,
    });
    await db.collection('messagingAudit').add({
      action: 'reviewReport',
      adminUid,
      reportId,
      conversationId,
      messageCount: context.length + (reported.exists ? 1 : 0),
      at: Timestamp.now(),
    });
    return {
      reportId,
      available: reported.exists,
      messages: reported.exists ? [...context, reported].map(view) : [],
    };
  }

  /**
   * Account deletion: removes one conversation of the departing user for both
   * participants (decision D2). Returns false when none are left. Safe to
   * retry: the departing user's own state document is deleted last, so a failed
   * page is found again on the next attempt. Sends are refused meanwhile because
   * the deletion lock makes the account unavailable.
   */
  async function deleteNextConversation(userId: string): Promise<boolean> {
    const page = await user(userId).collection('conversationState').limit(1).get();
    if (page.empty) return false;
    const mine = page.docs[0];
    const conversationRef = conversation(mine.id);
    const current = await conversationRef.get();
    const participants: unknown[] = Array.isArray(current.get('participants')) ? current.get('participants') : [];
    const others = new Set<string>();
    for (const candidate of [mine.get('otherUid'), ...participants]) {
      if (validUid(candidate) && candidate !== userId) others.add(candidate);
    }
    for (const otherUid of others) {
      await db.runTransaction(async tx => {
        const [theirState, theirInbox] = await tx.getAll(state(otherUid, mine.id), inbox(otherUid));
        if (!theirState.exists) return;
        tx.delete(theirState.ref);
        if (safeCount(theirState.get('unread')) > 0 && theirInbox.exists) {
          tx.set(theirInbox.ref, {
            unreadConversations: Math.max(0, safeCount(theirInbox.get('unreadConversations')) - 1),
            revision: safeCount(theirInbox.get('revision')) + 1,
          }, { merge: true });
        }
      });
    }
    // Reports about this conversation can no longer be reviewed once it is gone.
    const reports = await db.collection('reports').where('conversationId', '==', mine.id).get();
    const pending = reports.docs.filter(doc => doc.get('targetType') === 'message' && doc.get('status') === 'pending');
    for (let index = 0; index < pending.length; index += 400) {
      const batch = db.batch();
      for (const doc of pending.slice(index, index + 400)) {
        batch.update(doc.ref, {
          status: 'resolved',
          resolvedReason: 'conversation_deleted',
          resolvedAt: Timestamp.now(),
        });
      }
      await batch.commit();
    }
    await db.recursiveDelete(conversationRef);
    await mine.ref.delete();
    return true;
  }

  /**
   * Account deletion: removes other users' blocks that point at the departing
   * user, then the user's rate counters. Returns false when nothing is left.
   * The user's own blocks go with the profile's recursive delete.
   */
  async function deleteNextBlockedByPage(userId: string): Promise<boolean> {
    const page = await db.collectionGroup('blocks').where('blockedUid', '==', userId).limit(100).get();
    if (page.empty) {
      await rate(userId).delete();
      return false;
    }
    const batch = db.batch();
    for (const doc of page.docs) batch.delete(doc.ref);
    await batch.commit();
    return true;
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
      case 'report': {
        if (!hasExactly(fields, ['action', 'conversationId', 'messageId', 'reason'])) throw invalid();
        const { conversationId, messageId } = fields;
        const reason = normalizeReportReason(fields.reason);
        if (typeof conversationId !== 'string' || !CONVERSATION_ID_PATTERN.test(conversationId) ||
            typeof messageId !== 'string' || !MESSAGE_ID_PATTERN.test(messageId) || reason === null) throw invalid();
        return report(uid, conversationId, messageId, reason);
      }
      case 'reviewReport': {
        if (!isAdminToken(request.auth?.token as Record<string, unknown> | undefined)) {
          throw new HttpsError('permission-denied', 'Moderator access is required.');
        }
        if (!hasExactly(fields, ['action', 'reportId'])) throw invalid();
        const { reportId } = fields;
        if (typeof reportId !== 'string' || !REPORT_ID_PATTERN.test(reportId)) throw invalid();
        return reviewReport(uid, reportId);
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

  return { api, deleteNextConversation, deleteNextBlockedByPage };
}
