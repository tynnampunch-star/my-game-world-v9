-- MY GAME WORLD · Werewolf gameplay migration
-- Run once in Supabase SQL Editor after backing up the project database.
-- This migration extends the existing rooms / players / werewolf_roles / werewolf_game_state schema.

begin;

alter table public.players add column if not exists last_seen_at timestamptz not null default now();
alter table public.rooms add column if not exists host_last_seen_at timestamptz not null default now();
alter table public.rooms add column if not exists wolf_count integer;
alter table public.rooms add column if not exists seer_count integer;
alter table public.rooms add column if not exists bodyguard_count integer;

create table if not exists public.werewolf_private_rounds (
  room_id uuid not null references public.rooms(id) on delete cascade,
  round_number integer not null,
  wolf_representative_user_id uuid,
  created_at timestamptz not null default now(),
  primary key (room_id, round_number)
);

create table if not exists public.werewolf_night_actions (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  round_number integer not null,
  actor_user_id uuid not null,
  action_type text not null check (action_type in ('wolf_attack','wolf_frame','seer_inspect','bodyguard_protect')),
  target_user_id uuid,
  second_target_user_id uuid,
  private_result jsonb,
  submitted_at timestamptz not null default now(),
  unique (room_id, round_number, actor_user_id)
);

create table if not exists public.werewolf_player_effects (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null,
  effect_type text not null check (effect_type in ('framed','bodyguard_wounded')),
  created_round integer not null,
  created_at timestamptz not null default now(),
  unique (room_id, user_id, effect_type)
);

create table if not exists public.werewolf_day_ready (
  room_id uuid not null references public.rooms(id) on delete cascade,
  round_number integer not null,
  user_id uuid not null,
  ready_at timestamptz not null default now(),
  primary key (room_id, round_number, user_id)
);

create table if not exists public.werewolf_vote_proposals (
  room_id uuid not null references public.rooms(id) on delete cascade,
  round_number integer not null,
  user_id uuid not null,
  support boolean not null,
  updated_at timestamptz not null default now(),
  primary key (room_id, round_number, user_id)
);

create table if not exists public.werewolf_ballots (
  room_id uuid not null references public.rooms(id) on delete cascade,
  round_number integer not null,
  user_id uuid not null,
  target_user_id uuid,
  updated_at timestamptz not null default now(),
  primary key (room_id, round_number, user_id)
);

create table if not exists public.werewolf_rematch_ready (
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null,
  ready_at timestamptz not null default now(),
  primary key (room_id, user_id)
);

create index if not exists werewolf_actions_room_round_idx on public.werewolf_night_actions(room_id, round_number);
create index if not exists werewolf_effects_room_user_idx on public.werewolf_player_effects(room_id, user_id);

-- Private tables are only readable through narrowly scoped RPCs. No client INSERT/UPDATE/DELETE grants.
alter table public.werewolf_private_rounds enable row level security;
alter table public.werewolf_night_actions enable row level security;
alter table public.werewolf_player_effects enable row level security;
alter table public.werewolf_day_ready enable row level security;
alter table public.werewolf_vote_proposals enable row level security;
alter table public.werewolf_ballots enable row level security;
alter table public.werewolf_rematch_ready enable row level security;

drop policy if exists werewolf_actions_read_own on public.werewolf_night_actions;
create policy werewolf_actions_read_own on public.werewolf_night_actions
  for select to authenticated using (actor_user_id = auth.uid());

drop policy if exists werewolf_rematch_read_own on public.werewolf_rematch_ready;
create policy werewolf_rematch_read_own on public.werewolf_rematch_ready
  for select to authenticated using (user_id = auth.uid());

revoke all on public.werewolf_private_rounds, public.werewolf_night_actions,
  public.werewolf_player_effects, public.werewolf_day_ready,
  public.werewolf_vote_proposals, public.werewolf_ballots,
  public.werewolf_rematch_ready from anon, authenticated;
grant select on public.werewolf_night_actions, public.werewolf_rematch_ready to authenticated;

-- Keep role-ready behavior transactional and start the night automatically when everyone is ready.
create or replace function public.ww_mark_werewolf_role_ready(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_ready integer;
  v_total integer;
  v_stage text;
  v_phase text;
begin
  if v_user is null then raise exception 'กรุณาเข้าสู่ห้องอีกครั้ง'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_room_id::text, 0));
  if not exists (select 1 from players where room_id=p_room_id and user_id=v_user and coalesce(is_host,false)=false) then
    raise exception 'ไม่พบผู้เล่นในห้องนี้';
  end if;
  if not exists (select 1 from werewolf_roles where room_id=p_room_id and user_id=v_user) then
    raise exception 'ยังไม่ได้รับบทบาท';
  end if;
  update players set role_ready=true where room_id=p_room_id and user_id=v_user;
  select count(*) filter (where role_ready), count(*) into v_ready,v_total
    from players where room_id=p_room_id and coalesce(is_host,false)=false;
  select phase, public_data->>'stage' into v_phase,v_stage from werewolf_game_state where room_id=p_room_id for update;
  if v_total>0 and v_ready=v_total and v_phase='night' and v_stage in ('role_reveal','night_intro') then
    update werewolf_game_state
      set public_data=jsonb_set(coalesce(public_data,'{}'::jsonb),'{stage}','"night_intro"'::jsonb,true),
          phase_ends_at=now()+interval '3 seconds', updated_at=now()
      where room_id=p_room_id;
  end if;
  return jsonb_build_object('success',true,'ready_count',v_ready,'total_players',v_total,
    'all_ready',(v_total>0 and v_ready=v_total),'phase',v_phase,'stage',v_stage);
end;
$$;

create or replace function public.ww_heartbeat(p_room_id uuid)
returns jsonb
language plpgsql security definer set search_path=public
as $$
declare v_user uuid:=auth.uid();
begin
  if v_user is null then raise exception 'ไม่พบ session'; end if;
  update rooms set host_last_seen_at=now() where id=p_room_id and host_user_id=v_user;
  if found then return jsonb_build_object('success',true,'kind','host'); end if;
  update players set last_seen_at=now() where room_id=p_room_id and user_id=v_user and coalesce(is_host,false)=false;
  if found then return jsonb_build_object('success',true,'kind','player'); end if;
  raise exception 'ไม่มีสิทธิ์อยู่ในห้องนี้';
end;
$$;

