'use client';
import { useState } from 'react';
import { supabaseBrowser } from '@/lib/supabase-browser';

export function LoginForm({ next, error }: { next: string; error: string | null }) {
  const [email, setEmail] = useState('');
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle');
  const [msg, setMsg] = useState(error);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setState('sending');
    setMsg(null);
    const sb = supabaseBrowser();
    const redirect = `${window.location.origin}/auth/callback?next=${encodeURIComponent(next)}`;
    // shouldCreateUser: false — only accounts created in the Supabase dashboard can sign in
    const { error: err } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: redirect, shouldCreateUser: false } });
    if (err) {
      setState('error');
      setMsg('Could not send a sign-in link to that address.');
    } else setState('sent');
  }

  if (state === 'sent') return <p className="login-ok">Check your inbox for a sign-in link. It works once, in this browser.</p>;
  return (
    <form onSubmit={submit} className="login-form">
      <div className="field">
        <label htmlFor="email">Email</label>
        <input id="email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
      </div>
      <button className="btn primary" type="submit" disabled={state === 'sending' || !email}>
        {state === 'sending' ? 'Sending…' : 'Email me a sign-in link'}
      </button>
      {msg && <p className="login-err" role="alert">{msg}</p>}
    </form>
  );
}
