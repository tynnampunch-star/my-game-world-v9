-- ============================================================
-- C.S. FILES · STEP 4 · PRIVATE ROLE ASSIGNMENT
-- Run once AFTER CSF_01_ONLINE_ROOM_LOBBY.sql
-- Uses separate cs_files_* objects; does not modify Werewolf.
-- ============================================================

begin;

create table if not exists public.cs_files_games (
  room_id uuid primary key references public.cs_files_rooms(id) on delete cascade,
  phase text not null default 'role_reveal'
    check (phase in ('role_reveal', 'killer_answer', 'forensic_hints', 'investigation', 'finished')),
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Role assignments are deliberately isolated from the public lobby roster.
-- No direct SELECT policy is granted; players retrieve only their own role by RPC.
create table if not exists public.cs_files_player_roles (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.cs_files_rooms(id) on delete cascade,
  player_id uuid not null references public.cs_files_players(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role_key text not null check (role_key in ('forensic', 'murderer', 'investigator')),
  assigned_at timestamptz not null default now(),
  constraint cs_files_role_player_unique unique (room_id, player_id),
  constraint cs_files_role_user_unique unique (room_id, user_id)
);

create index if not exists cs_files_player_roles_user_idx
  on public.cs_files_player_roles (user_id, room_id);

alter table public.cs_files_games enable row level security;
alter table public.cs_files_player_roles enable row level security;
revoke all on public.cs_files_games from public, anon, authenticated;
revoke all on public.cs_files_player_roles from public, anon, authenticated;

-- Allow the host to remove a bot placeholder before real play.
create or replace function public.cs_files_remove_bot(p_room_id uuid, p_player_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
set row_security = off
as $$
declare
  v_user uuid := auth.uid();
  v_room public.cs_files_rooms%rowtype;
  v_player public.cs_files_players%rowtype;
begin
  if v_user is null then
    raise exception using errcode = '28000', message = 'กรุณาเข้าสู่ระบบ Guest ก่อน';
  end if;

  select * into v_room
  from public.cs_files_rooms
  where id = p_room_id
  for update;
  if not found then raise exception using errcode = 'P0001', message = 'ไม่พบห้องนี้'; end if;
  if v_room.host_user_id <> v_user then
    raise exception using errcode = 'P0001', message = 'CSF_HOST_ONLY';
  end if;
  if v_room.status not in ('waiting', 'ready') then
    raise exception using errcode = 'P0001', message = 'CSF_GAME_ALREADY_STARTED';
  end if;

  select * into v_player
  from public.cs_files_players
  where id = p_player_id and room_id = p_room_id
  for update;
  if not found or v_player.player_type <> 'bot' then
    raise exception using errcode = 'P0001', message = 'ไม่พบบอทที่ต้องการนำออก';
  end if;

  delete from public.cs_files_players where id = p_player_id;
  update public.cs_files_rooms
  set status = 'waiting', ready_at = null, updated_at = now()
  where id = p_room_id;

  return jsonb_build_object(
    'room_id', p_room_id,
    'room_code', v_room.room_code,
    'removed_player_id', p_player_id,
    'status', 'waiting'
  );
end;
$$;

-- Readiness requires five human players. Bots remain placeholders only.
create or replace function public.cs_files_mark_ready(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
set row_security = off
as $$
declare
  v_user uuid := auth.uid();
  v_room public.cs_files_rooms%rowtype;
  v_count integer;
  v_humans integer;
begin
  if v_user is null then
    raise exception using errcode = '28000', message = 'กรุณาเข้าสู่ระบบ Guest ก่อน';
  end if;

  select * into v_room from public.cs_files_rooms where id = p_room_id for update;
  if not found then raise exception using errcode = 'P0001', message = 'ไม่พบห้องนี้'; end if;
  if v_room.host_user_id <> v_user then
    raise exception using errcode = 'P0001', message = 'CSF_HOST_ONLY';
  end if;

  select count(*)::integer,
         count(*) filter (where player_type = 'human')::integer
    into v_count, v_humans
  from public.cs_files_players
  where room_id = p_room_id;

  if v_count <> 5 then
    raise exception using errcode = 'P0001', message = 'CSF_ROOM_NOT_FULL';
  end if;
  if v_humans <> 5 then
    raise exception using errcode = 'P0001', message = 'CSF_BOTS_IN_LOBBY';
  end if;
  if v_room.status not in ('waiting', 'ready') then
    raise exception using errcode = 'P0001', message = 'ห้องนี้ไม่สามารถยืนยันความพร้อมได้';
  end if;

  update public.cs_files_rooms
  set status = 'ready', ready_at = coalesce(ready_at, now()), updated_at = now()
  where id = p_room_id;

  return jsonb_build_object(
    'room_id', p_room_id,
    'room_code', v_room.room_code,
    'status', 'ready',
    'player_count', v_count,
    'human_count', v_humans
  );
end;
$$;

-- Host starts the game. Randomly assign 1 forensic, 1 murderer, 3 investigators.
-- Only real human players are accepted, so special roles cannot land on a placeholder bot.
create or replace function public.cs_files_start_game(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
set row_security = off
as $$
declare
  v_user uuid := auth.uid();
  v_room public.cs_files_rooms%rowtype;
  v_total integer;
  v_humans integer;
  v_player record;
  v_index integer := 0;
  v_role text;
begin
  if v_user is null then
    raise exception using errcode = '28000', message = 'กรุณาเข้าสู่ระบบ Guest ก่อน';
  end if;

  select * into v_room from public.cs_files_rooms where id = p_room_id for update;
  if not found then raise exception using errcode = 'P0001', message = 'ไม่พบห้องนี้'; end if;
  if v_room.host_user_id <> v_user then
    raise exception using errcode = 'P0001', message = 'CSF_HOST_ONLY';
  end if;
  if v_room.status <> 'ready' then
    raise exception using errcode = 'P0001', message = 'CSF_ROOM_NOT_READY';
  end if;
  if exists (select 1 from public.cs_files_games where room_id = p_room_id) then
    raise exception using errcode = 'P0001', message = 'CSF_GAME_ALREADY_STARTED';
  end if;

  select count(*)::integer,
         count(*) filter (where player_type = 'human')::integer
    into v_total, v_humans
  from public.cs_files_players
  where room_id = p_room_id;

  if v_total <> 5 then
    raise exception using errcode = 'P0001', message = 'CSF_ROOM_NOT_FULL';
  end if;
  if v_humans <> 5 then
    raise exception using errcode = 'P0001', message = 'CSF_HUMANS_ONLY';
  end if;

  insert into public.cs_files_games (room_id, phase)
  values (p_room_id, 'role_reveal');

  for v_player in
    select id, user_id
    from public.cs_files_players
    where room_id = p_room_id and player_type = 'human'
    order by random()
  loop
    v_index := v_index + 1;
    v_role := case v_index
      when 1 then 'murderer'
      when 2 then 'forensic'
      else 'investigator'
    end;

    insert into public.cs_files_player_roles (room_id, player_id, user_id, role_key)
    values (p_room_id, v_player.id, v_player.user_id, v_role);
  end loop;

  update public.cs_files_rooms
  set status = 'in_progress', updated_at = now()
  where id = p_room_id;

  return jsonb_build_object(
    'room_id', p_room_id,
    'room_code', v_room.room_code,
    'status', 'in_progress',
    'phase', 'role_reveal',
    'player_count', 5,
    'roles_assigned', 5
  );
end;
$$;

-- A player can retrieve only the role belonging to their current auth.uid().
-- The central machine is the room host, not a player, so it receives no role.
create or replace function public.cs_files_get_my_role(p_room_code text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, auth
set row_security = off
as $$
declare
  v_user uuid := auth.uid();
  v_result jsonb;
begin
  if v_user is null then
    raise exception using errcode = '28000', message = 'กรุณาเข้าสู่ระบบ Guest ก่อน';
  end if;

  select jsonb_build_object(
    'room_code', r.room_code,
    'room_id', r.id,
    'seat_no', p.seat_no,
    'nickname', p.nickname,
    'role_key', pr.role_key,
    'phase', g.phase,
    'started_at', g.started_at
  )
  into v_result
  from public.cs_files_rooms r
  join public.cs_files_games g on g.room_id = r.id
  join public.cs_files_players p on p.room_id = r.id and p.user_id = v_user
  join public.cs_files_player_roles pr on pr.room_id = r.id and pr.player_id = p.id and pr.user_id = v_user
  where r.room_code = p_room_code;

  if v_result is null then
    raise exception using errcode = 'P0001', message = 'CSF_ROLE_NOT_FOUND';
  end if;

  return v_result;
end;
$$;

revoke all on function public.cs_files_remove_bot(uuid, uuid) from public, anon;
revoke all on function public.cs_files_mark_ready(uuid) from public, anon;
revoke all on function public.cs_files_start_game(uuid) from public, anon;
revoke all on function public.cs_files_get_my_role(text) from public, anon;
grant execute on function public.cs_files_remove_bot(uuid, uuid) to authenticated;
grant execute on function public.cs_files_mark_ready(uuid) to authenticated;
grant execute on function public.cs_files_start_game(uuid) to authenticated;
grant execute on function public.cs_files_get_my_role(text) to authenticated;

commit;

-- Quick verification:
-- select to_regclass('public.cs_files_games'), to_regclass('public.cs_files_player_roles');
-- select proname from pg_proc where proname in
-- ('cs_files_remove_bot','cs_files_mark_ready','cs_files_start_game','cs_files_get_my_role');
