import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = file => readFile(new URL(file, root), 'utf8');
const SANDBOX = "process.env.NEXT_PUBLIC_DEPLOYMENT_TARGET === 'development-sandbox'";

test('only the visa-central sandbox Worker carries the digest store', async () => {
  const config = JSON.parse(await read('wrangler.jsonc'));
  const sandbox = config.env.sandbox;
  assert.equal(sandbox.name, 'visathreads-sandbox');
  assert.equal(sandbox.main, './src/worker-dev.ts');
  assert.deepEqual(sandbox.durable_objects.bindings, [{ name: 'COMMUNITY_DIGESTS', class_name: 'CommunityDigests' }]);
  assert.deepEqual(sandbox.migrations, [{ tag: 'dev-community-digests-v1', new_sqlite_classes: ['CommunityDigests'] }]);
  for (const [name, value] of [['top level', config], ['development (visathreads.com)', config.env.development], ['production', config.env.production]]) {
    assert.equal(value.main ?? config.main, 'vinext/server/fetch-handler', name);
    assert.equal(value.durable_objects, undefined, name);
    assert.equal(value.migrations, undefined, name);
  }
  assert.match(await read('src/worker-dev.ts'), /export \{ CommunityDigests \} from '\.\/workers\/community-digests'/);
});

test('digest reads fail closed off visa-central and the dev database', async () => {
  const route = await read('src/app/api/dev-digests/[id]/route.ts');
  assert.match(route, /\['visa-central\.com','www\.visa-central\.com','localhost','127\.0\.0\.1'\]\.includes\(host\)/);
  assert.match(route, /NEXT_PUBLIC_DEPLOYMENT_TARGET !== 'development-sandbox'\) return Response\.json\(\{error:'Not found\.'\}, \{status:404/);
  const data = await read('src/lib/community-digest-data.ts');
  assert.match(data, /env\.NEXT_PUBLIC_SUPABASE_URL === DEV_DATABASE && env\.NEXT_PUBLIC_DEPLOYMENT_TARGET === 'development-sandbox'/);
  assert.match(data, /const DEV_DATABASE = 'https:\/\/ppdwysmeistjxzjpmxyk\.supabase\.co'/);
  assert.match(await read('src/app/us/en/c/archive-h1b-visa/page.tsx'), /NEXT_PUBLIC_DEPLOYMENT_TARGET !== 'development-sandbox'\) notFound\(\)/);
});

test('digest panels and links render only in the sandbox build', async () => {
  assert(( await read('src/components/CommunityPage.tsx')).includes(`{${SANDBOX} && <CommunityDigest communityId={community.id} />}`));
  assert(( await read('src/components/ExploreCommunities.tsx')).includes(`{${SANDBOX} && <Link href="/us/en/c/archive-h1b-visa"`));
});

test('the retired archive chat assistant stays out of main', async () => {
  for (const file of ['src/app/us/en/assistant/page.tsx', 'src/components/DevChat.tsx', 'src/app/api/dev-chat/route.ts']) await assert.rejects(read(file), { code: 'ENOENT' });
});
