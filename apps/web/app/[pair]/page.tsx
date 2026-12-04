import { notFound, redirect } from 'next/navigation';
import { isSupportedPair, PAIRS } from '@volexplorer/quant';
import { Dashboard } from '@/components/Dashboard';
import { viewer } from '@/lib/auth';
import { env } from '@/lib/env';

export default async function PairPage({ params }: { params: Promise<{ pair: string }> }) {
  const { pair } = await params;
  const id = pair.toUpperCase();
  if (!isSupportedPair(id)) notFound();
  if (id !== pair) redirect(`/${id}`);
  const v = await viewer();
  if (!v) redirect(`/login?next=/${id}`);
  const pairs = PAIRS.map((p) => ({ id: p.id, name: p.name, desc: p.desc }));
  return <Dashboard pair={id} pairs={pairs} email={v.dev ? null : v.email} realtime={!!env.supabaseUrl && !!env.supabaseAnonKey} />;
}
