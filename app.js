const LS_DRAFT_KEY = 'ai_app_portal_draft_v2';
const LS_GH_TOKEN_KEY = 'ai_app_portal_gh_token';
const LS_STATS_KEY = 'ai_app_portal_stats_v1';
const LS_VID_KEY = 'ai_app_portal_vid';
const GH_REPO = 'Ziel-Home-Finance/ai-app-portal';
const GH_BRANCH = 'main';
const GH_FILE_PATH = 'apps.json';
// Supabase 全员统计（publishable key 为公开密钥，可放前端；写入/读取受 RLS 限制）
const SB_URL = 'https://ohuuuxqlhfvfkwydgbdn.supabase.co';
const SB_KEY = 'sb_publishable_iNRNlcg2TQP-LUPbkD7Cbg_C37Er1XT';
const SB_TABLE = 'portal_events';
let baseState = null;
let statsRange = 7; // 统计周期：7=近7天，30=近30天，0=全部
let state = { meta: { title: 'AI 应用导航台', subtitle: '', adminPassword: '' }, categories: [], apps: [] };
let isAdmin = false;
let hasDraft = false;
let catEditIndex = -1; // -1 表示新增，>=0 为编辑的分类下标
let hotClicks7d = {}; // 应用 id → 近 7 天点击次数（用于火热应用组内排序）
let filter = { category: 'all', view: 'group', q: '' };

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

// ---- stats（云端全员统计 + 本机缓存兜底） ----
function getVisitorId() {
  let v = localStorage.getItem(LS_VID_KEY);
  if (!v) {
    v = 'v_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    localStorage.setItem(LS_VID_KEY, v);
  }
  return v;
}
function loadStats() {
  try { return JSON.parse(localStorage.getItem(LS_STATS_KEY)) || { pageVisits: [], appClicks: {} }; }
  catch (e) { return { pageVisits: [], appClicks: {} }; }
}
function saveStats(s) { localStorage.setItem(LS_STATS_KEY, JSON.stringify(s)); }

// 写一份本机缓存：云端不可用时作为兜底展示
function saveLocalStat(type, app) {
  const s = loadStats();
  if (type === 'visit') {
    s.pageVisits.push({ t: Date.now() });
    if (s.pageVisits.length > 2000) s.pageVisits = s.pageVisits.slice(-2000);
  } else {
    const id = app && app.id || '__unknown__';
    s.appClicks[id] = s.appClicks[id] || [];
    s.appClicks[id].push({ t: Date.now() });
    if (s.appClicks[id].length > 500) s.appClicks[id] = s.appClicks[id].slice(-500);
  }
  saveStats(s);
}

// 上报一条事件到 Supabase；失败静默降级，不影响使用
function sbReport(type, app) {
  saveLocalStat(type, app);
  const payload = {
    type: type,
    app_id: app ? app.id : null,
    app_name: app ? app.name : null,
    visitor_id: getVisitorId()
  };
  fetch(SB_URL + '/rest/v1/' + SB_TABLE, {
    method: 'POST',
    headers: {
      apikey: SB_KEY,
      Authorization: 'Bearer ' + SB_KEY,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal'
    },
    body: JSON.stringify(payload),
    keepalive: true
  }).catch(() => {});
}

function filterByRange(arr, range) {
  if (!range) return arr;
  const cutoff = Date.now() - range * 24 * 60 * 60 * 1000;
  return arr.filter((x) => x.t >= cutoff);
}
function fmtTime(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

// 从云端拉取全员事件并聚合
async function fetchRemoteStats() {
  let url = SB_URL + '/rest/v1/' + SB_TABLE + '?select=ts,type,app_id,app_name,visitor_id&order=ts.desc&limit=5000';
  if (statsRange) {
    const cutoff = Date.now() - statsRange * 24 * 60 * 60 * 1000;
    url += '&ts=gte.' + encodeURIComponent(new Date(cutoff).toISOString());
  }
  const resp = await fetch(url, { headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY } });
  if (!resp.ok) throw new Error('HTTP ' + resp.status);
  const rows = await resp.json();
  const visits = [];
  const clicks = {};
  rows.forEach((r) => {
    const t = new Date(r.ts).getTime();
    if (r.type === 'visit') {
      visits.push({ t });
    } else if (r.type === 'click') {
      const key = r.app_id || '__unknown__';
      clicks[key] = clicks[key] || { id: r.app_id, name: r.app_name, count: 0, last: 0 };
      const c = clicks[key];
      c.count++;
      if (t > c.last) c.last = t;
    }
  });
  visits.sort((a, b) => b.t - a.t);
  const clickRows = Object.values(clicks).sort((a, b) => b.count - a.count);
  return { visits, clickRows, offline: false };
}

// 本机缓存聚合（云端不可用时兜底）
function localAggregate() {
  const s = loadStats();
  const visits = filterByRange(s.pageVisits || [], statsRange);
  const clicksAll = s.appClicks || {};
  const clickRows = [];
  Object.keys(clicksAll).forEach((id) => {
    const list = filterByRange(clicksAll[id], statsRange);
    if (list.length) clickRows.push({ id: id, name: null, count: list.length, last: list[list.length - 1].t });
  });
  visits.sort((a, b) => b.t - a.t);
  clickRows.sort((a, b) => b.count - a.count);
  return { visits, clickRows, offline: true };
}

