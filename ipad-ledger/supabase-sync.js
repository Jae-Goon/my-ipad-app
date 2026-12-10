/* Supabase sync for the static household ledger. Uses only the browser publishable key. */
(function () {
  'use strict';
  const URL = 'https://drbnrpptvoprngmusfnj.supabase.co';
  const KEY = 'sb_publishable_tSKQkgohnSh8JcvWOs8b2Q_778sfh-o';
  const TABLES = ['expense_entries', 'savings_entries', 'monthly_amounts', 'fixed_categories', 'fixed_expense_items', 'app_settings'];
  const client = window.supabase?.createClient(URL, KEY, { auth: { persistSession: true, autoRefreshToken: true } });
  let owner = null, ready = false, busy = false, refreshing = false, dirty = false;
  let snapshot = null, queue = Promise.resolve();
  const $ = id => document.getElementById(id);
  const copy = value => JSON.parse(JSON.stringify(value));
  const marker = id => `ledger-cloud-linked-${id}`;
  const pendingKey = id => `ledger-cloud-pending-${id}`;

  function status(message, state = '') {
    const node = $('syncStatus');
    if (node) { node.textContent = message; node.dataset.state = state; }
  }
  function showLogin(message) {
    $('authGate').hidden = false;
    $('ledgerApp').hidden = true;
    $('authMessage').textContent = message || '같은 계정으로 아이패드와 휴대폰에서 로그인하세요.';
    status('로그인 필요');
  }
  function showApp() { $('authGate').hidden = true; $('ledgerApp').hidden = false; }
  function errorText(error) {
    const message = String(error?.message || '');
    if (/invalid login credentials/i.test(message)) return '이메일 또는 비밀번호를 확인해 주세요.';
    if (/email not confirmed/i.test(message)) return '이메일 확인이 필요해요. Supabase 사용자 계정의 이메일 확인 상태를 확인해 주세요.';
    if (/network|fetch/i.test(message)) return '인터넷 연결을 확인해 주세요.';
    return message || '연결에 실패했어요. 잠시 후 다시 시도해 주세요.';
  }
  function normalizeFixed(state) {
    state.fixedCategories ||= [];
    state.monthlyFixedItems ||= {};
    state.monthlyFixed ||= {};
    for (const [month, amount] of Object.entries(state.monthlyFixed)) {
      if (Number(amount) <= 0 || state.monthlyFixedItems[month]?.length) continue;
      const category = state.fixedCategories.find(x => x.id === 'other') || state.fixedCategories[0];
      if (category) state.monthlyFixedItems[month] = [{ id: `legacy-${month}`, categoryId: category.id, amount: Number(amount), created: 0 }];
    }
  }
  function hasData(state) {
    normalizeFixed(state);
    return Boolean(state.entries?.length || state.savingsEntries?.length || Object.keys(state.monthlySalary || {}).length || Object.keys(state.monthlyLimit || {}).length || Object.values(state.monthlyFixedItems || {}).some(items => items?.length));
  }
  function buildRows(state, userId) {
    normalizeFixed(state);
    return {
      expense_entries: (state.entries || []).map(x => ({ id: String(x.id), user_id: userId, expense_date: x.date, amount: Number(x.amount), category: x.category, payment_method: x.paymentMethod || null, spender: x.spender || 'A', memo: x.memo || '', created_ms: Number(x.created) || 0 })),
      savings_entries: (state.savingsEntries || []).map(x => ({ id: String(x.id), user_id: userId, month: x.month, amount: Number(x.amount), category: x.category || '기타', created_ms: Number(x.created) || 0 })),
      monthly_amounts: [...Object.entries(state.monthlySalary || {}).map(([month, amount]) => ({ user_id: userId, month, kind: 'salary', amount: Number(amount) || 0 })), ...Object.entries(state.monthlyLimit || {}).map(([month, amount]) => ({ user_id: userId, month, kind: 'limit', amount: Number(amount) || 0 }))],
      fixed_categories: (state.fixedCategories || []).map((x, i) => ({ user_id: userId, category_id: String(x.id), name: x.name, sort_order: i })),
      fixed_expense_items: Object.entries(state.monthlyFixedItems || {}).flatMap(([month, items]) => (items || []).map(x => ({ id: String(x.id), user_id: userId, month, category_id: String(x.categoryId), amount: Number(x.amount), created_ms: Number(x.created) || 0 }))),
      app_settings: [{ user_id: userId, reminder_enabled: Boolean(state.reminder?.on), reminder_time: state.reminder?.time || '21:00' }]
    };
  }
  function keyFor(table, row) {
    if (table === 'monthly_amounts') return `${row.user_id}|${row.month}|${row.kind}`;
    if (table === 'fixed_categories') return `${row.user_id}|${row.category_id}`;
    if (table === 'app_settings') return row.user_id;
    return String(row.id);
  }
  function canonicalRows(rows, userId) {
    const result = {};
    for (const table of TABLES) result[table] = (rows[table] || []).map(row => {
      if (table === 'expense_entries') return { id: String(row.id), user_id: userId, expense_date: row.expense_date, amount: Number(row.amount), category: row.category, payment_method: row.payment_method || null, spender: row.spender || 'A', memo: row.memo || '', created_ms: Number(row.created_ms) || 0 };
      if (table === 'savings_entries') return { id: String(row.id), user_id: userId, month: row.month, amount: Number(row.amount), category: row.category, created_ms: Number(row.created_ms) || 0 };
      if (table === 'monthly_amounts') return { user_id: userId, month: row.month, kind: row.kind, amount: Number(row.amount) };
      if (table === 'fixed_categories') return { user_id: userId, category_id: row.category_id, name: row.name, sort_order: Number(row.sort_order) || 0 };
      if (table === 'fixed_expense_items') return { id: String(row.id), user_id: userId, month: row.month, category_id: row.category_id, amount: Number(row.amount), created_ms: Number(row.created_ms) || 0 };
      return { user_id: userId, reminder_enabled: Boolean(row.reminder_enabled), reminder_time: String(row.reminder_time || '21:00').slice(0, 5) };
    });
    return result;
  }
  async function readRows(userId) {
    const rows = {};
    for (const table of TABLES) {
      const { data, error } = await client.from(table).select('*').eq('user_id', userId);
      if (error) throw error;
      rows[table] = data || [];
    }
    return rows;
  }
  function stateFromRows(rows, fallback) {
    const state = copy(fallback);
    state.entries = (rows.expense_entries || []).map(x => ({ id: String(x.id), date: x.expense_date, amount: Number(x.amount), category: x.category, paymentMethod: x.payment_method || '', spender: x.spender || 'A', memo: x.memo || '', created: Number(x.created_ms) || 0 }));
    state.savingsEntries = (rows.savings_entries || []).map(x => ({ id: String(x.id), month: x.month, amount: Number(x.amount), category: x.category, created: Number(x.created_ms) || 0 }));
    state.monthlySalary = {}; state.monthlyLimit = {};
    for (const x of rows.monthly_amounts || []) (x.kind === 'salary' ? state.monthlySalary : state.monthlyLimit)[x.month] = Number(x.amount);
    const categories = (rows.fixed_categories || []).slice().sort((a, b) => a.sort_order - b.sort_order);
    if (categories.length) state.fixedCategories = categories.map(x => ({ id: x.category_id, name: x.name }));
    state.monthlyFixedItems = {}; state.monthlyFixed = {};
    for (const x of rows.fixed_expense_items || []) {
      (state.monthlyFixedItems[x.month] ||= []).push({ id: String(x.id), categoryId: x.category_id, amount: Number(x.amount), created: Number(x.created_ms) || 0 });
      state.monthlyFixed[x.month] = (state.monthlyFixed[x.month] || 0) + Number(x.amount);
    }
    const setting = (rows.app_settings || [])[0];
    if (setting) state.reminder = { on: Boolean(setting.reminder_enabled), time: String(setting.reminder_time || '21:00').slice(0, 5) };
    state.monthlySavings = {};
    for (const x of state.savingsEntries) state.monthlySavings[x.month] = (state.monthlySavings[x.month] || 0) + x.amount;
    state.monthlyUndo ||= {};
    state.users = { A: '재우', B: '덕희', C: '재덕이' };
    return state;
  }
  function mergeLocal(remote, local) {
    const merged = copy(remote);
    const append = (target, source) => { const ids = new Set(target.map(x => String(x.id))); for (const x of source || []) if (!ids.has(String(x.id))) target.push(copy(x)); };
    append(merged.entries, local.entries); append(merged.savingsEntries, local.savingsEntries);
    merged.monthlySalary = { ...(local.monthlySalary || {}), ...(remote.monthlySalary || {}) };
    merged.monthlyLimit = { ...(local.monthlyLimit || {}), ...(remote.monthlyLimit || {}) };
    const known = new Set((merged.fixedCategories || []).map(x => x.id));
    for (const x of local.fixedCategories || []) if (!known.has(x.id)) { merged.fixedCategories.push(copy(x)); known.add(x.id); }
    for (const [month, items] of Object.entries(local.monthlyFixedItems || {})) {
      const valid = (items || []).filter(x => known.has(x.categoryId));
      (merged.monthlyFixedItems[month] ||= []).push(...valid.filter(x => !(merged.monthlyFixedItems[month] || []).some(y => String(y.id) === String(x.id))).map(copy));
    }
    merged.monthlyFixed = {};
    for (const [month, items] of Object.entries(merged.monthlyFixedItems || {})) merged.monthlyFixed[month] = items.reduce((sum, x) => sum + (Number(x.amount) || 0), 0);
    merged.monthlySavings = {};
    for (const x of merged.savingsEntries) merged.monthlySavings[x.month] = (merged.monthlySavings[x.month] || 0) + x.amount;
    merged.reminder = remote.reminder || local.reminder || { on: false, time: '21:00' };
    merged.users = { A: '재우', B: '덕희', C: '재덕이' };
    return merged;
  }
  async function writeDiff(before, after) {
    const unique = { monthly_amounts: 'user_id,month,kind', fixed_categories: 'user_id,category_id', app_settings: 'user_id', expense_entries: 'id', savings_entries: 'id', fixed_expense_items: 'id' };
    for (const table of ['fixed_categories', 'expense_entries', 'savings_entries', 'monthly_amounts', 'fixed_expense_items', 'app_settings']) {
      const old = new Map((before[table] || []).map(x => [keyFor(table, x), x]));
      const changed = (after[table] || []).filter(x => JSON.stringify(old.get(keyFor(table, x)) || null) !== JSON.stringify(x));
      if (changed.length) { const { error } = await client.from(table).upsert(changed, { onConflict: unique[table] }); if (error) throw error; }
    }
    for (const table of ['expense_entries', 'savings_entries', 'monthly_amounts', 'fixed_expense_items', 'fixed_categories']) {
      const afterKeys = new Set((after[table] || []).map(x => keyFor(table, x)));
      for (const row of before[table] || []) if (!afterKeys.has(keyFor(table, row))) {
        let query = client.from(table).delete().eq('user_id', owner);
        if (table === 'monthly_amounts') query = query.eq('month', row.month).eq('kind', row.kind);
        else if (table === 'fixed_categories') query = query.eq('category_id', row.category_id);
        else query = query.eq('id', row.id);
        const { error } = await query; if (error) throw error;
      }
    }
  }
  function localSave() { try { localStorage.setItem('ledger-v1', JSON.stringify(data)); } catch (error) { console.error('Local save failed', error); } }
  function sync() {
    if (!ready || !owner) return Promise.resolve();
    dirty = true; localStorage.setItem(pendingKey(owner), '1');
    queue = queue.then(async () => {
      if (!dirty) return;
      status('Supabase 저장 중…', 'busy');
      const current = buildRows(data, owner);
      await writeDiff(snapshot || Object.fromEntries(TABLES.map(x => [x, []])), current);
      snapshot = current; dirty = false; localStorage.removeItem(pendingKey(owner)); status('Supabase 저장됨', 'ok');
    }).catch(error => { console.error('Supabase sync failed', error); dirty = true; status('기기에는 저장됨 · 온라인 동기화 대기', 'error'); });
    return queue;
  }
  function save() { localSave(); if (ready && !busy) sync(); }
  function backupLocal(userId, state) { try { localStorage.setItem(`ledger-before-supabase-${userId}`, JSON.stringify(state)); } catch (e) { console.warn('Could not save local copy', e); } }
  async function enter(session) {
    if (busy) return;
    busy = true;
    const userId = session.user.id, local = copy(data);
    $('authMessage').textContent = '가계부 기록을 불러오는 중이에요…';
    try {
      const raw = await readRows(userId), remote = stateFromRows(raw, local);
      const remoteHas = TABLES.some(table => (raw[table] || []).length), localHas = hasData(local);
      const linked = localStorage.getItem(marker(userId)), needsRecovery = localStorage.getItem(pendingKey(userId));
      let next = remote, merge = false;
      if (!remoteHas && localHas) {
        if (linked && !needsRecovery) {
          if (!confirm('Supabase에 저장된 기록이 비어 있어요. 이 기기의 기존 기록을 다시 올릴까요?')) { busy = false; showLogin('기존 기기 기록은 그대로 보존했어요.'); await client.auth.signOut(); return; }
        } else if (!confirm('이 기기에 저장된 기존 가계부 기록을 Supabase로 처음 옮길까요?')) { busy = false; showLogin('기존 기록은 그대로 보존했어요.'); await client.auth.signOut(); return; }
        backupLocal(userId, local); next = local; merge = true;
      } else if (remoteHas && localHas && (!linked || needsRecovery)) {
        if (confirm('Supabase에도 기록이 있고 이 기기에도 기록이 있어요. 이 기기에만 있는 기록을 합칠까요? 같은 월의 월급·한도는 Supabase 값을 유지합니다.')) { backupLocal(userId, local); next = mergeLocal(remote, local); merge = true; }
        else backupLocal(userId, local);
      } else if (localHas && remoteHas && needsRecovery) { backupLocal(userId, local); next = mergeLocal(remote, local); merge = true; }
      data = next; owner = userId; snapshot = canonicalRows(raw, userId); ready = true; busy = false; localSave();
      const target = buildRows(data, userId);
      if (merge || JSON.stringify(snapshot) !== JSON.stringify(target)) { dirty = true; await sync(); }
      localStorage.setItem(marker(userId), '1'); showApp(); render(); checkReminder();
      if (!dirty) status('Supabase 연결됨', 'ok');
    } catch (error) { console.error('Supabase load failed', error); busy = false; ready = false; showLogin(`연결에 실패했어요: ${errorText(error)}`); }
  }
  async function refresh() {
    if (!ready || refreshing) return;
    refreshing = true;
    try {
      if (dirty) await sync();
      if (dirty) return;
      status('최신 기록 확인 중…', 'busy');
      const rows = await readRows(owner); snapshot = canonicalRows(rows, owner); data = stateFromRows(rows, data); localSave(); render(); checkReminder(); status('최신 기록을 불러왔어요', 'ok');
    } catch (error) { console.error('Supabase refresh failed', error); status(`새로고침 실패 · ${errorText(error)}`, 'error'); }
    finally { refreshing = false; }
  }
  async function login() {
    const email = $('authEmail').value.trim(), password = $('authPassword').value;
    if (!email || !password) { $('authMessage').textContent = '이메일과 비밀번호를 입력해 주세요.'; return; }
    $('loginButton').disabled = true; $('authMessage').textContent = '로그인 중이에요…';
    try { const { data: result, error } = await client.auth.signInWithPassword({ email, password }); if (error) throw error; if (result.session) await enter(result.session); }
    catch (error) { $('authMessage').textContent = errorText(error); }
    finally { $('loginButton').disabled = false; }
  }
  async function logout() {
    if (dirty) await sync();
    await client.auth.signOut(); ready = false; owner = null; dirty = false; showLogin('로그아웃했어요. 다시 로그인하면 Supabase에서 기록을 불러옵니다.');
  }
  async function init() {
    $('loginButton').onclick = login; $('authPassword').onkeydown = e => { if (e.key === 'Enter') login(); };
    $('syncNow').onclick = refresh; $('logoutButton').onclick = logout;
    if (!client) { showLogin('연결 기능을 불러오지 못했어요. 인터넷 연결을 확인해 주세요.'); return; }
    showLogin('Supabase 연결을 확인하고 있어요…');
    try { const { data: result, error } = await client.auth.getSession(); if (error) throw error; if (result.session) await enter(result.session); else showLogin(); }
    catch (error) { showLogin(errorText(error)); }
    client.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT' || !session) { ready = false; owner = null; showLogin(); }
    });
    window.addEventListener('online', () => { if (dirty) sync(); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && ready) refresh(); });
  }
  window.ledgerSupabase = { init, save, refresh };
})();
