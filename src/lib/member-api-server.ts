// Member API keys: lets a member's automation (n8n, a script) post, reply,
// vote and use communities (groups) as that member.
// See docs/visathreads-automation-api.md.
import { normalizeTags } from './tagging';
import type { SecurityBindings } from './security-edge';

type Limiter = { limit(input: { key: string }): Promise<{ success: boolean }> };
export type MemberApiBindings = SecurityBindings & { MEMBER_API_LIMIT?: Limiter };
type Action = 'me' | 'post' | 'reply' | 'vote'
  | 'communities' | 'my_communities' | 'community' | 'community_posts'
  | 'community_create' | 'community_join' | 'community_leave';
type Payload = Record<string, unknown>;
type Route = { action: Action; method: string; payload?: (body: Payload) => Payload; query?: (params: URLSearchParams) => Payload };
const READS = new Set<Action>(['me', 'communities', 'my_communities', 'community', 'community_posts']);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^vtk_[A-Za-z0-9_-]{43}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const MAX_BODY = 32 * 1024;
const statusFor: Record<string, number> = {
  invalid_key: 401, revoked_key: 403, member_inactive: 403, policy_required: 403, rejected: 403,
  not_found: 404, idempotency_conflict: 409, invalid_request: 422, invalid_idempotency_key: 422, rate_limited: 429,
};
const messages: Record<string, string> = {
  invalid_key: 'Missing, malformed or unknown API key.',
  revoked_key: 'This API key was revoked.',
  member_inactive: 'The account that owns this key cannot post right now.',
  policy_required: 'Sign in on the website once and accept the current community policies.',
  idempotency_conflict: 'This Idempotency-Key was already used for a different request.',
  invalid_idempotency_key: 'Idempotency-Key must be 1 to 128 printable characters.',
  rate_limited: 'Too many requests. Retry later.',
  not_found: 'Not found.',
};

export function apiJson(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', ...headers } });
}
export function apiError(code: string, status: number, message = messages[code] ?? 'Request failed.', headers: Record<string, string> = {}) {
  return apiJson({ error: { code, message } }, status, headers);
}

const pick = (params: URLSearchParams, names: string[]) => Object.fromEntries(names.flatMap(name => {
  const value = params.get(name);
  return value === null ? [] : [[name, value]];
}));
const postPayload = (body: Payload): Payload => {
  const tags = Array.isArray(body.tags) ? normalizeTags(body.tags.filter((tag): tag is string => typeof tag === 'string')) : body.tags;
  return { title: body.title, body: body.body, visa_type: body.visa_type, post_kind: body.post_kind,
    experience_category: body.experience_category, community_id: body.community_id, ...(tags === undefined ? {} : { tags }) };
};

/** Every route for /api/v1/<segments>, one per method. Ids are checked here so bad ids never reach the database. */
export function resolveRoutes(segments: string[]): Route[] {
  const [root, id, leaf, extra] = segments;
  if (extra !== undefined) return [];
  if (root === 'me' && id === undefined) return [{ action: 'me', method: 'GET' }];
  if (root === 'posts' && id === undefined) return [{ action: 'post', method: 'POST', payload: postPayload }];
  if (root === 'communities') {
    if (id === undefined) return [
      { action: 'communities', method: 'GET', query: params => pick(params, ['q', 'category', 'country', 'cursor', 'limit']) },
      { action: 'community_create', method: 'POST', payload: body => ({ slug: body.slug, name: body.name, description: body.description,
        country: body.country, category: body.category, ...(body.rules === undefined ? {} : { rules: body.rules }) }) },
    ];
    if (id === 'mine' && leaf === undefined) return [{ action: 'my_communities', method: 'GET', query: params => pick(params, ['q', 'category', 'country', 'cursor', 'limit']) }];
    const isId = UUID.test(id ?? '');
    if (!isId && !SLUG.test(id ?? '')) return [];
    const community = id!.toLowerCase();
    if (leaf === undefined) return [{ action: 'community', method: 'GET', query: () => ({ community_id: community }) }];
    if (leaf === 'posts') return [
      { action: 'community_posts', method: 'GET', query: params => ({ community_id: community, ...pick(params, ['cursor']) }) },
      ...(isId ? [{ action: 'post' as const, method: 'POST', payload: (body: Payload) => ({ ...postPayload(body), community_id: community }) }] : []),
    ];
    if (isId && leaf === 'join') return [{ action: 'community_join', method: 'POST', payload: () => ({ community_id: community }) }];
    if (isId && leaf === 'leave') return [{ action: 'community_leave', method: 'POST', payload: () => ({ community_id: community }) }];
    return [];
  }
  if (!id || !UUID.test(id)) return [];
  if (root === 'posts' && leaf === 'replies') return [{ action: 'reply', method: 'POST', payload: body => ({ post_id: id.toLowerCase(), body: body.body }) }];
  if ((root === 'posts' || root === 'replies') && leaf === 'vote') {
    return [{ action: 'vote', method: 'POST', payload: body => ({ target: root === 'posts' ? 'post' : 'reply', id: id.toLowerCase(), value: body.value === undefined ? 1 : body.value }) }];
  }
  return [];
}

