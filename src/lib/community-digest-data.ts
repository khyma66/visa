import archive from '@visa/archive';
import { ARCHIVE_COMMUNITY, ARCHIVE_GROUP, DIGEST_INTERVAL, digestHash, digestSlot, validDigestId, type DigestEvent } from './community-digest';

const DEV_DATABASE = 'https://ppdwysmeistjxzjpmxyk.supabase.co';
type PostRow = { id: string; title: string; body: string; created_at: string; updated_at: string; community_id?: string | null; status: string };
type ReplyRow = { id: string; question_id: string; body: string; created_at: string; updated_at: string; status: string; questions: PostRow };
const feed = archive as { questions: (PostRow & {source_group?: string | null})[]; answersByQuestionId: Record<string,Omit<ReplyRow,'questions'>[]> };
export const digestArchivePosts = () => feed.questions.filter(q => q.source_group === ARCHIVE_GROUP && q.status !== 'archived');
export const digestArchiveReplyCount = (id: string) => (feed.answersByQuestionId[id] ?? []).filter(a => a.status === 'active').length;
const POST_FIELDS = 'id,title,body,created_at,updated_at,status,community_id';
const REPLY_FIELDS = `id,question_id,body,created_at,updated_at,status,questions!answers_question_id_fkey!inner(${POST_FIELDS})`;
export type DigestDatabaseConfig = { NEXT_PUBLIC_SUPABASE_URL?: string; NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?: string; NEXT_PUBLIC_DEPLOYMENT_TARGET?: string };
export function isDigestDevelopment(env: DigestDatabaseConfig) {
  return env.NEXT_PUBLIC_SUPABASE_URL === DEV_DATABASE && env.NEXT_PUBLIC_DEPLOYMENT_TARGET === 'development-sandbox';
}
export async function boundedJson(response: Response, max = 2_000_000): Promise<unknown> {
  if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(`upstream_${response.status}`); }
  const reader = response.body.getReader(); let size = 0; const parts: Uint8Array[] = [];
  try {
    while (true) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength;
      if (size > max) throw new Error('response_too_large'); parts.push(value); }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
    return JSON.parse(new TextDecoder().decode(bytes));
  } finally { await reader.cancel().catch(() => {}); }
}
async function rows<T>(env: DigestDatabaseConfig, table: string, values: Record<string, string>): Promise<T[]> {
  if (!isDigestDevelopment(env) || !env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.startsWith('sb_publishable_')) throw new Error('dev_database_required');
  const url = new URL(`${DEV_DATABASE}/rest/v1/${table}`); url.search = new URLSearchParams(values).toString();
  const response = await fetch(url, { headers: { apikey: env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY }, redirect: 'manual', signal: AbortSignal.timeout(12000) });
  const data = await boundedJson(response);
  if (!Array.isArray(data)) throw new Error('invalid_database_response');
  return data as T[];
}
export async function publicDigestCommunity(env: DigestDatabaseConfig, id: string) {
  if (!isDigestDevelopment(env) || !validDigestId(id)) return false;
  if (id === ARCHIVE_COMMUNITY) return true;
  return (await rows<{id: string}>(env, 'community_directory', { select: 'id', id: `eq.${id}`, limit: '1' })).length === 1;
}
export function redactDigestText(text: string) {
  return text.replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email removed]')
    .replace(/\b[A-Z]{3}\d{10}\b/g, '[receipt removed]')
    .replace(/\b(?:\+?\d[\d ().-]{8,}\d)\b/g, '[number removed]');
}
async function postEvent(row: PostRow): Promise<DigestEvent> {
  const text = redactDigestText(row.body); const title = redactDigestText(row.title);
  return { id: `post:${row.id}`, postId: row.id, kind: 'post', at: row.created_at, title, text,
    revision: await digestHash([row.id, title, text, row.updated_at, row.created_at]) };
}
async function replyEvent(row: ReplyRow): Promise<DigestEvent> {
  const text = redactDigestText(row.body); const title = redactDigestText(row.questions.title);
  return { id: `reply:${row.id}`, postId: row.question_id, kind: 'reply', at: row.created_at, title, text,
    revision: await digestHash([row.id, title, text, row.updated_at, row.created_at]) };
}
function snapshotEvents(ids?: Set<string>, start = -Infinity, end = Infinity): Promise<DigestEvent[]> {
  const eligible = (kind: string, row: {id: string; created_at: string}) => (!ids || ids.has(`${kind}:${row.id}`)) && Date.parse(row.created_at)>start && Date.parse(row.created_at)<=end;
  return Promise.all(digestArchivePosts().flatMap(q => [
    ...(eligible('post',q) ? [postEvent(q)] : []),
    ...(feed.answersByQuestionId[q.id] ?? []).filter(a => a.status === 'active' && eligible('reply',a)).map(a => replyEvent({ ...a, questions: q })),
  ]));
}
export async function loadDigestEvents(env: DigestDatabaseConfig, id: string, now: number): Promise<{events: DigestEvent[]; partial: boolean}> {
  if (!await publicDigestCommunity(env, id)) throw new Error('community_unavailable');
  const end = digestSlot(now);
  if (id === ARCHIVE_COMMUNITY) {
    const times = digestArchivePosts().flatMap(q => [q, ...(feed.answersByQuestionId[q.id] ?? []).filter(a => a.status === 'active')]).map(e=>Date.parse(e.created_at)).filter(t=>Number.isFinite(t)&&t<=end);
    const latest = times.length ? Math.max(...times) : end;
    return { events: await snapshotEvents(undefined, Math.min(end-86400000,latest-86400000),end), partial: false };
  }
  const postFilter = { community_id: `eq.${id}`, status: 'neq.archived', order: 'created_at.desc,id.desc' };
  const replyFilter = { 'questions.community_id': `eq.${id}`, 'questions.status': 'neq.archived', status: 'eq.active', order: 'created_at.desc,id.desc' };
  // Indexable latest rows locate a useful fallback without scanning old history.
  const [lastPost, lastReply] = await Promise.all([
    rows<PostRow>(env, 'questions', { ...postFilter, select: POST_FIELDS, created_at: `lte.${new Date(end).toISOString()}`, limit: '1' }),
    rows<ReplyRow>(env, 'answers', { ...replyFilter, select: REPLY_FIELDS, created_at: `lte.${new Date(end).toISOString()}`, limit: '1' }),
  ]);
  const latest = Math.max(...[...lastPost, ...lastReply].map(e => Date.parse(e.created_at)));
  if (!Number.isFinite(latest)) return { events: [], partial: false };
  // If activity is older than 24 hours, load exactly its most recent active day.
  const start = Math.min(end - 86400000, latest - 86400000);
  const range = `(created_at.gt.${new Date(start).toISOString()},created_at.lte.${new Date(end).toISOString()})`;
  const [posts, replies] = await Promise.all([
    rows<PostRow>(env, 'questions', { ...postFilter, select: POST_FIELDS, and: range, limit: '121' }),
    rows<ReplyRow>(env, 'answers', { ...replyFilter, select: REPLY_FIELDS, and: range, limit: '121' }),
  ]);
  return { events: await Promise.all([...posts.slice(0,120).map(postEvent), ...replies.slice(0,120).map(replyEvent)]), partial: posts.length > 120 || replies.length > 120 };
}
/** Recheck published citations using anonymous RLS before exposing saved text. */
export async function digestEvidenceStillPublic(env: DigestDatabaseConfig, id: string, revisions: Record<string, string>) {
  if (id === ARCHIVE_COMMUNITY) {
    const current = new Map((await snapshotEvents(new Set(Object.keys(revisions)))).map(e => [e.id, e.revision]));
    return Object.entries(revisions).every(([key, revision]) => current.get(key) === revision);
  }
  const ids = Object.keys(revisions); const current: DigestEvent[] = [];
  for (const kind of ['post', 'reply'] as const) {
    const selected = ids.filter(key => key.startsWith(`${kind}:`)).map(key => key.slice(kind.length + 1));
    for (let index = 0; index < selected.length; index += 20) {
      const filter = `in.(${selected.slice(index,index+20).join(',')})`;
      if (kind === 'post') current.push(...await Promise.all((await rows<PostRow>(env, 'questions', { select: POST_FIELDS, id: filter, community_id: `eq.${id}`, status: 'neq.archived', limit: '20' })).map(postEvent)));
      else current.push(...await Promise.all((await rows<ReplyRow>(env, 'answers', { select: REPLY_FIELDS, id: filter, 'questions.community_id': `eq.${id}`, 'questions.status': 'neq.archived', status: 'eq.active', limit: '20' })).map(replyEvent)));
    }
  }
  const byId = new Map(current.map(e => [e.id, e.revision]));
  return Object.entries(revisions).every(([key, revision]) => byId.get(key) === revision);
}
export function nextDigestRefresh(now: number) { return digestSlot(now) + DIGEST_INTERVAL + 5000; }
