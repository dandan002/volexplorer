import { guard, noStore } from '@/lib/api';
import { intraday, WINDOW } from '@/lib/queries';
import type { Tf } from '@/lib/types';

export async function GET(req: Request) {
  const url = new URL(req.url);
  const { pair, error } = await guard(url.searchParams.get('pair'));
  if (error) return error;
  const tf = (url.searchParams.get('tf') ?? '5m') as Exclude<Tf, '1D'>;
  if (!(tf in WINDOW)) return Response.json({ error: 'bad tf' }, { status: 400 });
  const to = url.searchParams.get('to');
  return Response.json(await intraday(pair!, tf, to ? Number(to) : undefined), noStore);
}