create or replace function public.ww_get_private_context(p_room_id uuid)
returns jsonb
language plpgsql security definer set search_path=public
as $$
declare
  v_user uuid:=auth.uid(); v_role text; v_round integer; v_rep uuid; v_last_guard uuid;
  v_result jsonb; v_done boolean:=false; v_alive boolean:=true; v_team jsonb:='[]'::jsonb;
  v_ballot_exists boolean:=false; v_ballot_target uuid; v_ready boolean:=false; v_rematch_ready boolean:=false; v_proposal_exists boolean:=false; v_proposal boolean;
begin
  if not exists(select 1 from players where room_id=p_room_id and user_id=v_user and coalesce(is_host,false)=false) then
    raise exception 'ไม่มีสิทธิ์อ่านข้อมูลผู้เล่น';
  end if;
  select role into v_role from werewolf_roles where room_id=p_room_id and user_id=v_user;
  select round_number into v_round from werewolf_game_state where room_id=p_room_id;
  select is_alive into v_alive from players where room_id=p_room_id and user_id=v_user;
  select wolf_representative_user_id into v_rep from werewolf_private_rounds where room_id=p_room_id and round_number=v_round;
  select exists(select 1 from werewolf_night_actions where room_id=p_room_id and round_number=v_round and actor_user_id=v_user) into v_done;
  select private_result into v_result from werewolf_night_actions where room_id=p_room_id and actor_user_id=v_user and action_type='seer_inspect' order by round_number desc limit 1;
  select target_user_id into v_last_guard from werewolf_night_actions where room_id=p_room_id and actor_user_id=v_user and action_type='bodyguard_protect' and round_number < v_round order by round_number desc limit 1;
  select exists(select 1 from werewolf_ballots where room_id=p_room_id and round_number=v_round and user_id=v_user),
         (select target_user_id from werewolf_ballots where room_id=p_room_id and round_number=v_round and user_id=v_user)
    into v_ballot_exists,v_ballot_target;
  select exists(select 1 from werewolf_day_ready where room_id=p_room_id and round_number=v_round and user_id=v_user) into v_ready;
  select exists(select 1 from werewolf_rematch_ready where room_id=p_room_id and user_id=v_user) into v_rematch_ready;
  select exists(select 1 from werewolf_vote_proposals where room_id=p_room_id and round_number=v_round and user_id=v_user),
         (select support from werewolf_vote_proposals where room_id=p_room_id and round_number=v_round and user_id=v_user)
    into v_proposal_exists,v_proposal;
  if v_role='werewolf' then
    select coalesce(jsonb_agg(jsonb_build_object('nickname',p.nickname,'user_id',p.user_id) order by p.nickname),'[]'::jsonb)
      into v_team from werewolf_roles r join players p on p.room_id=r.room_id and p.user_id=r.user_id
      where r.room_id=p_room_id and r.role='werewolf' and p.is_alive=true;
  end if;
  return jsonb_build_object('role',v_role,'is_alive',coalesce(v_alive,false),
    'is_wolf_representative',(v_role='werewolf' and v_rep=v_user),'wolf_representative_user_id',case when v_role='werewolf' then v_rep else null end,'wolf_team',v_team,
    'action_submitted',v_done,'last_guard_target_user_id',v_last_guard,'seer_result',v_result,
    'ballot_submitted',v_ballot_exists,'ballot_target_user_id',v_ballot_target,
    'day_ready',v_ready,'rematch_ready',v_rematch_ready,'proposal_submitted',v_proposal_exists,'proposal_support',v_proposal);
end;
$$;

create or replace function public.ww_submit_night_action(
  p_room_id uuid, p_action_type text, p_target_user_id uuid default null,
  p_second_target_user_id uuid default null
) returns jsonb
language plpgsql security definer set search_path=public
as $$
declare
  v_user uuid:=auth.uid(); v_role text; v_round integer; v_stage text; v_rep uuid; v_last_guard uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_room_id::text,0));
  if not exists(select 1 from players where room_id=p_room_id and user_id=v_user and is_alive=true and coalesce(is_host,false)=false) then
    raise exception 'ผู้เล่นนี้ไม่มีสิทธิ์ส่งคำสั่ง';
  end if;
  select role into v_role from werewolf_roles where room_id=p_room_id and user_id=v_user;
  select round_number,public_data->>'stage' into v_round,v_stage from werewolf_game_state where room_id=p_room_id;
  if v_stage<>'night_actions' then raise exception 'ยังไม่ถึงช่วงใช้ความสามารถ'; end if;
  if not exists(select 1 from players where room_id=p_room_id and user_id=p_target_user_id and is_alive=true and coalesce(is_host,false)=false) then
    raise exception 'เป้าหมายไม่อยู่ในเกมหรือเสียชีวิตแล้ว';
  end if;
  if p_action_type in ('wolf_attack','wolf_frame') then
    if v_role<>'werewolf' then raise exception 'บทบาทนี้ใช้คำสั่งหมาป่าไม่ได้'; end if;
    select wolf_representative_user_id into v_rep from werewolf_private_rounds where room_id=p_room_id and round_number=v_round;
    if v_rep is distinct from v_user then raise exception 'คืนนี้คุณไม่ใช่ตัวแทนหมาป่า'; end if;
    if p_target_user_id=v_user then raise exception 'เลือกตัวเองไม่ได้'; end if;
  elsif p_action_type='seer_inspect' then
    if v_role<>'confused_seer' then raise exception 'บทบาทนี้ตรวจสอบไม่ได้'; end if;
    if p_target_user_id=v_user or p_second_target_user_id=v_user then raise exception 'ผู้หยั่งรู้สับสนห้ามเลือกตัวเอง'; end if;
    if p_second_target_user_id is null then raise exception 'กรุณาเลือกผู้เล่นให้ครบสองคน'; end if;
    if p_target_user_id=p_second_target_user_id then raise exception 'ผู้หยั่งรู้ต้องเลือกผู้เล่นสองคนที่แตกต่างกัน'; end if;
    if not exists(select 1 from players where room_id=p_room_id and user_id=p_second_target_user_id and is_alive=true and coalesce(is_host,false)=false) then raise exception 'ผู้เล่นคนที่สองไม่อยู่ในเกม'; end if;
  elsif p_action_type='bodyguard_protect' then
    if v_role<>'foolish_bodyguard' then raise exception 'บทบาทนี้ปกป้องไม่ได้'; end if;
    if p_target_user_id=v_user then raise exception 'บอดี้การ์ดห้ามปกป้องตัวเอง'; end if;
    select target_user_id into v_last_guard from werewolf_night_actions where room_id=p_room_id and actor_user_id=v_user and action_type='bodyguard_protect' and round_number=v_round-1;
    if v_last_guard=p_target_user_id then raise exception 'ห้ามปกป้องคนเดิมติดต่อกันสองคืน'; end if;
  else raise exception 'ชนิดคำสั่งไม่ถูกต้อง'; end if;
  insert into werewolf_night_actions(room_id,round_number,actor_user_id,action_type,target_user_id,second_target_user_id)
    values(p_room_id,v_round,v_user,p_action_type,p_target_user_id,p_second_target_user_id)
  on conflict(room_id,round_number,actor_user_id) do update set action_type=excluded.action_type,
    target_user_id=excluded.target_user_id,second_target_user_id=excluded.second_target_user_id,
    private_result=null,submitted_at=now();
  return jsonb_build_object('success',true,'submitted',true);
