import type { EmailOtpType } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';
import { supabaseServer } from '@/lib/supabase-server';

const TYPES: EmailOtpType[] = ['email', 'signup', 'magiclink', 'invite', 'email_change'];

/**
 * Landing for the links in the branded auth emails (supabase/templates):
 * {{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=email. Verifying the token hash
 * needs no PKCE verifier, so the link works in any browser, not only the one that signed up.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const tokenHash = url.searchParams.get('token_hash');
  const type = url.searchParams.get('type') as EmailOtpType | null;
  const next = url.searchParams.get('next') ?? '/';
  const safeNext = next.startsWith('/') && !next.startsWith('//') ? next : '/';
  if (tokenHash && type && TYPES.includes(type)) {
    const sb = await supabaseServer();
    const { error } = await sb.auth.verifyOtp({ type, token_hash: tokenHash });
    if (!error) return NextResponse.redirect(new URL(safeNext, url.origin));
  }
  return NextResponse.redirect(new URL('/login?error=link', url.origin));
}
