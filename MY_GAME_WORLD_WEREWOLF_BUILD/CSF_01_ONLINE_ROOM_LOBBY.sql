-- ============================================================
-- C.S. FILES · STEP 3 · ONLINE ROOM + REALTIME LOBBY
-- Separate tables/RPC from Werewolf. Safe to apply alongside MWG.
-- Run once in Supabase Dashboard > SQL Editor as project owner.
-- ============================================================

begin;

create table if not exists public.cs_files_rooms (
  id uuid primary key default gen_random_uuid(),
  room_code text not null unique check (room_code ~ '^[0-9]{6}$'),
  host_user_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'waiting'
    check (status in ('waiting', 'ready', 'in_progress', 'closed')),
  capacity smallint not null default 5 check (capacity = 5),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  ready_at timestamptz,
  closed_at timestamptz
);

create table if not exists public.cs_files_players (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.cs_files_rooms(id) on delete cascade,
  user_id uuid references auth.users(id) on delete cascade,
  seat_no smallint not null check (seat_no between 1 and 5),
  nickname text not null check (char_length(btrim(nickname)) between 1 and 18),
  player_type text not null default 'human' check (player_type in ('human', 'bot')),
  joined_at timestamptz not null default now(),
  constraint cs_files_human_or_bot_check check (
    (player_type = 'human' and user_id is not null) or
    (player_type = 'bot' and user_id is null)
  ),
  constraint cs_files_room_seat_unique unique (room_id, seat_no),
  constraint cs_files_room_user_unique unique (room_id, user_id)
);

create unique index if not exists cs_files_room_nickname_unique
  on public.cs_files_players (room_id, lower(nickname));
create index if not exists cs_files_players_room_idx
  on public.cs_files_players (room_id, seat_no);
create index if not exists cs_files_rooms_host_idx
  on public.cs_files_rooms (host_user_id, created_at desc);

alter table public.cs_files_rooms enable row level security;
alter table public.cs_files_players enable row level security;
alter table public.cs_files_rooms replica identity full;
alter table public.cs_files_players replica identity full;

