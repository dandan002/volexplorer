import { guard, noStore } from '@/lib/api';
import { daily } from '@/lib/queries';

export async function GET(req: Request) {
  const url = new URL(req.url);
  const { pair, error } = await guard(url.searchParams.get('pair'));
  if (error) return error;
  const days = Math.min(Number(url.searchParams.get('days') ?? 400), 800);
  return Response.json(await daily(pair!, days), noStore);
}