// 拉取近 7 天各应用点击次数，用于「火热应用」组内排序；失败回退本机缓存
async function loadHotClicks() {
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const counts = {};
  try {
    const url = SB_URL + '/rest/v1/' + SB_TABLE
      + '?select=app_id&type=eq.click&ts=gte.' + encodeURIComponent(new Date(cutoff).toISOString())
      + '&limit=10000';
    const resp = await fetch(url, { headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY } });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const rows = await resp.json();
    rows.forEach((r) => { if (r.app_id) counts[r.app_id] = (counts[r.app_id] || 0) + 1; });
  } catch (e) {
    const s = loadStats();
    Object.keys(s.appClicks || {}).forEach((id) => {
      const n = filterByRange(s.appClicks[id], 7).length;
      if (n) counts[id] = n;
    });
  }
  hotClicks7d = counts;
}

async function renderStats() {
  let data;
  try { data = await fetchRemoteStats(); }
  catch (e) { data = localAggregate(); }

  const visits = data.visits;
  const clickRows = data.clickRows;
  const totalClicks = clickRows.reduce((sum, r) => sum + r.count, 0);
  const maxClick = clickRows.length ? clickRows[0].count : 0;
  const lastVisit = visits.length ? visits[0].t : null;
  const rangeLabel = statsRange === 7 ? '近 7 天' : statsRange === 30 ? '近 30 天' : '全部时间';

  const sum = $('#statsSummary');
  sum.innerHTML =
    '<div class="stats-kpi"><div class="k">网页访问次数（' + rangeLabel + '）</div><div class="v">' + visits.length + '</div><div class="sub">' + (lastVisit ? '最近：' + fmtTime(lastVisit) : '暂无') + '</div></div>'
    + '<div class="stats-kpi"><div class="k">应用点击总次数（' + rangeLabel + '）</div><div class="v">' + totalClicks + '</div><div class="sub">' + clickRows.length + ' 个应用被点击</div></div>'
    + (data.offline ? '<div class="stats-offline">⚠ 云端暂不可用，当前显示为本机记录</div>' : '');

  const pv = $('#pageVisitsList');
  if (!visits.length) {
    pv.innerHTML = '<div class="stats-empty">暂无访问记录</div>';
  } else {
    pv.innerHTML = visits.slice(0, 30).map((v) =>
      '<div class="stats-row"><span class="stats-name">页面访问</span><span class="stats-time">' + fmtTime(v.t) + '</span></div>'
    ).join('');
  }

  const ac = $('#appClicksList');
  if (!clickRows.length) {
    ac.innerHTML = '<div class="stats-empty">暂无点击记录</div>';
  } else {
    ac.innerHTML = clickRows.map((r) => {
      const app = state.apps.find((a) => a.id === r.id);
      const name = app ? app.name : (r.name || '（已删除应用）');
      const barW = maxClick ? Math.max(4, Math.round(r.count / maxClick * 160)) : 4;
      return '<div class="stats-row"><span class="stats-name" title="' + escapeHTML(name) + '">' + escapeHTML(name) + '</span>'
        + '<span class="stats-bar" style="width:' + barW + 'px"></span>'
        + '<span class="stats-count">' + r.count + ' 次</span>'
        + '<span class="stats-time">最近：' + (r.last ? fmtTime(r.last) : '—') + '</span></div>';
    }).join('');
  }
}
function openStatsModal() {
  $('#statsModal').hidden = false;
  $('#statsSummary').innerHTML = '<div class="stats-empty">正在加载统计…</div>';
  $('#pageVisitsList').innerHTML = '';
  $('#appClicksList').innerHTML = '';
  renderStats();
}
function closeStatsModal() { $('#statsModal').hidden = true; }
function clearStats() {
  if (!confirm('清空本机保存的统计缓存？\n\n云端 Supabase 记录匿名身份无权删除，需要在后台清理。')) return;
  localStorage.removeItem(LS_STATS_KEY);
  renderStats();
  toast('本机记录已清空');
}

// ---- data ----
async function loadBase() {
  try {
    const res = await fetch('apps.json?_=' + Date.now());
    return await res.json();
  } catch (e) {
    return { meta: { title: 'AI 应用导航台', subtitle: '', adminPassword: '' }, categories: [], apps: [] };
  }
}
function loadDraft() { try { return JSON.parse(localStorage.getItem(LS_DRAFT_KEY)); } catch (e) { return null; } }
function saveDraft() { localStorage.setItem(LS_DRAFT_KEY, JSON.stringify(state)); }
function markDraft() { hasDraft = true; saveDraft(); renderBanner(); }

function hasPassword() { return !!(state.meta && state.meta.adminPassword); }