-- SECURITY DEFINER helper permits SELECT policies without recursive RLS.
create or replace function public.cs_files_can_access_room(p_room_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, auth
set row_security = off
as $$
  select exists (
    select 1
    from public.cs_files_rooms r
    where r.id = p_room_id
      and (
        r.host_user_id = auth.uid()
        or exists (
          select 1 from public.cs_files_players p
          where p.room_id = r.id and p.user_id = auth.uid()
        )
      )
  );
$$;

revoke all on function public.cs_files_can_access_room(uuid) from public, anon;
grant execute on function public.cs_files_can_access_room(uuid) to authenticated;

drop policy if exists cs_files_rooms_member_select on public.cs_files_rooms;
create policy cs_files_rooms_member_select
  on public.cs_files_rooms for select to authenticated
  using (public.cs_files_can_access_room(id));

drop policy if exists cs_files_players_member_select on public.cs_files_players;
create policy cs_files_players_member_select
  on public.cs_files_players for select to authenticated
  using (public.cs_files_can_access_room(room_id));

-- All writes go through SECURITY DEFINER RPCs; no direct browser DML.
revoke all on public.cs_files_rooms from anon, authenticated;
revoke all on public.cs_files_players from anon, authenticated;
grant usage on schema public to authenticated;
grant select on public.cs_files_rooms, public.cs_files_players to authenticated;

create or replace function public.cs_files_create_room()
returns jsonb
language plpgsql
security definer
set search_path = public, auth
set row_security = off
as $$
declare
  v_user uuid := auth.uid();
  v_code text;
  v_room public.cs_files_rooms%rowtype;
  v_attempt integer;
begin
  if v_user is null then
    raise exception using errcode = '28000', message = 'กรุณาเข้าสู่ระบบ Guest ก่อนสร้างห้อง';
  end if;

  for v_attempt in 1..40 loop
    v_code := (floor(random() * 900000) + 100000)::integer::text;
    insert into public.cs_files_rooms (room_code, host_user_id)
    values (v_code, v_user)
    on conflict (room_code) do nothing
    returning * into v_room;
    if found then
      return jsonb_build_object(
        'room_id', v_room.id,
        'room_code', v_room.room_code,
        'status', v_room.status,
        'capacity', v_room.capacity,
        'player_count', 0,
        'players', '[]'::jsonb
      );
    end if;
  end loop;

  raise exception 'ไม่สามารถสร้างรหัสห้องได้ กรุณาลองใหม่';
end;
$$;

create or replace function public.cs_files_join_room(p_room_code text, p_nickname text)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
set row_security = off
as $$
declare
  v_user uuid := auth.uid();
  v_room public.cs_files_rooms%rowtype;
  v_existing public.cs_files_players%rowtype;
  v_seat integer;
  v_seat_candidate integer;
  v_name text := btrim(coalesce(p_nickname, ''));
begin
  if v_user is null then
    raise exception using errcode = '28000', message = 'กรุณาเข้าสู่ระบบ Guest ก่อนเข้าร่วมห้อง';
  end if;
  if v_name = '' or char_length(v_name) > 18 then
    raise exception using errcode = 'P0001', message = 'CSF_INVALID_NAME';
  end if;
  if coalesce(p_room_code, '') !~ '^[0-9]{6}$' then
    raise exception using errcode = 'P0001', message = 'CSF_ROOM_NOT_FOUND';
  end if;

  select * into v_room
  from public.cs_files_rooms
  where room_code = p_room_code
  for update;

  if not found then
    raise exception using errcode = 'P0001', message = 'CSF_ROOM_NOT_FOUND';
  end if;
  if v_room.status <> 'waiting' then
    if v_room.status = 'closed' then
      raise exception using errcode = 'P0001', message = 'CSF_ROOM_CLOSED';
    end if;
    raise exception using errcode = 'P0001', message = 'ห้องนี้หยุดรับผู้เล่นแล้ว';
  end if;
  if v_room.host_user_id = v_user then
    raise exception using errcode = 'P0001', message = 'CSF_HOST_NOT_PLAYER';
  end if;

  select * into v_existing
  from public.cs_files_players
  where room_id = v_room.id and user_id = v_user;
  if found then
    return jsonb_build_object(
      'room_id', v_room.id, 'room_code', v_room.room_code,
      'seat_no', v_existing.seat_no, 'already_joined', true
    );
  end if;

  if exists (
    select 1 from public.cs_files_players
    where room_id = v_room.id and lower(nickname) = lower(v_name)
  ) then
    raise exception using errcode = 'P0001', message = 'CSF_DUPLICATE_NAME';
  end if;

  v_seat := null;
  for v_seat_candidate in 1..5 loop
    if not exists (
      select 1 from public.cs_files_players
      where room_id = v_room.id and seat_no = v_seat_candidate
    ) then
      v_seat := v_seat_candidate;
      exit;
    end if;
  end loop;
  if v_seat is null then
    raise exception using errcode = 'P0001', message = 'CSF_ROOM_FULL';
  end if;

  insert into public.cs_files_players (room_id, user_id, seat_no, nickname, player_type)
  values (v_room.id, v_user, v_seat, v_name, 'human');
  update public.cs_files_rooms set updated_at = now() where id = v_room.id;

  return jsonb_build_object(
    'room_id', v_room.id, 'room_code', v_room.room_code,
    'seat_no', v_seat, 'already_joined', false
  );
end;
$$;

create or replace function public.cs_files_add_bot(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
set row_security = off
as $$
declare
  v_user uuid := auth.uid();
  v_room public.cs_files_rooms%rowtype;
  v_seat integer;
  v_seat_candidate integer;
  v_bot_number integer;
  v_bot_name text;
begin
  if v_user is null then
    raise exception using errcode = '28000', message = 'กรุณาเข้าสู่ระบบ Guest ก่อน';
  end if;

  select * into v_room from public.cs_files_rooms where id = p_room_id for update;
  if not found then raise exception using errcode = 'P0001', message = 'ไม่พบห้องนี้'; end if;
  if v_room.host_user_id <> v_user then
    raise exception using errcode = 'P0001', message = 'CSF_HOST_ONLY';
  end if;
  if v_room.status <> 'waiting' then
    raise exception using errcode = 'P0001', message = 'ห้องนี้ไม่ได้อยู่ในสถานะรอผู้เล่น';
  end if;

  v_seat := null;
  for v_seat_candidate in 1..5 loop
    if not exists (
      select 1 from public.cs_files_players
      where room_id = v_room.id and seat_no = v_seat_candidate
    ) then
      v_seat := v_seat_candidate;
      exit;
    end if;
  end loop;
  if v_seat is null then
    raise exception using errcode = 'P0001', message = 'CSF_ROOM_FULL';
  end if;

  select count(*)::integer + 1 into v_bot_number
  from public.cs_files_players
  where room_id = v_room.id and player_type = 'bot';
  loop
    v_bot_name := 'บอท ' || lpad(v_bot_number::text, 2, '0');
    exit when not exists (
      select 1 from public.cs_files_players
      where room_id = v_room.id and lower(nickname) = lower(v_bot_name)
    );
    v_bot_number := v_bot_number + 1;
  end loop;

  insert into public.cs_files_players (room_id, user_id, seat_no, nickname, player_type)
  values (v_room.id, null, v_seat, v_bot_name, 'bot');
  update public.cs_files_rooms set updated_at = now() where id = v_room.id;

  return jsonb_build_object(
    'room_id', v_room.id, 'room_code', v_room.room_code,
    'seat_no', v_seat, 'nickname', v_bot_name, 'player_type', 'bot'
  );
end;
$$;

create or replace function public.cs_files_get_lobby(p_room_code text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, auth
set row_security = off
as $$
declare
  v_user uuid := auth.uid();
  v_room public.cs_files_rooms%rowtype;
  v_result jsonb;
begin
  if v_user is null then
    raise exception using errcode = '28000', message = 'กรุณาเข้าสู่ระบบ Guest ก่อน';
  end if;
  select * into v_room from public.cs_files_rooms where room_code = p_room_code;
  if not found then raise exception using errcode = 'P0001', message = 'CSF_ROOM_NOT_FOUND'; end if;
  if v_room.host_user_id <> v_user and not exists (
    select 1 from public.cs_files_players
    where room_id = v_room.id and user_id = v_user
  ) then
    raise exception using errcode = '42501', message = 'ไม่มีสิทธิ์ดูห้องนี้';
  end if;

  select jsonb_build_object(
    'room_id', v_room.id,
    'room_code', v_room.room_code,
    'status', v_room.status,
    'capacity', v_room.capacity,
    'player_count', count(p.id),
    'created_at', v_room.created_at,
    'players', coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', p.id,
          'seat_no', p.seat_no,
          'nickname', p.nickname,
          'player_type', p.player_type,
          'joined_at', p.joined_at
        ) order by p.seat_no
      ) filter (where p.id is not null),
      '[]'::jsonb
    )
  ) into v_result
  from public.cs_files_players p
  where p.room_id = v_room.id;

  -- Add room properties in a separate merge so an empty room still returns a row.
  return coalesce(v_result, '{}'::jsonb) || jsonb_build_object(
    'room_id', v_room.id,
    'room_code', v_room.room_code,
    'status', v_room.status,
    'capacity', v_room.capacity,
    'created_at', v_room.created_at
  );