/** The route for a method, or (without a method) the path's first route. */
export function resolveRoute(segments: string[], method?: string): Route | null {
  const routes = resolveRoutes(segments);
  return (method ? routes.find(route => route.method === method) : routes[0]) ?? null;
}

export async function keyHash(key: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function readJson(request: Request): Promise<Record<string, unknown> | Response> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return apiError('unsupported_media_type', 415, 'Send Content-Type: application/json.');
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > MAX_BODY) return apiError('too_large', 413, 'Body is over 32 KB.');
  const reader = request.body?.getReader();
  let text = '', length = 0;
  const decoder = new TextDecoder();
  if (reader) {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.length;
      if (length > MAX_BODY) { await reader.cancel(); return apiError('too_large', 413, 'Body is over 32 KB.'); }
      text += decoder.decode(part.value, { stream: true });
    }
    text += decoder.decode();
  }
  if (!text.trim()) return {};
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return apiError('invalid_json', 400, 'Body must be a JSON object.');
    return value as Record<string, unknown>;
  } catch { return apiError('invalid_json', 400, 'Body must be a JSON object.'); }
}

export async function handleMemberApi(request: Request, segments: string[], env: MemberApiBindings, fetcher: typeof fetch = fetch) {
  const origin = process.env.NEXT_PUBLIC_SUPABASE_URL, publishable = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  const routes = resolveRoutes(segments);
  if (!routes.length) return apiError('not_found', 404, 'Unknown endpoint.');
  const route = routes.find(candidate => candidate.method === request.method);
  const allow = routes.map(candidate => candidate.method).join(', ');
  if (!route) return apiError('method_not_allowed', 405, `Use ${allow}.`, { Allow: allow });
  if (!origin || !publishable || !env.MEMBER_API_LIMIT || !env.SECURITY_READ_LIMIT) return apiError('unavailable', 503, 'The API is not available on this deployment.');

  // Per-IP limit first, counting invalid keys too. It answers 429 but never
  // bans: n8n Cloud and similar services share outbound IPs.
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
  if (!(await env.SECURITY_READ_LIMIT.limit({ key: `member-api:${ip}` })).success) return apiError('rate_limited', 429, messages.rate_limited, { 'Retry-After': '60' });
  const authorization = request.headers.get('authorization') ?? '';
  const key = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  if (!KEY.test(key)) return apiError('invalid_key', 401, messages.invalid_key, { 'WWW-Authenticate': 'Bearer' });
  const hash = await keyHash(key);
  if (!(await env.MEMBER_API_LIMIT.limit({ key: `key:${hash.slice(0, 24)}` })).success) return apiError('rate_limited', 429, messages.rate_limited, { 'Retry-After': '60' });

  let payload: Payload = route.query ? route.query(new URL(request.url).searchParams) : {};
  if (route.payload) {
    const body = await readJson(request);
    if (body instanceof Response) return body;
    payload = route.payload(body);
  }
  const idempotency = request.headers.get('idempotency-key') ?? null;

  let result: unknown;
  try {
    const response = await fetcher(`${origin}/rest/v1/rpc/api_act`, {
      method: 'POST', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(10000),
      headers: { apikey: publishable, Authorization: `Bearer ${publishable}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_key_hash: hash, p_idempotency_key: idempotency, p_action: route.action, p_payload: payload }),
    });
    if (response.status === 404) return apiError('unavailable', 503, 'The API is not enabled yet.');
    if (!response.ok) return apiError('upstream_error', 502, 'The database did not respond. Retry with the same Idempotency-Key.');
    result = await response.json();
  } catch { return apiError('upstream_error', 502, 'The database did not respond. Retry with the same Idempotency-Key.'); }

  if (!result || typeof result !== 'object') return apiError('upstream_error', 502);
  const outcome = result as { ok?: boolean; error?: string; message?: string; retry_after?: number; replayed?: boolean; result?: Record<string, unknown> };
  if (!outcome.ok) {
    const code = typeof outcome.error === 'string' && outcome.error in statusFor ? outcome.error : 'rejected';
    const headers: Record<string, string> = code === 'invalid_key' ? { 'WWW-Authenticate': 'Bearer' } : code === 'rate_limited' ? { 'Retry-After': String(outcome.retry_after ?? 60) } : {};
    return apiError(code, statusFor[code], typeof outcome.message === 'string' && outcome.message ? outcome.message : messages[code], headers);
  }
  const data = { ...(outcome.result ?? {}) };
  const absolute = (row: Record<string, unknown>) => typeof row.url === 'string' && row.url.startsWith('/') ? { ...row, url: new URL(row.url, request.url).toString() } : row;
  Object.assign(data, absolute(data));
  for (const list of ['communities', 'posts']) {
    const rows = data[list];
    if (Array.isArray(rows)) data[list] = rows.map(row => row && typeof row === 'object' ? absolute(row as Record<string, unknown>) : row);
  }
  if (READS.has(route.action)) return apiJson(data);
  if (route.action === 'vote' || route.action === 'community_join' || route.action === 'community_leave') return apiJson({ ...data, replayed: Boolean(outcome.replayed) });
  return apiJson({ ...data, replayed: Boolean(outcome.replayed) }, outcome.replayed ? 200 : 201);
}