// ---- auth ----
function promptSetPassword() {
  const p1 = prompt('设置管理员密码（团队里只有你知道，建议至少 4 位）：');
  if (p1 === null) return;
  if (p1.length < 4) { toast('密码至少 4 位'); return; }
  const p2 = prompt('再输一次确认：');
  if (p2 !== p1) { toast('两次输入不一致'); return; }
  state.meta.adminPassword = p1;
  isAdmin = true;
  markDraft();
  applyMode();
  toast('已是管理员 · 现在可以编辑了');
}
function promptLogin() {
  const pwd = prompt('请输入管理员密码：');
  if (pwd === null) return;
  if (pwd === state.meta.adminPassword) {
    isAdmin = true;
    applyMode();
    toast('已进入管理模式');
  } else {
    toast('密码错误');
  }
}
function promptChangePassword() {
  const old = prompt('当前管理员密码：');
  if (old === null) return;
  if (old !== state.meta.adminPassword) { toast('原密码错误'); return; }
  const p1 = prompt('新密码（至少 4 位）：');
  if (p1 === null) return;
  if (p1.length < 4) { toast('密码至少 4 位'); return; }
  const p2 = prompt('再输一次新密码：');
  if (p2 !== p1) { toast('两次输入不一致'); return; }
  state.meta.adminPassword = p1;
  markDraft();
  toast('密码已修改 · 请点"一键发版"同步给团队');
}
function clearAdmin() {
  if (!confirm('确定取消管理员保护？取消后所有人都能编辑（不建议）。')) return;
  state.meta.adminPassword = '';
  isAdmin = true;
  markDraft();
  applyMode();
  toast('已取消管理员保护');
}
function logout() {
  isAdmin = false;
  applyMode();
  toast('已退出管理模式');
}

function applyMode() {
  document.body.classList.toggle('readonly', !isAdmin);
  renderMenu();
  updateTitleEditable();
  render();
}
function renderBanner() {
  const b = $('#draftBanner');
  if (b) b.hidden = !hasDraft;
}

// ---- dynamic menu ----
function renderMenu() {
  const wrap = $('#menuItems');
  if (!wrap) return;
  wrap.innerHTML = '';
  const hasPwd = hasPassword();
  if (!isAdmin) {
    addM(wrap, '🔑  管理员登录', promptLogin);
    addSep(wrap);
  } else {
    addM(wrap, '📈  访问统计', openStatsModal);
    addM(wrap, '🏷️  管理分类', openCatModal);
    addM(wrap, '🔑  修改管理员密码', promptChangePassword);
    addSep(wrap);
    addM(wrap, '⬆️  导入配置', () => $('#importFile').click());
    if (hasDraft) addM(wrap, '🗑  放弃本地草稿', discardDraft);
    addSep(wrap);
    addM(wrap, '🚀  一键发版到 GitHub' + (hasDraft ? '（有未发布修改）' : ''), publishToGitHub);
    addM(wrap, '📤  导出配置（下载 JSON）', exportConfig);
    addSep(wrap);
    addM(wrap, '🚪  退出管理模式', logout);
  }
}
function addM(wrap, label, fn) {
  const b = document.createElement('button');
  b.textContent = label;
  if (fn) b.addEventListener('click', () => { $('#menu').hidden = true; fn(); });
  wrap.appendChild(b);
}
function addSep(wrap) {
  const d = document.createElement('div');
  d.className = 'menu-sep';
  wrap.appendChild(d);
}

// ---- editable title ----
function updateTitleEditable() {
  const t = $('#pageTitle');
  if (!t) return;
  if (isAdmin) { t.contentEditable = 'true'; t.classList.add('editable-title'); t.title = '点击修改名称'; }
  else { t.contentEditable = 'false'; t.classList.remove('editable-title'); t.removeAttribute('title'); }
}
function bindTitleEvents() {
  const t = $('#pageTitle');
  if (!t || t._titleBound) return;
  t._titleBound = true;
  t.addEventListener('blur', () => {
    if (!isAdmin) return;
    const v = (t.textContent || '').trim();
    const before = state.meta.title;
    state.meta.title = v || (before || 'AI 应用导航台');
    if (t.textContent !== state.meta.title) t.textContent = state.meta.title;
    if (state.meta.title !== before) markDraft();
  });
  t.addEventListener('keydown', (e) => {
    if (!isAdmin) return;
    if (e.key === 'Enter') { e.preventDefault(); t.blur(); }
  });
}

