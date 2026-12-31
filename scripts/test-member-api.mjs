import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const url = s => 'data:text/javascript;base64,' + Buffer.from(s).toString('base64');
const compile = async path => ts.transpileModule(await readFile(new URL(path, import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
let source = await compile('../src/lib/member-api-server.ts');
source = source.replace("'./tagging'", JSON.stringify(url("export const normalizeTags=v=>[...new Set(v.map(t=>t.trim().toLowerCase().replace(/[^a-z0-9-]+/g,'-')).filter(Boolean))].slice(0,5);")));
const { handleMemberApi, resolveRoute, keyHash } = await import(url(source));

const key = 'vtk_' + 'A'.repeat(43);
const post = '11111111-1111-4111-8111-111111111111';
const pass = { limit: async () => ({ success: true }) };
const deny = { limit: async () => ({ success: false }) };
const env = { MEMBER_API_LIMIT: pass, SECURITY_READ_LIMIT: pass };
process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'publishable-test';
const req = (path, { method = 'POST', body, headers = {} } = {}) => new Request(`https://visathreads.com/api/v1/${path}`, {
  method, headers: { 'cf-connecting-ip': '192.0.2.1', authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
  ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
});
const segments = path => path.split('/');
const fake = answer => { const calls = []; const fetcher = async (target, init) => { calls.push({ target, init, body: JSON.parse(init.body) }); return typeof answer === 'function' ? answer() : Response.json(answer); }; return { calls, fetcher }; };

test('routes map to actions and reject malformed ids', () => {
  assert.equal(resolveRoute(['me']).action, 'me');
  assert.equal(resolveRoute(['posts']).action, 'post');
  assert.equal(resolveRoute(['posts', post, 'replies']).action, 'reply');
  assert.equal(resolveRoute(['posts', post, 'vote']).action, 'vote');
  assert.equal(resolveRoute(['replies', post, 'vote']).action, 'vote');
  assert.equal(resolveRoute(['posts', 'apify-abc', 'replies']), null);
  assert.equal(resolveRoute(['posts', post, 'replies', 'x']), null);
  assert.equal(resolveRoute(['replies', post, 'replies']), null);
  assert.equal(resolveRoute(['admin']), null);
});

test('a post is sent as the hashed key with normalized tags and returns an absolute url', async () => {
  const { calls, fetcher } = fake({ ok: true, replayed: false, result: { id: post, type: 'question', url: `/questions/${post}` } });
  const response = await handleMemberApi(req('posts', { body: { title: 'A clear H-1B title here', body: 'x'.repeat(40), tags: [' H-1B Stamping ', 3], extra: 'dropped' }, headers: { 'idempotency-key': 'run-1' } }), ['posts'], env, fetcher);
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { id: post, type: 'question', url: `https://visathreads.com/questions/${post}`, replayed: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, 'https://example.supabase.co/rest/v1/rpc/api_act');
  assert.equal(calls[0].init.headers.apikey, 'publishable-test');
  assert.equal(calls[0].body.p_key_hash, await keyHash(key));
  assert.notEqual(calls[0].body.p_key_hash, key, 'The plaintext key never leaves the Worker');
  assert.equal(calls[0].body.p_idempotency_key, 'run-1');
  assert.equal(calls[0].body.p_action, 'post');
  assert.deepEqual(calls[0].body.p_payload.tags, ['h-1b-stamping']);
  assert.equal('extra' in calls[0].body.p_payload, false);
});

test('replies and votes carry the path id; votes default to a like', async () => {
  const { calls, fetcher } = fake({ ok: true, replayed: true, result: { id: post, target: 'post', value: 1, score: 4 } });
  const vote = await handleMemberApi(req(`posts/${post}/vote`), segments(`posts/${post}/vote`), env, fetcher);
  assert.equal(vote.status, 200);
  assert.deepEqual(calls[0].body.p_payload, { target: 'post', id: post, value: 1 });
  assert.equal((await vote.json()).replayed, true);
  await handleMemberApi(req(`replies/${post}/vote`, { body: { value: 0 } }), segments(`replies/${post}/vote`), env, fetcher);
  assert.deepEqual(calls[1].body.p_payload, { target: 'reply', id: post, value: 0 });
  await handleMemberApi(req(`posts/${post}/replies`, { body: { body: 'reply text that is long enough', post_id: 'ignored' } }), segments(`posts/${post}/replies`), env, fetcher);
  assert.deepEqual(calls[2].body.p_payload, { post_id: post, body: 'reply text that is long enough' });
  const replay = await handleMemberApi(req(`posts/${post}/replies`, { body: { body: 'reply text that is long enough' } }), segments(`posts/${post}/replies`), env, fake({ ok: true, replayed: true, result: { id: post } }).fetcher);
  assert.equal(replay.status, 200, 'A replayed write answers 200, not 201');
});

test('bad keys, methods, bodies and limits stop before the database', async () => {
  const { calls, fetcher } = fake({ ok: true, result: {} });
  const missing = await handleMemberApi(req('posts', { body: {}, headers: { authorization: '' } }), ['posts'], env, fetcher);
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get('www-authenticate'), 'Bearer');
  assert.equal((await handleMemberApi(req('posts', { body: {}, headers: { authorization: 'Bearer hck_' + 'A'.repeat(43) } }), ['posts'], env, fetcher)).status, 401);
  const wrong = await handleMemberApi(req('posts', { method: 'GET' }), ['posts'], env, fetcher);
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get('allow'), 'POST');
  assert.equal((await handleMemberApi(req('nope'), ['nope'], env, fetcher)).status, 404);
  assert.equal((await handleMemberApi(req('posts', { body: '{}', headers: { 'content-type': 'text/plain' } }), ['posts'], env, fetcher)).status, 415);
  assert.equal((await handleMemberApi(req('posts', { body: '[1]' }), ['posts'], env, fetcher)).status, 400);
  assert.equal((await handleMemberApi(req('posts', { body: '{bad' }), ['posts'], env, fetcher)).status, 400);
  assert.equal((await handleMemberApi(req('posts', { body: JSON.stringify({ body: 'x'.repeat(33 * 1024) }) }), ['posts'], env, fetcher)).status, 413);
  const limited = await handleMemberApi(req('posts', { body: {} }), ['posts'], { ...env, MEMBER_API_LIMIT: deny }, fetcher);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
  assert.equal((await handleMemberApi(req('posts', { body: {} }), ['posts'], { ...env, SECURITY_READ_LIMIT: deny }, fetcher)).status, 429);
  assert.equal((await handleMemberApi(req('posts', { body: {} }), ['posts'], { SECURITY_READ_LIMIT: pass }, fetcher)).status, 503);
  assert.equal(calls.length, 0);
});

test('database outcomes map to documented statuses without leaking internals', async () => {
  const cases = [
    [{ ok: false, error: 'invalid_key' }, 401], [{ ok: false, error: 'revoked_key' }, 403], [{ ok: false, error: 'member_inactive' }, 403],
    [{ ok: false, error: 'policy_required' }, 403], [{ ok: false, error: 'rejected', message: 'This post is closed to new replies' }, 403],
    [{ ok: false, error: 'not_found' }, 404], [{ ok: false, error: 'idempotency_conflict' }, 409],
    [{ ok: false, error: 'invalid_request', message: 'title must be 15 to 180 characters' }, 422], [{ ok: false, error: 'something_new' }, 403],
  ];
  for (const [answer, status] of cases) {
    const response = await handleMemberApi(req('posts', { body: {} }), ['posts'], env, fake(answer).fetcher);
    assert.equal(response.status, status, answer.error);
    const { error } = await response.json();
    assert.ok(error.code && error.message, answer.error);
    if (answer.message) assert.equal(error.message, answer.message);
  }
  const limited = await handleMemberApi(req('posts', { body: {} }), ['posts'], env, fake({ ok: false, error: 'rate_limited', retry_after: 120 }).fetcher);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '120');
  assert.equal((await handleMemberApi(req('posts', { body: {} }), ['posts'], env, fake(() => new Response('{}', { status: 404 })).fetcher)).status, 503, 'Missing migration answers 503');
  assert.equal((await handleMemberApi(req('posts', { body: {} }), ['posts'], env, fake(() => new Response('{}', { status: 500 })).fetcher)).status, 502);
  assert.equal((await handleMemberApi(req('posts', { body: {} }), ['posts'], env, fake(() => { throw new Error('down'); }).fetcher)).status, 502);
  const me = await handleMemberApi(req('me', { method: 'GET' }), ['me'], env, fake({ ok: true, result: { username: 'member', policy_accepted: true } }).fetcher);
  assert.equal(me.status, 200);
  assert.deepEqual(await me.json(), { username: 'member', policy_accepted: true });
});

test('the migration keeps keys private and exposes api_act only to the Worker role', async () => {
  const sql = await readFile(new URL('../supabase/migrations/20261215120000_member_api_keys.sql', import.meta.url), 'utf8');
  assert.match(sql, /create table private\.member_api_keys/);
  assert.match(sql, /revoke all on private\.member_api_keys from public, anon, authenticated/);
  assert.match(sql, /grant execute on function public\.api_act\(text, text, text, jsonb\) to anon;/);
  assert.match(sql, /revoke all on function public\.api_act\(text, text, text, jsonb\) from public, authenticated;/);
  assert.match(sql, /revoke all on function private\.api_perform\(uuid, uuid, text, jsonb\) from public, anon, authenticated;/);
  for (const name of ['create_member_api_key(text)', 'list_member_api_keys()', 'revoke_member_api_key(uuid)']) {
    assert.ok(sql.includes(`grant execute on function public.${name} to authenticated;`), name);
    assert.ok(sql.includes(`revoke all on function public.${name} from public, anon;`), name);
  }
  assert.match(sql, /sha256\(sha256\(convert_to\(token, 'UTF8'\)\)\)/, 'Only a hash of the key digest is stored');
  const panel = await readFile(new URL('../src/components/AccountClient.tsx', import.meta.url), 'utf8');
  assert.match(panel, /<AccountApiKeys \/>/);
  const wrangler = await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  assert.equal(wrangler.match(/"name":"MEMBER_API_LIMIT"/g)?.length, 4, 'Every environment has the per-key limit');
});

const group = '22222222-2222-4222-8222-222222222222';
test('community routes map methods, ids and addresses', () => {
  assert.equal(resolveRoute(['communities'], 'GET').action, 'communities');
  assert.equal(resolveRoute(['communities'], 'POST').action, 'community_create');
  assert.equal(resolveRoute(['communities', 'mine'], 'GET').action, 'my_communities');
  assert.equal(resolveRoute(['communities', 'h1b-stamping'], 'GET').action, 'community');
  assert.equal(resolveRoute(['communities', group, 'posts'], 'GET').action, 'community_posts');
  assert.equal(resolveRoute(['communities', group, 'posts'], 'POST').action, 'post');
  assert.equal(resolveRoute(['communities', group, 'join'], 'POST').action, 'community_join');
  assert.equal(resolveRoute(['communities', group, 'leave'], 'POST').action, 'community_leave');
  // Writes take the stable id only; addresses are for reads.
  assert.equal(resolveRoute(['communities', 'h1b-stamping', 'join'], 'POST'), null);
  assert.equal(resolveRoute(['communities', 'h1b-stamping', 'posts'], 'POST'), null);
  assert.equal(resolveRoute(['communities', 'Bad_Slug!'], 'GET'), null);
  assert.equal(resolveRoute(['communities', group, 'members'], 'GET'), null);
});

test('posting into a community forces the path id over any body community_id', async () => {
  const { calls, fetcher } = fake({ ok: true, replayed: false, result: { id: post, type: 'question', url: `/questions/${post}` } });
  const response = await handleMemberApi(req(`communities/${group}/posts`, { body: { title: 'A clear H-1B title here', body: 'x'.repeat(40), community_id: post } }), ['communities', group, 'posts'], env, fetcher);
  assert.equal(response.status, 201);
  assert.equal(calls[0].body.p_action, 'post');
  assert.equal(calls[0].body.p_payload.community_id, group);
});

test('community reads pass query filters and make list urls absolute', async () => {
  const { calls, fetcher } = fake({ ok: true, result: { communities: [{ id: group, slug: 'h1b', url: '/us/en/c/h1b' }], next_cursor: 'h1b' } });
  const response = await handleMemberApi(req('communities?q=h1b&category=Work%20visas&limit=5&ignored=1', { method: 'GET' }), ['communities'], env, fetcher);
  assert.equal(response.status, 200);
  assert.deepEqual(calls[0].body.p_payload, { q: 'h1b', category: 'Work visas', limit: '5' });
  const json = await response.json();
  assert.equal(json.communities[0].url, 'https://visathreads.com/us/en/c/h1b');
  assert.equal(json.next_cursor, 'h1b');
  assert.equal(json.replayed, undefined);
});

test('creating, joining and leaving report status and replays', async () => {
  const created = fake({ ok: true, replayed: false, result: { id: group, slug: 'h1b', url: '/us/en/c/h1b' } });
  const response = await handleMemberApi(req('communities', { body: { slug: 'h1b', name: 'H1B', description: 'd'.repeat(30), rules: ['Be kind'], owner: 'x' } }), ['communities'], env, created.fetcher);
  assert.equal(response.status, 201);
  assert.deepEqual(created.calls[0].body.p_payload, { slug: 'h1b', name: 'H1B', description: 'd'.repeat(30), rules: ['Be kind'] });
  const joined = fake({ ok: true, replayed: true, result: { community_id: group, joined: true } });
  const join = await handleMemberApi(req(`communities/${group}/join`), ['communities', group, 'join'], env, joined.fetcher);
  assert.equal(join.status, 200);
  assert.equal((await join.json()).replayed, true);
  const wrong = await handleMemberApi(req(`communities/${group}/join`, { method: 'GET' }), ['communities', group, 'join'], env, joined.fetcher);
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get('allow'), 'POST');
  const both = await handleMemberApi(req('communities', { method: 'DELETE' }), ['communities'], env, joined.fetcher);
  assert.equal(both.headers.get('allow'), 'GET, POST');
});
