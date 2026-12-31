# VisaThreads automation API (member API keys)

Lets a member's automation (n8n, a script) post, reply and like on VisaThreads,
and find, create, join and post in communities (groups), as that member,
without signing in through the browser.

## Keys

- Create in **Account → Settings → API Keys For Automation**
  (`https://visathreads.com/account?tab=settings#api-keys`). Up to 5 active keys.
- Format `vtk_` + 43 URL-safe characters. The full key is shown **once**. The
  Worker sends only SHA-256(key) to the database, which stores SHA-256 of that
  digest (`private.member_api_keys`), so a copy of the table cannot be used to
  post. The list shows the `vtk_xxxxxxxx…` prefix, name, created and last-used times.
- **Revoke** disables the key immediately; calls with it then get `403 revoked_key`.
- A key stops working while its member is banned, suspended, deleted, anonymous
  or unverified (`403 member_inactive`).
- The member must have accepted the current community policies on the website
  once; until then writes answer `403 policy_required`.

Everything a key does is the member's own action: it shows under their username
and runs the same database rules as the website (policy acknowledgement,
suspensions, per-minute limits, spam screening and review queue, group
membership, reputation, reply notifications). A member cannot like their own
post or reply.

## Endpoints

All requests: `Authorization: Bearer vtk_...`. Writes: `Content-Type: application/json`
and an optional `Idempotency-Key` (1–128 chars). Retrying with the same key returns
the original result (`"replayed": true`) and never writes twice.

| Method & path | Body | Success |
| --- | --- | --- |
| `GET /api/v1/me` | — | `200 { username, key: { label, prefix }, policy_accepted }`: use to test a credential |
| `POST /api/v1/posts` | `{ "title", "body", "visa_type"?, "tags"?, "post_kind"?, "experience_category"?, "community_id"? }` | `201 { id, type, url, replayed }` |
| `POST /api/v1/posts/{postId}/replies` | `{ "body" }` | `201 { id, post_id, type: "reply", url, replayed }` |
| `POST /api/v1/posts/{postId}/vote` | `{ "value": 1 }` (1 like, 0 remove, -1 downvote; default 1) | `200 { id, target: "post", value, score, replayed }` |
| `POST /api/v1/replies/{replyId}/vote` | `{ "value": 1 }` | `200 { id, target: "reply", value, score, replayed }` |

Fields:

- `title` 15–180 chars; `body` 30–10,000 chars (replies 20–10,000).
- `visa_type`: `H-1B`, `H-4`, `H-4 / EAD`, `B1/B2`, `F-1 / OPT`, `Family / spouse`, `General` (default), `Other`.
- `tags`: up to 5 strings, normalized like the website; topics are inferred when omitted.
- `post_kind`: `question` (default) or `experience`; experiences take
  `experience_category`: `Visa interview`, `Application & documents`,
  `Approval & timeline`, `Refusal & reapplication`, `Renewal & extension`,
  `Travel & arrival`, `Other` (default).
- `community_id`: post into a community the member has joined (or use
  `POST /api/v1/communities/{communityId}/posts`).
- `postId` / `replyId` are member-content UUIDs: the last part of
  `/questions/{postId}` or `/experiences/{postId}`, and `#answer-{replyId}` on a
  reply. Archived source threads (`apify-…` ids) cannot be replied to or voted
  on through the API yet.

### Communities (groups)

Communities are the website's groups (`/us/en/c/{slug}`). Reads accept the
community id or its address (`slug`); writes take the id.

| Method & path | Body / query | Success |
| --- | --- | --- |
| `GET /api/v1/communities` | `?q=&category=&country=&limit=&cursor=` | `200 { communities: [{ id, slug, name, description, country, category, member_count, joined, role, url }], next_cursor }` |
| `GET /api/v1/communities/mine` | same query | `200` same shape, only communities the member belongs to |
| `GET /api/v1/communities/{idOrSlug}` | — | `200 { id, slug, name, description, country, category, rules, member_count, created_at, joined, role, url }` |
| `GET /api/v1/communities/{idOrSlug}/posts` | `?cursor=` | `200 { community_id, slug, posts: [{ id, type, title, excerpt, author, visa_type, tags, score, reply_count, status, created_at, url }], next_cursor }` (20 per page, newest first) |
| `POST /api/v1/communities` | `{ "slug", "name", "description", "category"?, "country"?, "rules"? }` | `201 { id, slug, type: "community", role: "owner", url, replayed }` |
| `POST /api/v1/communities/{communityId}/join` | — | `200 { community_id, slug, joined: true, role, url, replayed }` |
| `POST /api/v1/communities/{communityId}/leave` | — | `200 { community_id, slug, joined: false, role: null, url, replayed }` |
| `POST /api/v1/communities/{communityId}/posts` | same body as `POST /api/v1/posts` | `201 { id, type, url, replayed }` |