end;
$$;

create or replace function public.ww_mark_day_ready(p_room_id uuid)
returns jsonb language plpgsql security definer set search_path=public
as $$
declare v_user uuid:=auth.uid(); v_round integer; v_stage text; v_alive integer; v_ready integer;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_room_id::text,0));
  if not exists(select 1 from players where room_id=p_room_id and user_id=v_user and is_alive=true and coalesce(is_host,false)=false) then raise exception 'ผู้เล่นนี้ไม่มีสิทธิ์'; end if;
  select round_number,public_data->>'stage' into v_round,v_stage from werewolf_game_state where room_id=p_room_id for update;
  if v_stage<>'day_discussion' then raise exception 'ไม่อยู่ในช่วงพูดคุย'; end if;
  insert into werewolf_day_ready(room_id,round_number,user_id) values(p_room_id,v_round,v_user) on conflict do nothing;
  select count(*) into v_alive from players where room_id=p_room_id and is_alive=true and coalesce(is_host,false)=false;
  select count(*) into v_ready from werewolf_day_ready where room_id=p_room_id and round_number=v_round;
  if v_alive>0 and v_alive=v_ready then
    update werewolf_game_state set public_data=jsonb_set(coalesce(public_data,'{}'::jsonb),'{stage}','"vote_proposal"'::jsonb,true),phase_ends_at=now()+interval '60 seconds',updated_at=now() where room_id=p_room_id;
  end if;
  return jsonb_build_object('success',true,'ready_count',v_ready,'total_players',v_alive,'all_ready',(v_alive=v_ready));
end;
$$;

create or replace function public.ww_submit_vote_proposal(
  p_room_id uuid,
  p_support boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_round integer;
  v_stage text;
  v_alive integer;
  v_yes integer;
  v_no integer;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_room_id::text, 0));

  if not exists (
    select 1
    from public.players
    where room_id = p_room_id
      and user_id = v_user
      and is_alive = true
      and coalesce(is_host, false) = false
  ) then
    raise exception 'ผู้เล่นนี้ไม่มีสิทธิ์เสนอเริ่มโหวต';
  end if;

  select round_number, public_data->>'stage'
    into v_round, v_stage
  from public.werewolf_game_state
  where room_id = p_room_id
  for update;

  if v_stage <> 'vote_proposal' then
    raise exception 'ไม่อยู่ในช่วงเสนอเริ่มโหวต';
  end if;

  insert into public.werewolf_vote_proposals (
    room_id, round_number, user_id, support
  )
  values (
    p_room_id, v_round, v_user, p_support
  )
  on conflict (room_id, round_number, user_id)
  do update set
    support = excluded.support,
    updated_at = now();

  select count(*)
    into v_alive
  from public.players
  where room_id = p_room_id
    and is_alive = true
    and coalesce(is_host, false) = false;

  select
    count(*) filter (where support),
    count(*) filter (where not support)
    into v_yes, v_no
  from public.werewolf_vote_proposals
  where room_id = p_room_id
    and round_number = v_round;

  if v_yes > v_alive / 2 then
    -- IMPORTANT: do not set phase='voting'.
    -- The table's phase CHECK constraint does not accept that value.
    -- 'voting' is a substage kept in public_data.stage; phase remains 'day'.
    update public.werewolf_game_state
    set
      public_data = jsonb_set(
        jsonb_set(
          coalesce(public_data, '{}'::jsonb),
          '{stage}',
          '"voting"'::jsonb,
          true
        ),
        '{proposal}',
        jsonb_build_object('yes', v_yes, 'no', v_no),
        true
      ),
      phase_ends_at = now() + interval '90 seconds',
      updated_at = now()
    where room_id = p_room_id;
  else
    update public.werewolf_game_state
    set
      public_data = jsonb_set(
        jsonb_set(
          coalesce(public_data, '{}'::jsonb),
          '{proposal}',
          jsonb_build_object('yes', v_yes, 'no', v_no),
          true
        ),
        '{stage}',
        '"vote_proposal"'::jsonb,
        true
      ),
      updated_at = now()
    where room_id = p_room_id;
  end if;

  return jsonb_build_object(
    'success', true,
    'yes', v_yes,
    'no', v_no,
    'required', floor(v_alive / 2.0) + 1,
    'started', (v_yes > v_alive / 2)
  );
end;
$$;

create or replace function public.ww_submit_ballot(p_room_id uuid,p_target_user_id uuid default null)
returns jsonb language plpgsql security definer set search_path=public
as $$
declare v_user uuid:=auth.uid(); v_round integer; v_stage text;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_room_id::text,0));
  if not exists(select 1 from players where room_id=p_room_id and user_id=v_user and is_alive=true and coalesce(is_host,false)=false) then raise exception 'ผู้เล่นที่เสียชีวิตแล้วลงคะแนนไม่ได้'; end if;
  select round_number,public_data->>'stage' into v_round,v_stage from werewolf_game_state where room_id=p_room_id for update;
  if v_stage<>'voting' then raise exception 'ยังไม่อยู่ในช่วงลงคะแนน'; end if;
  if p_target_user_id is not null and not exists(select 1 from players where room_id=p_room_id and user_id=p_target_user_id and is_alive=true) then raise exception 'ผู้เล่นเป้าหมายไม่อยู่ในเกม'; end if;
  insert into werewolf_ballots(room_id,round_number,user_id,target_user_id) values(p_room_id,v_round,v_user,p_target_user_id)
  on conflict(room_id,round_number,user_id) do update set target_user_id=excluded.target_user_id,updated_at=now();
  return jsonb_build_object('success',true,'submitted',true);
end;
$$;

