import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle, Loader2, RefreshCw, UserX, Users } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import {
  SignupMode,
  WaitlistEntry,
  decideWaitlistEntry,
  getSignupMode,
  listPendingWaitlist,
  setSignupMode,
} from '../../services/betaAccessService';

const MODES: { value: SignupMode; label: string }[] = [
  { value: 'waitlist', label: 'Waitlist (approval needed)' },
  { value: 'open', label: 'Open (anyone can join)' },
  { value: 'closed', label: 'Closed (no new requests)' },
];

/** Admin: private beta sign-up mode and waitlist approvals. */
export const BetaAccessSection: React.FC = () => {
  const { user } = useAuth();
  const [mode, setMode] = useState<SignupMode | null>(null);
  const [entries, setEntries] = useState<WaitlistEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [currentMode, pending] = await Promise.all([getSignupMode(), listPendingWaitlist()]);
      setMode(currentMode);
      setEntries(pending);
    } catch (err) {
      console.error('Error loading waitlist:', (err as { code?: string })?.code);
      setNotice('Unable to load the waitlist.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const changeMode = async (next: SignupMode) => {
    if (!user || next === mode) return;
    setBusy('mode');
    try {
      await setSignupMode(next, user.uid);
      setMode(next);
      setNotice(`Sign-up mode set to ${next}.`);
    } catch {
      setNotice('Could not change the sign-up mode.');
    } finally {
      setBusy(null);
    }
  };

  const decide = async (entry: WaitlistEntry, decision: 'approved' | 'declined') => {
    if (!user) return;
    setBusy(entry.uid);
    try {
      await decideWaitlistEntry(entry.uid, decision, user.uid);
      setEntries((list) => list.filter((e) => e.uid !== entry.uid));
      setNotice(`${entry.displayName || entry.email || entry.uid} ${decision}.`);
    } catch {
      setNotice('Could not update the request.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-labelledby="beta-access-heading" className="mb-6 rounded-3xl liquid-glass-pill p-4 sm:p-5 space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <Users className="w-5 h-5 text-[var(--brand-primary)] shrink-0" />
          <div className="min-w-0">
            <h3 id="beta-access-heading" className="font-heading font-bold text-base tracking-tight">
              Private beta access
            </h3>
            <p className="text-[11px] text-slate-500 dark:text-white/50">
              Existing profiles are not affected. Enforced by Firestore rules.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={load}
          disabled={loading}
          aria-label="Refresh waitlist"
          className="liquid-glass-pill p-2 min-w-[40px] min-h-[40px] flex items-center justify-center rounded-full cursor-pointer heyroq-focus-ring"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {notice && <p className="text-xs text-slate-700 dark:text-white/80" role="status">{notice}</p>}

      <label className="block text-xs font-semibold">
        Sign-up mode
        <select
          value={mode ?? 'waitlist'}
          disabled={busy === 'mode' || mode === null}
          onChange={(e) => changeMode(e.target.value as SignupMode)}
          className="mt-1.5 w-full h-10 px-3 rounded-2xl liquid-glass-input text-sm bg-transparent cursor-pointer heyroq-focus-ring"
        >
          {MODES.map((m) => (
            <option key={m.value} value={m.value}>{m.label}</option>
          ))}
        </select>
      </label>

      <div>
        <h4 className="text-xs font-semibold mb-2">Waiting for approval ({entries.length})</h4>
        {loading ? (
          <div className="py-4 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-[var(--brand-primary)]" /></div>
        ) : entries.length === 0 ? (
          <p className="text-xs text-slate-500 dark:text-white/50">No pending requests.</p>
        ) : (
          <ul className="divide-y divide-slate-900/8 dark:divide-white/10">
            {entries.map((entry) => (
              <li key={entry.uid} className="py-2.5 flex flex-col sm:flex-row sm:items-center gap-2 justify-between">
                <div className="min-w-0 text-xs">
                  <div className="font-semibold truncate">
                    {entry.displayName || '—'}
                    {entry.requestedUsername && <span className="font-normal text-slate-500 dark:text-white/50"> @{entry.requestedUsername}</span>}
                  </div>
                  <div className="text-slate-500 dark:text-white/50 truncate">
                    {entry.email || 'No email'} · {entry.createdAt ? new Date(entry.createdAt).toLocaleDateString() : '—'}
                  </div>
                </div>
                <div className="flex gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => decide(entry, 'approved')}
                    className="heyroq-btn-primary px-3.5 min-h-[36px] rounded-full text-xs font-semibold flex items-center gap-1.5 cursor-pointer heyroq-focus-ring"
                  >
                    {busy === entry.uid ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle className="w-3.5 h-3.5" />}
                    Approve
                  </button>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => decide(entry, 'declined')}
                    className="liquid-glass-pill px-3.5 min-h-[36px] rounded-full text-xs font-semibold flex items-center gap-1.5 cursor-pointer heyroq-focus-ring"
                  >
                    <UserX className="w-3.5 h-3.5" /> Decline
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
};
