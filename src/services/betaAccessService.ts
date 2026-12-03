import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { db } from '../lib/firebase';

/**
 * Private beta access.
 * - 'waitlist' (default when unset): new accounts request access; an administrator
 *   approves the request before the profile (and username) can be created.
 * - 'open': anyone can create a profile right away.
 * - 'closed': no new requests; already approved requests can still finish.
 * Firestore rules enforce all of this; the UI only reflects it. Existing profiles
 * are never affected.
 */
import type { BetaAccessStatus, SignupMode, WaitlistEntry } from './betaAccessPolicy';
import { resolveBetaAccess } from './betaAccessPolicy';

export type { BetaAccessStatus, SignupMode, WaitlistEntry, WaitlistStatus } from './betaAccessPolicy';
export { resolveBetaAccess };

export const SIGNUP_MODES: SignupMode[] = ['waitlist', 'open', 'closed'];
const settingsRef = () => doc(db, 'platformSettings', 'signup');
const entryRef = (uid: string) => doc(db, 'waitlist', uid);

export const normalizeSignupMode = (raw: unknown): SignupMode =>
  (SIGNUP_MODES as string[]).includes(String(raw)) ? (raw as SignupMode) : 'waitlist';

export async function getSignupMode(): Promise<SignupMode> {
  try {
    const snap = await getDoc(settingsRef());
    return snap.exists() ? normalizeSignupMode(snap.get('mode')) : 'waitlist';
  } catch {
    return 'waitlist';
  }
}

export async function getWaitlistEntry(uid: string): Promise<WaitlistEntry | null> {
  const snap = await getDoc(entryRef(uid));
  return snap.exists() ? (snap.data() as WaitlistEntry) : null;
}

export async function checkBetaAccess(uid: string): Promise<BetaAccessStatus> {
  const [mode, entry] = await Promise.all([getSignupMode(), getWaitlistEntry(uid).catch(() => null)]);
  return resolveBetaAccess(mode, entry);
}

export async function joinWaitlist(params: {
  uid: string;
  email?: string | null;
  displayName: string;
  requestedUsername?: string;
}): Promise<void> {
  const now = new Date().toISOString();
  await setDoc(entryRef(params.uid), {
    uid: params.uid,
    ...(params.email ? { email: params.email } : {}),
    displayName: params.displayName.slice(0, 100),
    ...(params.requestedUsername ? { requestedUsername: params.requestedUsername.slice(0, 24) } : {}),
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  });
}

export async function leaveWaitlist(uid: string): Promise<void> {
  await deleteDoc(entryRef(uid));
}

// --- Administrators ---------------------------------------------------------

export async function setSignupMode(mode: SignupMode, adminUid: string): Promise<void> {
  await setDoc(settingsRef(), { mode, updatedAt: new Date().toISOString(), updatedBy: adminUid });
}

export async function listPendingWaitlist(): Promise<WaitlistEntry[]> {
  const snap = await getDocs(query(collection(db, 'waitlist'), where('status', '==', 'pending')));
  return snap.docs
    .map((d) => d.data() as WaitlistEntry)
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
}

export async function decideWaitlistEntry(
  uid: string,
  decision: 'approved' | 'declined',
  adminUid: string
): Promise<void> {
  const now = new Date().toISOString();
  await updateDoc(entryRef(uid), { status: decision, decidedAt: now, decidedBy: adminUid, updatedAt: now });
}