-- The game loop is idempotent and may be called by every player's polling loop.
create or replace function public.ww_advance_game(p_room_id uuid)
returns jsonb language plpgsql security definer set search_path=public
as $$
declare
  v_state werewolf_game_state%rowtype; v_pub jsonb; v_stage text; v_round integer; v_now timestamptz:=now();
  v_alive integer; v_ready integer; v_required integer; v_submitted integer; v_rep uuid;
  v_wolf_action werewolf_night_actions%rowtype; v_action werewolf_night_actions%rowtype;
  v_attack uuid; v_frame uuid; v_interceptor uuid; v_guard_wounded boolean; v_wounded_guard uuid; v_is_bodyguard boolean; v_death uuid; v_death_name text; v_role text;
  v_wolves integer; v_others integer; v_winner text; v_yes integer; v_no integer; v_isbad boolean;
  v_top integer; v_top_count integer; v_tied integer; v_pass integer; v_vote_target uuid; v_events jsonb; v_tally jsonb;
  v_loser_penalties jsonb := '[]'::jsonb;
  v_penalty_pool text[] := ARRAY[
    'เต้นท่าหุ่นยนต์ 15 วินาที แบบจริงจังเหมือนขึ้นเวทีประกวด',
    'ร้องเพลงอะไรก็ได้ 1 ท่อน ด้วยเสียงโอเปร่า',
    'ทำเสียงไก่ขัน 3 รอบ พร้อมท่าประกอบ',
    'พูดชมทีมชนะคนละ 1 ประโยค แบบพิธีกรงานรางวัล',
    'เดินแบบนางงาม 1 รอบ พร้อมโบกมือให้แฟนคลับในจินตนาการ',
    'เล่าเรื่องผี 20 วินาที แต่ต้องทำเสียงเอฟเฟกต์เอง',
    'ทำท่าดีใจเหมือนได้แชมป์โลก 10 วินาที',
    'พูดว่า ฉันจะไม่ประมาทอีกแล้ว ด้วยเสียงผู้ประกาศข่าว',
    'ทำเสียงเป็ด 10 วินาที โดยห้ามหลุดขำ',
    'พูดชมตัวเอง 3 ข้อ แบบมั่นใจเกินร้อย',
    'อธิบายว่าทำไมทีมตัวเองถึงแพ้ ภายใน 15 วินาที',
    'ทำท่าหุ่นโชว์เสื้อผ้า 10 วินาที แล้วโพสท่าปิดท้าย'
  ];
