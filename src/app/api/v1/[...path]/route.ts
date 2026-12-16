import { apiError, handleMemberApi, type MemberApiBindings } from '@/lib/member-api-server';
export const dynamic = 'force-dynamic';

async function handle(request: Request, context: { params: Promise<{ path?: string[] }> }) {
  try {
    const { path = [] } = await context.params;
    const env = (await import('cloudflare:workers')).env as MemberApiBindings;
    return await handleMemberApi(request, path, env);
  } catch { return apiError('unavailable', 503, 'The API is temporarily unavailable.'); }
}
export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
