-- 1단계: 배포하기 "전에" 실행한다.
-- 함수만 추가하므로 지금 운영 중인 앱은 그대로 동작한다. 여러 번 실행해도 된다.
--
-- 앱이 manitto_groups 표를 직접 읽지 않고 아래 함수만 부르게 하려는 것이다.
-- 표를 직접 읽으면 링크를 받은 사람의 브라우저로 방장 비밀번호와 전체 결과가 모두 내려간다.

begin;

-- 표가 이미 있으면 아무것도 하지 않는다.
create table if not exists public.manitto_groups (
  id uuid primary key default gen_random_uuid(),
  group_name text not null,
  leader_name text not null,
  password text not null,
  is_matched boolean not null default false,
  names jsonb not null default '[]'::jsonb,
  matches jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

-- 비밀번호를 틀린 횟수. 함수만 쓰고 브라우저에서는 접근할 수 없다.
create table if not exists public.manitto_attempts (
  key text primary key,
  failed integer not null default 0,
  window_start timestamptz not null default now()
);
alter table public.manitto_attempts enable row level security;
revoke all on table public.manitto_attempts from public, anon, authenticated;

-- 같은 대상에 1시간 동안 10번 틀리면 남은 시간 동안 맞는 비밀번호도 받지 않는다.
-- 결과: 'ok' | 'wrong' | 'locked'
create or replace function public.manitto_check_attempt(p_key text, p_correct boolean)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.manitto_attempts;
begin
  insert into public.manitto_attempts (key) values (p_key) on conflict (key) do nothing;
  -- 동시에 여러 번 시도해도 한 번씩 세도록 행을 잠근다.
  select * into v_row from public.manitto_attempts where key = p_key for update;

  if v_row.window_start < now() - interval '1 hour' then
    update public.manitto_attempts set failed = 0, window_start = now() where key = p_key;
    v_row.failed := 0;
  end if;

  if v_row.failed >= 10 then
    return 'locked';
  end if;
  if p_correct then
    return 'ok';
  end if;

  update public.manitto_attempts set failed = failed + 1 where key = p_key;
  return 'wrong';
end;
$$;

-- 방장에게만 주는 전체 내용.
create or replace function public.manitto_admin_json(g public.manitto_groups)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', g.id,
    'group_name', g.group_name,
    'leader_name', g.leader_name,
    'created_at', g.created_at,
    'is_matched', coalesce(g.is_matched, false),
    'names', coalesce(to_jsonb(g.names), '[]'::jsonb),
    'matches', coalesce(to_jsonb(g.matches), '[]'::jsonb)
  );
$$;

-- 방장 비밀번호 확인. 그룹 이름 + 방장 이름 단위로 횟수를 센다.
create or replace function public.manitto_check_admin(g public.manitto_groups, p_password text)
returns text
language sql
security definer
set search_path = ''
as $$
  select public.manitto_check_attempt(
    'admin:' || jsonb_build_array(g.group_name, g.leader_name)::text,
    g.password = btrim(coalesce(p_password, ''))
  );
$$;

