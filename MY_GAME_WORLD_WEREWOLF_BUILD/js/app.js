(() => {
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const sidebar = $('#sidebar');
  const scrim = $('#mobileScrim');
  const toast = $('#toast');
  let toastTimer;
  let activeFilter = 'all';

  function notify(message) {
    toast.textContent = message;
    toast.classList.add('show');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toast.classList.remove('show'), 2800);
  }

  function closeMobileMenu() {
    sidebar.classList.remove('open');
    scrim.classList.remove('show');
  }

  function showPage(page) {
    const target = $(`#page-${page}`);
    if (!target) return;
    $$('.page-section').forEach(section => section.classList.toggle('active', section === target));
    $$('.nav-link').forEach(link => link.classList.toggle('active', link.dataset.page === page));
    closeMobileMenu();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    if (page === 'games') applyFilters();
  }

  function applyFilters() {
    const query = ($('#gameSearch')?.value || '').trim().toLowerCase();
    const grids = ['#homeGameGrid', '#allGameGrid'];
    grids.forEach(gridSelector => {
      const grid = $(gridSelector);
      if (!grid) return;
      const cards = $$('.game-card', grid);
      let visible = 0;
      cards.forEach(card => {
        const categoryMatches = activeFilter === 'all' || card.dataset.gameCategory === activeFilter;
        const nameMatches = !query || (card.dataset.gameName || card.querySelector('h3')?.textContent || '').toLowerCase().includes(query);
        const show = categoryMatches && nameMatches;
        card.hidden = !show;
        if (show) visible++;
      });
      const empty = gridSelector === '#homeGameGrid' ? $('#homeEmpty') : $('#allEmpty');
      if (empty) empty.hidden = visible !== 0;
    });
    $$('.filter-chip').forEach(chip => chip.classList.toggle('active', chip.dataset.filter === activeFilter));
  }

  $$('.nav-link').forEach(link => link.addEventListener('click', () => showPage(link.dataset.page)));
  $$('[data-go]').forEach(button => button.addEventListener('click', () => showPage(button.dataset.go)));
  $('#menuToggle')?.addEventListener('click', () => {
    sidebar.classList.toggle('open');
    scrim.classList.toggle('show');
  });
  scrim.addEventListener('click', closeMobileMenu);

  $$('[data-category]').forEach(card => card.addEventListener('click', () => {
    activeFilter = card.dataset.category;
    showPage('games');
    applyFilters();
  }));
  $$('[data-filter]').forEach(chip => chip.addEventListener('click', () => {
    activeFilter = chip.dataset.filter;
    applyFilters();
  }));
  $('#gameSearch')?.addEventListener('input', applyFilters);

 
  // ===== SUPABASE ROOM SYSTEM =====

  let activeHostRoom = null;
  let hostRoomChannel = null;
  let hostGameStateChannel = null;
  let activeHostGameState = null;
  let activeHostDisplayState = null;
  let hostMasterClockTimer = null;
  let hostAnnouncementSignature = '';
  let hostAnnouncementHideTimer = null;
  let latestHostPlayers = [];
  let hostAvatarAssignments = {};
  let hostAvatarAssignmentKey = '';
  let refreshPlayersInProgress = false;
  let hostRefreshQueued = false;
  let hostPlayerPollTimer = null;
  let hostGameStatePollTimer = null;
  let playerGameStateChannel = null;
  let playerGameStatePollTimer = null;
  let playerGameStateCheckBusy = false;
  let revealedRoleKey = null;
  let activeRoleRoomId = null;
  let activeRoleUserId = null;
  let roleReadyPollTimer = null;
  let roleReadyRefreshBusy = false;
  let playerRoomWatchTimer = null;
  let playerRoomWatchBusy = false;
  let activePlayerRoomId = null;
  let activePlayerUserId = null;
  let playerHeartbeatTimer = null;
  let hostHeartbeatTimer = null;
  let playerGameplayPanel = null;
  let playerGameplayUiKey = '';
  let playerGameplayBusy = false;

  // จำกัดรหัสห้อง 6 ตัว
  $('#roomCode')?.addEventListener('input', event => {
    event.target.value = event.target.value
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 6);
  });

 
  // Role preset by player count; Host can adjust each role before creating the room.
  function updateWerewolfRoleDefaults(forcePreset = false) {
    const total = Number($('#playerCount')?.value || 5);
    const presets = {5:1,6:1,7:2,8:2,9:2,10:3,11:3,12:3};
    const wolf = $('#createWolfCount');
    const seer = $('#createSeerCount');
    const guard = $('#createBodyguardCount');
    if (forcePreset || !wolf.dataset.touched) wolf.value = presets[total] || 1;
    if (forcePreset || !seer.dataset.touched) seer.value = 1;
    if (forcePreset || !guard.dataset.touched) guard.value = 1;
    const remaining = total - Number(wolf.value||0) - Number(seer.value||0) - Number(guard.value||0);
    const note = $('#createVillagerCount');
    if (note) note.textContent = remaining >= 0 ? `ชาวบ้าน ${remaining} คน` : 'จำนวนบทบาทรวมเกินจำนวนผู้เล่น';
    if (note) note.classList.toggle('is-invalid', remaining < 0 || Number(wolf.value)<1);
  }
  ['createWolfCount','createSeerCount','createBodyguardCount'].forEach(id => {
    const input = $('#'+id);
    input?.addEventListener('input', () => { input.dataset.touched='true'; updateWerewolfRoleDefaults(false); });
  });
  $('#playerCount')?.addEventListener('change', () => {
    ['createWolfCount','createSeerCount','createBodyguardCount'].forEach(id => { if ($('#'+id)) $('#'+id).dataset.touched=''; });
    updateWerewolfRoleDefaults(true);
  });
  updateWerewolfRoleDefaults(true);

  // Guest Login
  // IMPORTANT: each room creator/player must get a fresh anonymous auth identity.
  // Older builds reused an existing session. If a BlueStacks/browser instance was
  // cloned, several instances could inherit the same auth.uid(); vote proposals are
  // keyed by user_id, so those players overwrote one another's YES/NO response.
  // We now sign out the local session immediately before creating/joining a room.
  async function ensureGuestSession({ fresh = false } = {}) {
    const { data, error } = await supabaseClient.auth.getSession();
    if (error) throw error;

    if (fresh && data.session) {
      const { error: signOutError } = await supabaseClient.auth.signOut({ scope: 'local' });
      if (signOutError) throw signOutError;
    } else if (!fresh && data.session) {
      return data.session;
    }

    const { data: guestData, error: guestError } =
      await supabaseClient.auth.signInAnonymously();

    if (guestError) throw guestError;

    if (!guestData.session) {
      throw new Error('เข้าสู่ระบบ Guest ไม่สำเร็จ');
    }

    return guestData.session;
  }

  // ===== WEREWOLF ROLE SYSTEM =====

    const werewolfRoleInfo = {
    werewolf: {
      name: 'หมาป่า',
      image: 'assets/role-werewolf.png',
      description: 'ในเวลากลางคืน ฝ่ายหมาป่าสามารถเลือกโจมตีได้ 1 คน หรือใส่ร้าย 1 คน'
    },

    confused_seer: {
      name: 'ผู้หยั่งรู้สับสน',
      image: 'assets/role-seer.png',
      description: 'ตรวจสอบผู้เล่น 2 คนในเวลากลางคืน ต้องเป็นคนละคน ห้ามเลือกตัวเอง ระบบแจ้งผลว่า ทั้งคู่เป็นคนดี หรือ ในนี้มีคนไม่ดี'
    },

    foolish_bodyguard: {
      name: 'บอดี้การ์ด',
      image: 'assets/role-bodyguard.png',
      description: 'เลือกปกป้องผู้เล่น 1 คน ห้ามเลือกตัวเอง หากบอดี้การ์ดถูกโจมตีครั้งแรก ไม่ว่าจะถูกเล็งเองหรือรับแทน จะบาดเจ็บสาหัสแต่ยังรอด การโจมตีครั้งถัดไปจึงเสียชีวิต'
    },

    villager: {
      name: 'ชาวบ้าน',
      image: 'assets/role-villager.png',
      description: 'ไม่มีความสามารถพิเศษในเวลากลางคืน ใช้การสังเกตและพูดคุยในเวลากลางวันเพื่อค้นหาหมาป่า'
    }
  };


  // อ่านจำนวนผู้เล่นที่รับทราบล่าสุด เพื่อให้ทุกเครื่องแสดงตัวเลขเดียวกัน
  async function refreshRoleReadyStatus(roomId = activeRoleRoomId) {
    if (!roomId || roleReadyRefreshBusy) return;
    roleReadyRefreshBusy = true;

    try {
      const { data, error } = await supabaseClient
        .from('players')
        .select('user_id, is_host, role_ready')
        .eq('room_id', roomId);

      if (error) throw error;
      if (activeRoleRoomId !== roomId) return;

      const players = (data || []).filter(player => player.is_host !== true);
      const readyCount = players.filter(player => player.role_ready === true).length;
      const totalPlayers = players.length;
      const myPlayer = players.find(player => player.user_id === activeRoleUserId);
      const iAmReady = myPlayer?.role_ready === true;
      const status = $('#roleGameStatus');
      const readyButton = $('#roleReadyBtn');

      if (readyButton && iAmReady) {
        readyButton.disabled = true;
        readyButton.textContent = 'รับทราบแล้ว ✓';
      }

      if (status) {
        if (totalPlayers > 0 && readyCount === totalPlayers) {
          status.textContent = 'รับบทครบแล้ว! ปิดไฟเข้าถ้ำ คืนแรกเริ่มได้!';
        } else if (iAmReady) {
          status.textContent = `คุณรับบทแล้ว · รอเพื่อนร่วมแก๊งอีก ${totalPlayers-readyCount} คน`;
        } else {
          status.textContent = `มีคนรับบทแล้ว ${readyCount}/${totalPlayers} คน ใครยังไม่เปิดไพ่รีบเลย!`;
        }
      }

      if (totalPlayers > 0 && readyCount === totalPlayers && roleReadyPollTimer) {
        clearInterval(roleReadyPollTimer);
        roleReadyPollTimer = null;
      }
    } catch (error) {
      console.error('Refresh role ready status error:', error);
    } finally {
      roleReadyRefreshBusy = false;
    }
  }

  function startRoleReadyWatcher(roomId) {
    if (roleReadyPollTimer) clearInterval(roleReadyPollTimer);
    refreshRoleReadyStatus(roomId);
    // Polling สำรองทุก 1.5 วินาที ไม่ต้องพึ่งการตั้งค่า Realtime ของตาราง players
    roleReadyPollTimer = setInterval(() => refreshRoleReadyStatus(roomId), 1500);
  }

  // แสดงการ์ดคว่ำก่อน ให้ผู้เล่นลากขึ้นเพื่อเปิด
  async function revealMyRole(roomId, userId, gameState) {
    activeRoleRoomId = roomId;
    activeRoleUserId = userId;
    const { data, error } = await supabaseClient
      .from('werewolf_roles')
      .select('role')
      .eq('room_id', roomId)
      .eq('user_id', userId)
      .maybeSingle();

    if (error) throw error;

    if (!data || !werewolfRoleInfo[data.role]) {
      throw new Error('ไม่พบบทบาทของผู้เล่นคนนี้');
    }

    const role = werewolfRoleInfo[data.role];

    const roleReveal = $('#roleReveal');
    const playerLobby = $('#playerLobby');
    const roleImage = $('#myRoleImage');
    const roleCover = $('#roleCardCover');
    const status = $('#roleGameStatus');

    if (!roleReveal || !roleImage || !roleCover) {
      throw new Error('ไม่พบส่วนแสดงการ์ดบทบาทใน index.html');
    }

    // เตรียมภาพบทบาทจริงไว้ด้านหลังการ์ด
    roleImage.src = role.image;
    roleImage.alt = `การ์ดบทบาท ${role.name}`;
    roleImage.onerror = () => {
      if (status) {
        status.textContent = `ไม่พบไฟล์ภาพ ${role.image}`;
      }
    };

    // เริ่มต้นด้วยการ์ดคว่ำทุกครั้ง
    roleCover.style.transform = '';
    roleCover.style.transition = '';
    roleCover.classList.remove('is-open');
    roleCover.dataset.opened = 'false';
    const readyButton = $('#roleReadyBtn');
if (readyButton) {
    readyButton.hidden = true;
    readyButton.disabled = false;
    readyButton.textContent = 'รับทราบ — พร้อมเล่น';
}
    roleCover.removeAttribute('aria-hidden');

    const stage = $('#roleCardStage');
    if (stage) stage.classList.remove('is-open');

    if (playerLobby) playerLobby.hidden = true;

    roleReveal.hidden = false;
    document.body.classList.add('game-fullscreen');
    initRoleCardDrag();

    if (status) {
      status.textContent =
        `ลากการ์ดขึ้นเพื่อเปิด • คืนที่ ${gameState.round_number || 1}`;
    }

    startRoleReadyWatcher(roomId);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // عرض انتقال موحد إلى مشهد الليل بعد اعتماد جميع اللاعبين.
  function showPlayerNightIntro(gameState) {
    const roleReveal = $('#roleReveal');
    const nightIntro = $('#werewolfNightIntro');
    if (!nightIntro) return;

    if (roleReveal) roleReveal.hidden = true;
    nightIntro.hidden = false;
    document.body.classList.add('game-fullscreen');

    const round = gameState?.round_number || 1;
    const roundLabel = $('#nightIntroRound');
    const title = $('#nightIntroTitle');
    const status = $('#nightIntroStatus');
    if (roundLabel) roundLabel.textContent = `คืนที่ ${round}`;
    if (title) title.textContent = 'ปิดไฟเข้าถ้ำได้แล้วจ้า!';
    if (status) status.textContent = 'ทุกคนรับบทครบแล้ว · เก็บอาการให้เนียน คืนนี้เริ่มงาน!';
  }

  // รับสัญญาณเริ่มเกมและติดตาม stage ต่อเนื่อง แม้เปิดการ์ดบทบาทไปแล้ว
  async function checkPlayerGameStarted(roomId, userId) {
    if (playerGameStateCheckBusy) return;

    playerGameStateCheckBusy = true;

    try {
      const { data, error } = await supabaseClient
        .from('werewolf_game_state')
        .select('phase, round_number, public_data, phase_ends_at, phase_started_at')
        .eq('room_id', roomId)
        .maybeSingle();

      if (error) throw error;
      if (!data || data.phase === 'lobby') return;

      const roleKey = `${roomId}:${userId}:${data.phase_started_at || data.round_number}`;
      if (revealedRoleKey !== roleKey) {
        await revealMyRole(roomId, userId, data);
        revealedRoleKey = roleKey;
        playerGameplayUiKey = '';
      }

      // ผู้เล่นทุกเครื่องช่วยขับเคลื่อน state machine แบบ idempotent
      // เพื่อให้เกมเดินต่อได้แม้ Realtime ส่งเหตุการณ์ไม่ครบ
      let current = data;
      if (data.public_data?.stage && data.public_data.stage !== 'role_reveal') {
        const { error: advanceError } = await supabaseClient.rpc('ww_advance_game', { p_room_id: roomId });
        if (advanceError) console.warn('Game advance:', advanceError.message);
        const refreshed = await supabaseClient.from('werewolf_game_state')
          .select('phase, round_number, public_data, phase_ends_at, phase_started_at')
          .eq('room_id', roomId).maybeSingle();
        if (!refreshed.error && refreshed.data) current = refreshed.data;
      }
      const stage = current.public_data?.stage;
      if (stage === 'role_reveal') {
        $('#roleReveal').hidden = false;
        $('#werewolfNightIntro').hidden = true;
      } else {
        await renderPlayerGameplay(current, roomId, userId);
      }

    } catch (error) {
      console.error('Game state check error:', error);
    } finally {
      playerGameStateCheckBusy = false;
    }
  }
  // ===== ระบบลากการ์ดขึ้นเพื่อเปิดบทบาท =====
  function initRoleCardDrag() {
    const cover = $('#roleCardCover');
    const stage = $('#roleCardStage');
    const status = $('#roleGameStatus');
    const readyButton = $('#roleReadyBtn');

    if (!cover || cover.dataset.dragReady === 'true') return;

    cover.dataset.dragReady = 'true';

    cover.setAttribute('role', 'button');
    cover.setAttribute('tabindex', '0');
    cover.setAttribute('aria-label', 'ลากการ์ดขึ้นเพื่อเปิดบทบาท');

    let startY = 0;
    let dragDistance = 0;
    let dragging = false;

    function openCard() {
      if (cover.dataset.opened === 'true') return;

      cover.dataset.opened = 'true';
      cover.style.transition =
        'transform 500ms cubic-bezier(.2,.8,.2,1)';
      cover.style.transform = 'translateY(-105%)';

      cover.classList.add('is-open');

      if (stage) stage.classList.add('is-open');

      cover.setAttribute('aria-hidden', 'true');

      if (status) {
        status.textContent =
          'เปิดการ์ดแล้ว • โปรดเก็บบทบาทนี้เป็นความลับ';
      }
      if (readyButton) {
            readyButton.hidden = false;
      }
    }
    if (readyButton && !readyButton.dataset.listenerAttached) {
    readyButton.dataset.listenerAttached = 'true';

    readyButton.addEventListener('click', async () => {
        if (cover.dataset.opened !== 'true') return;
        if (!activeRoleRoomId || readyButton.disabled) return;

        readyButton.disabled = true;
        readyButton.textContent = 'กำลังบันทึก...';

        try {
            const { data, error } = await supabaseClient.rpc(
                'ww_mark_werewolf_role_ready',
                {
                    p_room_id: activeRoleRoomId
                }
            );

            if (error) throw error;

            if (!data?.success) {
                throw new Error('บันทึกสถานะไม่สำเร็จ');
            }

            readyButton.textContent = 'รับทราบแล้ว ✓';
            await refreshRoleReadyStatus(activeRoleRoomId);

            notify('บันทึกสถานะรับทราบแล้ว ✓');

        } catch (error) {
            console.error('Role ready error:', error);

            readyButton.disabled = false;
            readyButton.textContent = 'รับทราบ — พร้อมเล่น';

            notify(error.message || 'บันทึกสถานะไม่สำเร็จ');
        }
    });
}

    function resetCard() {
      cover.style.transition = 'transform 280ms ease';
      cover.style.transform = 'translateY(0)';

      if (status) {
        status.textContent = 'ลากการ์ดขึ้นให้สูงกว่านี้เพื่อเปิด';
      }
    }

    cover.addEventListener('pointerdown', event => {
      if (cover.dataset.opened === 'true') return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;

      dragging = true;
      startY = event.clientY;
      dragDistance = 0;

      cover.style.transition = 'none';

      try {
        cover.setPointerCapture(event.pointerId);
      } catch (error) {
        console.warn('Pointer capture unavailable:', error);
      }
    });

    cover.addEventListener('pointermove', event => {
      if (!dragging || cover.dataset.opened === 'true') return;

      dragDistance = Math.max(0, startY - event.clientY);

      const maxDistance = cover.offsetHeight * 1.05;
      const currentDistance = Math.min(dragDistance, maxDistance);

      cover.style.transform =
        `translateY(-${currentDistance}px)`;

      if (status) {
        status.textContent =
          dragDistance >= cover.offsetHeight * 0.42
            ? 'ปล่อยเพื่อเปิดการ์ด'
            : 'กำลังเปิดการ์ด...';
      }
    });

    cover.addEventListener('pointerup', event => {
      if (!dragging) return;

      dragging = false;

      if (dragDistance >= cover.offsetHeight * 0.42) {
        openCard();
      } else {
        resetCard();
      }

      try {
        if (cover.hasPointerCapture(event.pointerId)) {
          cover.releasePointerCapture(event.pointerId);
        }
      } catch (error) {
        console.warn('Pointer release unavailable:', error);
      }
    });

    cover.addEventListener('pointercancel', () => {
      dragging = false;
      resetCard();
    });

    // รองรับการเปิดด้วยคีย์บอร์ด
    cover.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openCard();
      }
    });
  }
  // รับสัญญาณเริ่มเกมและตรวจสถานะสำรอง
  function subscribeToPlayerGameState(roomId, userId) {
    if (playerGameStateChannel) {
      supabaseClient.removeChannel(playerGameStateChannel);
      playerGameStateChannel = null;
    }

    if (playerGameStatePollTimer) {
      clearInterval(playerGameStatePollTimer);
    }

    revealedRoleKey = null;

    playerGameStateChannel = supabaseClient
      .channel(`player-game-${roomId}-${userId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'werewolf_game_state',
          filter: `room_id=eq.${roomId}`
        },
        payload => {
          if (payload.eventType === 'DELETE') {
            stopPlayerRoomWatcher();
            if (playerGameStatePollTimer) { clearInterval(playerGameStatePollTimer); playerGameStatePollTimer = null; }
            activePlayerRoomId = null;
            activePlayerUserId = null;
            playerGameplayUiKey = '';

            $('#roleReveal').hidden = true;
            document.body.classList.remove('game-fullscreen');
            $('#playerLobby').hidden = true;
            $('#page-rooms .room-layout').hidden = false;

            showPage('rooms');
            notify('Host ปิดห้องแล้ว');
            return;
          }

          checkPlayerGameStarted(roomId, userId);
        }
      )
      .subscribe(status => {
        console.log('Player game subscription:', status);

        if (status === 'SUBSCRIBED') {
          checkPlayerGameStarted(roomId, userId);
        }

        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          console.warn('Realtime unavailable; using database polling');
        }
      });

    // ระบบสำรองสำหรับ iPhone และเบราว์เซอร์ที่พลาด Realtime
    checkPlayerGameStarted(roomId, userId);

    playerGameStatePollTimer = setInterval(() => {
      checkPlayerGameStarted(roomId, userId);
    }, 2000);
  }


  // ===== ตรวจสอบการปิดห้อง =====

  function stopPlayerRoomWatcher() {
    if (playerRoomWatchTimer) {
      clearInterval(playerRoomWatchTimer);
      playerRoomWatchTimer = null;
    }
    if (roleReadyPollTimer) {
      clearInterval(roleReadyPollTimer);
      roleReadyPollTimer = null;
    }
    if (playerHeartbeatTimer) { clearInterval(playerHeartbeatTimer); playerHeartbeatTimer = null; }
  }

  async function checkPlayerRoom(roomId, playerId) {
    if (playerRoomWatchBusy) return;

    playerRoomWatchBusy = true;

    try {
      const { data, error } = await supabaseClient
        .from('players')
        .select('id')
        .eq('id', playerId)
        .eq('room_id', roomId)
        .maybeSingle();

      if (error) throw error;

      if (!data) {
        stopPlayerRoomWatcher();
        if (playerGameStatePollTimer) { clearInterval(playerGameStatePollTimer); playerGameStatePollTimer = null; }
        activePlayerRoomId = null;
        activePlayerUserId = null;
        playerGameplayUiKey = '';

        if (playerGameStateChannel) {
          await supabaseClient.removeChannel(playerGameStateChannel);
          playerGameStateChannel = null;
        }

        $('#roleReveal').hidden = true;
        document.body.classList.remove('game-fullscreen');
        $('#playerLobby').hidden = true;
        $('#hostLobby').hidden = true;
        $('#page-rooms .room-layout').hidden = false;

        const note = $('#page-rooms .connection-note');
        if (note) note.hidden = false;

        showPage('rooms');
        notify('Host ปิดห้องแล้ว คุณถูกนำออกจากห้อง');
      }
    } catch (error) {
      console.error('Room watcher error:', error);
    } finally {
      playerRoomWatchBusy = false;
    }
  }

  function startPlayerRoomWatcher(roomId, playerId) {
    // Start only the room-existence watcher. Do not stop the heartbeat that
    // was just started after joining; the game uses it to detect disconnects.
    if (playerRoomWatchTimer) clearInterval(playerRoomWatchTimer);
    if (roleReadyPollTimer) { clearInterval(roleReadyPollTimer); roleReadyPollTimer = null; }

    checkPlayerRoom(roomId, playerId);

    playerRoomWatchTimer = setInterval(() => {
      checkPlayerRoom(roomId, playerId);
    }, 3000);
  }

  // แสดงรายชื่อผู้เล่นใน Host Lobby
  function renderHostPlayers(players) {
    const list = $('#hostPlayerList');
    const count = $('#hostPlayerCount');
    const max = $('#hostMaxPlayers');
    const startButton = $('#startGameBtn');

    if (!list || !count || !max || !startButton || !activeHostRoom) return;

    count.textContent = players.length;
    max.textContent = activeHostRoom.maxPlayers;

    list.replaceChildren();

    if (players.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML =
        '<span>👥</span><strong>ยังไม่มีผู้เล่นเข้าร่วม</strong><small>ส่งรหัสห้องให้เพื่อนเพื่อเข้ามาเล่น</small>';

      list.appendChild(empty);
    } else {
      players.forEach((player, index) => {
    const row = document.createElement('div');
    row.className = 'host-player-row';

    const number = document.createElement('span');
    number.textContent = String(index + 1).padStart(2, '0');

    const name = document.createElement('span');
    name.textContent = player.nickname || 'ผู้เล่น';

    const ready = document.createElement('span');
    ready.className = 'player-ready-status';

    if (player.role_ready === true) {
        ready.textContent = '✓ รับทราบแล้ว';
        ready.style.color = '#42d995';
    } else {
        ready.textContent = 'รอรับทราบ';
        ready.style.color = '#aeb3c1';
    }

    row.append(number, name, ready);
    list.appendChild(row);
});
    }

    const full = players.length >= activeHostRoom.maxPlayers;
    const started = activeHostRoom.started === true;
    startButton.hidden = full || started;
    startButton.disabled = !full || started;

    startButton.textContent = started
      ? 'เกมเริ่มแล้ว'
      : full
        ? 'ผู้เล่นครบแล้ว — เริ่มเกม'
        : 'รอผู้เล่นให้ครบก่อนเริ่มเกม';
  }

  // โหลดรายชื่อผู้เล่นจาก Supabase
  async function refreshHostPlayers() {
    if (!activeHostRoom) return;

    if (refreshPlayersInProgress) {
        hostRefreshQueued = true;
        return;
    }

    const roomId = activeHostRoom.roomId;
    refreshPlayersInProgress = true;

    try {
        const { data, error } = await supabaseClient
            .from('players')
            .select('id, nickname, is_host, role_ready, is_alive')
            .eq('room_id', roomId);

        if (error) throw error;

        // ป้องกันข้อมูลจากห้องเก่ามาทับห้องใหม่
        if (!activeHostRoom || activeHostRoom.roomId !== roomId) {
            return;
        }

        const players = (data || []).filter(
            player => player.is_host !== true
        );

        latestHostPlayers = players;

        renderHostPlayers(players);
        updateHostLobbyStatus();
        maybeAutoStartWerewolf();

    } catch (error) {
        console.error('Load players error:', error);

        const status = $('#hostLobbyStatus');

        if (status) {
            status.textContent = 'โหลดรายชื่อไม่สำเร็จ';
        }

    } finally {
        refreshPlayersInProgress = false;

        if (hostRefreshQueued) {
            hostRefreshQueued = false;

            if (activeHostRoom) {
                refreshHostPlayers();
            }
        }
    }
}
async function maybeAutoStartWerewolf() {
    if (!activeHostRoom || activeHostRoom.started || activeHostRoom.autoStartTriggered) return;
    if (latestHostPlayers.length !== activeHostRoom.maxPlayers) return;
    activeHostRoom.autoStartTriggered = true;
    const button = $('#startGameBtn');
    if (button) { button.disabled = true; button.textContent = 'ผู้เล่นครบแล้ว · กำลังเริ่มเกมอัตโนมัติ'; }
    try {
      const { data, error } = await supabaseClient.rpc('ww_start_configured_game', { p_room_id: activeHostRoom.roomId });
      if (error) throw error;
      if (!data?.success) throw new Error(data?.message || 'เริ่มเกมอัตโนมัติไม่สำเร็จ');
      activeHostRoom.started = true;
      activeHostGameState = { phase: 'night', round_number: 1, public_data: { stage: 'role_reveal' } };
      updateHostLobbyStatus();
      await refreshHostGameState(activeHostRoom.roomId);
      notify('ผู้เล่นครบแล้ว · เริ่มเกมอัตโนมัติ! 🐺');
    } catch (error) {
      console.error('Auto start error:', error);
      activeHostRoom.autoStartTriggered = false;
      if (button) { button.hidden = false; button.disabled = false; button.textContent = 'เริ่มเกม'; }
      notify(error.message || 'เริ่มเกมอัตโนมัติไม่สำเร็จ');
    }
}

// ===== HOST GAME STATE REALTIME =====

function makeHostAvatarAssignments(players, roomId) {
    // Stable, unique avatar shuffle for this room roster. A new room/roster
    // gets a new shuffle; refreshes do not reshuffle characters mid-game.
    const ids = players.map(player => String(player.id)).sort();
    const gameInstance = activeHostGameState?.phase_started_at || 'initial';
    const key = `${roomId}:${gameInstance}:${ids.join('|')}`;
    if (key === hostAvatarAssignmentKey && Object.keys(hostAvatarAssignments).length) {
      return hostAvatarAssignments;
    }

    let seed = 2166136261;
    for (const char of key) {
      seed ^= char.charCodeAt(0);
      seed = Math.imul(seed, 16777619);
    }
    const random = () => {
      seed += 0x6D2B79F5;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    const avatars = Array.from({ length: 12 }, (_, index) => index + 1);
    for (let i = avatars.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [avatars[i], avatars[j]] = [avatars[j], avatars[i]];
    }

    hostAvatarAssignments = {};
    ids.forEach((id, index) => {
      hostAvatarAssignments[id] = avatars[index];
    });
    hostAvatarAssignmentKey = key;
    return hostAvatarAssignments;
}

function updateHostMasterClock() {
    const clock = $('#werewolfMasterClock');
    if (!clock) return;
    const endAt = activeHostDisplayState?.phase_ends_at || activeHostGameState?.phase_ends_at;
    if (!endAt) {
      clock.textContent = '—:—';
      return;
    }
    const seconds = Math.max(0, Math.ceil((new Date(endAt).getTime() - Date.now()) / 1000));
    clock.textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
    clock.classList.toggle('is-urgent', seconds > 0 && seconds <= 10);
  }

function showHostCinematicAnnouncement(model, signature) {
    const overlay = $('#werewolfMasterCinematic');
    if (!overlay || !model || !signature || signature === hostAnnouncementSignature) return;
    hostAnnouncementSignature = signature;

    const kinds = ['night', 'dawn', 'death', 'vote', 'execution', 'no-execution', 'win', 'neutral'];
    kinds.forEach(kind => overlay.classList.remove(`is-${kind}`));
    overlay.classList.add(`is-${model.kind || 'neutral'}`);

    const icon = $('#werewolfMasterCinematicIcon');
    const title = $('#werewolfMasterCinematicTitle');
    const message = $('#werewolfMasterCinematicMessage');
    const detail = $('#werewolfMasterCinematicDetail');
    if (icon) icon.textContent = model.icon || '✦';
    if (title) title.textContent = model.title || 'ประกาศจากเครื่องกลาง';
    if (message) message.textContent = model.message || '';
    if (detail) {
      detail.textContent = model.detail || '';
      detail.hidden = !model.detail;
    }

    overlay.hidden = false;
    overlay.classList.remove('is-active');
    // Restart the entrance animation only when a new public event arrives.
    void overlay.offsetWidth;
    overlay.classList.add('is-active');
    if (hostAnnouncementHideTimer) clearTimeout(hostAnnouncementHideTimer);
    hostAnnouncementHideTimer = setTimeout(() => {
      overlay.classList.remove('is-active');
      hostAnnouncementHideTimer = setTimeout(() => {
        overlay.hidden = true;
      }, 650);
    }, 6200);
}

function buildHostAnnouncement(stage, round, display, publicData) {
    const events = Array.isArray(display.events)
      ? display.events
      : (Array.isArray(publicData.events) ? publicData.events : []);
    const lastEvent = (display.last_event && display.last_event.text)
      ? display.last_event
      : (events.length ? events[events.length - 1] : {});
    const tally = display.vote_tally || publicData.vote_tally;
    const winner = display.winner || publicData.winner;
    const proposal = display.proposal || publicData.proposal || {};
    const loserPenalties = Array.isArray(display.loser_penalties)
      ? display.loser_penalties
      : (Array.isArray(publicData.loser_penalties) ? publicData.loser_penalties : []);
    const alive = Number.isFinite(Number(display.alive_players)) ? Number(display.alive_players) : latestHostPlayers.filter(p => p.is_host !== true && p.is_alive !== false).length;
    const total = Number.isFinite(Number(display.total_players)) ? Number(display.total_players) : latestHostPlayers.filter(p => p.is_host !== true).length;
    const threshold = Math.floor(alive / 2) + 1;
    const yes = Number(proposal.yes ?? 0);
    const no = Number(proposal.no ?? 0);

    const stages = {
      role_reveal: { kind: 'neutral', icon: '🃏', title: 'เปิดไพ่ เปิดใจ แต่ห้ามเปิดบทให้เพื่อนดู!', message: 'ทุกคนรับบทกันแล้ว เก็บอาการให้เนียน ใครหลุดพิรุธก่อนมีสิทธิ์โดนจับโป๊ะ!', detail: `ผู้เล่น ${total} คน · บทบาทเป็นความลับ อย่าเพิ่งสปอยล์ตัวเอง` },
      night_intro: { kind: 'night', icon: '🌙', title: `ปิดไฟเข้าถ้ำ · คืนที่ ${round}`, message: 'หมู่บ้านเข้านอนแล้ว ส่วนคนมีพิรุธเตรียมทำงานเงียบ ๆ อย่าให้ยุงยังจับได้!', detail: 'เครื่องกลางไม่เปิดเผยบทบาทหรือคำสั่งลับ' },
      night_actions: { kind: 'night', icon: '🐺', title: 'ภารกิจลับใต้แสงจันทร์', message: 'ใครมีสกิลก็รีบใช้ ใครไม่มีสกิลก็อย่าเพิ่งแอบกดมั่ว ระบบกำลังเก็บความลับอยู่!', detail: 'รอคำสั่งครบหรือหมดเวลาช่วงกลางคืน' },
      day_discussion: { kind: 'dawn', icon: '🌅', title: 'เช้าแล้วจ้า ใครมีพิรุธยกมือ!', message: 'ตื่นมาส่องหน้ากันก่อน ใครทำตัวลับ ๆ เมื่อคืนเตรียมคำแก้ตัวไว้ได้เลย', detail: 'เปิดช่วงอภิปราย · ผู้เล่นที่ยังมีชีวิตพูดคุยกันได้' },
      vote_proposal: { kind: 'vote', icon: '⚖️', title: 'เปิดประชุมสภาหมู่บ้านด่วน!', message: 'ใครอยากเปิดโหวตยกมือหน่อย ต้องเห็นด้วยมากกว่าครึ่งของผู้เล่นที่ยังมีชีวิต', detail: `เห็นด้วย ${yes} · ไม่เห็นด้วย ${no} · ต้องการ ${threshold} เสียง` },
      voting: { kind: 'vote', icon: '🗳️', title: 'เปิดคูหาจับโป๊ะแล้ว!', message: 'เลือกคนที่สงสัยให้ดี หรือจะกดผ่านก็ได้ อย่าเผลอโหวตตัวเองล่ะ เดี๋ยวงานเข้า', detail: 'ลงคะแนนเป็นความลับ · ไม่เปิดเผยว่าใครเลือกใคร' },
      vote_result: { kind: 'execution', icon: '📜', title: 'ถึงเวลาเปิดซองชี้ชะตา!', message: 'กรรมการนับคะแนนเสร็จแล้ว ใครจะได้ตั๋วออกจากหมู่บ้าน เตรียมใจไว้เลย', detail: 'เปิดเผยคะแนนรวมเท่านั้น ไม่เปิดเผยผู้ลงคะแนน' },
      game_over: { kind: 'win', icon: '🏆', title: winner === 'werewolves' ? 'หมาป่าครองหมู่บ้าน! หอนชัยให้สุดเสียง!' : 'ชาวบ้านจับโป๊ะหมาป่าได้หมด!', message: winner === 'werewolves' ? 'ชาวบ้านโดนหลอกจนต้องกลับไปฝึกสังเกตเงาตัวเอง ส่วนหมาป่ารับมงไปเลย!' : 'หมาป่าโดนส่งกลับป่าเรียบร้อย ชาวบ้านวันนี้ตาไวกันทุกคน!', detail: 'ทีมแพ้รับบทลงโทษแบบสุ่มแยกรายคน ใครได้อะไรเตรียมฮาได้เลย!' }
    };
    let model = { ...(stages[stage] || { kind: 'neutral', icon: '✦', title: 'เครื่องกลางกำลังคิดเลขอยู่', message: 'ระบบกำลังประมวลผล อย่าเพิ่งเขย่าเครื่องกลางนะ!', detail: '' }) };

    if (stage === 'day_discussion') {
      if (lastEvent?.type === 'death') {
        const deaths = [];
        for (let i = events.length - 1; i >= 0 && events[i]?.type === 'death'; i--) deaths.unshift(events[i]);
        const names = deaths.map(e => e.nickname || 'ผู้เล่น').filter(Boolean);
        const count = Math.max(1, names.length);
        model = {
          kind: 'death', icon: '🕯️', title: count === 1 ? 'มีคนได้ตั๋วพักยาว!' : `คืนนี้มีคนพักยาว ${count} คน!`,
          message: count === 1 ? `${names[0]} ไม่ได้ตื่นมาจิบกาแฟเช้านี้… ขอแสดงความเสียใจแบบงง ๆ` : `รายชื่อผู้ได้ตั๋วพักยาว: ${names.join(' · ')}`,
          detail: `เสียชีวิต ${count} คน · เหลือผู้เล่นมีชีวิต ${alive} คน · ยังไม่เปิดเผยบทบาท`
        };
      } else if (lastEvent?.type === 'dawn') {
        model = { kind: 'dawn', icon: '☀️', title: 'เช้านี้รอดครบ ไม่มีใครหาย!', message: 'คืนนี้ไม่มีใครโดนเก็บ หมาป่าคงติดธุระหรือแอบไปกินขนมอยู่แน่ ๆ', detail: `ยังมีชีวิต ${alive}/${total} คน · เปิดวงเมาท์ได้เลย` };
      } else if (lastEvent?.type === 'bodyguard_wounded') {
        model = { kind: 'neutral', icon: '🛡️', title: 'บอดี้การ์ดโดนทำร้ายสาหัส!', message: 'สภาพเหมือนผ่านศึกมา 8 ภาค แต่ยังไม่ยอมออกจากเกม!', detail: 'บอดี้การ์ดยังมีชีวิตและเล่นต่อได้ · อย่าเพิ่งส่งพวงหรีด' };
      }
    }

    if (stage === 'vote_proposal') {
      model.detail = `เห็นด้วย ${yes} · ไม่เห็นด้วย ${no} · ต้องการ ${threshold} เสียง`;
      if (yes >= threshold) model.message = 'ครบโควตาแล้ว! เตรียมตัวหย่อนบัตร ใครมีพิรุธเริ่มเหงื่อตกได้เลย';
    }

    if (stage === 'vote_result') {
      const passVotes = Number(display.pass_votes ?? publicData.pass_votes ?? 0);
      const tallyText = Array.isArray(tally) && tally.length
        ? tally.map(item => `${item.nickname || 'ผู้เล่น'} ${Number(item.votes || 0)} คะแนน`).join(' · ')
        : '';
      if (lastEvent?.type === 'execution') {
        model = {
          kind: 'execution', icon: '⚖️', title: 'มีคนได้รับตั๋วเชิญออกจากหมู่บ้าน!',
          message: `${lastEvent.nickname || 'ผู้เล่น'} ได้คะแนน ${Number(lastEvent.votes || 0)} เสียง ขอให้เดินทางปลอดภัยและอย่าลืมของฝาก`,
          detail: [tallyText, `ผ่าน ${passVotes} เสียง`, 'ไม่เปิดเผยว่าใครโหวตให้ใคร'].filter(Boolean).join(' · ')
        };
      } else if (lastEvent?.type === 'no_execution') {
        model = {
          kind: 'no-execution', icon: '🕊️', title: 'วันนี้ยังไม่มีใครได้ตั๋วกลับบ้าน',
          message: 'คะแนนเสมอหรือคะแนนผ่านนำ ทุกคนรอดตัวไปก่อน แต่หมาป่ายังไม่เลิกงานนะ!',
          detail: [tallyText, `ผ่าน ${passVotes} เสียง`, 'ทุกคนที่ยังมีชีวิตเล่นต่อได้'].filter(Boolean).join(' · ')
        };
      } else if (tallyText) {
        model.detail = tallyText;
      }
    }

    if (stage === 'game_over' && loserPenalties.length) {
      model.detail = `ทีมแพ้ ${loserPenalties.length} คน · สุ่มภารกิจแยกคน (ซ้ำกันได้) · เตรียมตัวรับความฮา!`;
    }

    const signature = [round, stage, lastEvent?.type || '', lastEvent?.text || '', winner || '',
      stage === 'vote_result' ? JSON.stringify(tally || []) : '',
      stage === 'game_over' ? JSON.stringify(loserPenalties) : ''].join('|');
    return { model, signature, events, lastEvent, tally, winner, proposal, alive, total, yes, no, threshold, loserPenalties };
}

function renderWerewolfHostScene() {
    const scene = $('#werewolfHostScene');
    const background = $('#werewolfSceneBackground');
    const phaseLabel = $('#werewolfScenePhase');
    const layer = $('#werewolfAvatarLayer');
    const nameLayer = $('#werewolfAvatarNameLayer');
    if (!scene || !background || !phaseLabel || !layer || !nameLayer) return;

    const started = activeHostRoom?.started === true;
    scene.hidden = !started;
    document.body.classList.toggle('werewolf-host-active', started);
    if (!started) return;

    const display = activeHostDisplayState || {};
    const publicData = activeHostGameState?.public_data || {};
    const phase = display.phase || activeHostGameState?.phase || 'night';
    const stage = display.stage || publicData.stage || '';
    const round = display.round_number || activeHostGameState?.round_number || 1;
    const isDay = ['day', 'daytime', 'voting'].includes(phase) || ['day_discussion', 'vote_proposal', 'voting', 'vote_result'].includes(stage);
    const imagePath = isDay ? 'assets/werewolf-day.webp' : 'assets/werewolf-night.webp';
    if (background.getAttribute('src') !== imagePath) background.src = imagePath;
    background.alt = isDay ? 'ห้องประชุม Werewolf กลางวัน' : 'ห้องประชุม Werewolf กลางคืน';

    const stageNames = {
      role_reveal: 'เปิดไพ่ห้ามสปอยล์', night_intro: 'ปิดไฟเข้าถ้ำ', night_actions: 'ภารกิจลับใต้แสงจันทร์',
      day_discussion: 'เช้านี้ใครมีพิรุธ', vote_proposal: 'ประชุมสภาหมู่บ้าน', voting: 'หย่อนบัตรจับโป๊ะ',
      vote_result: 'เปิดซองชี้ชะตา', game_over: 'ปิดตำนานหมู่บ้าน'
    };
    phaseLabel.textContent = `${isDay ? 'กลางวัน' : 'กลางคืน'} · รอบที่ ${round} · ${stageNames[stage] || 'ผู้ดำเนินเกม'}`;

    const announcement = buildHostAnnouncement(stage, round, display, publicData);
    const model = announcement.model;
    const titleEl = $('#werewolfMasterAnnouncementTitle');
    const announcementEl = $('#werewolfMasterAnnouncement');
    if (titleEl) titleEl.textContent = model.title;
    if (announcementEl) announcementEl.textContent = model.message;
    showHostCinematicAnnouncement(model, announcement.signature);

    const alive = announcement.alive;
    const total = announcement.total;
    const dead = Number.isFinite(Number(display.dead_players)) ? Number(display.dead_players) : Math.max(0, total - alive);
    $('#werewolfMasterAlive').textContent = String(alive);
    $('#werewolfMasterDead').textContent = String(dead);
    $('#werewolfMasterTotal').textContent = String(total);

    let progress = display.progress || null;
    if (!progress) {
      if (stage === 'role_reveal') {
        const ready = latestHostPlayers.filter(player => player.is_host !== true && player.role_ready === true).length;
        progress = { label: 'ผู้เล่นรับทราบบทบาท', completed: ready, total, detail: `${ready} จาก ${total} คนรับทราบแล้ว` };
      } else {
        progress = { label: 'สถานะของช่วงนี้', completed: 0, total: 0, detail: 'กำลังรอข้อมูลความคืบหน้าจาก Supabase' };
      }
    }
    const completed = Math.max(0, Number(progress.completed || 0));
    const required = Math.max(0, Number(progress.total || 0));
    const pct = required > 0 ? Math.max(0, Math.min(100, completed / required * 100)) : 0;
    $('#werewolfMasterProgressTitle').textContent = progress.label || 'ความคืบหน้าของเกม';
    $('#werewolfMasterProgressValue').textContent = required > 0 ? `${completed}/${required}` : '—';
    $('#werewolfMasterProgressDetail').textContent = progress.detail || '';
    $('#werewolfMasterProgressFill').style.width = `${pct}%`;

    const stageGroup = ['role_reveal', 'night_intro', 'night_actions'].includes(stage) ? 'night'
      : stage === 'day_discussion' ? 'day'
      : ['vote_proposal', 'voting', 'vote_result'].includes(stage) ? 'vote' : stage === 'game_over' ? 'end' : '';
    const flow = $('#werewolfMasterFlowSteps');
    if (flow) {
      const groups = ['night', 'day', 'vote', 'end'];
      const currentIndex = groups.indexOf(stageGroup);
      $$('[data-flow]', flow).forEach(node => {
        const index = groups.indexOf(node.dataset.flow);
        node.classList.toggle('is-current', node.dataset.flow === stageGroup);
        node.classList.toggle('is-complete', currentIndex > index);
      });
      $$('i', flow).forEach((node, index) => node.classList.toggle('is-complete', currentIndex > index));
    }

    const publicNote = $('#werewolfMasterPublicNote');
    if (publicNote) {
      publicNote.textContent = stage === 'vote_result' || stage === 'game_over'
        ? 'แสดงข้อมูลสาธารณะเท่านั้น · ไม่มีการเปิดเผยผู้ลงคะแนน'
        : 'ข้อมูลสาธารณะเท่านั้น · บทบาทและคำสั่งลับถูกปกปิด';
    }

    const feed = $('#werewolfMasterEventFeed');
    if (feed) {
      feed.replaceChildren();
      announcement.events.slice(-4).reverse().forEach(event => {
        if (!event?.text) return;
        const line = document.createElement('span');
        line.className = `master-event-line event-${String(event.type || 'note').replace(/[^a-z0-9_-]/gi, '')}`;
        line.textContent = event.text;
        feed.appendChild(line);
      });
      if (stage === 'game_over' && announcement.loserPenalties.length) {
        const heading = document.createElement('span');
        heading.className = 'master-event-line master-penalty-heading';
        heading.textContent = '🎯 ภารกิจทีมแพ้ — สุ่มแยกรายคน (ซ้ำกันได้)';
        feed.appendChild(heading);
        announcement.loserPenalties.forEach((item, index) => {
          const line = document.createElement('span');
          line.className = 'master-event-line master-penalty-line';
          line.textContent = `${index + 1}. ${item.nickname || 'ผู้เล่น'}: ${item.penalty || 'รับภารกิจลับ'}`;
          feed.appendChild(line);
        });
      }
    }
    updateHostMasterClock();

    // Seat centers are aligned to the 12 chairs in the supplied 16:9 day/night backgrounds.
    // Avatar art includes its own chair; the transparent foreground table masks the lower edge.
    const seats = [
      [3.8, 38.9], [11.6, 38.7], [19.7, 38.5], [27.7, 38.4],
      [35.6, 38.3], [44.0, 38.2], [52.2, 38.2], [60.5, 38.3],
      [68.7, 38.4], [76.8, 38.5], [85.5, 38.7], [93.8, 38.9]
    ];
    const assignments = makeHostAvatarAssignments(latestHostPlayers, activeHostRoom.roomId);
    layer.replaceChildren();
    nameLayer.replaceChildren();
    const visiblePlayers = latestHostPlayers.filter(player => player.is_host !== true).slice(0, 12).sort((a, b) =>
      (assignments[String(a.id)] || 99) - (assignments[String(b.id)] || 99)
    );
    const seatStart = Math.max(0, Math.floor((12 - visiblePlayers.length) / 2));
    visiblePlayers.forEach((player, index) => {
      const seatIndex = Math.min(11, seatStart + index);
      const [seatX, seatTop] = seats[seatIndex];
      const seat = document.createElement('div');
      seat.className = 'werewolf-seat-avatar';
      if (player.is_alive === false) seat.classList.add('is-dead');
      seat.style.left = `${seatX}%`;
      seat.style.top = `${seatTop}%`;

      const img = document.createElement('img');
      const number = String(assignments[String(player.id)] || index + 1).padStart(2, '0');
      img.src = `assets/Villager ${number}.webp`;
      img.alt = `ตัวละครผู้เล่น ${player.nickname || number}`;
      img.draggable = false;
      img.onerror = () => { img.hidden = true; };
      seat.appendChild(img);
      layer.appendChild(seat);

      // Keep player names above the table overlay so the table can naturally hide the lower bodies.
      const name = document.createElement('span');
      name.className = 'werewolf-seat-name';
      name.style.left = `${seatX}%`;
      name.textContent = player.nickname || `ผู้เล่น ${index + 1}`;
      nameLayer.appendChild(name);
    });
}

async function refreshHostDisplayState(roomId) {
    if (!activeHostRoom || activeHostRoom.roomId !== roomId) return;
    try {
      const { data, error } = await supabaseClient.rpc('ww_get_host_display_state', { p_room_id: roomId });
      if (error) throw error;
      if (!activeHostRoom || activeHostRoom.roomId !== roomId) return;
      activeHostDisplayState = data || null;
      renderWerewolfHostScene();
    } catch (error) {
      // Older databases can still render the scene; the addon RPC supplies live-safe progress.
      if (!refreshHostDisplayState.warned) {
        refreshHostDisplayState.warned = true;
        console.warn('Host display metrics unavailable. Run host-game-master-addon.sql:', error.message || error);
      }
    }
}

function updateHostLobbyStatus() {
    renderWerewolfHostScene();
    const status = $('#hostLobbyStatus');

    if (!status || !activeHostRoom) return;

    const readyCount = latestHostPlayers.filter(
        player => player.role_ready === true
    ).length;

    const totalPlayers = latestHostPlayers.length;

    const phase = activeHostGameState?.phase;
    const stage = activeHostGameState?.public_data?.stage;
    const round = activeHostGameState?.round_number || 1;

    if (
        activeHostRoom.started &&
        phase === 'night' &&
        stage === 'night_intro'
    ) {
        status.textContent =
            `ปิดไฟเข้าถ้ำ คืนที่ ${round} · ใครมีพิรุธเตรียมตัว!`;
        return;
    }

    if (activeHostRoom.started) {
        const stageNames = { role_reveal: 'เปิดไพ่ห้ามสปอยล์', night_intro: 'ปิดไฟเข้าถ้ำ', night_actions: 'ภารกิจลับใต้แสงจันทร์', day_discussion: 'วงเมาท์ 5 นาที', vote_proposal: 'ประชุมสภาหมู่บ้าน', voting: 'หย่อนบัตรจับโป๊ะ', vote_result: 'เปิดซองชี้ชะตา', game_over: 'ปิดตำนานหมู่บ้าน' };
        status.textContent = stageNames[stage] || `รับทราบบทบาท ${readyCount}/${totalPlayers} คน`;
    } else {
        status.textContent = 'กำลังรอผู้เล่น';
    }
}

async function refreshHostGameState(roomId) {
    try {
        // The central Host screen also drives the idempotent state machine.
        // Player devices may call it too; the database room lock prevents double advancement.
        if (activeHostRoom?.started && activeHostRoom.roomId === roomId) {
          const { error: advanceError } = await supabaseClient.rpc('ww_advance_game', { p_room_id: roomId });
          if (advanceError && !refreshHostGameState.advanceWarned) {
            refreshHostGameState.advanceWarned = true;
            console.warn('Host game loop unavailable. Run host-game-master-addon.sql:', advanceError.message);
          }
        }
        const { data, error } = await supabaseClient
            .from('werewolf_game_state')
            .select('phase, round_number, public_data, phase_ends_at, phase_started_at')
            .eq('room_id', roomId)
            .maybeSingle();

        if (error) throw error;

        if (data) {
            activeHostGameState = data;
            updateHostLobbyStatus();
            if (activeHostRoom?.started) await refreshHostDisplayState(roomId);
        }
    } catch (error) {
        console.error('Host game state error:', error);
    }
}

function subscribeToHostGameState(roomId) {
    if (hostGameStateChannel) {
        supabaseClient.removeChannel(hostGameStateChannel);
        hostGameStateChannel = null;
    }

    hostGameStateChannel = supabaseClient
        .channel(`host-game-${roomId}`)
        .on(
            'postgres_changes',
            {
                event: '*',
                schema: 'public',
                table: 'werewolf_game_state',
                filter: `room_id=eq.${roomId}`
            },
            payload => {
                if (payload.eventType === 'DELETE') {
                    activeHostGameState = null;
                    activeHostDisplayState = null;
                    updateHostLobbyStatus();
                    return;
                }

                if (payload.new) {
                    activeHostGameState = payload.new;
                    updateHostLobbyStatus();
                }
            }
        )
        .subscribe(status => {
            if (status === 'SUBSCRIBED') {
                refreshHostGameState(roomId);
            }

            if (
                status === 'CHANNEL_ERROR' ||
                status === 'TIMED_OUT'
            ) {
                console.warn('Host game state Realtime unavailable');
            }
        });
}
  // ติดตามผู้เล่นแบบ Realtime
  function subscribeToHostRoom(roomId) {
    if (hostRoomChannel) {
      supabaseClient.removeChannel(hostRoomChannel);
      hostRoomChannel = null;
    }

    hostRoomChannel = supabaseClient
      .channel(`host-room-${roomId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'players',
          filter: `room_id=eq.${roomId}`
        },
        () => refreshHostPlayers()
      )
      .subscribe((status, error) => {
        const statusElement = $('#hostLobbyStatus');

        if (status === 'SUBSCRIBED') {
          if (statusElement) statusElement.textContent = 'เชื่อมต่อแล้ว · กำลังรอผู้เล่น';
          refreshHostPlayers();
        }

        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          console.error('Realtime error:', error);
          if (statusElement) statusElement.textContent = 'Realtime เชื่อมต่อไม่ได้';
          notify('ตรวจสอบ Realtime และสิทธิ์อ่านตาราง players');
        }
      });
  }

  // เปิดหน้าจอ Host Lobby
  function openHostLobby(roomData, maxPlayers) {
    hostAnnouncementSignature = '';
    if (hostAnnouncementHideTimer) { clearTimeout(hostAnnouncementHideTimer); hostAnnouncementHideTimer = null; }
    const cinematic = $('#werewolfMasterCinematic');
    if (cinematic) { cinematic.hidden = true; cinematic.classList.remove('is-active'); }
    const lobby = $('#hostLobby');
    const roomLayout = $('#page-rooms .room-layout');
    const note = $('#page-rooms .connection-note');

    if (!lobby) {
      throw new Error('ไม่พบ Host Lobby ใน index.html');
    }

   activeHostRoom = {
  roomId: roomData.room_id,
  roomCode: roomData.room_code,
  maxPlayers: Number(roomData.max_players || maxPlayers),
  started: false,
  autoStartTriggered: false
};

    if (hostHeartbeatTimer) clearInterval(hostHeartbeatTimer);
    const sendHostHeartbeat = () => supabaseClient.rpc('ww_heartbeat', { p_room_id: activeHostRoom.roomId }).then(({error}) => { if (error) console.warn('Host heartbeat:', error.message); });
    sendHostHeartbeat();
    hostHeartbeatTimer = setInterval(sendHostHeartbeat, 15000);

    $('#hostRoomCode').textContent = activeHostRoom.roomCode;
    $('#hostMaxPlayers').textContent = activeHostRoom.maxPlayers;
    $('#hostPlayerCount').textContent = '0';
    $('#hostLobbyStatus').textContent = 'กำลังโหลดห้อง';

    lobby.hidden = false;
    if (roomLayout) roomLayout.hidden = true;
    if (note) note.hidden = true;

    showPage('rooms');

    const copyButton = $('#copyRoomCodeBtn');

    if (copyButton && !copyButton.dataset.listenerAttached) {
      copyButton.dataset.listenerAttached = 'true';

      copyButton.addEventListener('click', async () => {
        const code = $('#hostRoomCode').textContent.trim();

        try {
          await navigator.clipboard.writeText(code);
          notify('คัดลอกรหัสห้องแล้ว');
        } catch {
          notify('รหัสห้อง: ' + code);
        }
      });
    }


    const startButton = $('#startGameBtn');

    if (startButton && !startButton.dataset.listenerAttached) {
      startButton.dataset.listenerAttached = 'true';

      startButton.addEventListener('click', async () => {
        if (!activeHostRoom || startButton.disabled || activeHostRoom.autoStartTriggered) return;
        activeHostRoom.autoStartTriggered = true;

        startButton.disabled = true;
        startButton.textContent = 'กำลังเริ่มเกม...';

        try {
          const { data, error } = await supabaseClient.rpc(
            'ww_start_configured_game',
            {
              p_room_id: activeHostRoom.roomId
            }
          );

          if (error) throw error;
          if (!data?.success) {
            throw new Error('ระบบไม่สามารถเริ่มเกมได้');
          }

          activeHostRoom.started = true;
          startButton.disabled = true;
          startButton.textContent = 'เกมเริ่มแล้ว';
          activeHostGameState = { phase: 'night', round_number: 1, public_data: { stage: 'night_intro' } };
          updateHostLobbyStatus();
          await refreshHostGameState(activeHostRoom.roomId);

          $('#hostLobbyStatus').textContent = 'เกมเริ่มแล้ว · คืนที่ 1';

          notify('เริ่มเกม Werewolf แล้ว! 🐺');

        } catch (error) {
          console.error('Start game error:', error);
          notify(error.message || 'เริ่มเกมไม่สำเร็จ');
          await refreshHostPlayers();
        }
      });
    }


const closeButton = $('#closeRoomBtn');

if (closeButton && !closeButton.dataset.listenerAttached) {
  closeButton.dataset.listenerAttached = 'true';

  closeButton.addEventListener('click', async () => {
    if (!activeHostRoom) return;

    const confirmed = window.confirm(
      'ยืนยันปิดห้องนี้หรือไม่?\nผู้เล่นทุกคนจะถูกนำออก และข้อมูลห้องจะถูกลบถาวร'
    );

    if (!confirmed) return;

    closeButton.disabled = true;

    try {
      const { data, error } = await supabaseClient.rpc(
        'close_game_room',
        { p_room_id: activeHostRoom.roomId }
      );

      if (error) throw error;
      if (!data?.success) throw new Error('ปิดห้องไม่สำเร็จ');

      if (hostRoomChannel) {
        await supabaseClient.removeChannel(hostRoomChannel);
        hostRoomChannel = null;
      }
if (hostPlayerPollTimer) {
    clearInterval(hostPlayerPollTimer);
    hostPlayerPollTimer = null;
}

if (hostGameStatePollTimer) {
    clearInterval(hostGameStatePollTimer);
    hostGameStatePollTimer = null;
}
      activeHostRoom = null;
      activeHostDisplayState = null;
      if (hostMasterClockTimer) { clearInterval(hostMasterClockTimer); hostMasterClockTimer = null; }
      if (hostHeartbeatTimer) { clearInterval(hostHeartbeatTimer); hostHeartbeatTimer = null; }
      if (hostGameStateChannel) {
    await supabaseClient.removeChannel(hostGameStateChannel);
    hostGameStateChannel = null;
}

activeHostGameState = null;
latestHostPlayers = [];

      $('#hostLobby').hidden = true;
      $('#page-rooms .room-layout').hidden = false;

      const note = $('#page-rooms .connection-note');
      if (note) note.hidden = false;

      showPage('rooms');
      notify('ปิดห้องและลบข้อมูลเรียบร้อยแล้ว');

    } catch (error) {
      console.error('Close room error:', error);
      notify(error.message || 'ปิดห้องไม่สำเร็จ');
    } finally {
      closeButton.disabled = false;
    }
  });
}

    activeHostGameState = null;
activeHostDisplayState = null;
latestHostPlayers = [];
if (hostMasterClockTimer) clearInterval(hostMasterClockTimer);
hostMasterClockTimer = setInterval(updateHostMasterClock, 1000);

refreshHostPlayers();

subscribeToHostRoom(activeHostRoom.roomId);
subscribeToHostGameState(activeHostRoom.roomId);

// ระบบตรวจสอบสำรอง ป้องกันพลาดการอัปเดต Realtime
if (hostPlayerPollTimer) {
    clearInterval(hostPlayerPollTimer);
}

if (hostGameStatePollTimer) {
    clearInterval(hostGameStatePollTimer);
}

hostPlayerPollTimer = setInterval(() => {
    if (activeHostRoom) {
        refreshHostPlayers();
    }
}, 2000);

hostGameStatePollTimer = setInterval(() => {
    if (activeHostRoom) {
        refreshHostGameState(activeHostRoom.roomId);
    }
}, 2000);
  }

  // สร้างห้อง: Host ไม่ใช่ผู้เล่น
  $('#createRoomBtn')?.addEventListener('click', async () => {
    const button = $('#createRoomBtn');
    const gameId = $('#createGame').value;
    const maxPlayers = Number($('#playerCount').value);

    if (!Number.isInteger(maxPlayers) || maxPlayers < 5 || maxPlayers > 12) {
      return notify('จำนวนผู้เล่นต้องอยู่ระหว่าง 5–12 คน');
    }
    const wolfCount = Number($('#createWolfCount')?.value || 0);
    const seerCount = Number($('#createSeerCount')?.value || 0);
    const bodyguardCount = Number($('#createBodyguardCount')?.value || 0);
    if (!Number.isInteger(wolfCount) || wolfCount < 1 || !Number.isInteger(seerCount) || seerCount < 0 || !Number.isInteger(bodyguardCount) || bodyguardCount < 0 || wolfCount + seerCount + bodyguardCount > maxPlayers) {
      return notify('จำนวนบทบาทไม่ถูกต้องหรือรวมกันเกินจำนวนผู้เล่น');
    }

    button.disabled = true;

    try {
      await ensureGuestSession({ fresh: true });
      notify('กำลังสร้างห้องเกม...');

      const { data, error } = await supabaseClient.rpc(
        'create_game_room',
        {
          p_game_id: gameId,
          p_max_players: maxPlayers
        }
      );

      if (error) throw error;

      if (!data?.room_id || !data?.room_code) {
        throw new Error('ข้อมูลห้องจาก Supabase ไม่ครบ');
      }
      const { data: roleConfig, error: roleConfigError } = await supabaseClient.rpc('ww_set_room_role_config', {
        p_room_id: data.room_id, p_wolves: wolfCount, p_seers: seerCount, p_bodyguards: bodyguardCount
      });
      if (roleConfigError || !roleConfig?.success) {
        await supabaseClient.rpc('close_game_room', { p_room_id: data.room_id });
        throw roleConfigError || new Error('บันทึกการตั้งค่าบทบาทไม่สำเร็จ');
      }

      openHostLobby(data, maxPlayers);
      notify('สร้างห้องสำเร็จ คุณคือ Host');
    } catch (error) {
      console.error('Create room error:', error);
      notify(error.message || 'สร้างห้องไม่สำเร็จ');
    } finally {
      button.disabled = false;
    }
  });

  // ผู้เล่นเข้าร่วมห้อง
  $('#joinRoomBtn')?.addEventListener('click', async () => {
    const button = $('#joinRoomBtn');
    const roomCode = $('#roomCode').value.trim().toUpperCase();
    const nickname = $('#joinName').value.trim();

    if (!nickname) return notify('กรุณากรอกชื่อผู้เล่น');
    if (roomCode.length !== 6) return notify('กรุณากรอกรหัสห้องให้ครบ 6 ตัว');

    button.disabled = true;

    try {
      const session = await ensureGuestSession({ fresh: true });
      notify('กำลังเข้าร่วมห้อง...');

      const { data, error } = await supabaseClient.rpc(
        'join_game_room',
        {
          p_room_code: roomCode,
          p_nickname: nickname
        }
      );

      if (error) throw error;
      if (!data?.room_id) throw new Error('ไม่สามารถเข้าร่วมห้องได้');

      
      activePlayerRoomId = data.room_id;
      activePlayerUserId = session.user.id;
      if (playerHeartbeatTimer) clearInterval(playerHeartbeatTimer);
      const sendPlayerHeartbeat = () => supabaseClient.rpc('ww_heartbeat', { p_room_id: activePlayerRoomId }).then(({error}) => { if (error) console.warn('Player heartbeat:', error.message); });
      sendPlayerHeartbeat();
      playerHeartbeatTimer = setInterval(sendPlayerHeartbeat, 15000);

      // เปิด Player Lobby บนเครื่องของผู้เล่น
      const playerLobby = $('#playerLobby');

      if (!playerLobby) {
        throw new Error('ยังไม่มีหน้า Player Lobby ใน index.html');
      }

      $('#playerRoomCode').textContent = data.room_code || roomCode;
      $('#playerLobbyNickname').textContent = nickname;

      // ซ่อนหน้าสร้างและเข้าร่วมห้อง
      const roomLayout = $('#page-rooms .room-layout');
      const note = $('#page-rooms .connection-note');

      if (roomLayout) roomLayout.hidden = true;
      if (note) note.hidden = true;

      // ไม่ให้มือถือแสดง Host Lobby
      const hostLobby = $('#hostLobby');
      if (hostLobby) hostLobby.hidden = true;

      // เปิดหน้า Lobby ของผู้เล่น
      playerLobby.hidden = false;
      $('#roleReveal').hidden = true;
      document.body.classList.remove('game-fullscreen');

      showPage('rooms');

      // เริ่มฟังสัญญาณจากเกมของห้องนี้และตรวจกรณีห้องถูกลบ
      subscribeToPlayerGameState(data.room_id, session.user.id);
      const { data: joinedPlayer, error: joinedPlayerError } = await supabaseClient
        .from('players').select('id').eq('room_id', data.room_id).eq('user_id', session.user.id).maybeSingle();
      if (joinedPlayerError) throw joinedPlayerError;
      if (joinedPlayer?.id) startPlayerRoomWatcher(data.room_id, joinedPlayer.id);

       notify('เข้าห้องสำเร็จ กำลังรอ Host เริ่มเกม');

    } catch (error) {
      console.error('Join room error:', error);
      notify(error.message || 'เข้าร่วมห้องไม่สำเร็จ');
    } finally {
      button.disabled = false;
    }
  });

  // ===== COMPLETE PLAYER GAMEPLAY UI =====
  function escapeGameText(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  }

  function ensurePlayerGameplayPanel() {
    if (playerGameplayPanel?.isConnected) return playerGameplayPanel;
    const content = $('.night-intro-content', $('#werewolfNightIntro'));
    if (!content) return null;
    playerGameplayPanel = document.createElement('div');
    playerGameplayPanel.id = 'werewolfPlayerGameplay';
    playerGameplayPanel.className = 'ww-player-gameplay';
    content.appendChild(playerGameplayPanel);
    playerGameplayPanel.addEventListener('click', handlePlayerGameClick);
    return playerGameplayPanel;
  }

  async function loadRoomPlayers(roomId) {
    const { data, error } = await supabaseClient.from('players')
      .select('id,user_id,nickname,is_alive,is_host')
      .eq('room_id', roomId).eq('is_host', false).order('joined_at', { ascending: true });
    if (error) throw error;
    return (data || []).filter(p => p.is_host !== true);
  }

  function playerSelectOptions(players, excluded = []) {
    return players.filter(p => !excluded.includes(p.user_id)).map(p =>
      `<option value="${escapeGameText(p.user_id)}">${escapeGameText(p.nickname)}</option>`
    ).join('');
  }

  function renderActionChoices(role, context, players, me) {
    if (!context.is_alive) return '<p class="ww-spectator">👻 คุณเสียชีวิตแล้ว รับชมเกมต่อได้ แต่ไม่สามารถใช้ความสามารถหรือลงคะแนน</p>';
    if (context.action_submitted) {
      const result = context.seer_result?.message ? `<p class="ww-private-result">ผลส่องแบบผู้หยั่งรู้สายงง: <strong>${escapeGameText(context.seer_result.message)}</strong></p>` : '';
      return `<p class="ww-wait">✓ ส่งภารกิจลับแล้ว · รอเพื่อนร่วมแก๊งทำงานให้ครบ</p>${result}`;
    }
    if (role === 'werewolf') {
      const team = (context.wolf_team || []).map(p => `${escapeGameText(p.nickname)}${p.user_id===context.wolf_representative_user_id?' · ตัวแทนคืนนี้':''}`).join(' · ');
      if (!context.is_wolf_representative) return `<p class="ww-wait">🐺 ทีมหมาป่า: ${team || 'กำลังรวบรวมทีม'}<br>คืนนี้คุณไม่ใช่ตัวแทน ผู้แทนหมาป่ากำลังเลือกเป้าหมาย</p>`;
      return `<p>🐺 ทีมหมาป่า: ${team || 'ทีมของคุณ'}<br>คุณเป็นตัวแทนหมาป่าคืนนี้ เลือกได้เพียงหนึ่งคำสั่ง</p>
        <label class="ww-field">คำสั่ง<select id="wwWolfType"><option value="wolf_attack">โจมตีผู้เล่น</option><option value="wolf_frame">ใส่ร้ายผู้เล่น</option></select></label>
        <label class="ww-field">เลือกเป้าหมาย<select id="wwTarget">${playerSelectOptions(players,[me.user_id])}</select></label>
        <button class="ww-primary" data-ww-action="wolf-submit">ยืนยันคำสั่ง</button>`;
    }
    if (role === 'confused_seer') {
      const opts = playerSelectOptions(players,[me.user_id]);
      const placeholder = '<option value="" selected disabled>เลือกผู้เล่น</option>';
      return `<p>🔮 เลือกผู้เล่น 2 คนเพื่อตรวจสอบพร้อมกัน ต้องเป็นคนละคนและห้ามเลือกตัวเอง</p>
        <label class="ww-field">ผู้เล่นคนที่ 1<select id="wwSeerOne">${placeholder}${opts}</select></label>
        <label class="ww-field">ผู้เล่นคนที่ 2<select id="wwSeerTwo">${placeholder}${opts}</select></label>
        <button class="ww-primary" data-ww-action="seer-submit" disabled>ยืนยันตรวจสอบ</button>`;
    }
    if (role === 'foolish_bodyguard') {
      const opts = playerSelectOptions(players,[me.user_id,context.last_guard_target_user_id].filter(Boolean));
      if (!opts) return '<p class="ww-wait">ไม่มีผู้เล่นอื่นที่สามารถปกป้องได้</p>';
      return `<p>🛡️ เลือกผู้เล่น 1 คนเพื่อปกป้อง ห้ามเลือกตัวเองหรือคนที่ปกป้องเมื่อคืนก่อน</p>
        <label class="ww-field">ปกป้อง<select id="wwTarget">${opts}</select></label>
        <button class="ww-primary" data-ww-action="guard-submit">ยืนยันการปกป้อง</button>`;
    }
    const prompts = [
      ['เสียงเคาะประตูดังมาจากบ้านร้าง คุณจะทำอย่างไร?', ['แอบมองจากหน้าต่าง','เรียกเพื่อนบ้าน','เดินหนีทันที','เปิดประตูถาม']],
      ['ใครบางคนทิ้งรอยเท้าไว้หน้าศาลา คุณสงสัยอะไรที่สุด?', ['รอยเท้าที่เดินย้อนกลับ','รอยเท้าเปียกทั้งที่ฝนไม่ตก','รอยเท้าขนาดไม่เท่ากัน','ไม่มีรอยเท้าขากลับ']],
      ['ระฆังดังตอนเที่ยงคืนทั้งที่ไม่มีคนอยู่ คุณจะ?', ['ไปตรวจสอบ','ปลุกทุกคน','ซ่อนตัว','รอจนเช้า']],
      ['พบจดหมายปริศนาที่เขียนชื่อคุณ คุณจะ?', ['เผาทิ้ง','เก็บไว้เป็นหลักฐาน','ถามทุกคน','ไม่บอกใคร']]
    ];
    const chosen = [...prompts].sort(() => Math.random() - .5).slice(0,2);
    return `<p>🌾 ชาวบ้านสายธรรมดาไม่มีสกิลคืนนี้ อย่าเพิ่งน้อยใจ มาตอบคำถามแก้เหงา 2 ข้อ คำตอบไม่มีผลต่อเกมนะจ๊ะ</p>` + chosen.map((q,i) =>
      `<div class="ww-question" id="wwStoryQuestion${i+1}" ${i===1?'hidden':''}><strong>คำถาม ${i+1}: ${escapeGameText(q[0])}</strong><div>${q[1].map((a,j)=>`<label class="ww-story-option"><input type="radio" name="wwStory${i+1}" value="${j+1}"><span>${j+1}. ${escapeGameText(a)}</span></label>`).join('')}</div>${i===0?'<button class="ww-secondary" type="button" data-ww-action="story-next">คำถามถัดไป →</button>':'<button class="ww-secondary" type="button" data-ww-action="story-finish">เสร็จแล้ว</button>'}</div>`
    ).join('') + '<p id="wwStoryDone" class="ww-wait" hidden>ตอบครบแล้ว! รับเหรียญคนว่างหนึ่งอัน แล้วรอระบบทำงานต่อได้เลย</p>';
  }

  function setupDistinctSeerTargets(panel, selfUserId) {
    const first = $('#wwSeerOne', panel);
    const second = $('#wwSeerTwo', panel);
    const submit = panel.querySelector('[data-ww-action="seer-submit"]');
    if (!first || !second || !submit) return;

    const syncOptions = () => {
      // If the first choice changes to the second choice, clear the second one.
      if (first.value && first.value === second.value) second.value = '';
      Array.from(second.options).forEach(option => {
        if (option.value) option.disabled = option.value === first.value || option.value === selfUserId;
      });
      Array.from(first.options).forEach(option => {
        if (option.value) option.disabled = option.value === second.value || option.value === selfUserId;
      });
      submit.disabled = !(first.value && second.value && first.value !== second.value);
    };

    first.addEventListener('change', syncOptions);
    second.addEventListener('change', syncOptions);
    syncOptions();
  }

  async function renderPlayerGameplay(state, roomId, userId) {
    if (playerGameplayBusy) return;
    playerGameplayBusy = true;
    try {
      const panel = ensurePlayerGameplayPanel();
      if (!panel) return;
      $('#roleReveal').hidden = true;
      $('#werewolfNightIntro').hidden = false;
      document.body.classList.add('game-fullscreen');

      const [{ data: context, error: contextError }, players] = await Promise.all([
        supabaseClient.rpc('ww_get_private_context', { p_room_id: roomId }),
        loadRoomPlayers(roomId)
      ]);
      if (contextError) throw contextError;
      const me = players.find(p => p.user_id === userId) || { user_id: userId, nickname: $('#playerLobbyNickname')?.textContent || 'คุณ' };
      const alivePlayers = players.filter(p => p.is_alive === true);
      const stage = state.public_data?.stage || 'night_intro';
      const round = state.round_number || 1;
      const stageNames = {
        night_intro: 'ปิดไฟเข้าถ้ำแล้วจ้า', night_actions: 'ภารกิจลับใต้แสงจันทร์',
        day_discussion: 'เช้านี้ใครมีพิรุธ', vote_proposal: 'ประชุมสภาหมู่บ้านด่วน',
        voting: 'หย่อนบัตรจับโป๊ะ', vote_result: 'เปิดซองชี้ชะตา', game_over: 'ปิดตำนานหมู่บ้าน'
      };
      $('#nightIntroTitle').textContent = stageNames[stage] || 'กำลังดำเนินเกม';
      $('#nightIntroStatus').textContent = `${state.phase === 'ended' ? 'ปิดตำนานแล้ว' : 'กำลังปั่นเรื่องในหมู่บ้าน'} · ยังมีชีวิต ${alivePlayers.length}/${players.length} คน`;
      $('#nightIntroRound').textContent = `รอบที่ ${round}`;
      const key = [roomId, stage, round, context.role, context.is_alive, context.action_submitted,
        context.ballot_submitted, context.day_ready, context.rematch_ready, context.proposal_submitted,
        context.proposal_support, context.seer_result?.message, JSON.stringify(state.public_data?.proposal || {}),
        JSON.stringify(state.public_data?.loser_penalties || []), players.map(p=>`${p.user_id}:${p.is_alive}`).join('|')].join(':');

      if (key !== playerGameplayUiKey) {
        playerGameplayUiKey = key;
        const roleNames = { werewolf:'หมาป่า', confused_seer:'ผู้หยั่งรู้สับสน', foolish_bodyguard:'บอดี้การ์ด', villager:'ชาวบ้าน' };
        let html = `<div class="ww-phase-card"><div class="ww-phase-top"><span>${escapeGameText(roleNames[context.role] || 'ผู้ชม')}</span><span>รอบที่ ${round}</span></div>`;
        if (stage === 'night_intro') {
          html += '<p>ทุกคนรับบทกันครบแล้ว เก็บอาการให้เนียน คืนแรกกำลังจะเริ่ม!</p><p class="ww-wait">หมู่บ้านกำลังปิดไฟ ใครมีพิรุธรีบซ่อนก่อน…</p>';
        } else if (stage === 'night_actions') {
          html += `<h3>🌙 ภารกิจลับใต้แสงจันทร์</h3>${renderActionChoices(context.role,context,alivePlayers,me)}`;
        } else if (stage === 'day_discussion') {
          html += `<h3>☀️ รายชื่อคนที่ยังไม่โดนส่งกลับบ้าน</h3><div class="ww-player-chips">${alivePlayers.map(p=>`<span>${escapeGameText(p.nickname)}</span>`).join('')}</div><p>เปิดวงเมาท์ได้ 5 นาที ใครมีพิรุธรีบหาข้อแก้ตัวด่วน!</p>`;
          if (state.public_data?.last_event?.type === 'bodyguard_wounded') html += `<p class="ww-wait">🛡️ ${escapeGameText(state.public_data.last_event.text || 'บอดี้การ์ดโดนทำร้ายสาหัส แต่ยังไม่เสียชีวิต')}</p>`;
          if (context.role === 'confused_seer' && context.seer_result?.message) html += `<p class="ww-private-result">ผลส่องล่าสุดจากผู้หยั่งรู้สายงง: <strong>${escapeGameText(context.seer_result.message)}</strong></p>`;
          html += context.is_alive ? (context.day_ready ? '<p class="ww-wait">✓ คุณพร้อมแล้ว เหลือรอคนอื่นมาเมาท์ให้ครบ</p>' : '<button class="ww-primary" data-ww-action="day-ready">พร้อมจบวงเมาท์</button>') : '<p class="ww-spectator">คุณรับชมได้อย่างเดียว</p>';
        } else if (stage === 'vote_proposal') {
          const prop = state.public_data?.proposal || {};
          html += `<h3>⚖️ เปิดประชุมสภาหมู่บ้านด่วน!</h3><p>ใครอยากเปิดโหวต กดเห็นด้วยให้มากกว่าครึ่งของคนที่ยังมีชีวิต</p><p class="ww-counts">เห็นด้วย ${Number(prop.yes||0)} · ไม่เห็นด้วย ${Number(prop.no||0)} · ต้องการ ${Math.floor(alivePlayers.length/2)+1} เสียง</p>`;
          const yesSelected = context.proposal_submitted && context.proposal_support === true;
          const noSelected = context.proposal_submitted && context.proposal_support === false;
          const responseText = yesSelected ? 'รับทราบ! คุณยกมือแล้ว เปลี่ยนใจได้ก่อนเปิดคูหา' : noSelected ? 'โอเค คุณยังไม่อยากเปิดศาลา เปลี่ยนใจได้เหมือนกัน' : 'ยังไม่ได้ออกเสียง เลือกได้หนึ่งทางและเปลี่ยนใจได้ก่อนโหวตเริ่ม';
          html += context.is_alive ? `<button type="button" class="ww-primary${yesSelected ? ' is-selected' : ''}" data-ww-action="proposal-yes" aria-pressed="${yesSelected}">เห็นด้วย · เริ่มโหวต</button><button type="button" class="ww-secondary${noSelected ? ' is-selected' : ''}" data-ww-action="proposal-no" aria-pressed="${noSelected}">ไม่เห็นด้วย</button><p class="ww-wait">${responseText}</p><p class="ww-action-feedback" data-ww-feedback role="status" aria-live="polite" hidden></p>` : '<p class="ww-spectator">คุณรับชมได้อย่างเดียว</p>';
        } else if (stage === 'voting') {
          html += '<h3>🗳️ ใครน่าสงสัยที่สุด เลือกมาเลย!</h3><p>เลือกผู้เล่นหนึ่งคน หรือกดผ่านก็ได้ เปลี่ยนใจได้จนกว่าทุกคนจะส่งครบ</p>';
          html += context.is_alive ? `<div class="ww-vote-grid">${alivePlayers.map(p=>`<button class="ww-vote-choice ${context.ballot_target_user_id===p.user_id?'selected':''}" data-ww-action="vote" data-target="${escapeGameText(p.user_id)}">${escapeGameText(p.nickname)}</button>`).join('')}</div><button class="ww-secondary" data-ww-action="pass">ผ่านการโหวต</button>${context.ballot_submitted?'<p class="ww-wait">ส่งบัตรแล้ว · ยังเปลี่ยนตัวเลือกได้ก่อนปิดหีบ</p>':''}` : '<p class="ww-spectator">คุณรับชมได้อย่างเดียว</p>';
        } else if (stage === 'vote_result') {
          const tally = state.public_data?.vote_tally || [];
          const rows = tally.map(item => `<div class="ww-summary-row"><strong>${escapeGameText(item.nickname)}</strong><span>${Number(item.votes || 0)} คะแนน</span></div>`).join('');
          html += `<h3>📜 ผลการลงคะแนน</h3><p>${escapeGameText(state.public_data?.last_event?.text || 'กำลังประกาศผล')}</p><div class="ww-summary-list">${rows}<div class="ww-summary-row"><strong>ผ่าน / ไม่ลงคะแนน</strong><span>${Number(state.public_data?.pass_votes || 0)} คะแนน</span></div></div><p class="ww-wait">ไม่มีการเปิดเผยว่าใครโหวตใคร · กำลังเตรียมคืนถัดไป…</p>`;
        } else if (stage === 'game_over') {
          const { data: summary, error } = await supabaseClient.rpc('ww_get_game_summary',{p_room_id:roomId});
          if (error) throw error;
          const winner = summary?.winner === 'werewolves' ? 'ฝ่ายหมาป่าชนะ 🐺' : 'ฝ่ายชาวบ้านชนะ 🎉';
          const roles = (summary?.players || []).map(p=>`<div class="ww-summary-row"><strong>${escapeGameText(p.nickname)}</strong><span>${escapeGameText(roleNames[p.role] || p.role)}</span><em>${p.is_alive?'รอดชีวิต':'เสียชีวิต'}</em></div>`).join('');
          const events = (summary?.events || []).map(item=>`<p class="ww-summary-event">${escapeGameText(item.text || '')}</p>`).join('');
          const tally = (summary?.vote_tally || []).map(item=>`<div class="ww-summary-row"><strong>${escapeGameText(item.nickname)}</strong><span>${Number(item.votes || 0)} คะแนน</span></div>`).join('');
          const penalties = (summary?.loser_penalties || []).map((item,index)=>`<div class="ww-summary-row"><strong>${index + 1}. ${escapeGameText(item.nickname || 'ผู้เล่น')}</strong><span>${escapeGameText(item.penalty || 'ภารกิจลับ')}</span></div>`).join('');
          const penaltyPanel = penalties ? `<h4>🎯 บทลงโทษทีมแพ้ · สุ่มแยกรายคน (ซ้ำกันได้)</h4><div class="ww-summary-list">${penalties}</div><p class="ww-wait">ทีมแพ้ทุกคนรับภารกิจของตัวเอง ไม่ว่าก่อนหน้านี้จะรอดหรือโดนโหวตออก!</p>` : '';
          html += `<h3 class="ww-winner">${winner}</h3><p>เปิดไพ่ครบแล้ว ใครเนียนใครโป๊ะดูรายชื่อกันได้เลย!</p><h4>รายชื่อและบทบาท</h4><div class="ww-summary-list">${roles}</div><h4>เหตุการณ์สำคัญ</h4><div>${events || '<p>ไม่มีเหตุการณ์เพิ่มเติม</p>'}</div>${penaltyPanel}${tally ? `<h4>คะแนนโหวตรอบสุดท้าย</h4><div class="ww-summary-list">${tally}<div class="ww-summary-row"><strong>ผ่าน / ไม่ลงคะแนน</strong><span>${Number(summary?.pass_votes || 0)} คะแนน</span></div></div>` : ''}${context.rematch_ready ? '<p class="ww-wait">✓ คุณพร้อมเล่นอีกครั้งแล้ว · รอเพื่อนร่วมทีมกดให้ครบ</p>' : '<button class="ww-primary" data-ww-action="rematch">พร้อมเล่นอีกครั้ง</button>'}<p class="ww-wait">ทุกคนต้องกดพร้อมภายใน 60 วินาที ก่อนแยกย้ายกลับบ้าน</p>`;
        }
        html += '<div id="wwCountdown" aria-live="polite"></div></div>';
        panel.innerHTML = html;
        if (stage === 'night_actions' && context.role === 'confused_seer') {
          setupDistinctSeerTargets(panel, me.user_id);
        }
      }
      const countdown = $('#wwCountdown', panel);
      if (countdown) {
        const seconds = state.phase_ends_at ? Math.max(0,Math.ceil((new Date(state.phase_ends_at).getTime()-Date.now())/1000)) : null;
        countdown.textContent = seconds === null ? '' : `เหลือเวลา ${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`;
      }
    } catch (error) {
      console.error('Render Werewolf gameplay:',error);
      const panel = ensurePlayerGameplayPanel();
      if (panel) panel.innerHTML = `<div class="ww-phase-card"><h3>เชื่อมต่อระบบเกมไม่สำเร็จ</h3><p>${escapeGameText(error.message || 'กรุณาตรวจสอบการติดตั้ง SQL')}</p></div>`;
    } finally { playerGameplayBusy = false; }
  }

  async function handlePlayerGameClick(event) {
    const button = event.target.closest('button[data-ww-action]');
    if (!button || !activePlayerRoomId) return;
    const action = button.dataset.wwAction;
    if (action === 'seer-submit') {
      const firstTarget = $('#wwSeerOne')?.value;
      const secondTarget = $('#wwSeerTwo')?.value;
      if (!firstTarget || !secondTarget) {
        notify('กรุณาเลือกผู้เล่นให้ครบทั้ง 2 คน');
        return;
      }
      if (firstTarget === secondTarget) {
        notify('กรุณาเลือกผู้เล่น 2 คนที่แตกต่างกัน');
        return;
      }
    }
    if (action === 'story-next') {
      $('#wwStoryQuestion1')?.setAttribute('hidden','');
      $('#wwStoryQuestion2')?.removeAttribute('hidden');
      return;
    }
    if (action === 'story-finish') {
      $('#wwStoryQuestion1')?.setAttribute('hidden','');
      $('#wwStoryQuestion2')?.setAttribute('hidden','');
      $('#wwStoryDone')?.removeAttribute('hidden');
      return;
    }
    // Disable both proposal choices only while the request is in flight.
    // They become available again after the server acknowledges the response,
    // so a player can change YES <-> NO until the proposal phase closes.
    const isProposalAction = action === 'proposal-yes' || action === 'proposal-no';
    const proposalButtons = isProposalAction
      ? Array.from(playerGameplayPanel?.querySelectorAll('[data-ww-action="proposal-yes"], [data-ww-action="proposal-no"]') || [])
      : [button];
    const originalButtonLabels = new Map(proposalButtons.map(item => [item, item.textContent]));
    const feedback = isProposalAction ? playerGameplayPanel?.querySelector('[data-ww-feedback]') : null;
    let proposalUserIdPrefix = 'ไม่ทราบ';
    proposalButtons.forEach(item => { item.disabled = true; });
    if (isProposalAction) {
      button.textContent = 'กำลังบันทึกคำตอบ…';
      if (feedback) {
        feedback.hidden = false;
        feedback.textContent = 'กำลังส่งคำตอบไปยัง Supabase…';
        feedback.dataset.state = 'pending';
      }
    }
    try {
      if (isProposalAction) {
        const { data: authState } = await supabaseClient.auth.getSession();
        proposalUserIdPrefix = authState?.session?.user?.id?.slice(0, 8) || 'no-session';
        if (feedback) feedback.textContent = `กำลังส่งคำตอบไปยัง Supabase… · รหัสเครื่อง ${proposalUserIdPrefix}`;
        console.info('[MY GAME WORLD] Vote proposal attempt', {
          action,
          room_id: activePlayerRoomId,
          user_id_prefix: proposalUserIdPrefix
        });
      }
      let result;
      if (action === 'wolf-submit') {
        result = await supabaseClient.rpc('ww_submit_night_action',{p_room_id:activePlayerRoomId,p_action_type:$('#wwWolfType').value,p_target_user_id:$('#wwTarget').value});
      } else if (action === 'seer-submit') {
        result = await supabaseClient.rpc('ww_submit_night_action',{p_room_id:activePlayerRoomId,p_action_type:'seer_inspect',p_target_user_id:$('#wwSeerOne').value,p_second_target_user_id:$('#wwSeerTwo').value});
      } else if (action === 'guard-submit') {
        result = await supabaseClient.rpc('ww_submit_night_action',{p_room_id:activePlayerRoomId,p_action_type:'bodyguard_protect',p_target_user_id:$('#wwTarget').value});
      } else if (action === 'day-ready') {
        result = await supabaseClient.rpc('ww_mark_day_ready',{p_room_id:activePlayerRoomId});
      } else if (action === 'proposal-yes' || action === 'proposal-no') {
        result = await supabaseClient.rpc('ww_submit_vote_proposal',{p_room_id:activePlayerRoomId,p_support:action==='proposal-yes'});
      } else if (action === 'vote' || action === 'pass') {
        result = await supabaseClient.rpc('ww_submit_ballot',{p_room_id:activePlayerRoomId,p_target_user_id:action==='pass'?null:button.dataset.target});
      } else if (action === 'rematch') {
        result = await supabaseClient.rpc('ww_ready_rematch',{p_room_id:activePlayerRoomId});
      }
      if (result?.error) throw result.error;
      if (isProposalAction) {
        console.info('[MY GAME WORLD] Vote proposal response', result?.data || result);
        if (feedback) {
          feedback.hidden = false;
          const counts = result?.data;
          feedback.textContent = (counts && Number.isFinite(Number(counts.yes))
            ? `บันทึกแล้ว · เห็นด้วย ${counts.yes} · ไม่เห็นด้วย ${counts.no} · ต้องการ ${counts.required} เสียง`
            : 'บันทึกคำตอบแล้ว') + ` · รหัสเครื่อง ${proposalUserIdPrefix}`;
          feedback.dataset.state = 'success';
        }
      }
      playerGameplayUiKey='';
      // Never leave a choice disabled because a realtime/poll refresh was busy.
      proposalButtons.forEach(item => {
        item.disabled = false;
        if (originalButtonLabels.has(item)) item.textContent = originalButtonLabels.get(item);
      });
      notify(action==='rematch'?'บันทึกความพร้อมเล่นอีกครั้งแล้ว': 'บันทึกคำตอบแล้ว');
      // Retry the refresh briefly if a concurrent polling render is in progress.
      // The regular 2-second poll remains the final fallback.
      const refreshAfterAction = (attempt = 0) => {
        if (playerGameStateCheckBusy || playerGameplayBusy) {
          if (attempt < 20) setTimeout(() => refreshAfterAction(attempt + 1), 100);
          return;
        }
        checkPlayerGameStarted(activePlayerRoomId,activePlayerUserId);
      };
      setTimeout(() => refreshAfterAction(), 0);
    } catch (error) {
      console.error('Player game action:',error);
      if (isProposalAction && feedback) {
        feedback.hidden = false;
        feedback.textContent = `ส่งคำตอบไม่สำเร็จ: ${error?.message || 'ไม่ทราบสาเหตุ'} · รหัสเครื่อง ${proposalUserIdPrefix}`;
        feedback.dataset.state = 'error';
      }
      notify(error.message || 'ส่งคำสั่งไม่สำเร็จ');
      proposalButtons.forEach(item => {
        item.disabled = false;
        if (originalButtonLabels.has(item)) item.textContent = originalButtonLabels.get(item);
      });
    }
  }

  showPage('home');
})();
