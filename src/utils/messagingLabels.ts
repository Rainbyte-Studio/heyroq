/** Tiny label helpers used by the always-loaded navbar; kept apart from the rest of messaging. */
export function badgeLabel(count: number): string {
  return count > 99 ? '99+' : String(count);
}

export function messagesButtonLabel(count: number): string {
  return count > 0 ? `Messages, ${count} unread` : 'Messages';
}