begin
  if not exists(select 1 from players where room_id=p_room_id and user_id=auth.uid() and coalesce(is_host,false)=false)
     and not exists(select 1 from rooms where id=p_room_id and host_user_id=auth.uid()) then
    raise exception 'ไม่มีสิทธิ์ดำเนินเกม';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_room_id::text,0));
  select * into v_state from werewolf_game_state where room_id=p_room_id for update;
  if not found then return jsonb_build_object('success',false,'closed',true); end if;
  v_pub:=coalesce(v_state.public_data,'{}'::jsonb); v_stage:=v_pub->>'stage'; v_round:=v_state.round_number;

  -- Disconnect safety: a stale Host or a player missing for over 60 seconds closes the room.
  if v_state.phase not in ('lobby','ended') and exists(
    select 1 from rooms r where r.id=p_room_id and r.host_last_seen_at < v_now-interval '60 seconds'
  ) or (v_state.phase not in ('lobby','ended') and exists(
    select 1 from players p where p.room_id=p_room_id and coalesce(p.is_host,false)=false and p.last_seen_at < v_now-interval '60 seconds'
  )) then
    delete from rooms where id=p_room_id;
    return jsonb_build_object('success',true,'cancelled',true,'reason','ผู้เล่นหรือ Host ขาดการเชื่อมต่อ');
  end if;

  if v_stage='game_over' then
    select count(*) into v_ready from werewolf_rematch_ready where room_id=p_room_id;
    select count(*) into v_alive from players where room_id=p_room_id and coalesce(is_host,false)=false;
    if v_ready<v_alive and v_state.phase_ends_at is not null and v_state.phase_ends_at<=v_now then
      delete from rooms where id=p_room_id;
      return jsonb_build_object('success',true,'cancelled',true,'reason','ผู้เล่นพร้อมเล่นซ้ำไม่ครบภายใน 60 วินาที');
    end if;
  end if;

  if v_stage='night_intro' and (v_state.phase_ends_at is null or v_state.phase_ends_at<=v_now) then
    select p.user_id into v_rep from werewolf_roles r join players p on p.room_id=r.room_id and p.user_id=r.user_id
      where r.room_id=p_room_id and r.role='werewolf' and p.is_alive=true order by random() limit 1;
    insert into werewolf_private_rounds(room_id,round_number,wolf_representative_user_id)
      values(p_room_id,v_round,v_rep) on conflict(room_id,round_number) do update set wolf_representative_user_id=excluded.wolf_representative_user_id;
    update werewolf_game_state set public_data=jsonb_set(v_pub,'{stage}','"night_actions"'::jsonb,true),phase_ends_at=v_now+interval '60 seconds',updated_at=v_now where room_id=p_room_id;
    return jsonb_build_object('success',true,'stage','night_actions');
  end if;

  if v_stage='night_actions' then
    select wolf_representative_user_id into v_rep from werewolf_private_rounds where room_id=p_room_id and round_number=v_round;
    select count(*) into v_required from werewolf_roles r join players p on p.room_id=r.room_id and p.user_id=r.user_id
      where r.room_id=p_room_id and p.is_alive=true and r.role in ('confused_seer','foolish_bodyguard');
    if v_rep is not null then v_required:=v_required+1; end if;
    select count(*) into v_submitted from werewolf_night_actions where room_id=p_room_id and round_number=v_round;
    if v_submitted>=v_required or v_state.phase_ends_at<=v_now then
      select * into v_wolf_action from werewolf_night_actions where room_id=p_room_id and round_number=v_round and actor_user_id=v_rep;
      if v_wolf_action.action_type='wolf_attack' then v_attack:=v_wolf_action.target_user_id; end if;
      if v_wolf_action.action_type='wolf_frame' then v_frame:=v_wolf_action.target_user_id; end if;

      if v_frame is not null then
        insert into werewolf_player_effects(room_id,user_id,effect_type,created_round) values(p_room_id,v_frame,'framed',v_round)
        on conflict(room_id,user_id,effect_type) do update set created_round=excluded.created_round,created_at=now();
        v_events:=coalesce(v_pub->'events','[]'::jsonb)||jsonb_build_array(jsonb_build_object('type','night','text','คืนนี้หมู่บ้านมีพิรุธลอยเต็มอากาศ ใครทำตัวลับ ๆ พรุ่งนี้มีเฉลย!'));
      end if;

      -- Resolve every living seer's private inspection independently.
      for v_action in
        select a.* from werewolf_night_actions a
        join werewolf_roles r on r.room_id=a.room_id and r.user_id=a.actor_user_id
        where a.room_id=p_room_id and a.round_number=v_round and r.role='confused_seer' and a.action_type='seer_inspect'
        order by a.submitted_at
      loop
        select exists(select 1 from werewolf_roles where room_id=p_room_id and user_id=v_action.target_user_id and role='werewolf')
          or exists(select 1 from werewolf_roles where room_id=p_room_id and user_id=v_action.second_target_user_id and role='werewolf')
          or exists(select 1 from werewolf_player_effects where room_id=p_room_id and effect_type='framed' and user_id in (v_action.target_user_id,v_action.second_target_user_id))
          into v_isbad;
        update werewolf_night_actions set private_result=jsonb_build_object('message',case when v_isbad then 'มีตัวแสบแฝงอยู่ในสองคนนี้อย่างน้อยหนึ่งคน! จับตาดี ๆ อย่าเพิ่งไว้ใจใคร' else 'สองคนนี้ยังไม่พบพิรุธ… หรือผู้หยั่งรู้จะง่วงเองก็ไม่รู้!' end)
          where id=v_action.id;
        delete from werewolf_player_effects where room_id=p_room_id and effect_type='framed' and user_id in (v_action.target_user_id,v_action.second_target_user_id);
      end loop;

      -- A bodyguard intercepting an attack, or directly targeted by a wolf,
      -- survives the first hit and is publicly announced as severely wounded.
      -- A later hit after the wounded effect already exists is fatal.
      if v_attack is not null then
        select a.actor_user_id into v_interceptor
          from werewolf_night_actions a
          join werewolf_roles r on r.room_id=a.room_id and r.user_id=a.actor_user_id
          where a.room_id=p_room_id and a.round_number=v_round and r.role='foolish_bodyguard'
            and a.action_type='bodyguard_protect' and a.target_user_id=v_attack
          order by a.submitted_at limit 1;

        if v_interceptor is null then
          select exists(
            select 1 from werewolf_roles
            where room_id=p_room_id and user_id=v_attack and role='foolish_bodyguard'
          ) into v_is_bodyguard;
          if v_is_bodyguard then
            -- The bodyguard was attacked directly rather than intercepting for someone else.
            v_interceptor := v_attack;
          else
            v_death := v_attack;
          end if;
        end if;

        if v_interceptor is not null then
          select exists(
            select 1 from werewolf_player_effects
            where room_id=p_room_id and user_id=v_interceptor and effect_type='bodyguard_wounded'
          ) into v_guard_wounded;
          if v_guard_wounded then
            v_death := v_interceptor;
            delete from werewolf_player_effects
            where room_id=p_room_id and user_id=v_interceptor and effect_type='bodyguard_wounded';
          else
            insert into werewolf_player_effects(room_id,user_id,effect_type,created_round)
              values(p_room_id,v_interceptor,'bodyguard_wounded',v_round)
              on conflict(room_id,user_id,effect_type) do nothing;
            v_wounded_guard := v_interceptor;
          end if;
        end if;
      end if;

      if v_death is not null then
        update players set is_alive=false where room_id=p_room_id and user_id=v_death and is_alive=true;
        select nickname into v_death_name from players where room_id=p_room_id and user_id=v_death;
        v_events:=coalesce(v_events,coalesce(v_pub->'events','[]'::jsonb))||jsonb_build_array(jsonb_build_object('type','death','nickname',v_death_name,'text',coalesce(v_death_name,'ผู้เล่น')||' ไม่ได้ตื่นมาจิบกาแฟเช้านี้… ได้ตั๋วพักเกมไปเรียบร้อย!'));
      elsif v_wounded_guard is not null then
        v_events:=coalesce(v_events,coalesce(v_pub->'events','[]'::jsonb))||jsonb_build_array(jsonb_build_object('type','bodyguard_wounded','text','บอดี้การ์ดโดนทำร้ายสาหัส! สภาพเหมือนผ่านศึกมา 8 ภาค แต่ยังไม่ยอมออกจากเกม!'));
      else
        v_events:=coalesce(v_events,coalesce(v_pub->'events','[]'::jsonb))||jsonb_build_array(jsonb_build_object('type','dawn','text','คืนนี้ไม่มีใครหายไป! หมาป่าคงติดธุระหรือแอบไปกินขนมอยู่แน่ ๆ'));
      end if;
      select count(*) into v_wolves from werewolf_roles r join players p on p.room_id=r.room_id and p.user_id=r.user_id where r.room_id=p_room_id and r.role='werewolf' and p.is_alive=true;
      select count(*) into v_others from werewolf_roles r join players p on p.room_id=r.room_id and p.user_id=r.user_id where r.room_id=p_room_id and r.role<>'werewolf' and p.is_alive=true;
      v_winner:=case when v_wolves=0 then 'villagers' when v_wolves>=v_others then 'werewolves' else null end;
      if v_winner is not null then
        select coalesce(jsonb_agg(
          jsonb_build_object(
            'nickname', coalesce(p.nickname, 'ผู้เล่น'),
            'penalty', v_penalty_pool[1 + floor(random() * array_length(v_penalty_pool, 1))::integer]
          ) order by p.joined_at
        ), '[]'::jsonb)
        into v_loser_penalties
        from players p
        join werewolf_roles r on r.room_id = p.room_id and r.user_id = p.user_id
        where p.room_id = p_room_id
          and coalesce(p.is_host, false) = false
          and ((v_winner = 'werewolves' and r.role <> 'werewolf')
            or (v_winner = 'villagers' and r.role = 'werewolf'));
        v_events := coalesce(v_events, '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
          'type','game_over',
          'text',case when v_winner = 'werewolves'
            then 'หมาป่าคว้าชัยแล้ว! ชาวบ้านเตรียมรับภารกิจลงโทษแบบสุ่มรายคนได้เลยจ้า!'
            else 'ชาวบ้านจับโป๊ะหมาป่าได้หมด! ฝั่งหมาป่าเตรียมรับภารกิจลงโทษคนละหนึ่งดอก!'
          end
        ));
        update werewolf_game_state set phase='ended',phase_ends_at=v_now+interval '60 seconds',
          public_data=jsonb_build_object('stage','game_over','winner',v_winner,'events',v_events,
            'last_event',v_events->(jsonb_array_length(v_events)-1),'loser_penalties',v_loser_penalties),
          updated_at=v_now where room_id=p_room_id;
      else
        update werewolf_game_state set phase='day',phase_ends_at=v_now+interval '5 minutes',
          public_data=jsonb_build_object('stage','day_discussion','events',v_events,'last_event',v_events->(jsonb_array_length(v_events)-1)),updated_at=v_now where room_id=p_room_id;
      end if;
      return jsonb_build_object('success',true,'resolved','night','winner',v_winner);
    end if;
  end if;

  if v_stage='day_discussion' then
    select count(*) into v_alive from players where room_id=p_room_id and is_alive=true and coalesce(is_host,false)=false;
    select count(*) into v_ready from werewolf_day_ready where room_id=p_room_id and round_number=v_round;
    if (v_alive>0 and v_ready=v_alive) or v_state.phase_ends_at<=v_now then
      update werewolf_game_state set public_data=jsonb_set(v_pub,'{stage}','"vote_proposal"'::jsonb,true),phase_ends_at=v_now+interval '60 seconds',updated_at=v_now where room_id=p_room_id;
      return jsonb_build_object('success',true,'stage','vote_proposal');
    end if;
  end if;

  if v_stage='vote_proposal' and v_state.phase_ends_at<=v_now then
    v_events:=coalesce(v_pub->'events','[]'::jsonb)||jsonb_build_array(jsonb_build_object('type','no_execution','text','ประชุมจนคอแห้ง แต่คะแนนยังไม่มา… วันนี้ยังไม่มีใครได้ตั๋วออกจากหมู่บ้าน!'));
    update werewolf_game_state set phase='day',public_data=jsonb_build_object('stage','vote_result','events',v_events,'last_event',v_events->(jsonb_array_length(v_events)-1)),phase_ends_at=v_now+interval '6 seconds',updated_at=v_now where room_id=p_room_id;
    return jsonb_build_object('success',true,'stage','vote_result');
  end if;

  if v_stage='voting' then
    select count(*) into v_alive from players where room_id=p_room_id and is_alive=true and coalesce(is_host,false)=false;
    select count(*) into v_ready from werewolf_ballots where room_id=p_room_id and round_number=v_round;
    if v_ready>=v_alive or v_state.phase_ends_at<=v_now then
      select count(*) into v_pass from players p left join werewolf_ballots b on b.room_id=p_room_id and b.round_number=v_round and b.user_id=p.user_id
        where p.room_id=p_room_id and p.is_alive=true and coalesce(p.is_host,false)=false and (b.user_id is null or b.target_user_id is null);
      select coalesce(jsonb_agg(jsonb_build_object('nickname',p.nickname,'votes',coalesce(q.cnt,0)) order by coalesce(q.cnt,0) desc,p.joined_at),'[]'::jsonb)
        into v_tally
        from players p left join (
          select target_user_id,count(*)::integer as cnt from werewolf_ballots
          where room_id=p_room_id and round_number=v_round and target_user_id is not null group by target_user_id
        ) q on q.target_user_id=p.user_id
        where p.room_id=p_room_id and p.is_alive=true and coalesce(p.is_host,false)=false;
      select max(cnt) into v_top from (select count(*) cnt from werewolf_ballots where room_id=p_room_id and round_number=v_round and target_user_id is not null group by target_user_id) q;
      if v_top is null then v_top:=0; end if;
      select count(*) into v_tied from (select count(*) cnt from werewolf_ballots where room_id=p_room_id and round_number=v_round and target_user_id is not null group by target_user_id having count(*)=v_top) q;
      if v_tied=1 and v_top>0 and v_pass<v_top then
        select target_user_id into v_vote_target from werewolf_ballots where room_id=p_room_id and round_number=v_round and target_user_id is not null group by target_user_id having count(*)=v_top limit 1;
        update players set is_alive=false where room_id=p_room_id and user_id=v_vote_target;
        select nickname into v_death_name from players where room_id=p_room_id and user_id=v_vote_target;
        v_events:=coalesce(v_pub->'events','[]'::jsonb)||jsonb_build_array(jsonb_build_object('type','execution','nickname',v_death_name,'votes',v_top,'text',v_death_name||' ได้รับตั๋วเชิญออกจากหมู่บ้านด้วยคะแนน '||v_top||' เสียง ขอให้เดินทางปลอดภัย!'));
      else
        v_events:=coalesce(v_pub->'events','[]'::jsonb)||jsonb_build_array(jsonb_build_object('type','no_execution','text','นับคะแนนแล้วเสมอกันหรือคะแนนผ่านนำ! วันนี้ทุกคนรอดตัวไปก่อน อย่าเพิ่งดีใจดัง!'));
      end if;
      select count(*) into v_wolves from werewolf_roles r join players p on p.room_id=r.room_id and p.user_id=r.user_id where r.room_id=p_room_id and r.role='werewolf' and p.is_alive=true;
      select count(*) into v_others from werewolf_roles r join players p on p.room_id=r.room_id and p.user_id=r.user_id where r.room_id=p_room_id and r.role<>'werewolf' and p.is_alive=true;
      v_winner:=case when v_wolves=0 then 'villagers' when v_wolves>=v_others then 'werewolves' else null end;
      if v_winner is not null then
        select coalesce(jsonb_agg(
          jsonb_build_object(
            'nickname', coalesce(p.nickname, 'ผู้เล่น'),
            'penalty', v_penalty_pool[1 + floor(random() * array_length(v_penalty_pool, 1))::integer]
          ) order by p.joined_at
        ), '[]'::jsonb)
        into v_loser_penalties
        from players p
        join werewolf_roles r on r.room_id = p.room_id and r.user_id = p.user_id
        where p.room_id = p_room_id
          and coalesce(p.is_host, false) = false
          and ((v_winner = 'werewolves' and r.role <> 'werewolf')
            or (v_winner = 'villagers' and r.role = 'werewolf'));
        v_events := coalesce(v_events, '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
          'type','game_over',
          'text',case when v_winner = 'werewolves'
            then 'หมาป่าคว้าชัยแล้ว! ชาวบ้านเตรียมรับภารกิจลงโทษแบบสุ่มรายคนได้เลยจ้า!'
            else 'ชาวบ้านจับโป๊ะหมาป่าได้หมด! ฝั่งหมาป่าเตรียมรับภารกิจลงโทษคนละหนึ่งดอก!'
          end
        ));
        update werewolf_game_state set phase='ended',phase_ends_at=v_now+interval '60 seconds',
          public_data=jsonb_build_object('stage','game_over','winner',v_winner,'events',v_events,
            'last_event',v_events->(jsonb_array_length(v_events)-1),'vote_tally',v_tally,
            'pass_votes',v_pass,'loser_penalties',v_loser_penalties),
          updated_at=v_now where room_id=p_room_id;
      else
        update werewolf_game_state set phase='day',public_data=jsonb_build_object('stage','vote_result','events',v_events,'last_event',v_events->(jsonb_array_length(v_events)-1),'vote_tally',v_tally,'pass_votes',v_pass),phase_ends_at=v_now+interval '6 seconds',updated_at=v_now where room_id=p_room_id;
      end if;
      return jsonb_build_object('success',true,'resolved','voting','winner',v_winner);
    end if;
  end if;

  if v_stage='vote_result' and v_state.phase_ends_at<=v_now then
    update werewolf_game_state set phase='night',round_number=v_round+1,
      public_data=jsonb_build_object('stage','night_intro','events',coalesce(v_pub->'events','[]'::jsonb)),
      phase_ends_at=v_now+interval '3 seconds',updated_at=v_now where room_id=p_room_id;
    return jsonb_build_object('success',true,'stage','night_intro','round',v_round+1);
  end if;
  return jsonb_build_object('success',true,'stage',v_stage,'phase',v_state.phase);
