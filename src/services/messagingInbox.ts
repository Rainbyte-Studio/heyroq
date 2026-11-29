import { doc, onSnapshot, type Unsubscribe } from 'firebase/firestore';
import { db } from '../lib/firebase';

/**
 * Unread-conversations badge listener. Kept in its own module so the app shell
 * does not pull the rest of the messaging client into the initial bundle.
 */
export function subscribeToMessagingInbox(
  uid: string,
  next: (unreadConversations: number) => void,
  onError: (error: unknown) => void,
): Unsubscribe {
  return onSnapshot(
    doc(db, 'users', uid, 'messagingState', 'inbox'),
    snap => next(Math.max(0, Number(snap.get('unreadConversations')) || 0)),
    onError,
  );
}
