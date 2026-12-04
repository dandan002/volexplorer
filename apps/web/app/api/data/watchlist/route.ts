import { guard, noStore } from '@/lib/api';
import { watchlist } from '@/lib/queries';

export async function GET() {
  const { error } = await guard();
  if (error) return error;
  return Response.json(await watchlist(), noStore);
}