end;
$$;

create or replace function public.ww_get_game_summary(p_room_id uuid)
returns jsonb language plpgsql security definer set search_path=public
as $$
declare v_game werewolf_game_state%rowtype; v_roles jsonb; v_user uuid:=auth.uid();
begin
  if not exists(select 1 from rooms r where r.id=p_room_id and (r.host_user_id=v_user or exists(select 1 from players p where p.room_id=p_room_id and p.user_id=v_user))) then
    raise exception 'ไม่มีสิทธิ์ดูสรุปเกม';
  end if;
  select * into v_game from werewolf_game_state where room_id=p_room_id;
  if v_game.phase<>'ended' then raise exception 'ยังไม่จบเกม'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('nickname',p.nickname,'role',r.role,'is_alive',p.is_alive) order by p.joined_at),'[]'::jsonb)
    into v_roles from werewolf_roles r join players p on p.room_id=r.room_id and p.user_id=r.user_id where r.room_id=p_room_id;
  return jsonb_build_object(
    'winner',v_game.public_data->>'winner',
    'players',v_roles,
    'events',coalesce(v_game.public_data->'events','[]'::jsonb),
    'vote_tally',coalesce(v_game.public_data->'vote_tally','[]'::jsonb),
    'pass_votes',coalesce((v_game.public_data->>'pass_votes')::integer,0),
    'loser_penalties',coalesce(v_game.public_data->'loser_penalties','[]'::jsonb)
  );