end;
$$;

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
begin
  if v_user is null then raise exception using errcode = '28000', message = 'กรุณาเข้าสู่ระบบ Guest ก่อน'; end if;
  select * into v_room from public.cs_files_rooms where id = p_room_id for update;
  if not found then raise exception using errcode = 'P0001', message = 'ไม่พบห้องนี้'; end if;
  if v_room.host_user_id <> v_user then
    raise exception using errcode = 'P0001', message = 'CSF_HOST_ONLY';
  end if;
  select count(*)::integer into v_count from public.cs_files_players where room_id = p_room_id;
  if v_count <> 5 then raise exception using errcode = 'P0001', message = 'CSF_ROOM_NOT_FULL'; end if;
  if v_room.status not in ('waiting', 'ready') then
    raise exception using errcode = 'P0001', message = 'ห้องนี้ไม่สามารถยืนยันความพร้อมได้';
  end if;
  update public.cs_files_rooms
  set status = 'ready', ready_at = coalesce(ready_at, now()), updated_at = now()
  where id = p_room_id;
  return jsonb_build_object('room_id', p_room_id, 'room_code', v_room.room_code, 'status', 'ready', 'player_count', v_count);
end;
$$;

-- Restrict every RPC to signed-in guest/authenticated clients.
revoke all on function public.cs_files_create_room() from public, anon;
revoke all on function public.cs_files_join_room(text, text) from public, anon;
revoke all on function public.cs_files_add_bot(uuid) from public, anon;
revoke all on function public.cs_files_get_lobby(text) from public, anon;
revoke all on function public.cs_files_mark_ready(uuid) from public, anon;
grant execute on function public.cs_files_create_room() to authenticated;
grant execute on function public.cs_files_join_room(text, text) to authenticated;
grant execute on function public.cs_files_add_bot(uuid) to authenticated;
grant execute on function public.cs_files_get_lobby(text) to authenticated;
grant execute on function public.cs_files_mark_ready(uuid) to authenticated;

-- Enable Realtime publication for the two C.S. Files lobby tables.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'cs_files_rooms'
    ) then
      execute 'alter publication supabase_realtime add table public.cs_files_rooms';
    end if;
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'cs_files_players'
    ) then
      execute 'alter publication supabase_realtime add table public.cs_files_players';
    end if;
  end if;
end;
$$;

commit;

-- Quick verification after applying:
-- select to_regclass('public.cs_files_rooms'), to_regclass('public.cs_files_players');
-- select proname from pg_proc where proname like 'cs_files_%' order by proname;
