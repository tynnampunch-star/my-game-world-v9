-- MY GAME WORLD · Werewolf V8
-- Run ONCE in the same Supabase project where MWG_04 is installed.
-- Includes:
-- 1) Seer: exactly two different living players; cannot select self.
-- 2) Bodyguard: survives the first hit, whether directly targeted or intercepting;
--    public announcement says the bodyguard is severely wounded. A later hit is fatal.
-- 3) Playful public announcements across night/dawn/voting/game-over events.
-- 4) Every member of the losing team (alive or eliminated) receives an independent random penalty.
--    Duplicate penalties are allowed; assignments are persisted in werewolf_game_state.public_data.
-- No tables are created/dropped and no existing room/player/game data is deleted.

begin;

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

create or replace function public.ww_get_host_display_state(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_state public.werewolf_game_state%rowtype;
  v_pub jsonb;
  v_stage text;
  v_total integer := 0;
  v_alive integer := 0;
  v_dead integer := 0;
  v_completed integer := 0;
  v_required integer := 0;
  v_yes integer := 0;
  v_no integer := 0;
  v_players jsonb := '[]'::jsonb;
  v_events jsonb := '[]'::jsonb;
  v_progress_label text := 'สถานะเกม';
  v_progress_detail text := '';
begin
  if v_user is null or not exists (
    select 1 from public.rooms r
    where r.id = p_room_id and r.host_user_id = v_user
  ) then
    raise exception 'เฉพาะ Host ของห้องนี้เท่านั้นที่ดูแผงควบคุมได้';
  end if;

  select * into v_state
  from public.werewolf_game_state
  where room_id = p_room_id;
  if not found then
    raise exception 'ไม่พบสถานะเกมของห้องนี้';
  end if;

  v_pub := coalesce(v_state.public_data, '{}'::jsonb);
  v_stage := coalesce(v_pub->>'stage', '');

  select count(*)::integer,
         count(*) filter (where p.is_alive = true)::integer,
         count(*) filter (where p.is_alive = false)::integer
    into v_total, v_alive, v_dead
  from public.players p
  where p.room_id = p_room_id and coalesce(p.is_host, false) = false;

  select coalesce(
    jsonb_agg(
      jsonb_build_object('nickname', p.nickname, 'is_alive', coalesce(p.is_alive, false))
      order by p.joined_at
    ), '[]'::jsonb
  ) into v_players
  from public.players p
  where p.room_id = p_room_id and coalesce(p.is_host, false) = false;

  v_events := coalesce(v_pub->'events', '[]'::jsonb);

  if v_stage = 'role_reveal' then
    select count(*) filter (where p.role_ready = true)::integer
      into v_completed
    from public.players p
    where p.room_id = p_room_id and coalesce(p.is_host, false) = false;
    v_required := v_total;
    v_progress_label := 'ผู้เล่นรับทราบบทบาท';
    v_progress_detail := format('%s จาก %s คนรับทราบแล้ว', v_completed, v_required);
  elsif v_stage = 'night_intro' then
    v_completed := 0;
    v_required := 1;
    v_progress_label := 'เตรียมเข้าสู่คำสั่งกลางคืน';
    v_progress_detail := 'เครื่องกลางกำลังเปิดฉากราตรี';
  elsif v_stage = 'night_actions' then
    select count(*)::integer into v_required
    from public.werewolf_roles r
    join public.players p on p.room_id = r.room_id and p.user_id = r.user_id
    where r.room_id = p_room_id and p.is_alive = true
      and r.role in ('confused_seer', 'foolish_bodyguard');

    if exists (
      select 1 from public.werewolf_private_rounds pr
      where pr.room_id = p_room_id
        and pr.round_number = v_state.round_number
        and pr.wolf_representative_user_id is not null
    ) then
      v_required := v_required + 1;
    end if;

    select count(*)::integer into v_completed
    from public.werewolf_night_actions a
    where a.room_id = p_room_id and a.round_number = v_state.round_number;

    v_required := greatest(v_required, v_completed);
    v_progress_label := 'คำสั่งกลางคืนที่ส่งแล้ว';
    v_progress_detail := format('%s จาก %s คำสั่ง', v_completed, v_required);
  elsif v_stage = 'day_discussion' then
    select count(*)::integer into v_completed
    from public.werewolf_day_ready dr
    where dr.room_id = p_room_id and dr.round_number = v_state.round_number;
    v_required := v_alive;
    v_progress_label := 'ผู้เล่นพร้อมจบการอภิปราย';
    v_progress_detail := format('%s จาก %s คน', v_completed, v_required);
  elsif v_stage = 'vote_proposal' then
    select count(*) filter (where vp.support)::integer,
           count(*) filter (where not vp.support)::integer
      into v_yes, v_no
    from public.werewolf_vote_proposals vp
    where vp.room_id = p_room_id and vp.round_number = v_state.round_number;
    v_required := floor(v_alive / 2.0)::integer + 1;
    v_completed := v_yes;
    v_progress_label := 'คะแนนเห็นด้วยเพื่อเปิดโหวต';
    v_progress_detail := format('เห็นด้วย %s · ไม่เห็นด้วย %s · ต้องการ %s', v_yes, v_no, v_required);
  elsif v_stage = 'voting' then
    select count(*)::integer into v_completed
    from public.werewolf_ballots b
    where b.room_id = p_room_id and b.round_number = v_state.round_number;
    v_required := v_alive;
    v_progress_label := 'ผู้เล่นส่งคะแนนแล้ว';
    v_progress_detail := format('%s จาก %s คน · ไม่แสดงว่าใครเลือกใคร', v_completed, v_required);
  elsif v_stage = 'vote_result' then
    v_completed := 1;
    v_required := 1;
    v_progress_label := 'ประกาศผลการลงคะแนน';
    v_progress_detail := 'แสดงเฉพาะคะแนนรวม ไม่เปิดเผยผู้ลงคะแนน';
  elsif v_stage = 'game_over' then
    select count(*)::integer into v_completed
    from public.werewolf_rematch_ready rr
    where rr.room_id = p_room_id;
    v_required := v_total;
    v_progress_label := 'ผู้เล่นพร้อมเล่นอีกครั้ง';
    v_progress_detail := format('%s จาก %s คน', v_completed, v_required);
  else
    v_progress_label := 'กำลังเตรียมเกม';
    v_progress_detail := 'กำลังรอสถานะเกม';
  end if;

  return jsonb_build_object(
    'phase', v_state.phase,
    'stage', v_stage,
    'round_number', v_state.round_number,
    'phase_started_at', v_state.phase_started_at,
    'phase_ends_at', v_state.phase_ends_at,
    'total_players', v_total,
    'alive_players', v_alive,
    'dead_players', v_dead,
    'players', v_players,
    'progress', jsonb_build_object(
      'label', v_progress_label,
      'completed', v_completed,
      'total', v_required,
      'detail', v_progress_detail
    ),
    'proposal', coalesce(v_pub->'proposal', jsonb_build_object('yes', v_yes, 'no', v_no)),
    'vote_tally', coalesce(v_pub->'vote_tally', '[]'::jsonb),
    'pass_votes', coalesce((v_pub->>'pass_votes')::integer, 0),
    'winner', v_pub->>'winner',
    'loser_penalties', coalesce(v_pub->'loser_penalties', '[]'::jsonb),
    'last_event', coalesce(v_pub->'last_event', '{}'::jsonb),
    'events', v_events
  );
end;
$$;

revoke all on function public.ww_submit_night_action(uuid,text,uuid,uuid) from public, anon;
grant execute on function public.ww_submit_night_action(uuid,text,uuid,uuid) to authenticated;

revoke all on function public.ww_advance_game(uuid) from public, anon;
grant execute on function public.ww_advance_game(uuid) to authenticated;

revoke all on function public.ww_get_game_summary(uuid) from public, anon;
grant execute on function public.ww_get_game_summary(uuid) to authenticated;

revoke all on function public.ww_get_host_display_state(uuid) from public, anon;
grant execute on function public.ww_get_host_display_state(uuid) to authenticated;

commit;
