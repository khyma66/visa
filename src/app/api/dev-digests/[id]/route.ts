import { validDigestId, presentCommunityDigest } from '@/lib/community-digest';
import { isDigestDevelopment } from '@/lib/community-digest-data';
import type { CommunityDigests } from '@/workers/community-digests';
export const runtime = 'edge';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex' };
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const host = new URL(request.url).hostname;
  if (!['visa-central.com','www.visa-central.com','localhost','127.0.0.1'].includes(host)
    || process.env.NEXT_PUBLIC_DEPLOYMENT_TARGET !== 'development-sandbox') return Response.json({error:'Not found.'}, {status:404,headers});
  const {id} = await context.params;
  if (!validDigestId(id)) return Response.json({error:'Not found.'}, {status:404,headers});
  try {
    const {env} = await import('cloudflare:workers');
    const dev = env;
    if (!isDigestDevelopment(dev) || !dev.COMMUNITY_DIGESTS) throw new Error('unconfigured');
    const ip = request.headers.get('cf-connecting-ip');
    if (ip && !(await dev.SECURITY_READ_LIMIT.limit({key:`digest:${ip}`})).success)
      return Response.json({error:'Please retry shortly.'}, {status:429,headers});
    const result = await (dev.COMMUNITY_DIGESTS.getByName(id) as DurableObjectStub<CommunityDigests>).read(id);
    if (!result) return Response.json({error:'Community unavailable.'}, {status:404,headers});
    return Response.json(presentCommunityDigest(result), {headers});
  } catch (error) {
    console.error(JSON.stringify({event:'community_digest_read',result:'failed',reason:error instanceof Error?error.message.slice(0,120):'unknown'}));
    return Response.json({error:'The community recap is temporarily unavailable.'}, {status:503,headers});
  }
}
