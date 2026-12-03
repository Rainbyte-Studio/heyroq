/** Private beta access policy: pure types and decisions, no Firebase imports. */
export type SignupMode = 'waitlist' | 'open' | 'closed';
export type WaitlistStatus = 'pending' | 'approved' | 'declined';

export interface WaitlistEntry {
  uid: string;
  email?: string;
  displayName?: string;
  requestedUsername?: string;
  status: WaitlistStatus;
  createdAt?: string;
  updatedAt?: string;
  decidedAt?: string;
  decidedBy?: string;
}

/** What a signed-in account without a profile may do next. */
export type BetaAccessStatus = 'allowed' | 'request' | 'pending' | 'declined' | 'closed';


/** What a signed-in account without a profile may do next. */
export function resolveBetaAccess(mode: SignupMode, entry: Pick<WaitlistEntry, 'status'> | null): BetaAccessStatus {
  if (mode === 'open' || entry?.status === 'approved') return 'allowed';
  if (entry?.status === 'declined') return 'declined';
  if (entry?.status === 'pending') return 'pending';
  return mode === 'closed' ? 'closed' : 'request';
}