end;
$$;

create or replace function public.ww_set_room_role_config(p_room_id uuid,p_wolves integer,p_seers integer,p_bodyguards integer)
returns jsonb language plpgsql security definer set search_path=public
as $$
declare v_room rooms%rowtype; v_total integer;
begin
  select * into v_room from rooms where id=p_room_id for update;
  if not found or v_room.host_user_id is distinct from auth.uid() then raise exception 'เฉพาะ Host เท่านั้นที่ตั้งค่าบทบาทได้'; end if;
  if v_room.status<>'waiting' then raise exception 'ตั้งค่าบทบาทได้ก่อนเริ่มเกมเท่านั้น'; end if;
  if p_wolves is null or p_seers is null or p_bodyguards is null or p_wolves<1 or p_seers<0 or p_bodyguards<0 then raise exception 'จำนวนบทบาทไม่ถูกต้อง'; end if;
  v_total:=p_wolves+p_seers+p_bodyguards;
  if v_total>v_room.max_players then raise exception 'จำนวนบทบาทรวมเกินจำนวนผู้เล่น'; end if;
  update rooms set wolf_count=p_wolves,seer_count=p_seers,bodyguard_count=p_bodyguards where id=p_room_id;
  return jsonb_build_object('success',true,'wolves',p_wolves,'seers',p_seers,'bodyguards',p_bodyguards,'villagers',v_room.max_players-v_total);
end;
$$;

create or replace function public.ww_start_configured_game(p_room_id uuid)
returns jsonb language plpgsql security definer set search_path=public
as $$
declare
  v_room rooms%rowtype; v_total integer; v_wolves integer; v_seers integer; v_guards integer;
  v_players uuid[]; v_roles text[]; v_i integer; v_j integer; v_tmp text; v_role text;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_room_id::text,0));
  select * into v_room from rooms where id=p_room_id for update;
  if not found or v_room.host_user_id is distinct from auth.uid() then raise exception 'เฉพาะ Host เท่านั้นที่เริ่มเกมได้'; end if;
  if v_room.status<>'waiting' then raise exception 'ห้องนี้เริ่มเกมไปแล้ว'; end if;
  select count(*) into v_total from players where room_id=p_room_id and coalesce(is_host,false)=false;
  if v_total<>v_room.max_players then raise exception 'ต้องมีผู้เล่นครบตามจำนวนที่กำหนดก่อนเริ่มเกม'; end if;
  v_wolves:=coalesce(v_room.wolf_count,case when v_total<=6 then 1 when v_total<=9 then 2 else 3 end);
  v_seers:=coalesce(v_room.seer_count,1); v_guards:=coalesce(v_room.bodyguard_count,1);
  if v_wolves<1 or v_seers<0 or v_guards<0 or v_wolves+v_seers+v_guards>v_total then raise exception 'จำนวนบทบาทไม่ถูกต้อง'; end if;
  v_roles:=array_fill('villager'::text,array[v_total]);
  for v_i in 1..v_wolves loop v_roles[v_i]:='werewolf'; end loop;
  for v_i in 1..v_seers loop v_roles[v_wolves+v_i]:='confused_seer'; end loop;
  for v_i in 1..v_guards loop v_roles[v_wolves+v_seers+v_i]:='foolish_bodyguard'; end loop;
  for v_i in reverse v_total..2 loop
    v_j:=1+floor(random()*v_i)::integer;
    v_tmp:=v_roles[v_i]; v_roles[v_i]:=v_roles[v_j]; v_roles[v_j]:=v_tmp;
  end loop;
  select array_agg(id order by random()) into v_players from players where room_id=p_room_id and coalesce(is_host,false)=false;
  delete from werewolf_roles where room_id=p_room_id;
  for v_i in 1..v_total loop
    v_role:=v_roles[v_i];
    insert into werewolf_roles(room_id,player_id,user_id,role)
      select p_room_id,p.id,p.user_id,v_role from players p where p.id=v_players[v_i];
  end loop;
  update players set is_alive=true,role_ready=false,last_seen_at=now() where room_id=p_room_id and coalesce(is_host,false)=false;
  update rooms set status='playing',host_last_seen_at=now(),wolf_count=v_wolves,seer_count=v_seers,bodyguard_count=v_guards where id=p_room_id;
  insert into werewolf_game_state(room_id,phase,round_number,phase_started_at,phase_ends_at,public_data,updated_at)
    values(p_room_id,'night',1,now(),null,jsonb_build_object('stage','role_reveal','events','[]'::jsonb),now())
  on conflict(room_id) do update set phase='night',round_number=1,phase_started_at=now(),phase_ends_at=null,
    public_data=jsonb_build_object('stage','role_reveal','events','[]'::jsonb),updated_at=now();
  return jsonb_build_object('success',true,'players',v_total,'wolves',v_wolves,'seers',v_seers,'bodyguards',v_guards,'villagers',v_total-v_wolves-v_seers-v_guards);
