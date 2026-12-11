/* Supabase sync for the static household ledger. Uses only the browser publishable key. */
(function () {
  'use strict';
  const URL = 'https://drbnrpptvoprngmusfnj.supabase.co';
  const KEY = 'sb_publishable_tSKQkgohnSh8JcvWOs8b2Q_778sfh-o';
  const TABLES = ['expense_entries', 'savings_entries', 'monthly_amounts', 'fixed_categories', 'fixed_expense_items', 'app_settings'];
  const client = window.supabase?.createClient(URL, KEY, { auth: { persistSession: true, autoRefreshToken: true } });
  let owner = null, ready = false, busy = false, refreshing = false, dirty = false;
  let usageConfigured = false;
  let snapshot = null, queue = Promise.resolve();
  const DATABASE_QUOTA_BYTES = 500 * 1024 * 1024;
  const $ = id => document.getElementById(id);
  const copy = value => JSON.parse(JSON.stringify(value));
  function normalizeMonthKey(value) {
    const text = String(value ?? '').trim();
    const match = /^(\d{4})-(\d{1,2})$/.exec(text);
    if (!match) return text;
    const month = Number(match[2]);
    return month >= 1 && month <= 12 ? `${match[1]}-${String(month).padStart(2, '0')}` : text;
  }
  function normalizeSavingsMonths(state) {
    for (const item of state.savingsEntries || []) item.month = normalizeMonthKey(item.month);
    const invalid = (state.savingsEntries || []).find(item => !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(item.month ?? '')));
    if (invalid) throw new Error(`저금 기록 월 형식 오류: ${String(invalid.month ?? '(비어 있음)')} (YYYY-MM 형식 필요)`);
  }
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
    normalizeSavingsMonths(state);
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
  function renderUsage(bytes) {
    const quotaMB = DATABASE_QUOTA_BYTES / (1024 * 1024);
    const mb = bytes / (1024 * 1024), percent = Math.min(100, mb / quotaMB * 100);
    const text = `${mb.toFixed(1)} / ${quotaMB} MB (${Math.floor(percent)}%)`;
    const small = $('usageSmall'), detail = $('usageDetail'), bar = $('usageBar'), warning = $('usageWarning'), message = $('usageWarningMessage');
    if (small) small.textContent = text;
    if (detail) detail.textContent = `현재 ${text}`;
    if (bar) { bar.style.width = `${percent}%`; bar.dataset.level = percent >= 85 ? 'high' : 'medium'; bar.setAttribute('aria-valuenow', String(Math.floor(percent))); }
    if (warning && message) {
      warning.hidden = percent < 60;
      warning.dataset.level = percent >= 85 ? 'high' : 'medium';
      message.textContent = percent >= 85
        ? `데이터베이스가 ${text} 사용 중이에요. JSON 백업을 내려받고 오래된 연도 기록 정리를 검토해 주세요.`
        : `데이터베이스가 ${text} 사용 중이에요. 미리 JSON 백업을 내려받아 보관해 두세요.`;
    }
  }
  async function refreshUsage() {
    if (!ready || !client) return null;
    try {
      const { data: bytes, error } = await client.rpc('ledger_database_size_bytes');
      if (error) throw error;
      if (bytes == null || !Number.isFinite(Number(bytes))) throw new Error('Database usage RPC returned no byte count');
      renderUsage(Number(bytes));
      usageConfigured = true;
      return Number(bytes);
    } catch (error) {
      usageConfigured = false;
      const small = $('usageSmall'), detail = $('usageDetail');
      if (small) small.textContent = '용량 확인 설정 필요';
      if (detail) detail.textContent = '용량 확인용 SQL 설정이 필요해요. 안내 파일의 SQL을 Supabase SQL Editor에서 한 번 실행해 주세요.';
      console.warn('Database usage check is not configured:', error.message);
      return null;
    }
  }
  async function deleteYear(year) {
    if (!ready || !owner) throw new Error('Supabase 로그인 상태에서 실행해 주세요.');
    if (!usageConfigured) throw new Error('먼저 Supabase에 용량·연도 정리 SQL 파일을 실행해 주세요.');
    if (dirty) { await sync(); if (dirty) throw new Error('미동기화 기록이 있어 삭제를 진행할 수 없어요. 인터넷 연결을 확인해 주세요.'); }
    const { error } = await client.rpc('ledger_delete_year', { target_year: Number(year) });
    if (error) throw error;
    data.entries = (data.entries || []).filter(x => !String(x.date).startsWith(`${year}-`));
    data.savingsEntries = (data.savingsEntries || []).filter(x => !String(x.month).startsWith(`${year}-`));
    for (const field of ['monthlySalary', 'monthlyLimit', 'monthlyFixedItems', 'monthlyFixed', 'monthlySavings', 'monthlyUndo']) {
      for (const key of Object.keys(data[field] || {})) if (key.startsWith(`${year}-`)) delete data[field][key];
    }
    snapshot = buildRows(data, owner);
    localSave(); render();
    await refreshUsage();
    status(`${year}년 기록을 정리했어요`, 'ok');
  }
  async function restoreYearBackup(backup) {
    const year = Number(backup?.year), payload = backup?.data;
    if (backup?.format !== 'ipad-ledger-year-backup' || backup?.formatVersion !== 1 || !Number.isInteger(year) || year < 2000 || year >= new Date().getFullYear()) throw new Error('가계부 연도 백업 파일 형식이 맞지 않거나 지난 연도가 아니에요.');
    if (!payload || !Array.isArray(payload.expenses) || !Array.isArray(payload.savingsEntries)) throw new Error('백업 파일에 지출 또는 저금 목록이 없어요.');
    if (dirty) { await sync(); if (dirty) throw new Error('미동기화 기록이 있어 복원을 중단했어요. 연결을 확인해 주세요.'); }
    const expenseIds = new Set((data.entries || []).map(x => String(x.id)));
    const savingsIds = new Set((data.savingsEntries || []).map(x => String(x.id)));
    const expenses = payload.expenses.filter(x => String(x.date || '').startsWith(`${year}-`) && !expenseIds.has(String(x.id)));
    const savings = payload.savingsEntries.filter(x => String(x.month || '').startsWith(`${year}-`) && !savingsIds.has(String(x.id)));
    data.fixedCategories ||= [];
    const categoryIds = new Set(data.fixedCategories.map(x => String(x.id)));
    for (const item of payload.fixedCategories || []) if (!categoryIds.has(String(item.id))) { data.fixedCategories.push(copy(item)); categoryIds.add(String(item.id)); }
    data.entries.push(...expenses.map(copy));
    data.savingsEntries.push(...savings.map(copy));
    data.monthlySalary ||= {}; data.monthlyLimit ||= {}; data.monthlyFixedItems ||= {}; data.monthlyFixed ||= {}; data.monthlySavings ||= {};
    for (const [month, amount] of Object.entries(payload.monthlySalary || {})) if (month.startsWith(`${year}-`) && !Object.prototype.hasOwnProperty.call(data.monthlySalary, month)) data.monthlySalary[month] = Number(amount) || 0;
    for (const [month, amount] of Object.entries(payload.monthlyLimit || {})) if (month.startsWith(`${year}-`) && !Object.prototype.hasOwnProperty.call(data.monthlyLimit, month)) data.monthlyLimit[month] = Number(amount) || 0;
    for (const [month, items] of Object.entries(payload.monthlyFixedItems || {})) if (month.startsWith(`${year}-`)) {
      const target = data.monthlyFixedItems[month] ||= [], ids = new Set(target.map(x => String(x.id)));
      for (const item of items || []) if (!ids.has(String(item.id)) && categoryIds.has(String(item.categoryId))) { target.push(copy(item)); ids.add(String(item.id)); }
    }
    data.monthlyFixed = {};
    for (const [month, items] of Object.entries(data.monthlyFixedItems)) data.monthlyFixed[month] = (items || []).reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
    data.monthlySavings = {};
    for (const item of data.savingsEntries) data.monthlySavings[item.month] = (data.monthlySavings[item.month] || 0) + (Number(item.amount) || 0);
    localSave();
    await sync();
    if (dirty) throw new Error('이 기기에는 복원했지만 Supabase 저장은 대기 중이에요. 연결 후 새로고침하세요.');
    render();
    return { year, expenses: expenses.length, savings: savings.length };
  }
  function sync() {
    if (!ready || !owner) return Promise.resolve();
    dirty = true; localStorage.setItem(pendingKey(owner), '1');
    queue = queue.then(async () => {
      if (!dirty) return;
      status('Supabase 저장 중…', 'busy');
      const current = buildRows(data, owner);
      localSave();
      await writeDiff(snapshot || Object.fromEntries(TABLES.map(x => [x, []])), current);
      snapshot = current; dirty = false; localStorage.removeItem(pendingKey(owner)); status('Supabase 저장됨', 'ok');
    }).catch(error => { console.error('Supabase sync failed', error); dirty = true; const detail = String(error?.message || '').startsWith('저금 기록 월 형식 오류:') ? ` · ${error.message}` : ''; status(`기기에는 저장됨${detail || ' · 온라인 동기화 대기'}`, 'error'); });
    return queue;
  }
  function save() { localSave(); return ready && !busy ? sync() : Promise.resolve(); }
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
      await refreshUsage();
    } catch (error) { console.error('Supabase load failed', error); busy = false; ready = false; showLogin(`연결에 실패했어요: ${errorText(error)}`); }
  }
  async function refresh() {
    if (!ready || refreshing) return false;
    refreshing = true;
    try {
      if (dirty) await sync();
      if (dirty) return false;
      status('최신 기록 확인 중…', 'busy');
      const rows = await readRows(owner); snapshot = canonicalRows(rows, owner); data = stateFromRows(rows, data); localSave(); render(); checkReminder(); status('최신 기록을 불러왔어요', 'ok'); await refreshUsage(); return true;
    } catch (error) { console.error('Supabase refresh failed', error); status(`새로고침 실패 · ${errorText(error)}`, 'error'); return false; }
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
  window.ledgerSupabase = { init, save, refresh, refreshUsage, deleteYear, restoreYearBackup, isUsageConfigured: () => usageConfigured };
})();
