"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.RATE_PER_DAY = exports.RATE_PER_MINUTE = exports.PREVIEW_MAX_LENGTH = exports.MESSAGE_MAX_LENGTH = void 0;
exports.validUid = validUid;
exports.conversationIdFor = conversationIdFor;
exports.messageIdFor = messageIdFor;
exports.normalizeMessageText = normalizeMessageText;
exports.previewOf = previewOf;
exports.nextRate = nextRate;
exports.buildMessaging = buildMessaging;
const node_crypto_1 = require("node:crypto");
const firestore_1 = require("firebase-admin/firestore");
const https_1 = require("firebase-functions/v2/https");
/**
 * Direct messaging, Phase 1 (one-to-one, text only, mutual followers).
 *
 * Every write is server-authoritative: Firestore rules let clients read only
 * their own conversations and state, and deny all client writes. This callable
 * enforces account state, mutual follow, blocks, a kill switch, rate limits,
 * text validation and idempotency inside a single transaction per action.
 * Message text is never logged.
 */
exports.MESSAGE_MAX_LENGTH = 2000;
exports.PREVIEW_MAX_LENGTH = 120;
exports.RATE_PER_MINUTE = 20;
exports.RATE_PER_DAY = 300;
const MINUTE = 60_000;
const DAY = 86_400_000;
const UID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const CLIENT_MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const CONVERSATION_ID_PATTERN = /^dm_[a-f0-9]{64}$/;
// C0 controls except tab (\u0009) and newline (\u000A), plus DEL and C1 controls.
const DISALLOWED_CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
const sha256 = (value) => (0, node_crypto_1.createHash)('sha256').update(value).digest('hex');
const safeCount = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
function validUid(value) {
    return typeof value === 'string' && UID_PATTERN.test(value);
}
function conversationIdFor(a, b) {
    const [first, second] = [a, b].sort();
    return 'dm_' + sha256(first + ':' + second);
}
function messageIdFor(senderId, clientMessageId) {
    return sha256(senderId + ':' + clientMessageId);
}
/** Returns the stored form of a message, or null if it is empty or too long. */
function normalizeMessageText(raw) {
    if (typeof raw !== 'string')
        return null;
    const text = raw.replace(/\r\n?/g, '\n').replace(DISALLOWED_CONTROL, '').trim();
    const length = [...text].length;
    return length >= 1 && length <= exports.MESSAGE_MAX_LENGTH ? text : null;
}
/** Single-line preview for the conversation list, counted in code points. */
function previewOf(text) {
    const flat = text.replace(/\s+/g, ' ').trim();
    const chars = [...flat];
    return chars.length <= exports.PREVIEW_MAX_LENGTH ? flat : chars.slice(0, exports.PREVIEW_MAX_LENGTH - 1).join('') + '…';
}
/** Fixed per-minute and per-day windows. Returns the next counters, or null when over a limit. */
function nextRate(current, nowMs) {
    const minuteWindow = Math.floor(nowMs / MINUTE);
    const dayWindow = Math.floor(nowMs / DAY);
    const minuteCount = current?.minuteWindow === minuteWindow ? safeCount(current?.minuteCount) : 0;
    const dayCount = current?.dayWindow === dayWindow ? safeCount(current?.dayCount) : 0;
    if (minuteCount >= exports.RATE_PER_MINUTE || dayCount >= exports.RATE_PER_DAY)
        return null;
    return { minuteWindow, minuteCount: minuteCount + 1, dayWindow, dayCount: dayCount + 1 };
}
function allowedAccount(user, lock) {
    return user.exists && !lock.exists && user.get('deletionStatus') !== 'deleting';
}
function fail(reason) {
    const code = reason === 'rate-limited' ? 'resource-exhausted'
        : reason === 'unavailable' ? 'permission-denied' : 'failed-precondition';
    const message = {
        disabled: 'Messaging is not available right now.',
        unavailable: 'This conversation is unavailable.',
        'not-mutual': 'You can message people who follow you back.',
        blocked: 'You cannot message this person.',
        'rate-limited': 'You are sending messages too quickly. Try again shortly.',
    }[reason];
    throw new https_1.HttpsError(code, message, { reason });
}
const invalid = () => new https_1.HttpsError('invalid-argument', 'Invalid messaging request.');
function hasExactly(data, keys) {
    const actual = Object.keys(data);
    return actual.length === keys.length && keys.every(key => Object.hasOwn(data, key));
}
function buildMessaging(db, region) {
    const user = (uid) => db.collection('users').doc(uid);
    const lock = (uid) => db.collection('accountDeletionLocks').doc(uid);
    const state = (uid, conversationId) => user(uid).collection('conversationState').doc(conversationId);
    const inbox = (uid) => user(uid).collection('messagingState').doc('inbox');
    const block = (owner, target) => user(owner).collection('blocks').doc(target);
    const following = (owner, target) => user(owner).collection('following').doc(target);
    const conversation = (conversationId) => db.collection('conversations').doc(conversationId);
    const control = db.doc('messagingControl/v1');
    const rate = (uid) => db.collection('messagingRate').doc(uid);
    async function send(uid, otherUid, clientMessageId, text) {
        const conversationId = conversationIdFor(uid, otherUid);
        const messageId = messageIdFor(uid, clientMessageId);
        const conversationRef = conversation(conversationId);
        const messageRef = conversationRef.collection('messages').doc(messageId);
        return db.runTransaction(async (tx) => {
            const [settings, me, myLock, other, otherLock, iFollow, theyFollow, iBlocked, theyBlocked, existing, current, rateDoc, myState, theirState, myInbox, theirInbox,] = await tx.getAll(control, user(uid), lock(uid), user(otherUid), lock(otherUid), following(uid, otherUid), following(otherUid, uid), block(uid, otherUid), block(otherUid, uid), messageRef, conversationRef, rate(uid), state(uid, conversationId), state(otherUid, conversationId), inbox(uid), inbox(otherUid));
            if (settings.get('enabled') !== true)
                fail('disabled');
            if (!allowedAccount(me, myLock) || !allowedAccount(other, otherLock))
                fail('unavailable');
            // A retried send with the same client id returns the original message without new writes.
            if (existing.exists) {
                if (existing.get('senderId') !== uid)
                    fail('unavailable');
                return { conversationId, messageId, duplicate: true };
            }
            if (!iFollow.exists || !theyFollow.exists)
                fail('not-mutual');
            if (iBlocked.exists || theyBlocked.exists)
                fail('blocked');
            const now = firestore_1.Timestamp.now();
            const counters = nextRate(rateDoc.data(), now.toMillis());
            if (!counters)
                fail('rate-limited');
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
    async function settle(uid, conversationId, hide) {
        await db.runTransaction(async (tx) => {
            const [me, myLock, myState, myInbox] = await tx.getAll(user(uid), lock(uid), state(uid, conversationId), inbox(uid));
            if (!allowedAccount(me, myLock))
                fail('unavailable');
            if (!myState.exists)
                return;
            const unread = safeCount(myState.get('unread'));
            if (unread === 0 && (!hide || myState.get('hidden') === true))
                return;
            tx.set(myState.ref, {
                unread: 0, lastReadAt: firestore_1.Timestamp.now(), ...(hide ? { hidden: true } : {}),
            }, { merge: true });
            if (unread > 0) {
                tx.set(myInbox.ref, {
                    unreadConversations: Math.max(0, safeCount(myInbox.get('unreadConversations')) - 1),
                    revision: safeCount(myInbox.get('revision')) + 1,
                }, { merge: true });
            }
        });
    }
    async function setBlock(uid, otherUid, blocked) {
        await db.runTransaction(async (tx) => {
            const conversationId = conversationIdFor(uid, otherUid);
            const [me, myLock, existing, myState, myInbox] = await tx.getAll(user(uid), lock(uid), block(uid, otherUid), state(uid, conversationId), inbox(uid));
            if (!allowedAccount(me, myLock))
                fail('unavailable');
            if (!blocked) {
                if (existing.exists)
                    tx.delete(existing.ref);
                return;
            }
            if (!existing.exists)
                tx.create(existing.ref, { createdAt: firestore_1.Timestamp.now() });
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
    const api = (0, https_1.onCall)({ region, maxInstances: 10 }, async (request) => {
        const uid = request.auth?.uid;
        const identity = request.auth?.token.firebase;
        if (!uid || !identity?.sign_in_provider || identity.sign_in_provider === 'anonymous' || identity.tenant) {
            throw new https_1.HttpsError('unauthenticated', 'Sign in to continue.');
        }
        const data = request.data;
        if (!data || typeof data !== 'object' || Array.isArray(data))
            throw invalid();
        const fields = data;
        switch (fields.action) {
            case 'send': {
                if (!hasExactly(fields, ['action', 'otherUid', 'clientMessageId', 'text']))
                    throw invalid();
                const { otherUid, clientMessageId } = fields;
                const text = normalizeMessageText(fields.text);
                if (!validUid(otherUid) || otherUid === uid || typeof clientMessageId !== 'string' ||
                    !CLIENT_MESSAGE_ID_PATTERN.test(clientMessageId) || text === null)
                    throw invalid();
                return send(uid, otherUid, clientMessageId, text);
            }
            case 'markRead':
            case 'hide': {
                if (!hasExactly(fields, ['action', 'conversationId']))
                    throw invalid();
                const { conversationId } = fields;
                if (typeof conversationId !== 'string' || !CONVERSATION_ID_PATTERN.test(conversationId))
                    throw invalid();
                await settle(uid, conversationId, fields.action === 'hide');
                return { ok: true };
            }
            case 'block':
            case 'unblock': {
                if (!hasExactly(fields, ['action', 'otherUid']))
                    throw invalid();
                const { otherUid } = fields;
                if (!validUid(otherUid) || otherUid === uid)
                    throw invalid();
                await setBlock(uid, otherUid, fields.action === 'block');
                return { ok: true };
            }
            default:
                throw invalid();
        }
    });
    return { api };
}
//# sourceMappingURL=messaging.js.map