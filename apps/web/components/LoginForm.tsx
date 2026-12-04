'use client';
import { useState } from 'react';
import { supabaseBrowser } from '@/lib/supabase-browser';

type Mode = 'signin' | 'signup';

/** Only same-site paths: never follow ?next= to another origin. */
function safeNext(next: string): string {
  return next.startsWith('/') && !next.startsWith('//') ? next : '/';
}

/** Supabase Auth messages → what the visitor should do. */
function explain(mode: Mode, message: string): string {
  const m = message.toLowerCase();
  if (m.includes('invalid login credentials')) return 'Wrong email or password.';
  if (m.includes('email not confirmed')) return 'Confirm your email first: open the link in the message Supabase sent you.';
  // the database trigger refuses emails that are not on the allow-list
  if (m.includes('database error saving new user')) return 'That email is not on the access list.';
  if (m.includes('already registered')) return 'An account with that email already exists. Sign in instead.';
  if (m.includes('error sending confirmation email'))
    return "Supabase couldn't send the confirmation email. Turn off \"Confirm email\" under Authentication → Sign In / Providers → Email (or set up custom SMTP), then try again.";
  if (m.includes('rate limit')) return 'Too many attempts. Wait a minute and try again.';
  return mode === 'signin' ? `Could not sign in: ${message}` : `Could not create the account: ${message}`;
}

export function LoginForm({ next, error }: { next: string; error: string | null }) {
  const [mode, setMode] = useState<Mode>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(error);
  const [sent, setSent] = useState(false);
  const to = safeNext(next);

  function switchMode(m: Mode) {
    setMode(m);
    setMsg(null);
    setConfirm('');
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    if (mode === 'signup' && password !== confirm) {
      setMsg('The two passwords do not match.');
      return;
    }
    setBusy(true);
    const sb = supabaseBrowser();
    try {
      if (mode === 'signin') {
        const { error: err } = await sb.auth.signInWithPassword({ email, password });
        if (err) return setMsg(explain(mode, err.message));
        window.location.assign(to);
        return;
      }
      const { data, error: err } = await sb.auth.signUp({
        email,
        password,
        options: { emailRedirectTo: `${window.location.origin}/auth/callback?next=${encodeURIComponent(to)}` },
      });
      if (err) return setMsg(explain(mode, err.message));
      // with email confirmation on, an existing address comes back as a user with no identities
      if (data.user && data.user.identities?.length === 0) return setMsg(explain(mode, 'already registered'));
      if (data.session) {
        window.location.assign(to);
        return;
      }
      setSent(true);
    } finally {
      setBusy(false);
    }
  }

  if (sent)
    return (
      <p className="login-ok">
        Account created. Open the confirmation link sent to {email}, then sign in.{' '}
        <button className="linkish" type="button" onClick={() => { setSent(false); switchMode('signin'); }}>
          Back to sign in
        </button>
      </p>
    );

  const signup = mode === 'signup';
  return (
    <form onSubmit={submit} className="login-form">
      <div className="seg login-tabs" role="tablist" aria-label="Sign in or create an account">
        <button type="button" role="tab" aria-selected={!signup} aria-pressed={!signup} onClick={() => switchMode('signin')}>
          Sign in
        </button>
        <button type="button" role="tab" aria-selected={signup} aria-pressed={signup} onClick={() => switchMode('signup')}>
          Create account
        </button>
      </div>
      <div className="field">
        <label htmlFor="email">Email</label>
        <input id="email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
      </div>
      <div className="field">
        <label htmlFor="password">Password</label>
        <input
          id="password"
          type="password"
          autoComplete={signup ? 'new-password' : 'current-password'}
          minLength={signup ? 10 : undefined}
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </div>
      {signup && (
        <div className="field">
          <label htmlFor="confirm">Confirm password</label>
          <input id="confirm" type="password" autoComplete="new-password" required value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        </div>
      )}
      <button className="btn primary" type="submit" disabled={busy || !email || !password || (signup && !confirm)}>
        {busy ? (signup ? 'Creating…' : 'Signing in…') : signup ? 'Create account' : 'Sign in'}
      </button>
      {signup && <p className="login-hint">Only emails on the access list can create an account. At least 10 characters.</p>}
      {msg && (
        <p className="login-err" role="alert">
          {msg}
        </p>
      )}
    </form>
  );
}
