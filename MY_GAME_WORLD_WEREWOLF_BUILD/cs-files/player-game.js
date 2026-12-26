(() => {
  'use strict';
  const client = window.csFilesClient;
  const $ = (id) => document.getElementById(id);
  const roomCode = new URLSearchParams(location.search).get('room') || sessionStorage.getItem('mgw-cs-files-player-room-code-v1');
  const loading = $('loadingState');
  const error = $('errorState');
  const locked = $('lockedState');
  const revealed = $('revealedState');
  const revealButton = $('revealRoleButton');
  const hideButton = $('hideRoleButton');
  let privateRole = null;

  function showError(message) {
    loading.hidden = true;
    locked.hidden = true;
    revealed.hidden = true;
    error.hidden = false;
    error.textContent = message;
  }

  function rolePresentation(roleKey) {
    const roles = {
      forensic: {
        name: 'นักนิติวิทยาศาสตร์', symbol: '🔬',
        description: 'คุณได้รับบทนักนิติวิทยาศาสตร์ของคดีนี้ หน้าที่การให้คำใบ้จะเริ่มหลังจากฆาตกรเลือกคำตอบลับเรียบร้อยแล้ว',
        next: 'ขั้นตอนถัดไป: รอฆาตกรเลือกคำตอบลับ จากนั้นระบบจะเปิดข้อมูลที่จำเป็นสำหรับการให้คำใบ้ให้คุณ'
      },
      murderer: {
        name: 'ฆาตกร', symbol: '🗡️',
        description: 'คุณได้รับบทฆาตกร คุณต้องเลือกคำตอบลับของคดีก่อนที่นักนิติวิทยาศาสตร์จะเริ่มให้คำใบ้',
        next: 'ขั้นตอนถัดไป: คุณจะได้รับหน้าจอเลือกคำตอบลับของคดี การเลือกนี้จะถูกเก็บเป็นความลับจากผู้สืบสวน'
      },
      investigator: {
        name: 'ผู้สืบสวน', symbol: '🕵️',
        description: 'คุณได้รับบทผู้สืบสวน ใช้คำใบ้จากนักนิติวิทยาศาสตร์เพื่อสืบหาคำตอบของคดี',
        next: 'ขั้นตอนถัดไป: รอฆาตกรเลือกคำตอบลับและรอรับคำใบ้จากนักนิติวิทยาศาสตร์'
      }
    };
    return roles[roleKey] || null;
  }

  async function init() {
    if (!roomCode || !/^\d{6}$/.test(roomCode)) throw new Error('ไม่พบรหัสห้อง กรุณากลับไปเข้าร่วมห้องอีกครั้ง');
    if (!client || !window.csFilesEnsureGuest) throw window.csFilesInitError || new Error('โหลดระบบ Supabase ไม่สำเร็จ');
    await window.csFilesEnsureGuest();
    const { data, error: rpcError } = await client.rpc('cs_files_get_my_role', { p_room_code: roomCode });
    if (rpcError) throw rpcError;
    if (!data?.role_key) throw new Error('ยังไม่พบบทบาทของคุณ หรือเกมยังไม่เริ่ม');
    privateRole = data;
    $('roomLabel').textContent = `ห้อง ${roomCode} · ที่นั่ง ${data.seat_no} · ${data.nickname}`;
    loading.hidden = true;
    locked.hidden = false;
  }

  revealButton.addEventListener('click', () => {
    if (!privateRole) return;
    const view = rolePresentation(privateRole.role_key);
    if (!view) return showError('ข้อมูลบทบาทไม่ถูกต้อง กรุณาติดต่อเครื่องกลาง');
    $('roleSymbol').textContent = view.symbol;
    $('roleName').textContent = view.name;
    $('roleDescription').textContent = view.description;
    $('roleNextStep').textContent = view.next;
    locked.hidden = true;
    revealed.hidden = false;
  });

  hideButton.addEventListener('click', () => {
    revealed.hidden = true;
    locked.hidden = false;
  });

  init().catch((err) => {
    console.error('C.S. Files private role load:', err);
    showError(window.csFilesFriendlyError ? window.csFilesFriendlyError(err) : (err?.message || 'โหลดบทบาทไม่สำเร็จ'));
  });
})();
