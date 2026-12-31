-- Member API: communities (groups). Lets a member's automation list, read,
-- create, join and leave public communities and read a community's posts.
-- Posting into a community stays the existing 'post' action with community_id
-- (the Worker also exposes POST /api/v1/communities/{id}/posts).
--
-- * Creation, join and leave call the same private functions as the website,
--   so their validation, daily limits, suspension and ban checks all apply.
-- * New hourly caps per member across keys: 3 community creations,
--   60 joins and 60 leaves. Reads are not recorded; the Worker rate-limits them.
-- * Reads apply the anonymous site's visibility: only public, active
--   communities and their non-archived posts.

alter table private.member_api_requests drop constraint member_api_requests_action_check;
alter table private.member_api_requests add constraint member_api_requests_action_check
  check (action in ('post','reply','vote','community_create','community_join','community_leave'));

-- Read-only actions. Runs as owner, so it applies the same visibility as the
-- public site itself: public, active communities and non-archived posts only.
create function private.api_read(p_member uuid, p_action text, p_payload jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_query text := lower(btrim(coalesce(p_payload->>'q', '')));
  v_category text := coalesce(nullif(btrim(p_payload->>'category'), ''), '');
  v_country text := lower(btrim(coalesce(p_payload->>'country', '')));
  v_after text := nullif(btrim(coalesce(p_payload->>'cursor', '')), '');
  v_limit integer;
  v_community uuid; v_slug text;
  v_before_time timestamptz; v_before_id uuid;
  rows jsonb; v_more boolean; v_next text; v_row public.communities%rowtype; v_role text;
begin
  if p_action in ('communities', 'my_communities') then
    if coalesce(p_payload->>'limit', '') !~ '^([0-9]{1,3})?$' then raise exception 'limit must be 1 to 24' using errcode = '22023'; end if;
    v_limit := least(greatest(coalesce(nullif(p_payload->>'limit', '')::integer, 24), 1), 24);
    if char_length(v_query) > 80 or char_length(v_country) > 80 then
      raise exception 'Search terms must be at most 80 characters' using errcode = '22023'; end if;
    if v_category <> '' and v_category not in ('Work visas','Study','Family','Travel','Settlement','General') then
      raise exception 'category must be one of: Work visas, Study, Family, Travel, Settlement, General' using errcode = '22023'; end if;
    if v_after is not null and v_after !~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$' then
      raise exception 'Invalid cursor' using errcode = '22023'; end if;
    with page as (
      select d.*, m.role from public.community_directory d
        left join public.community_members m on m.community_id = d.id and m.user_id = p_member and m.is_active is true
      where (p_action = 'communities' or m.role is not null)
        and (v_query = '' or strpos(lower(d.display_name), v_query) > 0 or strpos(d.slug, v_query) > 0)
        and (v_category = '' or d.category = v_category)
        and (v_country = '' or strpos(lower(d.country), v_country) > 0)
        and (v_after is null or d.slug > v_after)
      order by d.slug limit v_limit + 1)
    select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'slug', p.slug, 'name', p.display_name,
        'description', p.description, 'country', p.country, 'category', p.category, 'member_count', p.member_count,
        'joined', p.role is not null, 'role', p.role, 'url', '/us/en/c/' || p.slug) order by p.slug)
        filter (where p.n <= v_limit), '[]'::jsonb),
      count(*) > v_limit, max(p.slug) filter (where p.n = v_limit)
      into rows, v_more, v_next
      from (select page.*, row_number() over (order by page.slug) n from page) p;
    return jsonb_build_object('communities', rows, 'next_cursor', case when v_more then v_next end);
  end if;

  v_slug := lower(btrim(coalesce(p_payload->>'community_id', '')));
  if v_slug ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    select * into v_row from public.communities c where c.id = v_slug::uuid and c.is_public is true and c.is_active is true;
  elsif v_slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$' then
    select * into v_row from public.communities c where c.slug = v_slug and c.is_public is true and c.is_active is true;
  else raise exception 'Give a community id or address' using errcode = '22023'; end if;
  if v_row.id is null then raise exception 'Community not found' using errcode = 'P0002'; end if;

  if p_action = 'community' then
    select m.role into v_role from public.community_members m where m.community_id = v_row.id and m.user_id = p_member and m.is_active is true;
    return jsonb_build_object('id', v_row.id, 'slug', v_row.slug, 'name', v_row.display_name, 'description', v_row.description,
      'country', v_row.country, 'category', v_row.category, 'rules', to_jsonb(v_row.rules), 'member_count', v_row.member_count,
      'created_at', v_row.created_at, 'joined', v_role is not null, 'role', v_role, 'url', '/us/en/c/' || v_row.slug);
  end if;

  if p_action = 'community_posts' then
    if v_after is not null then
      if v_after !~ '^[0-9]{10,16}_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        raise exception 'Invalid cursor' using errcode = '22023'; end if;
      v_before_time := to_timestamp(split_part(v_after, '_', 1)::numeric / 1000000);
      v_before_id := split_part(v_after, '_', 2)::uuid;
    end if;
    with page as (select f.*, row_number() over (order by f.created_at desc, f.id desc) n
      from public.community_group_question_page(v_row.id, v_before_time, v_before_id, '') f)
    select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'type', p.post_kind, 'title', p.title,
        'excerpt', left(p.body, 280), 'author', p.author_username, 'visa_type', p.visa_type, 'tags', to_jsonb(p.tags),
        'score', p.vote_score, 'reply_count', p.answer_count, 'status', p.status, 'created_at', p.created_at,
        'url', case when p.post_kind = 'experience' then '/experiences/' else '/questions/' end || p.id)
        order by p.n) filter (where p.n <= 20), '[]'::jsonb),
      count(*) > 20,
      max(floor(extract(epoch from p.created_at) * 1000000)::bigint::text || '_' || p.id::text) filter (where p.n = 20)
      into rows, v_more, v_next from page p;
    return jsonb_build_object('community_id', v_row.id, 'slug', v_row.slug, 'posts', rows,
      'next_cursor', case when v_more then v_next end);
  end if;
  raise exception 'Unknown action' using errcode = '22023';
