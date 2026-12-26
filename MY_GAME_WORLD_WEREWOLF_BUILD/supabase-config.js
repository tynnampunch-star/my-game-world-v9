// Supabase connection settings for MY GAME WORLD
// Uses the public Publishable Key only. Never put a Secret/service_role key here.
(() => {
  const SUPABASE_URL = 'https://ijlegwpatirkkqnncdho.supabase.co';
  const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_CgUyWRV_iL-XYw49hL_48g_gOUPs2Mp';

  if (!window.supabase || typeof window.supabase.createClient !== 'function') {
    console.error('Supabase SDK was not loaded. Load @supabase/supabase-js before supabase-config.js.');
    return;
  }

  // IMPORTANT:
  // Do not use the default localStorage auth session for game clients.
  // Cloned BlueStacks/browser instances can inherit the same localStorage session,
  // causing multiple players to share one auth.uid(). Vote/proposal rows are keyed
  // by user_id, so those players overwrite one another and the tally counts only
  // one identity. sessionStorage is isolated per browser tab/session and survives
  // refreshes in that tab while preventing cross-tab identity reuse.
  let authStorage;
  try {
    authStorage = window.sessionStorage;
    const probe = '__mgw_session_storage_probe__';
    authStorage.setItem(probe, '1');
    authStorage.removeItem(probe);
  } catch (error) {
    console.error('MY GAME WORLD ต้องใช้ sessionStorage เพื่อแยกตัวตนผู้เล่นแต่ละหน้าต่าง กรุณาอนุญาต Session Storage ในเบราว์เซอร์', error);
    throw error;
  }

  window.supabaseClient = window.supabase.createClient(
    SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY,
    {
      auth: {
        storage: authStorage,
        storageKey: 'mgw-werewolf-auth-session-v4',
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false
      }
    }
  );

  console.info('Supabase client initialized; each room join/create obtains a fresh guest identity.');
})();
