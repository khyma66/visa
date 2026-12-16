-- Per-member API keys for automation (n8n, scripts): post, reply and vote as
-- the member who owns the key.
--
-- * Keys look like vtk_<43 url-safe chars> (32 random bytes). The plaintext is
--   returned once, at creation, and never stored. The site's Worker sends
--   SHA-256(key); the table stores SHA-256 of THAT digest, so a copy of the
--   table is not enough to call api_act.
-- * Members create, list and revoke their own keys (at most 5 active).
-- * The Worker calls public.api_act(hash, idempotency_key, action, payload)
--   with the publishable key only (role anon). api_act resolves the key to its
--   member, checks the key and the account, then sets the member's JWT claims
--   for the rest of the call and writes to questions / answers / votes. Every
--   existing trigger then sees auth.uid() = the member: policy acknowledgement,
--   suspensions, per-member rate limits, spam screening, community membership,
--   reputation and notifications behave exactly as for the browser.
-- * api_act is SECURITY DEFINER, so it re-checks what row-level security
--   checks for browser writes: author is the member, a reply's parent is open
--   and visible, a voted post or reply is visible.
-- * Hourly caps per member across all keys: 20 posts, 60 replies, 300 votes
--   (replays do not count), on top of the existing per-minute triggers.
--
-- Tables live in the private schema, which PostgREST does not expose.

create table private.member_api_keys (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  label text not null check (char_length(label) between 1 and 60),
  prefix text not null check (prefix ~ '^vtk_[A-Za-z0-9_-]{8}$'),
  key_hash bytea not null unique check (octet_length(key_hash) = 32),
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index member_api_keys_active_owner on private.member_api_keys(owner_id) where revoked_at is null;
alter table private.member_api_keys enable row level security;
revoke all on private.member_api_keys from public, anon, authenticated;

-- One row per successful API write: audit trail, idempotent replays and the
-- hourly caps. target_id has no foreign key on purpose, so deleting content
-- does not reset a member's limit.
create table private.member_api_requests (
  owner_id uuid not null references auth.users(id) on delete cascade,
  request_id uuid not null,
  key_id uuid not null references private.member_api_keys(id) on delete cascade,
  action text not null check (action in ('post','reply','vote')),
  payload_hash text not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  primary key (owner_id, request_id)
);
create index member_api_requests_recent on private.member_api_requests(owner_id, action, created_at);
alter table private.member_api_requests enable row level security;
revoke all on private.member_api_requests from public, anon, authenticated;

-- Not deleted, not banned, not anonymous, with a confirmed email or phone, and
-- not suspended from the community.
create function private.api_member_active(p_member uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select 1 from auth.users u where u.id = p_member
    and u.deleted_at is null and not coalesce(u.is_anonymous, false)
    and (u.banned_until is null or u.banned_until <= now())
    and (u.email_confirmed_at is not null or u.phone_confirmed_at is not null))
  and not exists(select 1 from private.community_suspensions s where s.user_id = p_member)
$$;
revoke all on function private.api_member_active(uuid) from public, anon, authenticated;

create function private.api_key_owner()
returns uuid language plpgsql stable security definer set search_path = '' as $$
declare member uuid := auth.uid();
begin
  if member is null or coalesce((auth.jwt()->>'is_anonymous')::boolean, false)
     or not private.api_member_active(member) then
    raise exception 'A verified account is required to manage API keys' using errcode = '42501';
  end if;
  return member;
end $$;
revoke all on function private.api_key_owner() from public, anon, authenticated;

create function public.create_member_api_key(p_label text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  member uuid := private.api_key_owner();
  label text := regexp_replace(btrim(coalesce(p_label, '')), '\s+', ' ', 'g');
  token text;
  created private.member_api_keys%rowtype;
begin
  if char_length(label) not between 1 and 60 or label ~ '[[:cntrl:]]' then
    raise exception 'Name your key in 1 to 60 characters' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('visathreads-api-keys:' || member::text, 0));
  if (select count(*) from private.member_api_keys where owner_id = member and revoked_at is null) >= 5 then
    raise exception 'You already have 5 active keys. Revoke one to create another.' using errcode = '54000';
  end if;
  token := 'vtk_' || rtrim(translate(encode(extensions.gen_random_bytes(32), 'base64'), '+/', '-_'), '=');
  insert into private.member_api_keys(owner_id, label, prefix, key_hash)
    values (member, label, left(token, 12), sha256(sha256(convert_to(token, 'UTF8'))))
    returning * into created;
  return jsonb_build_object('id', created.id, 'label', created.label, 'prefix', created.prefix,
    'created_at', created.created_at, 'last_used_at', null, 'token', token);
end $$;
revoke all on function public.create_member_api_key(text) from public, anon;
grant execute on function public.create_member_api_key(text) to authenticated;

create function public.list_member_api_keys()
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', k.id, 'label', k.label, 'prefix', k.prefix,
    'created_at', k.created_at, 'last_used_at', k.last_used_at) order by k.created_at desc), '[]'::jsonb)
  from private.member_api_keys k
  where k.owner_id = private.api_key_owner() and k.revoked_at is null