- `slug`: 3–40 lowercase letters, numbers or single hyphens; must be unused.
  `name` 3–80 chars, `description` 20–500 chars, `country` 1–80 chars
  (default `United States`), `rules` up to 5 strings of 1–200 chars.
- `category`: `Work visas`, `Study`, `Family`, `Travel`, `Settlement`, `General` (default).
- The creator becomes the owner and a member. Owners cannot leave
  (`403 rejected`) until ownership is transferred on the website.
- Posting requires membership: join first, or the post answers
  `403 rejected` "Join this community before posting".
- Pass `next_cursor` back as `cursor` for the next page; `null` means the last page.
- Only public, active communities and non-archived posts are visible, the same
  as on the website when signed out. A banned member cannot rejoin.

### Errors

Body: `{ "error": { "code", "message" } }`.

| Status | Code | When |
| --- | --- | --- |
| 400 | `invalid_json` | Body is not a JSON object |
| 401 | `invalid_key` (+ `WWW-Authenticate: Bearer`) | Missing, malformed or unknown key |
| 403 | `revoked_key` / `member_inactive` / `policy_required` / `rejected` | Key revoked; account unavailable; policies not accepted; blocked by a community rule (message says which, e.g. closed post, spam screen, not a group member, own content) |
| 404 | `not_found` | Unknown endpoint, or the post/reply does not exist or is archived |
| 405 | `method_not_allowed` | Wrong method (`Allow` header names the right one) |
| 409 | `idempotency_conflict` | `Idempotency-Key` reused for a different request |
| 413 / 415 | `too_large` / `unsupported_media_type` | Body over 32 KB; not `application/json` |
| 422 | `invalid_request` / `invalid_idempotency_key` | Missing or invalid field (message names it) |
| 429 | `rate_limited` (+ `Retry-After` seconds) | See limits |
| 502 / 503 | `upstream_error` / `unavailable` | Database unreachable or API not enabled on this deployment; retry with the same `Idempotency-Key` |

### Limits

- 30 requests per minute per key (Cloudflare `MEMBER_API_LIMIT`).
- 300 requests per minute per client IP (`SECURITY_READ_LIMIT`, key
  `member-api:<ip>`), counting invalid keys. These answer 429 but never ban the
  IP, because n8n Cloud and similar services share outbound IPs.
- Per member per rolling hour, across all keys: 20 posts, 60 replies, 300 votes,
  3 community creations, 60 joins, 60 leaves (replays and reads do not count).
- The website's own limits also apply: 5 posts per 10 minutes, 30 replies per
  10 minutes, 120 votes per minute, 3 new communities per day, 30 joins or
  leaves per minute, and link/duplicate-text spam limits.

## n8n

1. **Credentials → New → Header Auth**: Name `Authorization`, Value `Bearer vtk_...`.
2. Test it with an HTTP Request node: `GET https://visathreads.com/api/v1/me`.
3. HTTP Request node for writes:
   - Method `POST`, URL as in the table above
   - Authentication: *Generic Credential Type → Header Auth* → the credential above
   - Send Headers: `Idempotency-Key` = `{{ $execution.id }}-{{ $itemIndex }}`
   - Send Body: JSON
   - Settings → Retry On Fail: on, 3 tries, 60000 ms wait (safe because of the
     `Idempotency-Key`). Turn on *Continue On Fail* if you want 4xx answers
     (401/403/404/409/422) to flow on instead of stopping the workflow.

Node JSON (paste into the n8n canvas, then pick your credential):

```json
{
  "nodes": [
    {
      "parameters": {
        "method": "POST",
        "url": "https://visathreads.com/api/v1/posts",
        "authentication": "genericCredentialType",
        "genericAuthType": "httpHeaderAuth",
        "sendHeaders": true,
        "headerParameters": { "parameters": [{ "name": "Idempotency-Key", "value": "={{ $execution.id }}-{{ $itemIndex }}-post" }] },
        "sendBody": true,
        "specifyBody": "json",
        "jsonBody": "={ \"title\": {{ JSON.stringify($json.title) }}, \"body\": {{ JSON.stringify($json.body) }}, \"visa_type\": \"H-1B\" }",
        "options": {}
      },
      "name": "VisaThreads: create post",
      "type": "n8n-nodes-base.httpRequest",
      "typeVersion": 4.2,
      "position": [0, 0],
      "retryOnFail": true,
      "maxTries": 3,
      "waitBetweenTries": 60000
    },
    {
      "parameters": {
        "method": "POST",
        "url": "=https://visathreads.com/api/v1/posts/{{ $json.post_id }}/replies",
        "authentication": "genericCredentialType",
        "genericAuthType": "httpHeaderAuth",
        "sendHeaders": true,
        "headerParameters": { "parameters": [{ "name": "Idempotency-Key", "value": "={{ $execution.id }}-{{ $itemIndex }}-reply" }] },
        "sendBody": true,
        "specifyBody": "json",
        "jsonBody": "={ \"body\": {{ JSON.stringify($json.reply) }} }",
        "options": {}
      },
      "name": "VisaThreads: reply",
      "type": "n8n-nodes-base.httpRequest",
      "typeVersion": 4.2,
      "position": [0, 200],
      "retryOnFail": true,
      "maxTries": 3,
      "waitBetweenTries": 60000
    },
    {
      "parameters": {
        "method": "POST",
        "url": "=https://visathreads.com/api/v1/posts/{{ $json.post_id }}/vote",
        "authentication": "genericCredentialType",
        "genericAuthType": "httpHeaderAuth",
        "sendBody": true,
        "specifyBody": "json",
        "jsonBody": "{ \"value\": 1 }",
        "options": {}
      },
      "name": "VisaThreads: like post",
      "type": "n8n-nodes-base.httpRequest",
      "typeVersion": 4.2,
      "position": [0, 400]
    }
  ],
  "connections": {}
}
```