// ---- category management ----
function openCatModal() { $('#catModal').hidden = false; renderCatList(); }
function closeCatModal() { $('#catModal').hidden = true; }
function renderCatList() {
  const list = $('#catList');
  if (!list) return;
  list.innerHTML = '';
  if (!state.categories.length) {
    list.innerHTML = '<div class="cat-empty">还没有分类，点击下方"添加分类"</div>';
    return;
  }
  state.categories.forEach((c, i) => {
    const used = state.apps.filter((a) => a.category === c.id).length;
    const row = document.createElement('div');
    row.className = 'cat-row';
    const ico = document.createElement('span'); ico.className = 'cat-icon';
    if (c.icon && /^https?:\/\//.test(c.icon)) { const img = document.createElement('img'); img.src = c.icon; img.className = 'cat-icon-img'; ico.appendChild(img); }
    else ico.textContent = c.icon || '📦';
    const nm = document.createElement('span'); nm.className = 'cat-name'; nm.textContent = c.name;
    const cnt = document.createElement('span'); cnt.className = 'cat-count'; cnt.textContent = used + ' 个应用';
    const acts = document.createElement('div'); acts.className = 'cat-actions';
    const upBtn = document.createElement('button'); upBtn.textContent = '↑'; upBtn.title = '上移';
    upBtn.addEventListener('click', () => moveCat(i, -1));
    const dnBtn = document.createElement('button'); dnBtn.textContent = '↓'; dnBtn.title = '下移';
    dnBtn.addEventListener('click', () => moveCat(i, 1));
    const eb = document.createElement('button'); eb.textContent = '✎'; eb.title = '编辑';
    eb.addEventListener('click', () => openCatEdit(i));
    const db = document.createElement('button'); db.textContent = '🗑'; db.title = '删除';
    db.addEventListener('click', () => delCat(i));
    acts.append(upBtn, dnBtn, eb, db);
    row.append(ico, nm, cnt, acts);
    list.appendChild(row);
  });
}
function moveCat(i, dir) {
  const j = i + dir;
  if (j < 0 || j >= state.categories.length) return;
  const tmp = state.categories[i];
  state.categories[i] = state.categories[j];
  state.categories[j] = tmp;
  markDraft();
  renderCategories(); render(); renderCatList();
}
function openCatEdit(i) {
  catEditIndex = i;
  const c = i >= 0 ? state.categories[i] : null;
  $('#ceTitle').textContent = c ? '编辑分类' : '添加分类';
  $('#ce_name').value = c ? c.name : '';
  $('#ce_icon').value = c ? (c.icon || '') : '';
  updateCatIconPreview();
  $('#catEditModal').hidden = false;
  setTimeout(() => $('#ce_name').focus(), 50);
}
function closeCatEditModal() { $('#catEditModal').hidden = true; }
function updateCatIconPreview() {
  const raw = ($('#ce_icon').value || '').trim();
  const pv = $('#ce_preview');
  if (/^https?:\/\//.test(raw)) {
    pv.innerHTML = '<img class="cat-icon-img" src="' + escapeHTML(raw) + '" alt="">';
  } else {
    pv.textContent = raw || '📦';
  }
}
function onCatEditSubmit(e) {
  e.preventDefault();
  const name = ($('#ce_name').value || '').trim();
  const icon = ($('#ce_icon').value || '').trim();
  if (!name) { toast('请填写分类名称'); return; }
  if (catEditIndex >= 0) {
    const c = state.categories[catEditIndex];
    if (!c) return;
    c.name = name;
    c.icon = icon || c.icon || '📦';
    toast('已更新分类');
  } else {
    state.categories.push({ id: 'cat_' + Date.now(), name: name, icon: icon || '📁', color: '#6b7280' });
    toast('已添加分类');
  }
  markDraft();
  closeCatEditModal();
  renderCategories(); render(); renderCatList();
}
function delCat(i) {
  const c = state.categories[i];
  const used = state.apps.filter((a) => a.category === c.id).length;
  let msg = '确定删除分类「' + c.name + '」？';
  if (used > 0) msg += '\n该分类下有 ' + used + ' 个应用，删除后这些应用会归到"未分类"。';
  if (!confirm(msg)) return;
  if (used > 0) state.apps.forEach((a) => { if (a.category === c.id) a.category = '__uncategorized__'; });
  state.categories.splice(i, 1);
  markDraft();
  renderCategories(); render(); renderCatList();
  toast('已删除');
}
function addCat() { openCatEdit(-1); }

// ---- export / discard ----
function exportConfig() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = 'apps-config.json'; a.click();
  URL.revokeObjectURL(url);
  toast(hasDraft ? '已导出草稿 · 把 JSON 发给管理员更新部署版，即可全员同步' : '已导出配置');
}