$$;
revoke all on function public.list_member_api_keys() from public, anon;
grant execute on function public.list_member_api_keys() to authenticated;

create function public.revoke_member_api_key(p_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare member uuid := private.api_key_owner();
begin
  update private.member_api_keys set revoked_at = now()
    where id = p_id and owner_id = member and revoked_at is null;
  return found;
end $$;
revoke all on function public.revoke_member_api_key(uuid) from public, anon;
grant execute on function public.revoke_member_api_key(uuid) to authenticated;

-- Writes one action as p_member. Runs inside api_act's claims; raises on any
-- invalid input with errcode 22023 (bad request) or 42501/P0002 (unavailable).
create function private.api_perform(p_member uuid, p_request uuid, p_action text, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_title text; v_body text; v_visa text; v_kind text; v_category text; v_community uuid;
  v_tags text[]; v_target uuid; v_value integer; v_vote_kind text; v_score integer; v_id uuid;
  v_status text;
begin
  if p_action = 'post' then
    v_title := btrim(coalesce(p_payload->>'title', ''));
    v_body := btrim(coalesce(p_payload->>'body', ''));
    v_visa := coalesce(nullif(btrim(p_payload->>'visa_type'), ''), 'General');
    v_kind := coalesce(nullif(p_payload->>'post_kind', ''), 'question');
    v_category := nullif(btrim(p_payload->>'experience_category'), '');
    if char_length(v_title) not between 15 and 180 then
      raise exception 'title must be 15 to 180 characters' using errcode = '22023'; end if;
    if char_length(v_body) not between 30 and 10000 then
      raise exception 'body must be 30 to 10,000 characters' using errcode = '22023'; end if;
    if v_visa not in ('H-1B','H-4','H-4 / EAD','B1/B2','F-1 / OPT','Family / spouse','General','Other') then
      raise exception 'visa_type must be one of: H-1B, H-4, H-4 / EAD, B1/B2, F-1 / OPT, Family / spouse, General, Other' using errcode = '22023'; end if;
    if v_kind not in ('question','experience') then
      raise exception 'post_kind must be question or experience' using errcode = '22023'; end if;
    if v_kind = 'question' then v_category := null;
    elsif v_category is null then v_category := 'Other';
    elsif v_category not in ('Visa interview','Application & documents','Approval & timeline',
      'Refusal & reapplication','Renewal & extension','Travel & arrival','Other') then
      raise exception 'experience_category is not supported' using errcode = '22023'; end if;
    if p_payload ? 'tags' and jsonb_typeof(p_payload->'tags') <> 'array' then
      raise exception 'tags must be an array of strings' using errcode = '22023'; end if;
    select coalesce(array_agg(distinct t) filter (where t <> ''), '{}') into v_tags from (
      select left(regexp_replace(lower(btrim(value)), '[^a-z0-9-]+', '-', 'g'), 40) t
      from jsonb_array_elements_text(coalesce(p_payload->'tags', '[]'::jsonb)) limit 5) s;
    if p_payload ? 'community_id' and nullif(p_payload->>'community_id', '') is not null then
      begin v_community := (p_payload->>'community_id')::uuid;
      exception when invalid_text_representation then
        raise exception 'community_id must be a group id' using errcode = '22023'; end;
    end if;
    insert into public.questions(id, author_id, title, body, destination_country, visa_type, tags,
      post_kind, experience_category, community_id)
      values (p_request, p_member, v_title, v_body, 'United States', v_visa, v_tags,
      v_kind, v_category, v_community)
      returning id into v_id;
    return jsonb_build_object('id', v_id, 'type', v_kind,
      'url', case when v_kind = 'experience' then '/experiences/' else '/questions/' end || v_id);

  elsif p_action = 'reply' then
    begin v_target := (p_payload->>'post_id')::uuid;
    exception when invalid_text_representation then v_target := null; end;
    if v_target is null then raise exception 'post_id must be a VisaThreads member post id' using errcode = '22023'; end if;
    v_body := btrim(coalesce(p_payload->>'body', ''));
    if char_length(v_body) not between 20 and 10000 then
      raise exception 'body must be 20 to 10,000 characters' using errcode = '22023'; end if;
    select q.status, q.post_kind into v_status, v_kind from public.questions q
      where q.id = v_target and (q.community_id is null or exists(select 1 from public.communities c
        where c.id = q.community_id and c.is_public is true and c.is_active is true));
    if v_status is null or v_status = 'archived' then raise exception 'Post not found' using errcode = 'P0002'; end if;
    if v_status <> 'open' then raise exception 'This post is closed to new replies' using errcode = '42501'; end if;
    insert into public.answers(id, question_id, author_id, body) values (p_request, v_target, p_member, v_body)
      returning id into v_id;
    return jsonb_build_object('id', v_id, 'post_id', v_target, 'type', 'reply',
      'url', case when v_kind = 'experience' then '/experiences/' else '/questions/' end || v_target || '#answer-' || v_id);

  elsif p_action = 'vote' then
    begin v_target := (p_payload->>'id')::uuid;
    exception when invalid_text_representation then v_target := null; end;
    v_vote_kind := coalesce(p_payload->>'target', '');
    if v_target is null or v_vote_kind not in ('post','reply') then
      raise exception 'Give target (post or reply) and a member content id' using errcode = '22023'; end if;
    if coalesce(jsonb_typeof(p_payload->'value'), '') <> 'number' or coalesce(p_payload->>'value', '') not in ('-1','0','1') then
      raise exception 'value must be 1 (like), 0 (remove) or -1' using errcode = '22023'; end if;
    v_value := (p_payload->>'value')::integer;
    if v_vote_kind = 'post' then
      perform 1 from public.questions q where q.id = v_target and q.status <> 'archived'
        and (q.community_id is null or exists(select 1 from public.communities c
          where c.id = q.community_id and c.is_public is true and c.is_active is true));
    else
      perform 1 from public.answers a join public.questions q on q.id = a.question_id
        where a.id = v_target and a.status = 'active' and q.status <> 'archived'
        and (q.community_id is null or exists(select 1 from public.communities c
          where c.id = q.community_id and c.is_public is true and c.is_active is true));
    end if;
    if not found then raise exception '% not found', initcap(v_vote_kind) using errcode = 'P0002'; end if;
    v_score := public.set_native_vote(case when v_vote_kind = 'post' then 'question' else 'answer' end,
      v_target, v_value, p_member);
    return jsonb_build_object('id', v_target, 'target', v_vote_kind, 'value', v_value, 'score', v_score);
  end if;
  raise exception 'Unknown action' using errcode = '22023';
end $$;
revoke all on function private.api_perform(uuid, uuid, text, jsonb) from public, anon, authenticated;

-- Called by the Worker with the publishable key (role anon). Every outcome is
-- returned as {ok, ...}; nothing is raised, so key bookkeeping commits while a
-- rejected write is rolled back by its own subtransaction.
create function public.api_act(p_key_hash text, p_idempotency_key text, p_action text, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  k private.member_api_keys%rowtype;
  v_request uuid;
  v_hash text;
  prior private.member_api_requests%rowtype;
  recent integer;
  oldest timestamptz;
  cap integer;
  result jsonb;
  failure jsonb;
  claims text;
  username text;
  saved_sub text := current_setting('request.jwt.claim.sub', true);
  saved_role text := current_setting('request.jwt.claim.role', true);
  saved_claim text := current_setting('request.jwt.claim', true);
  saved_claims text := current_setting('request.jwt.claims', true);
  err_state text; err_message text;
begin
  if p_key_hash is null or p_key_hash !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('ok', false, 'error', 'invalid_key');
  end if;
  select * into k from private.member_api_keys where key_hash = sha256(decode(p_key_hash, 'hex'));
  if not found then return jsonb_build_object('ok', false, 'error', 'invalid_key'); end if;
  if k.revoked_at is not null then return jsonb_build_object('ok', false, 'error', 'revoked_key'); end if;
  if not private.api_member_active(k.owner_id) then return jsonb_build_object('ok', false, 'error', 'member_inactive'); end if;

  if p_action = 'me' then
    update private.member_api_keys set last_used_at = now() where id = k.id;
    select p.username into username from public.profiles p where p.id = k.owner_id;
    return jsonb_build_object('ok', true, 'result', jsonb_build_object('username', username,
      'key', jsonb_build_object('label', k.label, 'prefix', k.prefix),
      'policy_accepted', exists(select 1 from public.policy_acceptances a where a.user_id = k.owner_id
        and a.policy_version in ('2026-11-02-preview-v3','2026-11-05-preview-v4'))));
  end if;
  if p_action is null or p_action not in ('post','reply','vote') or p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    return jsonb_build_object('ok', false, 'error', 'invalid_request', 'message', 'Unknown action or body');
  end if;
  if p_idempotency_key is not null and (char_length(p_idempotency_key) not between 1 and 128
     or p_idempotency_key ~ '[[:cntrl:]]') then
    return jsonb_build_object('ok', false, 'error', 'invalid_idempotency_key');
  end if;

  -- Idempotency keys are scoped to the member, so a retry through a rotated key
  -- still finds the same write.
  v_hash := md5(p_action || ':' || p_payload::text);
  v_request := case when p_idempotency_key is null then gen_random_uuid()
    else md5('visathreads-api:' || k.owner_id::text || ':' || p_idempotency_key)::uuid end;
  perform pg_advisory_xact_lock(hashtextextended('visathreads-api:' || k.owner_id::text, 0));
  select * into prior from private.member_api_requests r where r.owner_id = k.owner_id and r.request_id = v_request;
  if found then
    if prior.payload_hash <> v_hash then return jsonb_build_object('ok', false, 'error', 'idempotency_conflict'); end if;
    return jsonb_build_object('ok', true, 'replayed', true, 'result', prior.result);
  end if;

  cap := case p_action when 'post' then 20 when 'reply' then 60 else 300 end;
  select count(*), min(r.created_at) into recent, oldest from private.member_api_requests r
    where r.owner_id = k.owner_id and r.action = p_action and r.created_at > now() - interval '1 hour';
  if recent >= cap then
    return jsonb_build_object('ok', false, 'error', 'rate_limited',
      'retry_after', greatest(1, ceil(extract(epoch from oldest + interval '1 hour' - now())))::integer);
  end if;

  claims := jsonb_build_object('sub', k.owner_id, 'role', 'authenticated', 'aud', 'authenticated',
    'is_anonymous', false, 'amr', jsonb_build_array(jsonb_build_object('method', 'api_key',
    'timestamp', extract(epoch from now())::bigint)))::text;
  begin
    perform set_config('request.jwt.claim.sub', k.owner_id::text, true);
    perform set_config('request.jwt.claim.role', 'authenticated', true);
    perform set_config('request.jwt.claim', claims, true);
    perform set_config('request.jwt.claims', claims, true);
    result := private.api_perform(k.owner_id, v_request, p_action, p_payload);
  exception when others then
    get stacked diagnostics err_state = returned_sqlstate, err_message = message_text;
    failure := jsonb_build_object('ok', false,
      'error', case
        when err_state = 'P0002' then 'not_found'
        when err_state in ('22023','23514','22001','22P02') then 'invalid_request'
        when err_message ilike 'too many requests%' or err_message ilike '%wait ten minutes%' then 'rate_limited'
        when err_message ilike 'please review and acknowledge%' then 'policy_required'
        when err_state = '23505' then 'idempotency_conflict'
        else 'rejected' end,
      'message', case
        when err_state = '23514' then 'The content does not meet the post requirements'
        when err_state in ('22023','P0002','42501','P0001') then left(err_message, 300)
        else 'The request could not be completed' end);
  end;
  perform set_config('request.jwt.claim.sub', coalesce(saved_sub, ''), true);
  perform set_config('request.jwt.claim.role', coalesce(saved_role, ''), true);
  perform set_config('request.jwt.claim', coalesce(saved_claim, ''), true);
  perform set_config('request.jwt.claims', coalesce(saved_claims, ''), true);
  update private.member_api_keys set last_used_at = now() where id = k.id;
  if failure is not null then return failure; end if;

  insert into private.member_api_requests(owner_id, request_id, key_id, action, payload_hash, result)
    values (k.owner_id, v_request, k.id, p_action, v_hash, result);
  return jsonb_build_object('ok', true, 'replayed', false, 'result', result);
end $$;
revoke all on function public.api_act(text, text, text, jsonb) from public, authenticated;
grant execute on function public.api_act(text, text, text, jsonb) to anon;

notify pgrst, 'reload schema';
