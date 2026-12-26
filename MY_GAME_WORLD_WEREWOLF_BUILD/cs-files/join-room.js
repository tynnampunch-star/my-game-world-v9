(() => {
  'use strict';

  const CAPACITY = 5;
  const JOINED_ROOM_KEY = 'mgw-cs-files-player-room-code-v1';
  const JOINED_SEAT_KEY = 'mgw-cs-files-player-seat-v1';
  const client = window.csFilesClient;
  const $ = (id) => document.getElementById(id);

  const form = $('joinRoomForm');
  const codeInput = $('joinRoomCode');
  const nameInput = $('joinPlayerName');
  const message = $('joinMessage');
  const joinedPanel = $('joinedPanel');
  const joinedRoomLabel = $('joinedRoomLabel');
  const joinedPlayers = $('joinedPlayers');
  const joinButton = $('joinRoomButton');
  const joinedCount = $('joinedCount');
  const joinedRoomStatus = $('joinedRoomStatus');
  const joinedConnectionStatus = $('joinedConnectionStatus');

  if (!form || !codeInput || !nameInput || !message || !joinedPanel || !joinedPlayers || !joinButton) return;

  let joinedCode = null;
  let joinedSeatNo = null;
  let lobbyChannel = null;
  let pollTimer = null;
  let busy = false;

  function showMessage(text, type = '') {
    message.textContent = text;
    message.className = `form-message${type ? ` ${type}` : ''}`;
  }

  function friendly(error) {
    return window.csFilesFriendlyError ? window.csFilesFriendlyError(error) : (error?.message || 'เกิดข้อผิดพลาด');
  }

  function setConnection(state, text) {
    if (!joinedConnectionStatus) return;
    joinedConnectionStatus.className = `connection-pill ${state}`;
    joinedConnectionStatus.replaceChildren();
    const dot = document.createElement('i');
    const label = document.createElement('span');
    label.textContent = text;
    joinedConnectionStatus.append(dot, label);
  }

  function renderLobby(room) {
    if (!room || room.room_code !== joinedCode) return;
    const players = Array.isArray(room.players) ? room.players : [];
    joinedRoomLabel.textContent = `รหัสห้อง ${room.room_code}`;
    joinedCount.textContent = `${room.player_count ?? players.length} / ${CAPACITY} คน`;
    joinedRoomStatus.textContent = room.status === 'in_progress'
      ? 'เกมเริ่มแล้ว · กำลังเปิดหน้าบทบาทส่วนตัวของคุณ…'
      : room.status === 'ready'
        ? 'เครื่องกลางยืนยันผู้เล่นครบแล้ว · รอเริ่มเกม'
        : 'ห้องเปิดอยู่ · รายชื่อผู้เล่นจะอัปเดตแบบเรียลไทม์';
    if (room.status === 'in_progress') {
      window.location.replace(`player-game.html?room=${encodeURIComponent(joinedCode)}`);
      return;
    }
    joinedPlayers.replaceChildren();
    for (let seat = 1; seat <= CAPACITY; seat += 1) {
      const player = players.find((item) => Number(item.seat_no) === seat) || null;
      const row = document.createElement('div');
      row.className = `joined-player-row${player ? ' is-filled' : ''}`;
      const name = document.createElement('strong');
      name.textContent = player ? player.nickname : `ที่นั่ง ${seat} · ว่าง`;
      const type = document.createElement('small');
      if (!player) type.textContent = 'รอผู้เล่น';
      else if (player.player_type === 'bot') type.textContent = 'บอททดสอบ';
      else type.textContent = Number(player.seat_no) === Number(joinedSeatNo) ? 'คุณ' : 'ผู้เล่นออนไลน์';
      row.append(name, type);
      joinedPlayers.append(row);
    }
  }

  async function ensureClient() {
    if (!client || !window.csFilesEnsureGuest) throw window.csFilesInitError || new Error('โหลดระบบ Supabase ไม่สำเร็จ');
    return window.csFilesEnsureGuest();
  }

  async function refreshLobby() {
    if (!joinedCode) return null;
    const { data, error } = await client.rpc('cs_files_get_lobby', { p_room_code: joinedCode });
    if (error) throw error;
    renderLobby(data);
    return data;
  }

  async function refreshQuietly() {
    try {
      await refreshLobby();
      setConnection('is-live', 'ออนไลน์ · ซิงก์แล้ว');
    } catch (error) {
      setConnection('is-error', 'เชื่อมต่อขัดข้อง');
      console.warn('C.S. Files player lobby refresh:', error);
    }
  }

  async function watchRoom(roomId) {
    if (!roomId || !client) return;
    if (lobbyChannel) await client.removeChannel(lobbyChannel);
    lobbyChannel = client
      .channel(`cs-files-player-lobby-${roomId}-${joinedSeatNo}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'cs_files_players', filter: `room_id=eq.${roomId}` }, refreshQuietly)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'cs_files_rooms', filter: `id=eq.${roomId}` }, refreshQuietly)
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') setConnection('is-live', 'ออนไลน์ · เรียลไทม์');
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') setConnection('is-error', 'กำลังเชื่อมต่อใหม่');
      });
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(refreshQuietly, 8000);
  }

  async function enterLobby(code, seatNo) {
    joinedCode = code;
    joinedSeatNo = Number(seatNo);
    sessionStorage.setItem(JOINED_ROOM_KEY, code);
    sessionStorage.setItem(JOINED_SEAT_KEY, String(joinedSeatNo));
    codeInput.readOnly = true;
    nameInput.readOnly = true;
    joinButton.disabled = true;
    joinButton.textContent = 'เข้าร่วมห้องแล้ว ✓';
    joinedPanel.hidden = false;
    const current = await refreshLobby();
    if (!current?.room_id) throw new Error('ไม่พบข้อมูลห้องหลังเข้าร่วม');
    await watchRoom(current.room_id);
    setConnection('is-live', 'ออนไลน์ · เรียลไทม์');
  }

  codeInput.addEventListener('input', () => {
    codeInput.value = codeInput.value.replace(/\D/g, '').slice(0, 6);
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    const code = codeInput.value.trim();
    const name = nameInput.value.trim();
    if (!/^\d{6}$/.test(code)) {
      showMessage('กรุณากรอกรหัสห้องเป็นตัวเลข 6 หลัก', 'error');
      codeInput.focus();
      return;
    }
    if (!name || name.length > 18) {
      showMessage('กรุณากรอกชื่อผู้เล่น 1–18 ตัวอักษร', 'error');
      nameInput.focus();
      return;
    }

    busy = true;
    joinButton.disabled = true;
    showMessage('กำลังเชื่อมต่อและเข้าร่วมห้องออนไลน์…');
    try {
      await ensureClient();
      const { data, error } = await client.rpc('cs_files_join_room', {
        p_room_code: code,
        p_nickname: name
      });
      if (error) throw error;
      if (!data?.room_id || !data?.seat_no) throw new Error('ข้อมูลการเข้าร่วมห้องไม่ครบ');
      await enterLobby(code, data.seat_no);
      showMessage(`เข้าร่วมห้อง ${code} สำเร็จ · คุณอยู่ที่นั่ง ${data.seat_no}`, 'success');
    } catch (error) {
      showMessage(friendly(error), 'error');
      console.error('C.S. Files join room:', error);
      joinButton.disabled = false;
    } finally {
      busy = false;
    }
  });

  async function restoreJoinedRoom() {
    const savedCode = sessionStorage.getItem(JOINED_ROOM_KEY);
    const savedSeat = sessionStorage.getItem(JOINED_SEAT_KEY);
    if (!savedCode || !savedSeat) return;
    try {
      await ensureClient();
      codeInput.value = savedCode;
      nameInput.value = 'ผู้เล่น';
      await enterLobby(savedCode, Number(savedSeat));
      showMessage(`กลับเข้าสู่ห้อง ${savedCode} แล้ว`, 'success');
    } catch (error) {
      setConnection('is-error', 'ไม่สามารถกู้คืนห้อง');
      showMessage(`กู้คืนห้องเดิมไม่สำเร็จ: ${friendly(error)} · กรอกรหัสและชื่อเพื่อเข้าร่วมใหม่`, 'error');
      sessionStorage.removeItem(JOINED_ROOM_KEY);
      sessionStorage.removeItem(JOINED_SEAT_KEY);
      joinedCode = null;
      joinedSeatNo = null;
      codeInput.readOnly = false;
      nameInput.readOnly = false;
      joinButton.disabled = false;
      joinButton.textContent = 'เข้าร่วมห้อง →';
    }
  }

  window.addEventListener('beforeunload', () => {
    if (pollTimer) clearInterval(pollTimer);
    if (lobbyChannel && client) client.removeChannel(lobbyChannel);
  });

  restoreJoinedRoom();
})();
