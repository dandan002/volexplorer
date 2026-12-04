/**
 * Branded Supabase Auth emails: the sign-up confirmation and the sign-in (magic) link.
 *
 *   pnpm auth:emails                                  write supabase/templates/*.html (and print the subjects)
 *   SUPABASE_ACCESS_TOKEN=sbp_... pnpm auth:emails --apply <project-ref> [--site https://example.com]
 *
 * Without --apply, paste each file into Authentication → Emails → Templates in the dashboard.
 * --apply sets the subjects and bodies through the Management API; --site also sets the Site URL
 * and allows redirects under it. Links point at {{ .SiteURL }}/auth/confirm?token_hash=…, which the
 * app verifies without a PKCE verifier, so they work in any browser. The Site URL must be the app's
 * origin.
 *
 * Plain HTML with inline styles and no images: what renders the same in Gmail, Outlook and Apple Mail.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { args } from './backfill/common';

interface Template {
  /** Supabase's name for the template (mailer_subjects_<key>, mailer_templates_<key>_content) */
  key: 'confirmation' | 'magic_link';
  subject: string;
  preheader: string;
  heading: string;
  body: string;
  button: string;
  /** verifyOtp type the link carries */
  type: 'email';
  note: string;
  /** footer: why the reader got this email */
  why: string;
}

const TEMPLATES: Template[] = [
  {
    key: 'confirmation',
    subject: 'Confirm your volexplorer account',
    preheader: 'One click to finish creating your account.',
    heading: 'Confirm your email',
    body: 'Finish creating your volexplorer account for <strong style="color:#111621;font-weight:600;">{{ .Email }}</strong>. The button below confirms the address and signs you in.',
    button: 'Confirm email',
    type: 'email',
    note: 'The link works once. If it has expired, sign in with your email and password and the app will send a new one.',
    why: 'to create a volexplorer account',
  },
  {
    key: 'magic_link',
    subject: 'Your volexplorer sign-in link',
    preheader: 'Sign in without a password.',
    heading: 'Sign in to volexplorer',
    body: 'Use the button below to sign in as <strong style="color:#111621;font-weight:600;">{{ .Email }}</strong>. No password needed.',
    button: 'Sign in',
    type: 'email',
    note: 'The link works once and expires after a short while. Ask for a new one if it has.',
    why: 'to sign in to volexplorer',
  },
];

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Helvetica,Arial,sans-serif";
const BRAND = "'Space Grotesk',-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Helvetica,Arial,sans-serif";
// app light theme; button and link blue darkened to 5.7:1 on white
const C = { bg: '#edf0f4', card: '#ffffff', border: '#dce1e9', ink: '#111621', ink2: '#465063', muted: '#586274', blue: '#2563c4' };

function render(t: Template): string {
  const href = `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=${t.type}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${t.subject}</title>
</head>
<body style="margin:0;padding:0;background:${C.bg};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${t.preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.bg};">
<tr><td align="center" style="padding:36px 16px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;">
    <tr><td style="padding:0 2px 14px;font-family:${BRAND};font-size:17px;font-weight:600;letter-spacing:-0.2px;color:${C.ink};">
      <span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${C.blue};margin-right:8px;vertical-align:middle;"></span>volexplorer
    </td></tr>
    <tr><td style="background:${C.card};border:1px solid ${C.border};border-top:3px solid ${C.blue};border-radius:8px;padding:28px 28px 24px;">
      <h1 style="margin:0 0 10px;font-family:${BRAND};font-size:21px;line-height:1.3;font-weight:600;letter-spacing:-0.2px;color:${C.ink};">${t.heading}</h1>
      <p style="margin:0 0 22px;font-family:${FONT};font-size:14px;line-height:1.6;color:${C.ink2};">${t.body}</p>
      <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
        <td bgcolor="${C.blue}" style="border-radius:6px;">
          <a href="${href}" style="display:inline-block;padding:12px 22px;font-family:${FONT};font-size:14px;font-weight:600;line-height:1;color:#ffffff;text-decoration:none;border-radius:6px;">${t.button}</a>
        </td>
      </tr></table>
      <p style="margin:22px 0 0;font-family:${FONT};font-size:12.5px;line-height:1.6;color:${C.ink2};">${t.note}</p>
      <p style="margin:14px 0 0;padding-top:14px;border-top:1px solid ${C.border};font-family:${FONT};font-size:12px;line-height:1.6;color:${C.muted};">
        Button not working? Paste this into your browser:<br>
        <a href="${href}" style="color:${C.blue};word-break:break-all;">${href.replace(/&/g, '&amp;')}</a>
      </p>
    </td></tr>
    <tr><td style="padding:16px 2px 0;font-family:${FONT};font-size:12px;line-height:1.6;color:${C.muted};">
      You got this because {{ .Email }} was used ${t.why} at <a href="{{ .SiteURL }}" style="color:${C.muted};">{{ .SiteURL }}</a>. If that wasn't you, ignore this email: nothing happens unless the link is opened.
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>
`;
}

const a = args();
const out = resolve('supabase/templates');
mkdirSync(out, { recursive: true });
for (const t of TEMPLATES) {
  writeFileSync(join(out, `${t.key}.html`), render(t));
  console.log(`${t.key}.html  subject: ${t.subject}`);
}

if (a.apply) {
  const token = process.env.SUPABASE_ACCESS_TOKEN;
  if (!token) throw new Error('SUPABASE_ACCESS_TOKEN is required with --apply (supabase.com/dashboard/account/tokens)');
  const body: Record<string, string> = {};
  for (const t of TEMPLATES) {
    body[`mailer_subjects_${t.key}`] = t.subject;
    body[`mailer_templates_${t.key}_content`] = render(t);
  }
  if (a.site) {
    const site = a.site.replace(/\/+$/, '');
    body.site_url = site;
    body.uri_allow_list = `${site}/**`;
  }
  const res = await fetch(`https://api.supabase.com/v1/projects/${a.apply}/config/auth`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Management API: HTTP ${res.status} ${await res.text()}`);
  console.log(`applied ${TEMPLATES.length} templates${a.site ? ` and Site URL ${a.site}` : ''} to ${a.apply}`);
}
