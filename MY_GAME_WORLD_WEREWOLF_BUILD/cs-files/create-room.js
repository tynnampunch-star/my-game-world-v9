(() => {
  'use strict';

  const CAPACITY = 5;
  const HOST_ROOM_KEY = 'mgw-cs-files-host-room-code-v1';
  const client = window.csFilesClient;
  const $ = (id) => document.getElementById(id);

  const createButton = $('reviewButton');
  const formMessage = $('formMessage');
  const roomCodeDisplay = $('roomCodeDisplay');
  const roomCodeStatus = $('roomCodeStatus');
  const roomStatusSummary = $('roomStatusSummary');
  const copyButton = $('copyRoomCodeButton');
  const addBotButton = $('addBotButton');
  const botMessage = $('botMessage');
  const seatGrid = $('seatGrid');
  const lobbyPanel = $('onlineLobbyPanel');
  const connectionStatus = $('connectionStatus');
  const onlineLobbyStatus = $('onlineLobbyStatus');
  const markReadyButton = $('markReadyButton');
  const startGameButton = $('startGameButton');

  if (!createButton || !formMessage || !roomCodeDisplay || !copyButton || !addBotButton || !seatGrid) return;

  let room = null;
  let lobbyChannel = null;
  let pollTimer = null;
  let busy = false;

  function setMessage(text, type = '') {
    formMessage.textContent = text;
    formMessage.className = `form-message${type ? ` ${type}` : ''}`;
  }

  function setConnection(state, text) {
    if (!connectionStatus) return;
    connectionStatus.className = `connection-pill ${state}`;
    connectionStatus.replaceChildren();
    const dot = document.createElement('i');
    const label = document.createElement('span');
    label.textContent = text;
    connectionStatus.append(dot, label);
  }

  function friendly(error) {
    return window.csFilesFriendlyError ? window.csFilesFriendlyError(error) : (error?.message || 'เกิดข้อผิดพลาด');
  }

  function makeElement(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function renderSeats() {
    seatGrid.replaceChildren();
    const players = Array.isArray(room?.players) ? room.players : [];
    for (let seat = 1; seat <= CAPACITY; seat += 1) {
      const player = players.find((item) => Number(item.seat_no) === seat) || null;
      const isBot = player?.player_type === 'bot';
      const card = makeElement('div', `seat-card${player ? ' seat-occupied' : ''}${isBot ? ' seat-bot' : ''}`);
      card.append(makeElement('span', 'seat-number', String(seat).padStart(2, '0')));
      card.append(makeElement('span', 'seat-symbol', isBot ? '🤖' : '♟'));
      card.append(makeElement('strong', '', player ? player.nickname : `ผู้เล่น ${seat}`));
      card.append(makeElement('small', '', player ? (isBot ? 'บอทเติมที่นั่ง' : 'ออนไลน์ในห้อง') : 'รอผู้เล่นเข้าร่วม'));
      if (isBot && room?.status !== 'in_progress') {
        const removeButton = makeElement('button', 'remove-bot-button', 'นำบอทออก');
        removeButton.type = 'button';
        removeButton.dataset.removeBot = player.id;
        removeButton.setAttribute('aria-label', `นำ${player.nickname}ออกจากห้อง`);
        card.append(removeButton);
      }
      seatGrid.append(card);
    }
  }

  function render() {
    const hasRoom = Boolean(room?.room_code && room?.room_id);
    const players = hasRoom && Array.isArray(room.players) ? room.players : [];
    const count = hasRoom ? Number(room.player_count ?? players.length) : 0;
    const humanCount = players.filter((item) => item.player_type === 'human').length;
    const botCount = players.filter((item) => item.player_type === 'bot').length;
    const empty = Math.max(0, CAPACITY - count);
    const isReady = room?.status === 'ready';
    const gameStarted = room?.status === 'in_progress';

    roomCodeDisplay.textContent = hasRoom ? room.room_code : '------';
    roomCodeStatus.textContent = hasRoom ? (gameStarted ? 'เริ่มเกมแล้ว' : isReady ? 'ผู้เล่นครบ · พร้อมเริ่มเกม' : 'กำลังรอผู้เล่นเข้าร่วม') : 'ยังไม่ได้สร้างห้อง';
    copyButton.disabled = !hasRoom;
    addBotButton.disabled = !hasRoom || empty === 0 || room.status !== 'waiting' || busy;
    addBotButton.textContent = hasRoom ? `＋ เพิ่มบอท (${empty} ที่นั่งว่าง)` : '＋ เพิ่มบอท';
    createButton.innerHTML = hasRoom ? (gameStarted ? 'เกมเริ่มแล้ว' : 'สร้างห้องใหม่ <span>↻</span>') : 'สร้างห้อง <span>→</span>';
    createButton.disabled = busy || gameStarted;

    if (roomStatusSummary) {
      roomStatusSummary.textContent = hasRoom ? `${gameStarted ? 'เกมเริ่มแล้ว · สุ่มบทบาทเรียบร้อย' : isReady ? 'พร้อมเริ่มเกม' : 'รอผู้เล่น'} · ${count}/${CAPACITY} คน` : 'ยังไม่ได้สร้างห้อง';
      roomStatusSummary.classList.toggle('pending-text', !hasRoom || (!isReady && !gameStarted));
      roomStatusSummary.classList.toggle('ready-text', isReady || gameStarted);
    }

    if (lobbyPanel) lobbyPanel.hidden = !hasRoom;
    if (onlineLobbyStatus) {
      onlineLobbyStatus.textContent = !hasRoom ? '' : gameStarted
        ? 'เกมเริ่มแล้ว · ผู้เล่นแต่ละคนสามารถเปิดดูบทบาทส่วนตัวบนอุปกรณ์ของตนได้ เครื่องกลางจะไม่เห็นบทบาทของใคร'
        : isReady
          ? 'ผู้เล่นจริงครบ 5 คนแล้ว · กดเริ่มเกมเพื่อสุ่มบทบาทแบบส่วนตัวให้ผู้เล่นแต่ละคน'
          : `มีผู้เล่น ${count} จาก 5 คน (${humanCount} คนจริง · ${botCount} บอท) · รายชื่อจะอัปเดตอัตโนมัติ`;
    }
    if (markReadyButton) {
      markReadyButton.hidden = !hasRoom || isReady || gameStarted;
      markReadyButton.disabled = !hasRoom || count !== CAPACITY || humanCount !== CAPACITY || busy || room?.status !== 'waiting';
      markReadyButton.textContent = count !== CAPACITY
        ? `รอผู้เล่นครบ ${CAPACITY} คน (${count}/${CAPACITY})`
        : humanCount !== CAPACITY
          ? `นำบอทออกและให้ผู้เล่นจริงเข้าครบ (${humanCount}/${CAPACITY})`
          : 'ยืนยันผู้เล่นครบ · เตรียมสุ่มบทบาท';
    }
    if (startGameButton) {
      startGameButton.hidden = !isReady || gameStarted;
      startGameButton.disabled = !isReady || busy || humanCount !== CAPACITY;
      startGameButton.textContent = 'เริ่มเกมและสุ่มบทบาท →';
    }
    if (botMessage) {
      botMessage.textContent = !hasRoom
        ? 'สร้างห้องก่อน แล้วจึงเพิ่มบอทเพื่อทดสอบจำนวนผู้เล่นได้'
        : gameStarted
          ? 'เกมเริ่มแล้ว · ไม่สามารถเพิ่มหรือนำผู้เล่นออกได้'
          : isReady
            ? 'ห้องพร้อมเริ่มเกมแล้ว'
            : botCount > 0
              ? `มีบอท ${botCount} คน · นำบอทออกก่อนเริ่มเกม แล้วให้ผู้เล่นจริงเข้าร่วมแทน`
              : empty === 0
                ? 'ผู้เล่นจริงครบ 5 คนแล้ว · กดยืนยันความพร้อมเพื่อเริ่มเกม'
                : `มีที่นั่งว่าง ${empty} ที่ · ส่งรหัสให้เพื่อนเข้าร่วมจากอุปกรณ์อื่นได้`;
    }
    renderSeats();
  }

  async function ensureClient() {
    if (!client || !window.csFilesEnsureGuest) throw window.csFilesInitError || new Error('โหลดระบบ Supabase ไม่สำเร็จ');
    return window.csFilesEnsureGuest();
  }

  async function fetchLobby() {
    if (!room?.room_code) return;
    const { data, error } = await client.rpc('cs_files_get_lobby', { p_room_code: room.room_code });
    if (error) throw error;
    room = data;
    render();
  }

  async function refreshQuietly() {
    try {
      await fetchLobby();
      setConnection('is-live', 'ออนไลน์ · ซิงก์แล้ว');
    } catch (error) {
      setConnection('is-error', 'เชื่อมต่อขัดข้อง');
      console.warn('C.S. Files lobby refresh:', error);
    }
  }

  async function watchRoom() {
    if (!room?.room_id || !client) return;
    if (lobbyChannel) await client.removeChannel(lobbyChannel);
    lobbyChannel = client
      .channel(`cs-files-host-lobby-${room.room_id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'cs_files_players', filter: `room_id=eq.${room.room_id}` }, refreshQuietly)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'cs_files_rooms', filter: `id=eq.${room.room_id}` }, refreshQuietly)
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') setConnection('is-live', 'ออนไลน์ · เรียลไทม์');
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') setConnection('is-error', 'กำลังเชื่อมต่อใหม่');
      });
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(refreshQuietly, 8000);
  }

  async function copyRoomCode() {
    if (!room?.room_code) return;
    try {
      await navigator.clipboard.writeText(room.room_code);
      copyButton.textContent = 'คัดลอกแล้ว ✓';
      setMessage(`คัดลอกรหัสห้อง ${room.room_code} แล้ว`, 'success');
    } catch (_) {
      setMessage(`คัดลอกไม่สำเร็จ · รหัสห้องคือ ${room.room_code}`, 'error');
    }
  }

  createButton.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    render();
    setMessage('กำลังเชื่อมต่อและสร้างห้องออนไลน์…');
    try {
      await ensureClient();
      const { data, error } = await client.rpc('cs_files_create_room');
      if (error) throw error;
      if (!data?.room_id || !data?.room_code) throw new Error('Supabase ส่งข้อมูลห้องกลับมาไม่ครบ');
      room = data;
      sessionStorage.setItem(HOST_ROOM_KEY, data.room_code);
      copyButton.textContent = 'คัดลอกรหัส';
      await fetchLobby();
      await watchRoom();
      setMessage(`สร้างห้องออนไลน์ ${room.room_code} สำเร็จ · ส่งรหัสให้เพื่อนเข้าจากอุปกรณ์อื่นได้`, 'success');
    } catch (error) {
      setMessage(friendly(error), 'error');
      console.error('C.S. Files create room:', error);
    } finally {
      busy = false;
      render();
    }
  });

  addBotButton.addEventListener('click', async () => {
    if (!room?.room_id || busy || room.status !== 'waiting') return;
    busy = true;
    render();
    try {
      const { error } = await client.rpc('cs_files_add_bot', { p_room_id: room.room_id });
      if (error) throw error;
      await fetchLobby();
      setMessage('เพิ่มบอทลงที่นั่งว่างแล้ว', 'success');
    } catch (error) {
      setMessage(friendly(error), 'error');
    } finally {
      busy = false;
      render();
    }
  });

  seatGrid.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-remove-bot]');
    if (!button || !room?.room_id || busy) return;
    busy = true;
    render();
    try {
      const { error } = await client.rpc('cs_files_remove_bot', {
        p_room_id: room.room_id,
        p_player_id: button.dataset.removeBot
      });
      if (error) throw error;
      await fetchLobby();
      setMessage('นำบอทออกแล้ว · สามารถส่งรหัสให้ผู้เล่นจริงเข้ามาแทนได้', 'success');
    } catch (error) {
      setMessage(friendly(error), 'error');
    } finally {
      busy = false;
      render();
    }
  });

  startGameButton?.addEventListener('click', async () => {
    if (!room?.room_id || busy || room.status !== 'ready') return;
    const confirmed = window.confirm('เริ่มเกมและสุ่มบทบาทให้ผู้เล่นทั้ง 5 คนใช่หรือไม่? บทบาทจะเป็นข้อมูลส่วนตัวและเครื่องกลางจะไม่เห็น');
    if (!confirmed) return;
    busy = true;
    render();
    setMessage('กำลังสุ่มบทบาทให้ผู้เล่นแต่ละคน…');
    try {
      const { data, error } = await client.rpc('cs_files_start_game', { p_room_id: room.room_id });
      if (error) throw error;
      await fetchLobby();
      setMessage('เริ่มเกมแล้ว · ระบบสุ่มบทบาทส่วนตัวสำเร็จ ผู้เล่นเปิดดูบทบาทได้ที่อุปกรณ์ของตน', 'success');
    } catch (error) {
      setMessage(friendly(error), 'error');
    } finally {
      busy = false;
      render();
    }
  });

  markReadyButton?.addEventListener('click', async () => {
    if (!room?.room_id || busy || Number(room.player_count) !== CAPACITY) return;
    busy = true;
    render();
    try {
      const { data, error } = await client.rpc('cs_files_mark_ready', { p_room_id: room.room_id });
      if (error) throw error;
      await fetchLobby();
      setMessage('ยืนยันผู้เล่นครบ 5 คนแล้ว · ห้องพร้อมสำหรับขั้นตอนเริ่มเกม', 'success');
    } catch (error) {
      setMessage(friendly(error), 'error');
    } finally {
      busy = false;
      render();
    }
  });

  copyButton.addEventListener('click', copyRoomCode);

  async function restoreHostRoom() {
    const savedCode = sessionStorage.getItem(HOST_ROOM_KEY);
    if (!savedCode) return;
    try {
      await ensureClient();
      const { data, error } = await client.rpc('cs_files_get_lobby', { p_room_code: savedCode });
      if (error) throw error;
      room = data;
      render();
      await watchRoom();
      setMessage(`กลับเข้าสู่ห้อง ${room.room_code} แล้ว`, 'success');
    } catch (error) {
      sessionStorage.removeItem(HOST_ROOM_KEY);
      room = null;
      render();
      setMessage(`ไม่สามารถกู้คืนห้องเดิมได้: ${friendly(error)}`, 'error');
    }
  }

  window.addEventListener('beforeunload', () => {
    if (pollTimer) clearInterval(pollTimer);
    if (lobbyChannel && client) client.removeChannel(lobbyChannel);
  });

  render();
  restoreHostRoom();
})();