// ---- GitHub 一键发版 ----
function getGHToken() {
  return localStorage.getItem(LS_GH_TOKEN_KEY) || '';
}
function promptGHToken() {
  const t = prompt('请输入 GitHub Personal Access Token（需要 repo 权限）：\n\n获取方式：GitHub → Settings → Developer settings → Personal access tokens → Tokens (classic) → Generate new token → 勾选 repo → 生成\n\nToken 仅存储在你本地浏览器，不会上传。');
  if (t === null) return null;
  if (t.trim().length < 10) { toast('Token 格式不正确'); return null; }
  localStorage.setItem(LS_GH_TOKEN_KEY, t.trim());
  return t.trim();
}
async function publishToGitHub() {
  if (!hasDraft) { toast('没有本地修改需要发布'); return; }
  if (!isAdmin) { toast('需要管理员权限'); return; }

  let token = getGHToken();
  if (!token) {
    token = promptGHToken();
    if (!token) return;
  }

  // 确认发版
  const ok = confirm('确认将本地修改发布到 GitHub？\n\n发布后约 1-2 分钟 GitHub Pages 自动部署生效。\n全员刷新页面即可看到最新内容。');
  if (!ok) return;

  toast('正在发布到 GitHub…');

  try {
    // 1. 获取当前文件的 SHA（必须，用于更新）
    const getUrl = 'https://api.github.com/repos/' + GH_REPO + '/contents/' + GH_FILE_PATH + '?ref=' + GH_BRANCH;
    const getRes = await fetch(getUrl, {
      headers: { 'Authorization': 'token ' + token, 'Accept': 'application/vnd.github.v3+json' }
    });

    if (getRes.status === 401) {
      localStorage.removeItem(LS_GH_TOKEN_KEY);
      toast('Token 无效或已过期，请重新输入');
      const newToken = promptGHToken();
      if (newToken) return publishToGitHub();
      return;
    }
    if (getRes.status === 403 && getRes.headers.get('X-RateLimit-Remaining') === '0') {
      toast('GitHub API 速率限制，请稍后再试');
      return;
    }
    if (!getRes.ok && getRes.status !== 404) {
      toast('获取文件信息失败：HTTP ' + getRes.status);
      return;
    }

    let sha = null;
    if (getRes.status === 200) {
      const fileData = await getRes.json();
      sha = fileData.sha;
    }

    // 2. 准备发布的数据（含 adminPassword，让全员密码统一）
    const publishData = {
      meta: { title: state.meta.title || 'AI 应用导航台', subtitle: state.meta.subtitle || '', adminPassword: state.meta.adminPassword || '' },
      categories: state.categories,
      apps: state.apps
    };
    const content = btoa(unescape(encodeURIComponent(JSON.stringify(publishData, null, 2))));

    // 3. PUT 更新文件
    const putUrl = 'https://api.github.com/repos/' + GH_REPO + '/contents/' + GH_FILE_PATH;
    const putRes = await fetch(putUrl, {
      method: 'PUT',
      headers: { 'Authorization': 'token ' + token, 'Accept': 'application/vnd.github.v3+json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'chore: 更新应用导航台配置（一键发版）',
        content: content,
        sha: sha,
        branch: GH_BRANCH
      })
    });

    if (!putRes.ok) {
      if (putRes.status === 401) {
        localStorage.removeItem(LS_GH_TOKEN_KEY);
        toast('Token 无效，请重新输入');
        const newToken = promptGHToken();
        if (newToken) return publishToGitHub();
        return;
      }
      const errData = await putRes.json().catch(() => ({}));
      toast('发版失败：' + (errData.message || 'HTTP ' + putRes.status));
      return;
    }

    // 4. 发版成功，清理草稿
    const result = await putRes.json();
    localStorage.removeItem(LS_DRAFT_KEY);
    baseState = JSON.parse(JSON.stringify(publishData));
    baseState.meta = baseState.meta || {};
    baseState.meta.adminPassword = state.meta.adminPassword || '';
    state = JSON.parse(JSON.stringify(baseState));
    hasDraft = false;
    renderBanner();
    renderMenu();
    toast('✅ 已发布到 GitHub！约 1-2 分钟后全员可见，请刷新页面（Ctrl+Shift+R）');

  } catch (err) {
    toast('发版出错：' + err.message);
  }
}

