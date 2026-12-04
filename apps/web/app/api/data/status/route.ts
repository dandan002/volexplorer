import { guard, noStore } from '@/lib/api';
import { jobStatus } from '@/lib/queries';

export async function GET() {
  const { error } = await guard();
  if (error) return error;
  return Response.json(await jobStatus(), noStore);
}
