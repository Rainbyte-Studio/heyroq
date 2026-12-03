import React, { useState } from 'react';
import { AlertCircle, CheckCircle2, Clock, Loader2, LogOut, User, AtSign } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { USERNAME_HINT } from '../../services/usernameService';

/**
 * Private beta: shown in the auth dialog to a signed-in account that has no
 * profile and no access yet. Lets the person request access, see that the
 * request is pending, or learn that sign-ups are closed.
 */
export const BetaWaitlistPanel: React.FC<{ onDone: () => void }> = ({ onDone }) => {
  const { betaAccess, joinWaitlist, leaveWaitlist, signOut, firebaseUser, refreshBetaAccess } = useAuth();
  const [displayName, setDisplayName] = useState(firebaseUser?.displayName || '');
  const [username, setUsername] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err: any) {
      setError(err?.message || 'Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = () => run(async () => {
    await signOut();
    onDone();
  });

  if (betaAccess === null) {
    return (
      <div className="py-10 flex flex-col items-center gap-2 text-xs text-slate-500 dark:text-white/55" role="status">
        <Loader2 className="w-5 h-5 animate-spin text-[var(--brand-primary)]" />
        Checking access…
      </div>
    );
  }

  const intro = (
    <p className="text-xs text-slate-600 dark:text-white/65 leading-relaxed">
      Heyroq is in private beta. We open access in small groups so the map grows with care.
    </p>
  );

  return (
    <div className="space-y-4">
      {error && (
        <div className="p-3.5 bg-red-500/10 dark:bg-red-950/75 border border-red-500/30 text-red-800 dark:text-red-200 rounded-2xl text-xs flex items-start gap-2.5">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {betaAccess === 'request' && (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            run(() => joinWaitlist(displayName, username));
          }}
        >
          {intro}
          <label className="block text-xs font-semibold text-slate-700 dark:text-white/75">
            Display name
            <span className="mt-1.5 flex items-center gap-2 px-3.5 h-11 rounded-2xl liquid-glass-input">
              <User className="w-4 h-4 text-slate-400" aria-hidden="true" />
              <input
                className="flex-1 bg-transparent outline-none text-sm"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                maxLength={100}
                required
                autoComplete="name"
              />
            </span>
          </label>
          <label className="block text-xs font-semibold text-slate-700 dark:text-white/75">
            Username you would like <span className="font-normal text-slate-400">(optional)</span>
            <span className="mt-1.5 flex items-center gap-2 px-3.5 h-11 rounded-2xl liquid-glass-input">
              <AtSign className="w-4 h-4 text-slate-400" aria-hidden="true" />
              <input
                className="flex-1 bg-transparent outline-none text-sm"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                maxLength={24}
                autoComplete="username"
              />
            </span>
            <span className="block mt-1 font-normal text-[11px] text-slate-400">{USERNAME_HINT} You choose it for good once you are approved.</span>
          </label>
          <button
            type="submit"
            disabled={busy}
            className="heyroq-btn-primary w-full min-h-[44px] rounded-full text-sm font-semibold flex items-center justify-center gap-2 cursor-pointer heyroq-focus-ring disabled:opacity-60"
          >
            {busy && <Loader2 className="w-4 h-4 animate-spin" />}
            Join the waitlist
          </button>
        </form>
      )}

      {betaAccess === 'pending' && (
        <div className="space-y-3 text-center">
          <CheckCircle2 className="w-9 h-9 mx-auto text-[var(--brand-primary)]" aria-hidden="true" />
          <p className="text-sm font-semibold">You’re on the waitlist</p>
          {intro}
          <p className="text-xs text-slate-600 dark:text-white/65 leading-relaxed">
            Sign in again after you are approved to choose your username and start pinning places.
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() => run(async () => {
              const status = await refreshBetaAccess();
              if (status === 'allowed') setError(null);
            })}
            className="text-xs font-semibold underline underline-offset-2 cursor-pointer heyroq-focus-ring rounded p-1"
          >
            Check again
          </button>
        </div>
      )}

      {betaAccess === 'declined' && (
        <div className="space-y-2 text-center">
          <Clock className="w-9 h-9 mx-auto text-slate-400" aria-hidden="true" />
          <p className="text-sm font-semibold">We can’t open access for this account yet</p>
          <p className="text-xs text-slate-600 dark:text-white/65 leading-relaxed">
            If you think this is a mistake, write to help@rainbyte.studio.
          </p>
        </div>
      )}

      {betaAccess === 'closed' && (
        <div className="space-y-2 text-center">
          <Clock className="w-9 h-9 mx-auto text-slate-400" aria-hidden="true" />
          <p className="text-sm font-semibold">Registrations are closed for now</p>
          {intro}
        </div>
      )}

      <div className="flex flex-col gap-2 pt-1">
        <button
          type="button"
          onClick={handleSignOut}
          disabled={busy}
          className="liquid-glass-pill min-h-[42px] rounded-full text-xs font-semibold flex items-center justify-center gap-2 cursor-pointer heyroq-focus-ring"
        >
          <LogOut className="w-3.5 h-3.5" /> Sign out
        </button>
        {betaAccess === 'pending' && (
          <button
            type="button"
            onClick={() => run(async () => {
              await leaveWaitlist();
              onDone();
            })}
            disabled={busy}
            className="text-[11px] text-slate-500 dark:text-white/50 underline underline-offset-2 cursor-pointer heyroq-focus-ring rounded p-1"
          >
            Leave the waitlist
          </button>
        )}
      </div>
    </div>
  );
};