create or replace function public.manitto_create_group(
  p_group_name text, p_leader_name text, p_password text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_group text := btrim(coalesce(p_group_name, ''));
  v_leader text := btrim(coalesce(p_leader_name, ''));
  v_password text := btrim(coalesce(p_password, ''));
  v_id uuid;
begin
  if char_length(v_group) not between 1 and 60
     or char_length(v_leader) not between 1 and 30
     or char_length(v_password) not between 8 and 60 then
    return jsonb_build_object('status', 'invalid');
  end if;

  -- 같은 이름의 그룹이 동시에 두 개 생기지 않게 한다.
  perform pg_advisory_xact_lock(hashtextextended('manitto:' || v_group || chr(10) || v_leader, 0));
  if exists (
    select 1 from public.manitto_groups
    where group_name = v_group and leader_name = v_leader
  ) then
    return jsonb_build_object('status', 'duplicate');
  end if;

  insert into public.manitto_groups (group_name, leader_name, password, is_matched)
  values (v_group, v_leader, v_password, false)
  returning id into v_id;
  return jsonb_build_object('status', 'ok', 'id', v_id);
end;
$$;

-- 링크를 받은 사람 누구나 볼 수 있는 내용. 비밀번호와 결과는 넣지 않는다.
create or replace function public.manitto_get_public(p_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'group_name', g.group_name,
    'leader_name', g.leader_name,
    'is_matched', coalesce(g.is_matched, false),
    'names', coalesce(to_jsonb(g.names), '[]'::jsonb)
  )
  from public.manitto_groups g
  where g.id = p_id;
$$;

create or replace function public.manitto_admin_get(p_id uuid, p_password text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g public.manitto_groups;
  v_status text;
begin
  select * into g from public.manitto_groups where id = p_id;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  v_status := public.manitto_check_admin(g, p_password);
  if v_status <> 'ok' then
    return jsonb_build_object('status', v_status);
  end if;
  return jsonb_build_object('status', 'ok', 'group', public.manitto_admin_json(g));
end;
$$;

create or replace function public.manitto_admin_find(
  p_group_name text, p_leader_name text, p_password text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g public.manitto_groups;
  v_status text;
begin
  -- 예전에 같은 이름으로 여러 개가 만들어졌을 수 있어 비밀번호가 맞는 것을 먼저 고른다.
  select * into g from public.manitto_groups
  where group_name = btrim(coalesce(p_group_name, ''))
    and leader_name = btrim(coalesce(p_leader_name, ''))
  order by (password = btrim(coalesce(p_password, ''))) desc, created_at desc
  limit 1;
  if not found then
    return jsonb_build_object('status', 'wrong');
  end if;
  v_status := public.manitto_check_admin(g, p_password);
  if v_status <> 'ok' then
    return jsonb_build_object('status', v_status);
  end if;
  return jsonb_build_object('status', 'ok', 'group', public.manitto_admin_json(g));
end;
$$;

create or replace function public.manitto_admin_set_names(p_id uuid, p_password text, p_names text[])
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g public.manitto_groups;
  v_status text;
begin
  select * into g from public.manitto_groups where id = p_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  v_status := public.manitto_check_admin(g, p_password);
  if v_status <> 'ok' then
    return jsonb_build_object('status', v_status);
  end if;
  if coalesce(g.is_matched, false) then
    return jsonb_build_object('status', 'already_matched');
  end if;
  if p_names is null or cardinality(p_names) > 200
     or exists (select 1 from unnest(p_names) n where n is null or char_length(btrim(n)) not between 1 and 30) then
    return jsonb_build_object('status', 'invalid');
  end if;

  -- names 열이 jsonb여도 text[]여도 맞게 들어가도록 표의 형식을 따라 변환한다.
  update public.manitto_groups
  set names = (jsonb_populate_record(
    null::public.manitto_groups, jsonb_build_object('names', to_jsonb(p_names)))).names
  where id = p_id;
  return jsonb_build_object('status', 'ok');
end;
$$;

-- 결과 저장. 한 번 저장된 결과는 다시 바꿀 수 없다.
create or replace function public.manitto_admin_save_matches(p_id uuid, p_password text, p_matches jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g public.manitto_groups;
  v_status text;
  v_names text[];
  v_givers text[];
  v_receivers text[];
begin
  select * into g from public.manitto_groups where id = p_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  v_status := public.manitto_check_admin(g, p_password);
  if v_status <> 'ok' then
    return jsonb_build_object('status', v_status);
  end if;
  if coalesce(g.is_matched, false) then
    return jsonb_build_object('status', 'already_matched');
  end if;
  if p_matches is null or jsonb_typeof(p_matches) <> 'array' then
    return jsonb_build_object('status', 'invalid');
  end if;

  -- 저장된 참가자 전원이 정확히 한 번씩 주고받는지 확인한다.
  select array_agg(n order by n) into v_names
  from jsonb_array_elements_text(coalesce(to_jsonb(g.names), '[]'::jsonb)) n;
  select array_agg(m->>'giver' order by m->>'giver'),
         array_agg(m->>'receiver' order by m->>'receiver')
    into v_givers, v_receivers
  from jsonb_array_elements(p_matches) m;
  if coalesce(cardinality(v_names), 0) < 3
     or v_givers is distinct from v_names
     or v_receivers is distinct from v_names
     or exists (
       select 1 from jsonb_array_elements(p_matches) m
       where m->>'giver' = m->>'receiver' or coalesce(m->>'password', '') !~ '^[0-9]{4}$'
     ) then
    return jsonb_build_object('status', 'invalid');
  end if;

  update public.manitto_groups
  set matches = (jsonb_populate_record(
        null::public.manitto_groups, jsonb_build_object('matches', p_matches))).matches,
      is_matched = true
  where id = p_id;
  return jsonb_build_object('status', 'ok');
end;
$$;

-- 참가자 본인의 결과 하나만 돌려준다.
create or replace function public.manitto_reveal(p_id uuid, p_name text, p_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  g public.manitto_groups;
  v_match jsonb;
  v_status text;
begin
  select * into g from public.manitto_groups where id = p_id;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if not coalesce(g.is_matched, false) then
    return jsonb_build_object('status', 'not_matched');
  end if;

  select m into v_match
  from jsonb_array_elements(coalesce(to_jsonb(g.matches), '[]'::jsonb)) m
  where lower(m->>'giver') = lower(btrim(coalesce(p_name, '')))
  limit 1;
  if v_match is null then
    return jsonb_build_object('status', 'wrong');
  end if;

  v_status := public.manitto_check_attempt(
    'reveal:' || g.id::text || ':' || lower(v_match->>'giver'),
    (v_match->>'password') = btrim(coalesce(p_code, ''))
  );
  if v_status <> 'ok' then
    return jsonb_build_object('status', v_status);
  end if;
  return jsonb_build_object('status', 'ok', 'receiver', v_match->>'receiver');
end;
$$;

-- 안에서만 쓰는 함수는 브라우저에서 부르지 못하게 한다.
revoke all on function public.manitto_check_attempt(text, boolean) from public, anon, authenticated;
revoke all on function public.manitto_admin_json(public.manitto_groups) from public, anon, authenticated;
revoke all on function public.manitto_check_admin(public.manitto_groups, text) from public, anon, authenticated;

revoke all on function public.manitto_create_group(text, text, text) from public;
revoke all on function public.manitto_get_public(uuid) from public;
revoke all on function public.manitto_admin_get(uuid, text) from public;
revoke all on function public.manitto_admin_find(text, text, text) from public;
revoke all on function public.manitto_admin_set_names(uuid, text, text[]) from public;
revoke all on function public.manitto_admin_save_matches(uuid, text, jsonb) from public;
revoke all on function public.manitto_reveal(uuid, text, text) from public;

grant execute on function public.manitto_create_group(text, text, text) to anon, authenticated;
grant execute on function public.manitto_get_public(uuid) to anon, authenticated;
grant execute on function public.manitto_admin_get(uuid, text) to anon, authenticated;
grant execute on function public.manitto_admin_find(text, text, text) to anon, authenticated;
grant execute on function public.manitto_admin_set_names(uuid, text, text[]) to anon, authenticated;
grant execute on function public.manitto_admin_save_matches(uuid, text, jsonb) to anon, authenticated;
grant execute on function public.manitto_reveal(uuid, text, text) to anon, authenticated;

commit;

notify pgrst, 'reload schema';

-- 7이 나오면 정상이다.
select count(*) as functions
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname like 'manitto\_%'
  and has_function_privilege('anon', p.oid, 'execute');