curl:

```bash
curl -sS https://visathreads.com/api/v1/me -H "Authorization: Bearer $VISATHREADS_KEY"
```

```bash
curl -sS https://visathreads.com/api/v1/posts -H "Authorization: Bearer $VISATHREADS_KEY" -H 'Content-Type: application/json' -H 'Idempotency-Key: demo-1' --data '{"title":"H-1B stamping wait times in Hyderabad","body":"Has anyone booked an H-1B stamping slot in Hyderabad this month? How long did you wait?","visa_type":"H-1B"}'
```

```bash
curl -sS https://visathreads.com/api/v1/posts/$POST_ID/vote -H "Authorization: Bearer $VISATHREADS_KEY" -H 'Content-Type: application/json' --data '{"value":1}'
```

Communities: find or create one, join it, then post into it.

```bash
curl -sS "https://visathreads.com/api/v1/communities?q=h1b&category=Work%20visas" -H "Authorization: Bearer $VISATHREADS_KEY"
```

```bash
curl -sS https://visathreads.com/api/v1/communities -H "Authorization: Bearer $VISATHREADS_KEY" -H 'Content-Type: application/json' -H 'Idempotency-Key: group-1' --data '{"slug":"h1b-hyderabad-stamping","name":"H-1B Hyderabad stamping","description":"Slot availability and interview experiences at the Hyderabad consulate.","category":"Work visas","rules":["No personal data","Be kind"]}'
```

```bash
curl -sS -X POST https://visathreads.com/api/v1/communities/$COMMUNITY_ID/join -H "Authorization: Bearer $VISATHREADS_KEY"
```

```bash
curl -sS https://visathreads.com/api/v1/communities/$COMMUNITY_ID/posts -H "Authorization: Bearer $VISATHREADS_KEY" -H 'Content-Type: application/json' -H 'Idempotency-Key: group-post-1' --data '{"title":"Hyderabad slots opened for January","body":"New H-1B stamping slots appeared this morning for the second week of January.","visa_type":"H-1B"}'
```

```bash
curl -sS https://visathreads.com/api/v1/communities/h1b-hyderabad-stamping/posts -H "Authorization: Bearer $VISATHREADS_KEY"
```

## How it works / files

- `supabase/migrations/20261215120000_member_api_keys.sql`: `private.member_api_keys`,
  `private.member_api_requests`, `create/list/revoke_member_api_key` (members),
  `private.api_perform` and `public.api_act(p_key_hash, p_idempotency_key, p_action, p_payload)`
  (granted to `anon` only). `api_act` sets the member's JWT claims for the
  write, so every trigger sees `auth.uid()` as the member, and re-checks the
  row-level-security conditions (author, open and visible parent, visible vote target).
- `supabase/migrations/20261231120000_member_api_communities.sql`: community
  actions. Creation, join and leave call the website's own
  `private.create_public_community`, `join_public_community` and
  `leave_public_community`; reads run in `private.api_read`, which applies the
  signed-out site's visibility (public, active communities; non-archived posts).
- `src/lib/member-api-server.ts` + `src/app/api/v1/[...path]/route.ts`: the
  endpoints. The Worker uses only the publishable key; no service-role key.
- `src/components/AccountApiKeys.tsx`: the settings panel.
- `wrangler.jsonc`: `MEMBER_API_LIMIT` rate-limit binding in every env.
- Tests: `node --test scripts/test-member-api.mjs`.

Release order: apply the migration first (the panel shows "not available yet"
and the API answers 503 until then), then deploy the Worker, which adds the
`MEMBER_API_LIMIT` binding.
