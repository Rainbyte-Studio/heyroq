/** Pure helpers for direct messaging. No Firebase imports, so they unit-test cleanly. */

export const MESSAGE_MAX_LENGTH = 2000;
/** The character counter appears from this length. */
export const MESSAGE_COUNTER_FROM = 1800;
export const REPORT_REASON_MAX_LENGTH = 200;

export type MessagingFailure =
  | 'disabled'
  | 'unavailable'
  | 'not-mutual'
  | 'blocked'
  | 'rate-limited'
  | 'offline'
  | 'invalid'
  | 'unknown';

const KNOWN_REASONS = new Set(['disabled', 'unavailable', 'not-mutual', 'blocked', 'rate-limited']);

/** Maps a messagingV1 error (HttpsError details.reason or code) to a UI state. */
export function classifyMessagingError(error: unknown): MessagingFailure {
  const value = error as { code?: unknown; details?: { reason?: unknown } } | null;
  const reason = value?.details?.reason;
  if (typeof reason === 'string' && KNOWN_REASONS.has(reason)) return reason as MessagingFailure;
  const code = typeof value?.code === 'string' ? value.code.replace(/^functions\//, '') : '';
  if (code === 'unavailable' || code === 'deadline-exceeded') return 'offline';
  if (code === 'invalid-argument') return 'invalid';
  if (code === 'resource-exhausted') return 'rate-limited';
  if (code === 'permission-denied' || code === 'unauthenticated') return 'unavailable';
  return 'unknown';
}

export const FAILURE_MESSAGES: Record<MessagingFailure, string> = {
  disabled: 'Messaging is not available right now.',
  unavailable: 'This conversation is unavailable.',
  'not-mutual': 'You can message people who follow you back.',
  blocked: 'You can’t message this person.',
  'rate-limited': 'You’re sending messages too quickly. Try again shortly.',
  offline: 'You’re offline. Your message was not sent.',
  invalid: 'This message can’t be sent.',
  unknown: 'Something went wrong. Please try again.',
};

/** Length in code points, matching the server's limit. */
export function messageLength(text: string): number {
  return [...text.trim()].length;
}

export function canSend(text: string): boolean {
  const length = messageLength(text);
  return length >= 1 && length <= MESSAGE_MAX_LENGTH;
}

/** Remaining characters to show near the limit, or null while far from it. */
export function remainingCharacters(text: string): number | null {
  const length = [...text].length;
  return length >= MESSAGE_COUNTER_FROM ? MESSAGE_MAX_LENGTH - length : null;
}

/** Client message id for idempotent sends: 8-64 chars of [A-Za-z0-9_-]. */
export function newClientMessageId(random: () => string = defaultRandom): string {
  return ('c' + random()).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64).padEnd(8, '0');
}

function defaultRandom() {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2) + Date.now().toString(36);
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Same derivation as the server: dm_ + sha256 of the sorted pair. */
export async function conversationIdFor(a: string, b: string): Promise<string> {
  const [first, second] = [a, b].sort();
  return 'dm_' + await sha256Hex(first + ':' + second);
}

/** Same derivation as the server, so a pending message can be matched to its stored copy. */
export function messageIdFor(senderId: string, clientMessageId: string): Promise<string> {
  return sha256Hex(senderId + ':' + clientMessageId);
}

export { badgeLabel, messagesButtonLabel } from './messagingLabels';

/** Local calendar-day key used for day separators. */
export function dayKey(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

export function dayLabel(ms: number, now: number = Date.now()): string {
  if (dayKey(ms) === dayKey(now)) return 'Today';
  if (dayKey(ms) === dayKey(now - 86_400_000)) return 'Yesterday';
  const date = new Date(ms);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(undefined, sameYear
    ? { weekday: 'short', day: 'numeric', month: 'short' }
    : { day: 'numeric', month: 'short', year: 'numeric' });
}

export function timeLabel(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

export interface ChatMessage {
  id: string;
  senderId: string;
  text: string;
  createdAt: number;
  pending?: boolean;
  failed?: MessagingFailure;
}

/**
 * Merges confirmed messages (oldest first) with local pending ones. A pending
 * message disappears once the server copy with the same id arrives.
 */
export function mergeMessages(confirmed: ChatMessage[], pending: ChatMessage[]): ChatMessage[] {
  const seen = new Set(confirmed.map(message => message.id));
  return [...confirmed, ...pending.filter(message => !seen.has(message.id))];
}

export type TimelineItem =
  | { kind: 'day'; key: string; label: string }
  | { kind: 'message'; key: string; message: ChatMessage };

export function buildTimeline(messages: ChatMessage[], now: number = Date.now()): TimelineItem[] {
  const items: TimelineItem[] = [];
  let lastDay = '';
  for (const message of messages) {
    const key = dayKey(message.createdAt);
    if (key !== lastDay) {
      items.push({ kind: 'day', key: 'day-' + key, label: dayLabel(message.createdAt, now) });
      lastDay = key;
    }
    items.push({ kind: 'message', key: message.id, message });
  }
  return items;
}
