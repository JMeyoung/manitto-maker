-- Clients use the functions below; the table itself is no longer granted to them.
-- Apply this migration before deploying the matching client.
begin;

create table public.manitto_attempts (
  group_id uuid not null references public.manitto_groups (id) on delete cascade,
  subject text not null,
  fails int not null default 1,
  window_start timestamptz not null default now(),
  primary key (group_id, subject)
);

alter table public.manitto_attempts enable row level security;
alter table public.manitto_groups enable row level security;
revoke all on public.manitto_attempts from public, anon, authenticated;
revoke all on public.manitto_groups from public, anon, authenticated;

-- Internal: returns p_ok, allowing 10 failures per subject in 10 minutes.
create function public.manitto_check(p_group uuid, p_subject text, p_ok boolean)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_fails int;
begin
  insert into public.manitto_attempts as a (group_id, subject)
  values (p_group, p_subject)
  on conflict (group_id, subject) do update set
    fails = case when a.window_start < now() - interval '10 minutes' then 1 else a.fails + 1 end,
    window_start = case when a.window_start < now() - interval '10 minutes' then now() else a.window_start end
  returning fails into v_fails;

  if v_fails > 10 then
    raise exception '시도가 너무 많습니다. 10분 후 다시 시도해 주세요.';
  end if;
  if p_ok then
    delete from public.manitto_attempts where group_id = p_group and subject = p_subject;
  end if;
  return coalesce(p_ok, false);
end $$;

-- Internal: checks the leader password of a group.
create function public.manitto_is_admin(p_id uuid, p_password text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_password text;
begin
  select g.password into v_password from public.manitto_groups g where g.id = p_id;
  if not found then
    return false;
  end if;
  return public.manitto_check(p_id, 'admin', v_password = p_password);
end $$;

create function public.manitto_group_exists(p_group_name text, p_leader_name text)
returns boolean language sql security definer set search_path = '' as $$
  select exists (
    select 1 from public.manitto_groups g
    where g.group_name = p_group_name and g.leader_name = p_leader_name
  );
$$;

create function public.manitto_create_group(p_group_name text, p_leader_name text, p_password text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  if coalesce(length(p_group_name) not between 1 and 30, true)
    or coalesce(length(p_leader_name) not between 1 and 15, true)
    or coalesce(length(p_password) not between 1 and 30, true) then
    raise exception '그룹 정보가 올바르지 않습니다.';
  end if;
  insert into public.manitto_groups (group_name, leader_name, password, is_matched)
  values (p_group_name, p_leader_name, p_password, false)
  returning id into v_id;
  return v_id;
end $$;

create function public.manitto_public_group(p_id uuid)
returns jsonb language sql security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', g.id, 'groupName', g.group_name, 'leaderName', g.leader_name,
    'isMatched', coalesce(g.is_matched, false),
    'names', coalesce(to_jsonb(g) -> 'names', '[]'))
  from public.manitto_groups g where g.id = p_id;
$$;

create function public.manitto_admin_group(p_id uuid, p_password text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not public.manitto_is_admin(p_id, p_password) then
    return null;
  end if;
  return public.manitto_public_group(p_id) || (
    select jsonb_build_object('matches', coalesce(to_jsonb(g) -> 'matches', '[]'))
    from public.manitto_groups g where g.id = p_id);
end $$;

create function public.manitto_find_group(p_group_name text, p_leader_name text, p_password text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  select g.id into v_id from public.manitto_groups g
  where g.group_name = p_group_name and g.leader_name = p_leader_name
  order by (g.password = p_password) desc, g.created_at
  limit 1;
  return public.manitto_admin_group(v_id, p_password);
end $$;

-- jsonb_populate_record converts to the column's own type (text[] or jsonb).
create function public.manitto_update_names(p_id uuid, p_password text, p_names jsonb)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if not public.manitto_is_admin(p_id, p_password) then
    return false;
  end if;
  update public.manitto_groups g
  set names = (jsonb_populate_record(null::public.manitto_groups, jsonb_build_object('names', p_names))).names
  where g.id = p_id and not coalesce(g.is_matched, false);
  return found;
end $$;

create function public.manitto_save_matches(p_id uuid, p_password text, p_matches jsonb)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if not public.manitto_is_admin(p_id, p_password) then
    return false;
  end if;
  update public.manitto_groups g
  set matches = (jsonb_populate_record(null::public.manitto_groups, jsonb_build_object('matches', p_matches))).matches,
      is_matched = true
  where g.id = p_id and not coalesce(g.is_matched, false);
  return found;
end $$;

create function public.manitto_reveal(p_id uuid, p_giver text, p_password text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_match jsonb;
begin
  select m into v_match
  from public.manitto_groups g,
    jsonb_array_elements(coalesce(to_jsonb(g) -> 'matches', '[]')) m
  where g.id = p_id and m ->> 'giver' = p_giver
  limit 1;
  if v_match is null
    or not public.manitto_check(p_id, 'giver:' || p_giver, v_match ->> 'password' = p_password) then
    return null;
  end if;
  return v_match ->> 'receiver';
end $$;

revoke execute on function
  public.manitto_check(uuid, text, boolean),
  public.manitto_is_admin(uuid, text)
from public, anon, authenticated;

grant execute on function
  public.manitto_group_exists(text, text),
  public.manitto_create_group(text, text, text),
  public.manitto_public_group(uuid),
  public.manitto_admin_group(uuid, text),
  public.manitto_find_group(text, text, text),
  public.manitto_update_names(uuid, text, jsonb),
  public.manitto_save_matches(uuid, text, jsonb),
  public.manitto_reveal(uuid, text, text)
to anon, authenticated;

commit;
