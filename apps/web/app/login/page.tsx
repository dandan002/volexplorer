import { LoginForm, type Notice } from '@/components/LoginForm';

const LINK_FAILED: Notice = {
  tone: 'info',
  text: 'That link has expired or was already used. If your email is confirmed, sign in with your password; if not, sign in to get a new link.',
};

export const metadata = { title: 'Sign in · volexplorer' };

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string; error?: string }> }) {
  const sp = await searchParams;
  return (
    <main className="login">
      <div className="panel login-card">
        <div className="brand">
          <Logo />
          <span className="wordmark">volexplorer</span>
        </div>
        <p className="login-lead">FX OTC option vol surfaces from public swap-data-repository prints. Private while data licensing is unresolved.</p>
        <LoginForm next={sp.next ?? '/'} notice={sp.error === 'link' ? LINK_FAILED : null} />
      </div>
    </main>
  );
}

function Logo() {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
      <path d="M2 6 Q10 13 18 4" fill="none" stroke="var(--s1)" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M2 10 Q10 16 18 8.5" fill="none" stroke="var(--ink-2)" strokeWidth="1.6" strokeLinecap="round" />
      <path d="M2 14 Q10 19 18 13" fill="none" stroke="var(--muted)" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}