// ---- 上传图标到 GitHub ----
async function uploadIconToGitHub(file) {
  if (!isAdmin) { toast('需要管理员权限'); return; }
  if (!file) return;

  let token = getGHToken();
  if (!token) {
    token = promptGHToken();
    if (!token) return;
  }

  // 文件名用应用名称或原始文件名
  const ext = file.name.split('.').pop().toLowerCase();
  const appName = $('#f_name').value.trim();
  let fileName = appName ? appName + '.' + ext : 'icon_' + Date.now() + '.' + ext;
  // 清理文件名中的特殊字符
  fileName = fileName.replace(/[\/\\:*?"<>|]/g, '_');

  const btn = $('#iconUploadBtn');
  btn.disabled = true;
  btn.textContent = '⏳';
  toast('正在上传图标…');

  try {
    // 读取文件为 base64
    const reader = new FileReader();
    const base64 = await new Promise((resolve, reject) => {
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });

    // 先检查文件是否已存在（获取 SHA）
    const checkUrl = 'https://api.github.com/repos/' + GH_REPO + '/contents/icons/' + fileName + '?ref=' + GH_BRANCH;
    const checkRes = await fetch(checkUrl, {
      headers: { 'Authorization': 'token ' + token, 'Accept': 'application/vnd.github.v3+json' }
    });

    let sha = null;
    if (checkRes.ok) {
      const data = await checkRes.json();
      sha = data.sha;
    }

    // 上传文件
    const putUrl = 'https://api.github.com/repos/' + GH_REPO + '/contents/icons/' + fileName;
    const putRes = await fetch(putUrl, {
      method: 'PUT',
      headers: { 'Authorization': 'token ' + token, 'Accept': 'application/vnd.github.v3+json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'upload: 图标 ' + fileName,
        content: base64,
        sha: sha,
        branch: GH_BRANCH
      })
    });

    if (!putRes.ok) {
      if (putRes.status === 401) {
        localStorage.removeItem(LS_GH_TOKEN_KEY);
        toast('Token 无效，请重新输入');
        btn.disabled = false; btn.textContent = '📷';
        return;
      }
      const errData = await putRes.json().catch(() => ({}));
      toast('上传失败：' + (errData.message || 'HTTP ' + putRes.status));
      btn.disabled = false; btn.textContent = '📷';
      return;
    }

    // 上传成功，填入 URL（不编码中文，保持与其他图标一致）
    const iconUrl = 'https://ziel-home-finance.github.io/ai-app-portal/icons/' + fileName + '?v=' + Date.now();
    $('#f_icon').value = iconUrl;
    toast('✅ 图标上传成功');
    btn.disabled = false; btn.textContent = '📷';

  } catch (err) {
    toast('上传出错：' + err.message);
    btn.disabled = false; btn.textContent = '📷';
  }
}
function discardDraft() {
  if (!hasDraft) { toast('没有本地草稿'); return; }
  if (!confirm('放弃本地草稿？所有未发布的修改将丢失，恢复到部署版。')) return;
  localStorage.removeItem(LS_DRAFT_KEY);
  state = JSON.parse(JSON.stringify(baseState));
  state.meta = state.meta || {};
  state.meta.adminPassword = state.meta.adminPassword || '';
  state.categories = state.categories || [];
  state.apps = state.apps || [];
  hasDraft = false;
  $('#pageTitle').textContent = state.meta.title || 'AI 应用导航台';
  $('#pageSubtitle').textContent = state.meta.subtitle || '';
  applyMode();
  bindTitleEvents();
  renderCategories(); render();
  renderBanner();
  toast('已恢复到部署版');
}

// ---- init ----
async function init() {
  // 清理旧版 localStorage（v1 数据覆盖架构，已废弃）
  if (localStorage.getItem('ai_app_portal_data_v1')) {
    localStorage.removeItem('ai_app_portal_data_v1');
  }

  baseState = await loadBase();
  const draft = loadDraft();
  if (draft) {
    // 比对全部数据（含 adminPassword），完全一致则无草稿
    const draftData = JSON.stringify({ categories: draft.categories || [], apps: draft.apps || [], title: draft.meta?.title, subtitle: draft.meta?.subtitle, adminPassword: draft.meta?.adminPassword || '' });
    const baseData = JSON.stringify({ categories: baseState.categories || [], apps: baseState.apps || [], title: baseState.meta?.title, subtitle: baseState.meta?.subtitle, adminPassword: baseState.meta?.adminPassword || '' });
    if (draftData === baseData) {
      localStorage.removeItem(LS_DRAFT_KEY);
      state = JSON.parse(JSON.stringify(baseState));
      hasDraft = false;
    } else {
      state = draft;
      hasDraft = true;
    }
  } else {
    state = JSON.parse(JSON.stringify(baseState));
    hasDraft = false;
  }
  state.meta = state.meta || {};
  state.meta.adminPassword = state.meta.adminPassword || '';
  state.categories = state.categories || [];
  state.apps = state.apps || [];
  isAdmin = false;

  $('#pageTitle').textContent = state.meta.title || 'AI 应用导航台';
  $('#pageSubtitle').textContent = state.meta.subtitle || '';

  bind();
  applyMode();
  bindTitleEvents();
  renderCategories();
  render();
  renderBanner();

  // 记录本次页面访问（云端全员统计，本机缓存兜底）
  sbReport('visit', null);

  // 拉取近 7 天点击次数，用于火热应用的组内排序；拿到后重绘一次
  loadHotClicks().then(() => { render(); }).catch(() => {});
}

function bind() {
  $('#searchInput').addEventListener('input', (e) => { filter.q = e.target.value.trim().toLowerCase(); render(); });
  $$('.view-switch button').forEach((b) => b.addEventListener('click', () => {
    $$('.view-switch button').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    filter.view = b.dataset.view;
    render();
  }));
  $('#addBtn').addEventListener('click', () => { if (isAdmin) openModal(); });
  $('#modalClose').addEventListener('click', closeModal);
  $('#modalCancel').addEventListener('click', closeModal);
  $('#appModal .modal-mask').addEventListener('click', closeModal);
  $('#appForm').addEventListener('submit', onSubmit);
  $('#menuBtn').addEventListener('click', (e) => { e.stopPropagation(); $('#menu').hidden = !$('#menu').hidden; });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#menu') && !e.target.closest('#menuBtn')) $('#menu').hidden = true;
  });
  $('#importFile').addEventListener('change', onImport);
  $('#draftDiscardBtn').addEventListener('click', discardDraft);
  $('#draftPublishBtn').addEventListener('click', publishToGitHub);
  $('#iconUploadBtn').addEventListener('click', () => { if (isAdmin) $('#iconFile').click(); });
  $('#iconFile').addEventListener('change', (e) => { if (e.target.files[0]) uploadIconToGitHub(e.target.files[0]); e.target.value = ''; });
  $('#catModalClose').addEventListener('click', closeCatModal);
  $('#catModalCancel').addEventListener('click', closeCatModal);
  $('#catModalAdd').addEventListener('click', addCat);
  $('#catModal .modal-mask').addEventListener('click', closeCatModal);
  $('#ceClose').addEventListener('click', closeCatEditModal);
  $('#ceCancel').addEventListener('click', closeCatEditModal);
  $('#ceForm').addEventListener('submit', onCatEditSubmit);
  $('#ce_icon').addEventListener('input', updateCatIconPreview);
  $('#catEditModal .modal-mask').addEventListener('click', closeCatEditModal);
  $('#statsModalClose').addEventListener('click', closeStatsModal);
  $('#statsModalClose2').addEventListener('click', closeStatsModal);
  $('#statsClearBtn').addEventListener('click', clearStats);
  $('#statsModal .modal-mask').addEventListener('click', closeStatsModal);
  $$('.stats-range-btn').forEach((b) => b.addEventListener('click', () => {
    $$('.stats-range-btn').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    statsRange = parseInt(b.dataset.range, 10) || 0;
    renderStats();
  }));
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'TEXTAREA' && !document.activeElement.isContentEditable) {
      e.preventDefault();
      $('#searchInput').focus();
    }
    if (e.key === 'Escape') { closeModal(); closeCatModal(); closeCatEditModal(); closeStatsModal(); }
  });
}

