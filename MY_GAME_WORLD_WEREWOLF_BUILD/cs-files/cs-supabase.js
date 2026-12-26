/* C.S. Files uses a dedicated Supabase client and auth storage key.
 * This keeps its guest identity separate from the existing Werewolf client.
 * The publishable key is safe for browser use; never put a service_role key here.
 */
(() => {
  'use strict';

  const SUPABASE_URL = 'https://ijlegwpatirkkqnncdho.supabase.co';
  const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_CgUyWRV_iL-XYw49hL_48g_gOUPs2Mp';

  if (!window.supabase || typeof window.supabase.createClient !== 'function') {
    window.csFilesInitError = new Error('โหลด Supabase SDK ไม่สำเร็จ กรุณาตรวจสอบอินเทอร์เน็ต');
    console.error(window.csFilesInitError);
    return;
  }

  try {
    window.csFilesClient = window.supabase.createClient(
      SUPABASE_URL,
      SUPABASE_PUBLISHABLE_KEY,
      {
        auth: {
          storage: window.sessionStorage,
          storageKey: 'mgw-cs-files-auth-session-v1',
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: false
        },
        realtime: { params: { eventsPerSecond: 10 } }
      }
    );
  } catch (error) {
    window.csFilesInitError = error;
    console.error('C.S. Files Supabase initialization failed:', error);
  }

  window.csFilesEnsureGuest = async function csFilesEnsureGuest() {
    if (!window.csFilesClient) throw window.csFilesInitError || new Error('เชื่อมต่อ Supabase ไม่สำเร็จ');
    const { data, error } = await window.csFilesClient.auth.getSession();
    if (error) throw error;
    if (data.session) return data.session;
    const { data: guest, error: guestError } = await window.csFilesClient.auth.signInAnonymously();
    if (guestError) throw guestError;
    if (!guest.session) throw new Error('สร้างตัวตนผู้เล่นแบบ Guest ไม่สำเร็จ');
    return guest.session;
  };

  window.csFilesFriendlyError = function csFilesFriendlyError(error) {
    const raw = String(error && error.message ? error.message : error || '');
    if (/Anonymous sign-ins are disabled|anonymous.*disabled/i.test(raw)) {
      return 'โปรเจกต์ Supabase ยังไม่ได้เปิด Anonymous Sign-ins กรุณาเปิดที่ Authentication → Sign In / Providers → Anonymous';
    }
    if (/cs_files_rooms|cs_files_players|cs_files_create_room|cs_files_join_room|cs_files_get_lobby|cs_files_add_bot|cs_files_remove_bot|cs_files_mark_ready|cs_files_start_game|cs_files_get_my_role|cs_files_games|cs_files_player_roles/i.test(raw) && /does not exist|schema cache|could not find/i.test(raw)) {
      return 'ยังไม่ได้ติดตั้ง SQL ของ C.S. Files ครบ กรุณารัน CSF_01_ONLINE_ROOM_LOBBY.sql และ CSF_02_ROLE_ASSIGNMENT.sql ตามลำดับ';
    }
    if (/Invalid API key|JWT/i.test(raw)) return 'Supabase ปฏิเสธคีย์หรือ Session กรุณาตรวจการตั้งค่าโปรเจกต์';
    if (/Failed to fetch|NetworkError|Load failed/i.test(raw)) return 'เชื่อมต่ออินเทอร์เน็ตหรือ Supabase ไม่สำเร็จ';
    const known = {
      CSF_ROOM_NOT_FOUND: 'ไม่พบรหัสห้องนี้ หรือห้องไม่ได้เปิดรับผู้เล่นแล้ว',
      CSF_ROOM_FULL: 'ห้องเต็มแล้ว มีผู้เล่นครบ 5 คน',
      CSF_ROOM_CLOSED: 'ห้องนี้ปิดแล้ว',
      CSF_DUPLICATE_NAME: 'ชื่อนี้มีผู้เล่นในห้องใช้แล้ว กรุณาเปลี่ยนชื่อ',
      CSF_HOST_NOT_PLAYER: 'เครื่องกลางเป็นผู้ควบคุมห้อง ไม่สามารถนั่งเป็นผู้เล่นได้',
      CSF_HOST_ONLY: 'คำสั่งนี้ทำได้จากเครื่องกลางที่สร้างห้องเท่านั้น',
      CSF_ROOM_NOT_FULL: 'ต้องมีผู้เล่นครบ 5 คนก่อนจึงจะยืนยันความพร้อมได้',
      CSF_ALREADY_IN_OTHER_ROOM: 'บัญชีนี้เข้าร่วมห้องนี้อยู่แล้ว กรุณาใช้ห้องเดิมหรือเปิดหน้าต่างใหม่',
      CSF_INVALID_NAME: 'ชื่อผู้เล่นต้องมีความยาว 1–18 ตัวอักษร',
      CSF_BOTS_IN_LOBBY: 'ยังมีบอทอยู่ในห้อง กรุณานำบอทออกและให้ผู้เล่นจริงเข้าครบ 5 คนก่อน',
      CSF_HUMANS_ONLY: 'การเริ่มเกมต้องมีผู้เล่นจริงครบทั้ง 5 คน บอทใช้ทดสอบที่นั่งเท่านั้น',
      CSF_GAME_ALREADY_STARTED: 'เกมนี้เริ่มไปแล้ว ไม่สามารถสุ่มบทบาทซ้ำได้',
      CSF_ROLE_NOT_FOUND: 'ไม่พบบทบาทของผู้เล่นนี้ กรุณากลับไปตรวจสอบห้อง',
      CSF_ROOM_NOT_READY: 'กรุณายืนยันผู้เล่นครบ 5 คนก่อนเริ่มเกม',
      CSF_PLAYER_ONLY: 'หน้านี้สำหรับผู้เล่นในห้องเท่านั้น'
    };
    for (const [code, message] of Object.entries(known)) {
      if (raw.includes(code)) return message;
    }
    return raw || 'เกิดข้อผิดพลาดที่ไม่ทราบสาเหตุ';
  };
})();
