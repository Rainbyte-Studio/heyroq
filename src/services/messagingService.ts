import {
  collection,
  doc,
  limit,
  onSnapshot,
  orderBy,
  query,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { db, functions } from '../lib/firebase';
import type { ChatMessage } from '../utils/messaging';

/**
 * Direct messaging client (Phase 1). Reads use real-time listeners on data the
 * Firestore rules let the caller see (own state, own conversations). Every
 * write goes through the messagingV1 callable.
 */

export interface ConversationSummary {
  id: string;
  otherUid: string;
  lastMessageAt: number;
  lastMessagePreview: string;
  lastSenderId: string;
  unread: number;
}

export interface MessageReviewItem {
  id: string;
  senderId: string;
  text: string;
  createdAt: number;
  reported: boolean;
}

export interface MessageReview {
  reportId: string;
  available: boolean;
  messages: MessageReviewItem[];
}

const millis = (value: unknown): number =>
  value && typeof (value as { toMillis?: unknown }).toMillis === 'function'
    ? (value as { toMillis: () => number }).toMillis()
    : 0;

export const CONVERSATION_LIST_LIMIT = 20;
export const MESSAGE_PAGE_SIZE = 30;

export { subscribeToMessagingInbox } from './messagingInbox';

export function subscribeToConversationList(
  uid: string,
  next: (conversations: ConversationSummary[]) => void,
  onError: (error: unknown) => void,
  max = CONVERSATION_LIST_LIMIT,
): Unsubscribe {
  const list = query(
    collection(db, 'users', uid, 'conversationState'),
    where('hidden', '==', false),
    orderBy('lastMessageAt', 'desc'),
    limit(max),
  );
  return onSnapshot(
    list,
    snap => next(snap.docs.map(entry => ({
      id: entry.id,
      otherUid: String(entry.get('otherUid') ?? ''),
      lastMessageAt: millis(entry.get('lastMessageAt')),
      lastMessagePreview: String(entry.get('lastMessagePreview') ?? ''),
      lastSenderId: String(entry.get('lastSenderId') ?? ''),
      unread: Math.max(0, Number(entry.get('unread')) || 0),
    })).filter(entry => entry.otherUid)),
    onError,
  );
}

/** Newest `max` messages, returned oldest first. Raise `max` to load older ones. */
export function subscribeToMessages(
  conversationId: string,
  max: number,
  next: (messages: ChatMessage[], hasOlder: boolean) => void,
  onError: (error: unknown) => void,
): Unsubscribe {
  const page = query(
    collection(db, 'conversations', conversationId, 'messages'),
    orderBy('createdAt', 'desc'),
    limit(max + 1),
  );
  return onSnapshot(
    page,
    snap => {
      const docs = snap.docs.slice(0, max);
      next(docs.map(entry => ({
        id: entry.id,
        senderId: String(entry.get('senderId') ?? ''),
        text: String(entry.get('text') ?? ''),
        createdAt: millis(entry.get('createdAt')),
      })).reverse(), snap.size > max);
    },
    onError,
  );
}

const messaging = () => httpsCallable(functions, 'messagingV1');

export async function sendDirectMessage(otherUid: string, clientMessageId: string, text: string) {
  const result = await messaging()({ action: 'send', otherUid, clientMessageId, text });
  return result.data as { conversationId: string; messageId: string; duplicate: boolean };
}

export async function markConversationRead(conversationId: string) {
  await messaging()({ action: 'markRead', conversationId });
}

export async function hideConversation(conversationId: string) {
  await messaging()({ action: 'hide', conversationId });
}

export async function setUserBlocked(otherUid: string, blocked: boolean) {
  await messaging()({ action: blocked ? 'block' : 'unblock', otherUid });
}

export async function reportDirectMessage(conversationId: string, messageId: string, reason: string) {
  const result = await messaging()({ action: 'report', conversationId, messageId, reason });
  return result.data as { reportId: string; duplicate: boolean };
}

/** Moderators only; the server checks the admin claim and records the view. */
export async function reviewMessageReport(reportId: string): Promise<MessageReview> {
  const result = await messaging()({ action: 'reviewReport', reportId });
  return result.data as MessageReview;
}

/** Whether the caller has blocked otherUid (own blocks are readable). */
export function subscribeToBlock(
  uid: string,
  otherUid: string,
  next: (blocked: boolean) => void,
): Unsubscribe {
  return onSnapshot(
    doc(db, 'users', uid, 'blocks', otherUid),
    snap => next(snap.exists()),
    () => next(false),
  );
}

/** Live mutual-follow status between the caller and otherUid. */
export function subscribeToMutualFollow(
  uid: string,
  otherUid: string,
  next: (mutual: boolean) => void,
): Unsubscribe {
  let iFollow = false;
  let theyFollow = false;
  const emit = () => next(iFollow && theyFollow);
  const stopMine = onSnapshot(doc(db, 'users', uid, 'following', otherUid),
    snap => { iFollow = snap.exists(); emit(); }, () => { iFollow = false; emit(); });
  const stopTheirs = onSnapshot(doc(db, 'users', uid, 'followers', otherUid),
    snap => { theyFollow = snap.exists(); emit(); }, () => { theyFollow = false; emit(); });
  return () => { stopMine(); stopTheirs(); };
}
