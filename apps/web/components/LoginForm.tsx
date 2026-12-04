'use client';
import { useEffect, useState, type ReactNode } from 'react';
import { supabaseBrowser } from '@/lib/supabase-browser';

type Mode = 'signin' | 'signup';
type Tone = 'err' | 'ok' | 'info';
export interface Notice {
  tone: Tone;
  text: string;
  /** offer to send the confirmation email again */
  resend?: boolean;
}

/** Supabase lets each address have one confirmation email per minute. */
const RESEND_WAIT = 60;

/** Only same-site paths: never follow ?next= to another origin. */
function safeNext(next: string): string {
  return next.startsWith('/') && !next.startsWith('//') ? next : '/';
}

/** Supabase Auth messages → what the visitor should do. */
function explain(mode: Mode, message: string): Notice {
  const m = message.toLowerCase();
  if (m.includes('invalid login credentials')) return { tone: 'err', text: 'Wrong email or password.' };
  if (m.includes('email not confirmed'))
    return { tone: 'info', text: 'This email is not confirmed yet. Open the link in the confirmation email, or get a new one.', resend: true };
  // the database trigger refuses emails that are not on the allow-list
  if (m.includes('database error saving new user')) return { tone: 'err', text: 'That email is not on the access list.' };
  if (m.includes('already registered')) return { tone: 'info', text: 'An account with that email already exists. Sign in instead.' };
  if (m.includes('error sending confirmation email'))
    return {
      tone: 'err',
      text: 'The confirmation email could not be sent. Turn off "Confirm email" under Authentication → Sign In / Providers → Email (or set up custom SMTP), then try again.',
    };
  if (m.includes('rate limit') || m.includes('only request this after'))
    return { tone: 'err', text: 'Too many attempts. Wait a minute and try again.' };
  return { tone: 'err', text: mode === 'signin' ? `Could not sign in: ${message}` : `Could not create the account: ${message}` };
}

function Icon({ tone }: { tone: Tone }) {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
      <circle cx="8" cy="8" r="6.6" />
      {tone === 'ok' && <path d="M5.2 8.2 7.1 10l3.7-4" strokeLinejoin="round" />}
      {tone === 'err' && <path d="M8 4.8v3.8M8 11.1v.1" />}
      {tone === 'info' && <path d="M8 7.4v3.8M8 4.9v.1" />}
    </svg>
  );
}

export function NoticeBox({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <div className={`notice ${tone}`} role={tone === 'err' ? 'alert' : 'status'}>
      <Icon tone={tone} />
      <div>{children}</div>
    </div>
  );
}

export function LoginForm({ next, notice }: { next: string; notice: Notice | null }) {
  const [mode, setMode] = useState<Mode>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Notice | null>(notice);
  const [sent, setSent] = useState(false);
  const [wait, setWait] = useState(0);
  const to = safeNext(next);
  const redirect = () => `${window.location.origin}/auth/callback?next=${encodeURIComponent(to)}`;

  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  function switchMode(m: Mode) {
    setMode(m);
    setMsg(null);
    setConfirm('');
  }

  async function resend() {
    if (wait > 0 || !email) return;
    setBusy(true);
    try {
      const { error: err } = await supabaseBrowser().auth.resend({ type: 'signup', email, options: { emailRedirectTo: redirect() } });
      if (err) return setMsg(explain(mode, err.message));
      setWait(RESEND_WAIT);
      setMsg({ tone: 'ok', text: `A new confirmation link is on its way to ${email}.` });
    } finally {
      setBusy(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    if (mode === 'signup' && password !== confirm) {
      setMsg({ tone: 'err', text: 'The two passwords do not match.' });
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
      const { data, error: err } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: redirect() } });
      if (err) return setMsg(explain(mode, err.message));
      // with email confirmation on, an existing address comes back as a user with no identities
      if (data.user && data.user.identities?.length === 0) return setMsg(explain(mode, 'already registered'));
      if (data.session) {
        window.location.assign(to);
        return;
      }
      setWait(RESEND_WAIT);
      setSent(true);
    } finally {
      setBusy(false);
    }
  }

  if (sent)
    return (
      <div className="login-sent">
        <div className="login-sent-icon" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
            <rect x="2.5" y="4.5" width="15" height="11" rx="2" />
            <path d="m3 5.5 7 5.5 7-5.5" />
          </svg>
        </div>
        <h2>Check your inbox</h2>
        <p>
          We sent a confirmation link to <strong>{email}</strong>. Open it to finish creating your account. It signs you
          straight in.
        </p>
        {msg && <NoticeBox tone={msg.tone}>{msg.text}</NoticeBox>}
        <p className="login-hint">
          Nothing after a few minutes? Check spam, or{' '}
          {wait > 0 ? (
            <span className="tnum">send another in {wait}s</span>
          ) : (
            <button className="linkish" type="button" onClick={resend} disabled={busy}>
              send another
            </button>
          )}
          .
        </p>
        <button
          className="btn"
          type="button"
          onClick={() => {
            setSent(false);
            switchMode('signin');
          }}
        >
          Back to sign in
        </button>
      </div>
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
        <NoticeBox tone={msg.tone}>
          {msg.text}
          {msg.resend && (
            <>
              {' '}
              {wait > 0 ? (
                <span className="tnum">Send again in {wait}s.</span>
              ) : (
                <button className="linkish" type="button" onClick={resend} disabled={busy || !email}>
                  Send a new link
                </button>
              )}
            </>
          )}
        </NoticeBox>
      )}
    </form>
  );
}