end;
$$;

create or replace function public.ww_ready_rematch(p_room_id uuid)
returns jsonb language plpgsql security definer set search_path=public
as $$
declare
  v_user uuid:=auth.uid(); v_ready integer; v_total integer; v_max integer; v_deadline timestamptz; v_players uuid[]; v_roles text[]; v_i integer; v_j integer; v_tmp text; v_role text; v_idx integer:=0;
  v_wolves integer; v_seers integer; v_guards integer;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_room_id::text,0));
  if not exists(select 1 from players where room_id=p_room_id and user_id=v_user and coalesce(is_host,false)=false) then raise exception 'ไม่มีสิทธิ์เล่นซ้ำในห้องนี้'; end if;
  select phase_ends_at into v_deadline from werewolf_game_state where room_id=p_room_id and phase='ended';
  if not found then raise exception 'เกมยังไม่จบ'; end if;
  if v_deadline is not null and v_deadline<=now() then
    delete from rooms where id=p_room_id;
    return jsonb_build_object('success',true,'cancelled',true,'reason','หมดเวลาเตรียมเล่นซ้ำ');
  end if;
  insert into werewolf_rematch_ready(room_id,user_id) values(p_room_id,v_user) on conflict do nothing;
  select count(*) into v_ready from werewolf_rematch_ready where room_id=p_room_id;
  select count(*),max(r.max_players) into v_total,v_max from players p join rooms r on r.id=p.room_id where p.room_id=p_room_id and coalesce(p.is_host,false)=false;
  if v_ready<v_total then return jsonb_build_object('success',true,'ready_count',v_ready,'total_players',v_total,'started',false); end if;

  select coalesce(wolf_count,case when v_max<=6 then 1 when v_max<=9 then 2 else 3 end),coalesce(seer_count,1),coalesce(bodyguard_count,1)
    into v_wolves,v_seers,v_guards from rooms where id=p_room_id;
  v_roles:=array_fill('villager'::text,array[v_total]);
  for v_i in 1..v_wolves loop v_roles[v_i]:='werewolf'; end loop;
  for v_i in 1..v_seers loop v_roles[v_wolves+v_i]:='confused_seer'; end loop;
  for v_i in 1..v_guards loop v_roles[v_wolves+v_seers+v_i]:='foolish_bodyguard'; end loop;
  for v_i in reverse v_total..2 loop
    v_j:=1+floor(random()*v_i)::integer;
    v_tmp:=v_roles[v_i]; v_roles[v_i]:=v_roles[v_j]; v_roles[v_j]:=v_tmp;
  end loop;
  select array_agg(id order by random()) into v_players from players where room_id=p_room_id and coalesce(is_host,false)=false;
  delete from werewolf_night_actions where room_id=p_room_id;
  delete from werewolf_private_rounds where room_id=p_room_id;
  delete from werewolf_player_effects where room_id=p_room_id;
  delete from werewolf_day_ready where room_id=p_room_id;
  delete from werewolf_vote_proposals where room_id=p_room_id;
  delete from werewolf_ballots where room_id=p_room_id;
  delete from werewolf_rematch_ready where room_id=p_room_id;
  delete from werewolf_roles where room_id=p_room_id;
  for v_i in 1..v_total loop
    v_role:=v_roles[v_i];
    insert into werewolf_roles(room_id,player_id,user_id,role)
      select p_room_id,p.id,p.user_id,v_role from players p where p.id=v_players[v_i];
  end loop;
  update players set is_alive=true,role_ready=false,last_seen_at=now() where room_id=p_room_id and coalesce(is_host,false)=false;
  update rooms set status='playing',host_last_seen_at=now() where id=p_room_id;
  insert into werewolf_game_state(room_id,phase,round_number,phase_started_at,phase_ends_at,public_data,updated_at)
    values(p_room_id,'night',1,now(),null,jsonb_build_object('stage','role_reveal','events','[]'::jsonb),now())
  on conflict(room_id) do update set phase='night',round_number=1,phase_started_at=now(),phase_ends_at=null,
    public_data=jsonb_build_object('stage','role_reveal','events','[]'::jsonb),updated_at=now();
  return jsonb_build_object('success',true,'ready_count',v_ready,'total_players',v_total,'started',true);
end;
$$;

-- Client RPC permissions. Functions check auth.uid() and the room membership on every call.
revoke all on function public.ww_mark_werewolf_role_ready(uuid) from public, anon;
revoke all on function public.ww_heartbeat(uuid) from public, anon;
revoke all on function public.ww_get_private_context(uuid) from public, anon;
revoke all on function public.ww_submit_night_action(uuid,text,uuid,uuid) from public, anon;
revoke all on function public.ww_mark_day_ready(uuid) from public, anon;
revoke all on function public.ww_submit_vote_proposal(uuid,boolean) from public, anon;
revoke all on function public.ww_submit_ballot(uuid,uuid) from public, anon;
revoke all on function public.ww_advance_game(uuid) from public, anon;
revoke all on function public.ww_get_game_summary(uuid) from public, anon;
revoke all on function public.ww_ready_rematch(uuid) from public, anon;
revoke all on function public.ww_set_room_role_config(uuid,integer,integer,integer) from public, anon;
revoke all on function public.ww_start_configured_game(uuid) from public, anon;
grant execute on function public.ww_mark_werewolf_role_ready(uuid) to authenticated;
grant execute on function public.ww_heartbeat(uuid) to authenticated;
grant execute on function public.ww_get_private_context(uuid) to authenticated;
grant execute on function public.ww_submit_night_action(uuid,text,uuid,uuid) to authenticated;
grant execute on function public.ww_mark_day_ready(uuid) to authenticated;
grant execute on function public.ww_submit_vote_proposal(uuid,boolean) to authenticated;
grant execute on function public.ww_submit_ballot(uuid,uuid) to authenticated;
grant execute on function public.ww_advance_game(uuid) to authenticated;
grant execute on function public.ww_get_game_summary(uuid) to authenticated;
grant execute on function public.ww_ready_rematch(uuid) to authenticated;
grant execute on function public.ww_set_room_role_config(uuid,integer,integer,integer) to authenticated;
grant execute on function public.ww_start_configured_game(uuid) to authenticated;

commit;