function renderCategories() {
  const wrap = $('#categoryChips');
  wrap.innerHTML = '';
  wrap.appendChild(makeChip('all', '📦 全部', state.apps.length, filter.category === 'all'));
  state.categories.forEach((c) => {
    const count = state.apps.filter((a) => a.category === c.id).length;
    const iconHTML = catIconHTML(c.icon);
    wrap.appendChild(makeChip(c.id, iconHTML + ' ' + escapeHTML(c.name), count, filter.category === c.id));
  });
}
function catIconHTML(icon) {
  if (!icon) return '📦';
  if (/^https?:\/\//.test(icon)) return '<img class="cat-icon-img" src="' + escapeHTML(icon) + '" alt="">';
  return escapeHTML(icon);
}
function makeChip(id, label, count, active) {
  const b = document.createElement('button');
  b.className = 'chip' + (active ? ' active' : '');
  b.innerHTML = label + ' <span>' + count + '</span>';
  b.addEventListener('click', () => { filter.category = id; renderCategories(); render(); });
  return b;
}
// 组内展示排序：置顶 > 火热（按近 7 天点击降序）> 默认顺序
function sortAppsForDisplay(apps) {
  return apps
    .map((a, i) => ({ a: a, i: i }))
    .sort((x, y) => {
      const px = x.a.pinned ? 1 : 0, py = y.a.pinned ? 1 : 0;
      if (px !== py) return py - px;
      const hx = x.a.hot ? 1 : 0, hy = y.a.hot ? 1 : 0;
      if (hx !== hy) return hy - hx;
      if (hx === 1) {
        const d = (hotClicks7d[y.a.id] || 0) - (hotClicks7d[x.a.id] || 0);
        if (d !== 0) return d;
      }
      return x.i - y.i; // 其余保持原有相对顺序
    })
    .map((o) => o.a);
}
function getFiltered() {
  let apps = state.apps.slice();
  if (filter.category !== 'all') apps = apps.filter((a) => a.category === filter.category);
  if (filter.q) {
    apps = apps.filter((a) => {
      const t = [a.name, a.description, a.platform, a.contact, a.group, (a.tags || []).join(' ')].join(' ').toLowerCase();
      return t.includes(filter.q);
    });
  }
  return sortAppsForDisplay(apps);
}
function render() {
  const apps = getFiltered();
  const c = $('#content');
  if (apps.length === 0) {
    c.innerHTML = '<div class="empty"><div class="big">🔍</div><p>没有匹配的应用</p></div>';
    return;
  }
  if (filter.view === 'flat') {
    c.innerHTML = '<div class="grid">' + apps.map(cardHTML).join('') + '</div>';
  } else if (filter.view === 'groupby') {
    // 按组别分组
    const groups = {};
    apps.forEach((a) => { const g = a.group || '未分组'; (groups[g] = groups[g] || []).push(a); });
    const groupNames = Object.keys(groups).sort();
    c.innerHTML = groupNames.map((g) => {
      return '<div class="group"><div class="group-head"><span class="gicon">👥</span><h3>' + escapeHTML(g) + '</h3><span class="gcount">' + groups[g].length + '</span></div><div class="grid">' + groups[g].map(cardHTML).join('') + '</div></div>';
    }).join('');
  } else {
    const groups = {};
    apps.forEach((a) => { (groups[a.category] = groups[a.category] || []).push(a); });
    const catOrder = state.categories.slice();
    Object.keys(groups).forEach((id) => {
      if (!catOrder.find((cc) => cc.id === id)) {
        catOrder.push({ id, name: id === '__uncategorized__' || id === '' ? '未分类' : id, icon: '📦' });
      }
    });
    c.innerHTML = catOrder.filter((cc) => groups[cc.id]).map((cc) => {
      return '<div class="group"><div class="group-head"><span class="gicon">' + catIconHTML(cc.icon) + '</span><h3>' + escapeHTML(cc.name) + '</h3><span class="gcount">' + groups[cc.id].length + '</span></div><div class="grid">' + groups[cc.id].map(cardHTML).join('') + '</div></div>';
    }).join('');
  }
  bindCards();
}
function cardHTML(a) {
  const tags = (a.tags || []).slice(0, 3).map((t) => '<span>' + escapeHTML(t) + '</span>').join('');
  const isImg = a.icon && /^https?:\/\//.test(a.icon);
  const iconHTML = isImg
    ? '<div class="card-icon img" style="background-image:url(\'' + escapeHTML(a.icon) + '\')"></div>'
    : '<div class="card-icon">' + escapeHTML(a.icon || '🔗') + '</div>';
  return '<div class="card' + (a.pinned ? ' pinned' : '') + '" data-id="' + a.id + '">'
    + iconHTML
    + '<div class="card-top"><div class="card-name" title="' + escapeHTML(a.name) + '">' + escapeHTML(a.name) + '</div>' + (a.platform || a.contact || a.group ? '<div class="card-badges">' + (a.platform ? '<span class="card-platform">' + escapeHTML(a.platform) + '</span>' : '') + (a.contact ? '<span class="card-contact">' + escapeHTML(a.contact) + '</span>' : '') + (a.group ? '<span class="card-group">' + escapeHTML(a.group) + '</span>' : '') + '</div>' : '') + '</div>'
    + '<div class="card-desc">' + escapeHTML(a.description || '') + '</div>'
    + (tags ? '<div class="card-tags">' + tags + '</div>' : '')
    + (a.hot ? '<span class="card-hot" title="火热应用">🔥</span>' : '')
    + (isAdmin ? '<div class="card-actions"><button data-act="edit" title="编辑">✎</button><button data-act="pin" title="置顶">' + (a.pinned ? '📌' : '📍') + '</button><button data-act="hot" title="火热">' + (a.hot ? '🔥' : '🚫') + '</button><button data-act="del" title="删除">🗑</button></div>' : '')
    + '</div>';
}
function bindCards() {
  $$('.card').forEach((card) => {
    const id = card.dataset.id;
    card.addEventListener('click', (e) => {
      if (e.target.closest('.card-actions')) return;
      const a = state.apps.find((x) => x.id === id);
      if (a) { sbReport('click', a); window.open(a.url, '_blank', 'noopener'); }
    });
    card.querySelectorAll('.card-actions button').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        const act = b.dataset.act;
        if (act === 'edit') openModal(id);
        else if (act === 'pin') {
          const a = state.apps.find((x) => x.id === id);
          a.pinned = !a.pinned;
          markDraft(); render(); renderCategories();
          toast(a.pinned ? '已置顶' : '已取消置顶');
        } else if (act === 'hot') {
          const a = state.apps.find((x) => x.id === id);
          a.hot = !a.hot;
          markDraft(); render();
          toast(a.hot ? '🔥 已标记为火热应用' : '已取消火热标记');
        } else if (act === 'del') {
          if (confirm('确定删除该应用？')) {
            state.apps = state.apps.filter((x) => x.id !== id);
            markDraft(); render(); renderCategories();
            toast('已删除');
          }
        }
      });
    });
  });
}
function openModal(id) {
  if (!isAdmin) return;
  const modal = $('#appModal');
  $('#modalTitle').textContent = id ? '编辑应用' : '添加应用';
  const sel = $('#f_category');
  sel.innerHTML = state.categories.map((c) => '<option value="' + c.id + '">' + (c.icon || '📦') + ' ' + escapeHTML(c.name) + '</option>').join('') + '<option value="other">📦 其他</option>';
  if (id) {
    const a = state.apps.find((x) => x.id === id) || {};
    $('#f_id').value = a.id || '';
    $('#f_name').value = a.name || '';
    $('#f_url').value = a.url || '';
    $('#f_desc').value = a.description || '';
    $('#f_icon').value = a.icon || '🔗';
    $('#f_category').value = a.category || 'other';
    $('#f_platform').value = a.platform || '';
    $('#f_contact').value = a.contact || '';
    $('#f_group').value = a.group || '';
    $('#f_tags').value = (a.tags || []).join(', ');
    $('#f_pinned').checked = !!a.pinned;
    $('#f_hot').checked = !!a.hot;
  } else {
    $('#appForm').reset();
    $('#f_id').value = '';
    $('#f_icon').value = '🔗';
  }
  modal.hidden = false;
}
function closeModal() { $('#appModal').hidden = true; }
function onSubmit(e) {
  e.preventDefault();
  const id = $('#f_id').value || 'a' + Date.now();
  const data = {
    id,
    name: $('#f_name').value.trim(),
    url: $('#f_url').value.trim(),
    description: $('#f_desc').value.trim(),
    icon: $('#f_icon').value.trim() || '🔗',
    category: $('#f_category').value,
    platform: $('#f_platform').value.trim(),
    contact: $('#f_contact').value.trim(),
    group: $('#f_group').value.trim(),
    tags: $('#f_tags').value.split(',').map((s) => s.trim()).filter(Boolean),
    pinned: $('#f_pinned').checked,
    hot: $('#f_hot').checked
  };
  const idx = state.apps.findIndex((x) => x.id === id);
  if (idx >= 0) state.apps[idx] = data; else state.apps.push(data);
  markDraft();
  closeModal();
  renderCategories();
  render();
  toast(idx >= 0 ? '已更新' : '已添加');
}
async function onImport(e) {
  if (!isAdmin) { toast('需要管理员权限'); e.target.value = ''; return; }
  const file = e.target.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    state = data;
    state.meta = state.meta || {};
    state.meta.adminPassword = state.meta.adminPassword || '';
    state.categories = state.categories || [];
    state.apps = state.apps || [];
    hasDraft = true;
    saveDraft();
    $('#pageTitle').textContent = state.meta.title || 'AI 应用导航台';
    $('#pageSubtitle').textContent = state.meta.subtitle || '';
    applyMode();
    bindTitleEvents();
    renderCategories(); render();
    renderBanner();
    toast('已导入为本地草稿');
  } catch (err) {
    toast('导入失败：JSON 格式错误');
  }
  e.target.value = '';
}
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(t._timer);
  t._timer = setTimeout(() => { t.hidden = true; }, 2500);
}
function escapeHTML(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

init();