end $$;
revoke all on function private.api_read(uuid, text, jsonb) from public, anon, authenticated;

create or replace function private.api_perform(p_member uuid, p_request uuid, p_action text, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_title text; v_body text; v_visa text; v_kind text; v_category text; v_community uuid;
  v_tags text[]; v_target uuid; v_value integer; v_vote_kind text; v_score integer; v_id uuid;
  v_status text; v_rules text[]; v_role text;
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
  elsif p_action = 'community_create' then
    if p_payload ? 'rules' and jsonb_typeof(p_payload->'rules') <> 'array' then
      raise exception 'rules must be an array of strings' using errcode = '22023'; end if;
    if exists(select 1 from jsonb_array_elements(coalesce(p_payload->'rules', '[]'::jsonb)) r where jsonb_typeof(r) <> 'string') then
      raise exception 'rules must be an array of strings' using errcode = '22023'; end if;
    select coalesce(array_agg(r order by n), '{}') into v_rules
      from jsonb_array_elements_text(coalesce(p_payload->'rules', '[]'::jsonb)) with ordinality as x(r, n);
    if exists(select 1 from public.communities c where c.slug = lower(btrim(coalesce(p_payload->>'slug', '')))) then
      raise exception 'That community address is already taken' using errcode = '22023'; end if;
    begin
      v_id := private.create_public_community(p_payload->>'slug', p_payload->>'name', p_payload->>'description',
        coalesce(nullif(btrim(p_payload->>'country'), ''), 'United States'), coalesce(nullif(p_payload->>'category', ''), 'General'), v_rules);
    exception
      when unique_violation then
        raise exception 'That community address is already taken' using errcode = '22023';
      when raise_exception then
        -- The website's validation messages are bad input; keep limits and
        -- suspensions as they are so api_act maps them to 429 and 403.
        get stacked diagnostics v_body = message_text;
        if v_body ilike 'too many requests%' or v_body ilike '%suspended%' or v_body ilike 'registered profile%' then raise; end if;
        raise exception '%', v_body using errcode = '22023';
    end;
    select c.slug into v_title from public.communities c where c.id = v_id;
    return jsonb_build_object('id', v_id, 'slug', v_title, 'type', 'community', 'role', 'owner', 'url', '/us/en/c/' || v_title);

  elsif p_action in ('community_join', 'community_leave') then
    begin v_community := (p_payload->>'community_id')::uuid;
    exception when invalid_text_representation then v_community := null; end;
    if v_community is null then raise exception 'community_id must be a community id' using errcode = '22023'; end if;
    select c.slug into v_title from public.communities c where c.id = v_community and c.is_public is true and c.is_active is true;
    if v_title is null then raise exception 'Community not found' using errcode = 'P0002'; end if;
    if p_action = 'community_join' then perform private.join_public_community(v_community);
    else perform private.leave_public_community(v_community); end if;
    select m.role into v_role from public.community_members m
      where m.community_id = v_community and m.user_id = p_member and m.is_active is true;
    return jsonb_build_object('community_id', v_community, 'slug', v_title, 'joined', v_role is not null,
      'role', v_role, 'url', '/us/en/c/' || v_title);
  end if;
  raise exception 'Unknown action' using errcode = '22023';
end $$;
revoke all on function private.api_perform(uuid, uuid, text, jsonb) from public, anon, authenticated;

create or replace function public.api_act(p_key_hash text, p_idempotency_key text, p_action text, p_payload jsonb)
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
  if p_action in ('communities', 'my_communities', 'community', 'community_posts') then
    if p_payload is null then p_payload := '{}'::jsonb; end if;
    if jsonb_typeof(p_payload) <> 'object' then
      return jsonb_build_object('ok', false, 'error', 'invalid_request', 'message', 'Unknown action or body'); end if;
    update private.member_api_keys set last_used_at = now() where id = k.id;
    begin
      return jsonb_build_object('ok', true, 'result', private.api_read(k.owner_id, p_action, p_payload));
    exception when others then
      get stacked diagnostics err_state = returned_sqlstate, err_message = message_text;
      return jsonb_build_object('ok', false,
        'error', case when err_state = 'P0002' then 'not_found' when err_state in ('22023','22P02','22007','22008') then 'invalid_request' else 'rejected' end,
        'message', case when err_state in ('22023','P0002') then left(err_message, 300) else 'The request could not be completed' end);
    end;
  end if;
  if p_action is null or p_action not in ('post','reply','vote','community_create','community_join','community_leave') or p_payload is null or jsonb_typeof(p_payload) <> 'object' then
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

  cap := case p_action when 'post' then 20 when 'reply' then 60 when 'vote' then 300
    when 'community_create' then 3 else 60 end;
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
