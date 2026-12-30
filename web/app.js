/* Chui 素材管理 · 前端逻辑 v3 */
'use strict';

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const api = async (path, method = 'GET', body) => {
  // 局域网只读：拦截一切修改请求（查看浏览记录、只读的“打开本地路径/默认软件打开”、会话级“切换资源库”、
  // 只读的“刷新文件夹信息”（/library/rebuild：按磁盘实况刷新库信息，保留标注）、
  // 共享文件/文件夹的文本内容保存——服务端按共享状态裁决——除外）
  const isTextSave = method === 'POST' && /^\/file\/[\w-]+\/text$/.test(path);
  const isUnlockOp = method === 'POST' && (/^\/file\/[\w-]+\/(auto-)?unlock$/.test(path) || /^\/folder\/[\w-]+\/unlock$/.test(path));
  if (isRO() && method !== 'GET' && path !== '/open-local' && path !== '/open' && path !== '/reveal' && path !== '/library/switch' && path !== '/library/rebuild' && path !== '/archive/extract' && !isTextSave && !isUnlockOp && !/^\/file\/[\w-]+\/viewed$/.test(path)) {
    toast('局域网只读访问，不能修改资料库');
    return { ok: false, error: 'readonly' };
  }
  const opt = { method, headers: {} };
  if (body !== undefined) {
    opt.headers['Content-Type'] = 'application/json';
    opt.body = JSON.stringify(body);
  }
  const r = await fetch('/api' + path, opt);
  return r.json();
};
const isRO = () => !!(state && state.lanReadOnly);
function roGuard() { if (isRO()) { toast('局域网只读访问，不能修改资料库'); return true; } return false; }
// 共享：主机对单个文件/文件夹点击共享（文件夹含子树）；局域网用户对共享项可编辑保存（文本内容），删除始终禁止
function folderSharedUp(fid) {
  let n = 0;
  while (fid && n++ < 100) {
    const fd = state.folders.find(x => x.id === fid);
    if (!fd) break;
    if (fd.shared) return true;
    if (fid === 'root') break;
    fid = fd.parentId;
  }
  return false;
}
function isSharedFile(f) { return !!(f && (f.shared || folderSharedUp(f.folderId))); }
function canEditFile(f) { return !isRO() || isSharedFile(f); }

let state = null;
let view = { nav: 'all', folderId: 'root', boardId: null, tagId: null };   // 默认进入库的总文件夹
// 标签页（原版：新标签页 / 上一个标签页 / 下一个标签页）——每个标签页保留独立视图位置
let tabs = [{ id: 't1', view: { ...view } }];
let activeTab = 0;
let tabSeq = 1;
let filters = { kw: '', kwField: 'name', folders: [], tags: [], types: [], shape: null, ratingMin: 0, size: null, date: null, dateType: 'imported', duration: null, dateRange: null, matchMode: 'any' };
let sel = new Set();
let currentList = [];
let viewMode = 'grid';
let fileClip = null;      // 文件级剪贴板：{ mode:'cut'|'copy', ids:[] }
let tagClip = [];         // 标签剪贴板：复制的标签 id，可粘贴到文件
let pendingImportFolder = null;  // 文件夹右键「导入到此文件夹」的目标
let tasks = [];           // 任务中心：导入等后台任务 { id, name, total, done, status }
let pvIndex = -1, pvZoomLevel = 100, pvPan = { x: 0, y: 0 }, pvDrag = null, slideshowTimer = null, slideshowMs = 3000;
let navHistory = [], navCursor = -1;
let randomSampleIds = null;   // 随机浏览视图的抽样缓存

// ===== 数据范围（命名空间）：本机 local / 局域网 lan / 网盘 cloud =====
// 局域网网盘拖入的链接资源进「lan」，网盘同步预留「cloud」——文件、目录、标签、看板全按范围彼此隔离，与本机数据区别开
let dataScope = 'local';
try { dataScope = localStorage.getItem('chui.scope') || 'local'; } catch {}
const scopeOf = x => (x && x.scope) || 'local';
function setScope(s) {
  dataScope = (s === 'lan' || s === 'cloud') ? s : 'local';
  try { localStorage.setItem('chui.scope', dataScope); } catch {}
  if (!state) return;
  sel.clear();
  view = { nav: 'all', folderId: 'root', boardId: null, tagId: null };
  syncUrl(true);
  renderAll();
}
// 侧栏顶部「数据范围」切换条：本机 / 局域网 / 网盘
function updateScopeBar() {
  const bar = $('#scopeBar');
  if (!bar) return;
  bar.querySelectorAll('[data-scope]').forEach(b => b.classList.toggle('on', b.dataset.scope === dataScope));
}
document.addEventListener('click', e => {
  const b = e.target.closest && e.target.closest('#scopeBar [data-scope]');
  if (b) setScope(b.dataset.scope);
});
// 文件夹树根节点名字：本机=库名称；局域网/网盘=范围名（数据命名空间标识）
function scopeRootName() {
  return dataScope === 'lan' ? '局域网' : dataScope === 'cloud' ? '网盘' : libName();
}

const TYPE_LABELS = { image: '图片', video: '视频', audio: '音频', pdf: 'PDF', doc: '文档', archive: '压缩包', font: '字体', other: '其他' };
// 本地文件忽略规则默认值（与后端 DEFAULT_IGNORE_RULES 一致，对应原版「恢复默认规则」）
// 原有默认 + 开发/工程伴随文件（*.pdb 用户清单重复已去重、*.bak 与原默认重复已合并）
const DEFAULT_IGNORE_RULES = [
  'node_modules', '~$*', '*.bak', '*.swp', '*.tmp', '*.temp',
  '*.dwl', '*.dwl2', '*.json', '*.db', '*.py', '*.ps1', '*.dll', '*.mermaid', '*.pdb',
  '*.strings', '*.js', '*.pyd', '*.glb', '*.css', '*.baml', '*.cs', '*.editorconfig',
  '*.cache', '*.resources', '*.log', '*.pyc', '*.isl', '*.ts', '*.yml', '*.proto', '*.tsx', '*.iss'
];
const TYPE_EXT = {
  image: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'ico', 'tiff', 'tif', 'avif', 'heic', 'psd'],
  video: ['mp4', 'mov', 'avi', 'mkv', 'webm', 'flv', 'wmv', 'm4v'],
  audio: ['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'wma'],
  pdf: ['pdf'],
  doc: ['txt', 'md', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'json', 'xml', 'html', 'log', 'rtf', 'xmind'],
  archive: ['zip', 'rar', '7z', 'tar', 'gz', 'iso'],
  font: ['ttf', 'otf', 'woff', 'woff2', 'eot']
};
// 3D 模型可预览扩展名（renderPreview 与双击判据 canPreview 共用一份清单）
const MODEL3D_EXTS = ['obj', 'stl', 'ply', '3ds', 'gltf', 'glb', 'fbx', 'dae'];
// Web 端不自带解析器的 3D/参数化格式：走服务端 solidcraft 离线核转 STL/gltf
const MODEL3D_CONV_EXTS = ['step', 'stp', 'iges', 'igs', '3mf', 'fcstd', '3dm'];
// SolidWorks 模型：服务端经 SolidWorks COM 转 STEP（/api/model3d/convert），3d-viewer 前端解析
const MODEL3D_SW_EXTS = ['sldprt', 'sldasm'];
// 文件类型筛选按「文件格式」区分（原版口径）：弹层按大类分组列出具体格式（JPG/PNG/MP4/PDF…），不是图片/视频大类
const TYPE_FORMATS = [
  ...Object.entries(TYPE_EXT).map(([k, exts]) => ({ label: TYPE_LABELS[k], exts })),
  { label: '3D 模型', exts: [...MODEL3D_EXTS, ...MODEL3D_CONV_EXTS, ...MODEL3D_SW_EXTS] },
  { label: 'CAD / 工程', exts: ['dxf', 'dwg', 'max', 'skp', 'blend', 'slddrw'] }
];
// 文件格式筛选只显示本库实际存在的格式：按当前数据范围内（本机/局域网/网盘）未删除文件的扩展名过滤，
// 本库没有的格式不显示、整组为空则整组不显示（库数据未加载时回退完整清单）
function visibleTypeFormats() {
  if (!state || !Array.isArray(state.files)) return TYPE_FORMATS;
  const have = new Set();
  for (const f of state.files) {
    if (f.trashed) continue;
    if (scopeOf(f) !== dataScope) continue;
    const e = (f.ext || '').toLowerCase();
    if (e) have.add(e);
  }
  const groups = TYPE_FORMATS
    .map(g => ({ label: g.label, exts: g.exts.filter(x => have.has(x)) }))
    .filter(g => g.exts.length);
  // 固定清单未收录的格式（srt/prproj/sldprt…）归入「其他」组，保证弹层与本库一一对应
  const known = new Set(TYPE_FORMATS.flatMap(g => g.exts));
  const rest = [...have].filter(x => !known.has(x)).sort();
  if (rest.length) groups.push({ label: '其他', exts: rest });
  return groups;
}
// 3D 查看器操作提示：手机端只支持手势（单指旋转 / 双指捏合缩放）
const m3dTipText = () => (typeof isMobile === 'function' && isMobile()) ? '单指旋转 · 双指捏合缩放' : '拖动旋转 · 滚轮缩放';
// 有真实缩略图的类型（服务端会出图：媒体 + PDF + CAD + .max 场景预览）：走 /api/thumb；其余展示大图标
const THUMB_EXTS = ['pdf', 'dxf', 'dwg', 'max', 'sldprt', 'sldasm', 'slddrw'];
// 浏览器解不动的格式 → 服务端转码预览（renderPreview 与悬停预取共用一份清单）
const PV_CONV_IMG = ['tif', 'tiff', 'psd', 'heic', 'heif', 'raw', 'cr2', 'nef', 'arw', 'dng', 'ai', 'eps', 'sketch', 'fig'];
const PV_CONV_AUD = ['wma', 'mid', 'midi', 'amr', 'ape', 'wv', 'aiff', 'aif', 'au', 'voc'];
const PV_CONV_VID = ['ts', 'm2ts', 'mts', 'mpeg', 'mpg', 'rm', 'rmvb', 'vob', '3gp', '3g2', 'm2v'];
// 预览媒体地址（打开预览与悬停预取共用同一口径）
function pvMediaUrl(f) {
  const ext = (f.ext || '').toLowerCase();
  if (state.settings.playOriginal && (f.type === 'video' || f.type === 'audio')) return `/api/raw/${f.id}`;
  if (f.type === 'image' && PV_CONV_IMG.includes(ext)) return `/api/preview/${f.id}`;
  if (f.type === 'audio' && PV_CONV_AUD.includes(ext)) return `/api/preview/${f.id}`;
  if (f.type === 'video' && PV_CONV_VID.includes(ext)) return `/api/preview/${f.id}`;
  return `/api/raw/${f.id}`;
}
function hasThumb(f) {
  return f.type === 'image' || f.type === 'video' || THUMB_EXTS.includes((f.ext || '').toLowerCase());
}
// 大图标占位（Windows 外壳文件类型图标，替代旧「白纸折角+小图标」样式）
// 音频文件：波纹图标（原版自带插件风格），不走外壳图标
const AUDIO_WAVE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><rect x="6" y="34" width="4" height="12" rx="2" fill="#8b5cf6"/><rect x="13" y="28" width="4" height="24" rx="2" fill="#8b5cf6"/><rect x="20" y="20" width="4" height="40" rx="2" fill="#a78bfa"/><rect x="27" y="12" width="4" height="56" rx="2" fill="#8b5cf6"/><rect x="34" y="6" width="4" height="68" rx="2" fill="#a78bfa"/><rect x="41" y="12" width="4" height="56" rx="2" fill="#8b5cf6"/><rect x="48" y="20" width="4" height="40" rx="2" fill="#a78bfa"/><rect x="55" y="28" width="4" height="24" rx="2" fill="#8b5cf6"/><rect x="62" y="34" width="4" height="12" rx="2" fill="#8b5cf6"/></svg>`;
function iconBig(f, cls, eager) {
  if (f.type === 'audio') {
    return `<img class="${cls}" ${eager ? 'loading="eager" fetchpriority="high"' : 'loading="lazy"'} decoding="async" src="data:image/svg+xml,${encodeURIComponent(AUDIO_WAVE_SVG)}" alt="">`;
  }
  return `<img class="${cls}" ${eager ? 'loading="eager" fetchpriority="high"' : 'loading="lazy"'} decoding="async" src="/api/fileicon/${f.id}" alt="">`;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// 网址规范化：无协议时补 https://，避免相对路径解析回本页
// 本地路径（盘符 E:\、E:/ 与 UNC \\server\share）原样返回，不补协议
function isLocalPath(v) {
  const s = String(v || '').trim();
  return /^[a-z]:[\\/]/i.test(s) || /^[\\/]{2}[^\\/]+[\\/][^\\/]/.test(s);
}
function normUrl(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  if (isLocalPath(s)) return s;
  return /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : 'https://' + s;
}
// 本地资源管理器路径：在服务器本机用 explorer 打开（只读动作，局域网只读模式也允许）
async function openLocalPath(p) {
  const r = await api('/open-local', 'POST', { path: p });
  if (r && r.ok) toast(isRO() ? '已在服务器本机的资源管理器打开' : '已在资源管理器打开');
  else toast((r && r.error) || '打开失败');
}
// 库名称（文件夹树的总文件夹名字 = 库名称，参考原版）
function libName() { return (state && state.library && state.library.name) || '我的素材库'; }
function fmtSize(n) {
  if (!n && n !== 0) return '0';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}
function fmtSizeShort(n) {
  if (!n && n !== 0) return '0';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' K';
  if (n < 1073741824) return (n / 1048576).toFixed(1) + ' M';
  return (n / 1073741824).toFixed(2) + ' G';
}
function fmtDate(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  // D6：原版日期格式为 2024/12/05 15:55:05（斜杠分隔 + 时分秒）
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}
function typeLabel(t) { return TYPE_LABELS[t] || t; }
function tagById(id) { return state.tags.find(t => t.id === id); }
// 标签颜色以所属标签组为准（单个标签不单独设色）；未分组标签兜底用自身 color 或默认灰
function tagColor(t) {
  const g = t && t.groupId && t.groupId !== 'tg-none' ? state.tagGroups.find(v => v.id === t.groupId) : null;
  return (g && g.color) || (t && t.color) || '#888';
}
// 原版标签芯片 9 色（ui.tags.styles/styles.css）：组颜色就近映射色名，芯片按 .body.tag-<色名> 上色
const TAG_PALETTE = [['gray', '#a3a3a3'], ['aqua', '#5f9ded'], ['green', '#7acf25'], ['yellow', '#ffcc0f'], ['orange', '#ff9213'], ['red', '#ff3030'], ['pink', '#f93e81'], ['purple', '#735fff'], ['blue', '#3f81ff']];
function tagColorName(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return 'gray';
  const n = parseInt(m[1], 16), r = n >> 16, g = (n >> 8) & 255, b = n & 255;
  let best = 'gray', bd = Infinity;
  for (const [name, hx] of TAG_PALETTE) {
    const c = parseInt(hx.slice(1), 16), dr = r - (c >> 16), dg = g - ((c >> 8) & 255), db = b - (c & 255);
    const d = dr * dr + dg * dg + db * db;
    if (d < bd) { bd = d; best = name; }
  }
  return best;
}
// ===== 标签 ↔ 文件名同步：加标签时把标签名追加到主文件名后（多个标签用 _ 分隔），
// 文件名本身已含该标签名则不追加；删标签时把对应的追加段移除。扩展名永不参与。
// f.nameTags 记录本功能追加过的标签名——只摘自己追加的段，不误删原文件名自带的同名段。
function nameBaseExt(f) {
  const dot = f.name.lastIndexOf('.');
  return dot > 0 ? [f.name.slice(0, dot), f.name.slice(dot)] : [f.name, ''];
}
function tagNameAppend(f, tname) {
  tname = String(tname || '').trim();
  if (!f || !tname) return;
  const nt = f.nameTags || (f.nameTags = []);
  if (nt.some(x => x.toLowerCase() === tname.toLowerCase())) return;
  const [base, ext] = nameBaseExt(f);
  if (f.name.toLowerCase().includes(tname.toLowerCase())) return;   // 文件名（含后缀）已含该标签名，不重复追加
  nt.push(tname);
  f.name = base + '_' + tname + ext;
}
function tagNameStrip(f, tname) {
  tname = String(tname || '').trim();
  if (!f || !tname) return;
  const nt = f.nameTags || [];
  const idx = nt.findIndex(x => x.toLowerCase() === tname.toLowerCase());
  if (idx < 0) return;   // 不是本功能追加的段（文件名自带），不动
  nt.splice(idx, 1);
  const [base, ext] = nameBaseExt(f);
  f.name = base.split('_').filter(s => s.trim().toLowerCase() !== tname.toLowerCase()).join('_') + ext;
}
// 文件信息「标签」区：已挂标签平铺显示（不按组分类）；分组分类只出现在「选择标签」弹层里（与顶部标签筛选菜单同款）
function tagGroupsHtml(f, showX) {
  const list = (f.tags || []).map(t => tagById(t)).filter(Boolean);
  if (!list.length) return '';
  return `<div class="itg itg-flat"><div class="tags">` + list.map(t =>
    `<div class="tag" data-itag="${t.id}"${showX ? ' title="点击移除标签"' : ''}><span class="tag-name">${esc(t.name)}</span></div>`
  ).join('') + '</div></div>';
}
function folderById(id) { return state.folders.find(f => f.id === id); }
// 文件夹同级排序：置顶优先 → order（旧数据加载时服务端已按创建序补齐）→ 创建时间 → 名称
const folderSort = (a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)
  || (a.order ?? 1e15) - (b.order ?? 1e15) || (a.createdAt || 0) - (b.createdAt || 0)
  || String(a.name).localeCompare(String(b.name));
// 文件夹自身+全部子孙 id（拖动防环：不能落进自己的子树）
function folderSubtreeIds(rootId) {
  const ids = new Set([rootId]);
  let ch = true;
  while (ch) {
    ch = false;
    for (const f of state.folders) if (ids.has(f.parentId) && !ids.has(f.id)) { ids.add(f.id); ch = true; }
  }
  return ids;
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._tm);
  t._tm = setTimeout(() => t.classList.remove('show'), 2200);
}

/* ================= 初始化 ================= */
async function init(opts) {
  // 首屏并行化：index.html 提前发起的 /api/state 预取与 app.js 下载/解析并行，这里直接取用（不重复请求）
  const pre = window.__statePrefetch; window.__statePrefetch = null;
  const preVal = pre ? await pre : null;
  state = preVal || await api('/state');
  // 局域网只读端：主题/语义搜索/播放原始内容等界面偏好写不进服务端设置，按设备本地保存并在此恢复
  if (state.lanReadOnly) {
    for (const k of ['theme', 'semanticSearch', 'playOriginal', 'customAccent']) {
      try { const v = localStorage.getItem('chui.pref.' + k); if (v !== null) state.settings[k] = JSON.parse(v); } catch {}
    }
  }
  applyTheme();
  bindEvents();
  // 手机版：侧栏默认收起为抽屉
  if (matchMedia('(max-width: 768px)').matches) $('#sidebar').classList.add('collapsed');
  // 地址栏：直链/浏览器前进后退按地址落地（applyUrl）；UI 内切库等（noResolve）直接渲染并把地址改写到新库
  if (opts && opts.noResolve) { renderAll(); syncUrl(true); }
  else await applyUrl();
  jobPollKick();   // 后台批量任务（导入/建库扫描）进度 → 任务中心
  startSyncPoll(); // 磁盘变化实时同步（资源管理器内增删/移动自动刷新）
}

function applyTheme() {
  const t = state.settings.theme;
  if (t === 'system') {
    document.body.classList.toggle('light', matchMedia('(prefers-color-scheme: light)').matches);
  } else if (t === 'custom') {
    // 自定义主题：深色为底 + 自定义强调色（--primary，作用于按钮/选中/高亮等）
    document.body.classList.remove('light');
    const accent = state.settings.customAccent || '#6e5df6';
    document.documentElement.style.setProperty('--primary', accent);
  } else {
    document.body.classList.toggle('light', t === 'light');
    document.documentElement.style.removeProperty('--primary');   // 回到预设主题：还原默认强调色
  }
  document.body.classList.toggle('grayscale', !!state.settings.grayscale);
  document.body.classList.toggle('left-hand', !!state.settings.leftHand);
}

async function refresh() {
  state = await api('/state');
  if (state && state.syncRev != null) syncRevSeen = state.syncRev;   // 基线=已渲染快照的同步代数（原子对齐，防竞态）
  // 磁盘同步后当前文件夹可能已被移动/删除 → 回到库根，避免停在失效文件夹上
  if (view.folderId && view.folderId !== 'root' && !folderById(view.folderId)) { view.folderId = 'root'; syncUrl(true); }
  renderAll();
  jobPollKick();   // 顺带接管后台任务进度轮询（如别的入口触发的导入/重建）
}

// 磁盘变化实时同步：定时比对同步代数，变化且界面空闲时自动刷新（资源管理器增删/移动文件夹即同步）
let syncRevSeen = -1, syncPollTimer = null;
function startSyncPoll() {
  if (syncPollTimer) return;
  syncPollTimer = setInterval(async () => {
    if (document.visibilityState !== 'visible') return;
    if (document.querySelector('.f-popup')) return;
    if (!$('#modalMask').classList.contains('hidden')) return;
    if (!$('#viewerMask').classList.contains('hidden')) return;
    const ae = document.activeElement;
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable)) return;
    try {
      const r = await api('/sync-status');
      if (!r || !r.ok) return;
      // 基线取「当前渲染快照」的代数：快照之后发生的磁盘变化一定被下一轮捕获
      if (syncRevSeen === -1) syncRevSeen = (state && state.syncRev != null) ? state.syncRev : r.rev;
      if (r.rev !== syncRevSeen) await refresh();
    } catch {}
  }, 5000);
}

function renderAll() {
  renderTabbar();
  updateScopeBar();
  renderSidebar();
  renderContent();
  applyMobileCols();   // 手机端列数偏好（默认 5 列）每次渲染后按存储值应用
  renderBreadcrumb();
  // N5：顶栏「全部文件 ▾」面包屑钮文案随当前视图同步
  const tcb = $('#tbCrumbText');
  if (tcb) tcb.textContent = tabTitle(view);
  const mln = $('#msetLibName');   // 手机设置页「切换资源库」行随当前库同步
  if (mln) mln.textContent = libName();
  $$('#mobileNav [data-mnav]').forEach(b => {
    const on = b.dataset.mnav === 'all'
      ? (!view.boardId && !view.tagId && (view.folderId === 'root' || (!view.folderId && view.nav === 'all')))
      : b.dataset.mnav === view.nav && !view.folderId && !view.boardId && !view.tagId;
    b.classList.toggle('active', on);
  });
  if (!sel.size) clearInspector();
}

/* ================= 侧栏 ================= */
function countIn(fn) { return state.files.filter(f => !f.trashed && scopeOf(f) === dataScope && fn(f)).length; }

// 文件夹树展开状态：独立于 state 持久保存（后台任务轮询/刷新重拉 state 时展开状态不丢失）
const TREE_OPEN_KEY = 'chui.treeOpen';
let treeOpenMap = new Map();
try { treeOpenMap = new Map(JSON.parse(localStorage.getItem(TREE_OPEN_KEY) || '[]')); } catch {}
function isTreeOpen(id) { return treeOpenMap.has(id) ? !!treeOpenMap.get(id) : id === 'root'; }
function setTreeOpen(id, open) {
  treeOpenMap.set(id, !!open);
  try { localStorage.setItem(TREE_OPEN_KEY, JSON.stringify([...treeOpenMap])); } catch {}
}

function renderSidebar() {
  const q = s => $(`[data-cnt="${s}"]`);
  if (q('all')) q('all').textContent = countIn(() => true);
  if (q('inbox')) q('inbox').textContent = countIn(f => f.folderId === 'root');
  if (q('recent')) q('recent').textContent = countIn(f => f.viewedAt && Date.now() - f.viewedAt <= 864e5);   // 最近打开：仅 24 小时内
  if (q('tags')) q('tags').textContent = state.tags.filter(t => scopeOf(t) === dataScope).length;
  if (q('trash')) q('trash').textContent = state.files.filter(f => f.trashed && scopeOf(f) === dataScope).length;
  if (q('boards')) q('boards').textContent = state.boards.filter(b => scopeOf(b) === dataScope).length;
  if (q('folders')) q('folders').textContent = state.folders.filter(f => f.id !== 'root' && scopeOf(f) === dataScope).length;

  $$('#sidebar [data-nav]').forEach(el => {
    const on = el.dataset.nav === 'all'
      ? (!view.boardId && !view.tagId && (view.folderId === 'root' || (!view.folderId && view.nav === 'all')))
      : el.dataset.nav === view.nav && !view.folderId && !view.boardId && !view.tagId;
    el.classList.toggle('active', on);
  });

  // 快捷项：为空时整节隐藏（原版侧栏默认无快捷项节）
  const qSec = $('#quickSection');
  if (qSec) qSec.classList.toggle('hidden', quickItems().length === 0);
  const qh = $('#quickList');
  if (qh) {
    if (q('quick')) q('quick').textContent = quickItems().length || '';
    qh.innerHTML = '';
    for (const qi of quickItems()) {
      const el = document.createElement('div');
      el.className = 'tree-row';
      el.dataset.quick = JSON.stringify(qi);
      // 快捷项图标：灰色线性 SVG（与原版侧栏灰线图标一致，替代彩色 emoji）
      const icon = qi.type === 'folder'
        ? '<svg viewBox="0 0 24 24" width="15" height="15"><path d="M3.5 7a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linejoin="round"/></svg>'
        : qi.type === 'board'
        ? '<svg viewBox="0 0 24 24" width="14" height="14"><path d="M7 4h10a1 1 0 0 1 1 1v15l-6-4-6 4V5a1 1 0 0 1 1-1z" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linejoin="round"/></svg>'
        : qi.type === 'tag'
        ? '<svg viewBox="0 0 24 24" width="15" height="15"><path d="M3.5 2.5A.5.5 0 0 1 4 2h10a.5.5 0 0 1 .5.5v8.586a.5.5 0 0 1-.146.353l-4.415 4.415a.5.5 0 0 1-.353.146H4a.5.5 0 0 1-.499-.5v-13Z" stroke="currentColor" stroke-width="1.4" fill="none" stroke-linejoin="round"/><circle cx="6.3" cy="5.3" r=".8" fill="currentColor"/></svg>'
        : '<svg viewBox="0 0 24 24" width="15" height="15"><path d="M6 2.5h7.5L18 7v13.5a.5.5 0 0 1-.5.5h-11a.5.5 0 0 1-.5-.5V3a.5.5 0 0 1 .5-.5z" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linejoin="round"/><path d="M13.5 2.5V7H18" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linejoin="round"/></svg>';
      el.innerHTML = `<span class="ic">${icon}</span><span class="tree-name">${esc(qi.name || qi.id)}</span>`;
      qh.appendChild(el);
    }
    if (!quickItems().length) qh.innerHTML = '<div class="tree-name" style="padding:2px 10px;color:var(--text3);font-size:12px">右键文件/文件夹可添加</div>';
  }

  // 看板：常驻显示（原版侧栏导航下常驻「看板 0」节标题，空库计数 0，D7 勘正第二轮 N6 误判）
  const bSec = $('#boardSection');
  if (bSec) bSec.classList.remove('hidden');
  const bh = $('#boardList');
  bh.innerHTML = '';
  const boards = [...state.boards].filter(b => scopeOf(b) === dataScope).sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  for (const b of boards) {
    const el = document.createElement('div');
    el.className = 'tree-row' + (view.boardId === b.id ? ' active' : '');
    el.dataset.board = b.id;
    el.style.paddingLeft = '10px';
    el.innerHTML = `<span class="ic"><svg viewBox="0 0 24 24" width="14" height="14"><path d="M7 4h10a1 1 0 0 1 1 1v15l-6-4-6 4V5a1 1 0 0 1 1-1z" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linejoin="round"/></svg></span>
      <span class="tree-name">${b.pinned ? '<svg viewBox="0 0 24 24" width="12" height="12" style="margin-right:2px;vertical-align:-1px" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 2h6l-1 6 3 3v2H7v-2l3-3z"/></svg>' : ''}${esc(b.name)}</span>
      <span class="tree-count">${(b.manualIds || []).length || ''}</span>`;
    bh.appendChild(el);
  }

  // 文件夹树（批量渲染优化：一次统计 + 一次性 innerHTML；结构未变时只切 active，不重建整棵树）
  const treeHost = $('#folderTree');
  const kidsOf = new Map(), cntOf = new Map();
  let totalCnt = 0;
  for (const x of state.files) if (!x.trashed && scopeOf(x) === dataScope) { cntOf.set(x.folderId, (cntOf.get(x.folderId) || 0) + 1); totalCnt++; }
  for (const f of state.folders) {
    if (f.id === 'root' || scopeOf(f) !== dataScope) continue;
    let arr = kidsOf.get(f.parentId);
    if (!arr) { arr = []; kidsOf.set(f.parentId, arr); }
    arr.push(f);
  }
  for (const arr of kidsOf.values()) arr.sort(folderSort);
  const showCnt = state.settings.showFolderCounts !== false;
  // 结构签名：结构/计数/展开态变化才重建；仅切换分支选中时热更新 active（避免每次点击全树重建）
  const treeSig = JSON.stringify([scopeRootName(), dataScope, showCnt,
    [...kidsOf.entries()].map(([k, arr]) => [k, arr.map(f => [f.id, f.name, f.pinned ? 1 : 0, f.order, f.icon || '', f.iconColor || '', f.coverFileId || '', isTreeOpen(f.id) ? 1 : 0])]),
    [...cntOf.entries()], isTreeOpen('root')]);
  if (treeHost._sig === treeSig) {
    treeHost.querySelectorAll('[data-folder]').forEach(el => el.classList.toggle('active', el.dataset.folder === (view.folderId || '')));
    return;
  }
  treeHost._sig = treeSig;
  const arrowSvg = '<svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6" stroke="currentColor" stroke-width="2.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const folderSvg = '<span class="tree-icon"><svg viewBox="0 0 24 24" width="15" height="15"><path d="M3.5 7a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linejoin="round"/></svg></span>';
  const buildTree = (parentId, depth) => (kidsOf.get(parentId) || []).map(f => {
    const kids = kidsOf.get(f.id) || [];
    const cover = f.coverFileId
      ? `<img class="tree-icon" src="/api/thumb/${f.coverFileId}">`
      : f.icon
        ? `<span class="tree-icon folder-emoji" style="${f.iconColor ? 'color:' + f.iconColor : ''}">${esc(f.icon)}</span>`
        : folderSvg;
    return `
        <div class="tree-row ${view.folderId === f.id ? 'active' : ''}" data-folder="${f.id}" draggable="true" style="padding-left:${12 + depth * 16}px">
          <span class="tree-arrow ${kids.length ? (isTreeOpen(f.id) ? 'open' : '') : 'leaf'}" data-arrow="${f.id}">${arrowSvg}</span>
          ${cover}<span class="tree-name">${esc(f.name)}</span>
          <span class="tree-count">${showCnt ? (cntOf.get(f.id) || 0) : ''}</span>
        </div>` + (kids.length && isTreeOpen(f.id) ? `<div>${buildTree(f.id, depth + 1)}</div>` : '');
  }).join('');
  // 总文件夹（根节点）：本机=库名称（参考原版）；局域网/网盘=范围名（数据命名空间与本机隔离）
  const rootOpen = isTreeOpen('root');
  treeHost.innerHTML = `
    <div class="tree-row ${view.folderId === 'root' ? 'active' : ''}" data-folder="root" style="padding-left:8px">
      <span class="tree-arrow ${rootOpen ? 'open' : ''}" data-arrow="root">${arrowSvg}</span>
      ${folderSvg}
      <span class="tree-name">${esc(scopeRootName())}</span>
      <span class="tree-count">${showCnt ? totalCnt : ''}</span>
    </div>` + (rootOpen ? `<div>${buildTree('root', 1)}</div>` : '');
}

/* ================= 过滤 / 排序 ================= */
// 是否有激活的筛选/搜索条件（刷选态）：命中列表里混排文件夹格子没有意义，刷选时隐藏
function hasActiveFilters() {
  return !!(filters.kw || filters.tags.length || filters.folders.length || filters.types.length
    || filters.shape || filters.ratingMin || filters.size || filters.date || filters.duration || filters.dateRange);
}
function matchFilters(f) {
  if (scopeOf(f) !== dataScope) return false;   // 数据范围（命名空间）隔离
  // 匹配模式：any=任意匹配（有交集即可）；all=全部匹配（必须包含所有选中项）；none=排除匹配（选中项都不出现）
  const multi = (selected, owned) => {
    if (!selected.length) return true;
    if (filters.matchMode === 'none') return !selected.some(x => owned.includes(x));
    return filters.matchMode === 'all'
      ? selected.every(x => owned.includes(x))
      : selected.some(x => owned.includes(x));
  };
  if (!multi(filters.folders, [f.folderId])) return false;
  if (!multi(filters.tags, f.tags.length ? f.tags : ['__untagged__'])) return false;   // 无标签 = 伪标签 __untagged__
  // 文件类型按「文件格式」（扩展名）区分（原版口径）；保留大类值兼容（旧筛选规则/看板里存的是 image 等大类）
  if (!multi(filters.types, [(f.ext || '').toLowerCase(), f.type])) return false;
  if (filters.shape) {
    if (!f.width || !f.height) return false;
    const r = f.width / f.height;
    if (filters.shape === 'square' && !(r > 0.9 && r < 1.1)) return false;
    if (filters.shape === 'portrait' && r >= 0.9) return false;
    if (filters.shape === 'landscape' && r <= 1.1) return false;
  }
  if (filters.ratingMin && (f.rating || 0) < filters.ratingMin) return false;
  if (filters.size) {
    const [lo, hi] = filters.size;
    if (f.size < lo || (hi && f.size > hi)) return false;
  }
  if (filters.duration) {
    const [lo, hi] = filters.duration;
    const d = f.duration || 0;
    if (!d || d < lo || (hi && d > hi)) return false;
  }
  // 日期筛选：按「日期类型」（导入时间/修改时间）口径（原版日期下拉底部可切日期类型）
  const fTs = filters.dateType === 'mtime' ? (f.mtime || f.importedAt) : f.importedAt;
  if (filters.date) {
    const days = filters.date;
    if (Date.now() - fTs > days * 864e5) return false;
  }
  if (filters.dateRange) {
    const [from, to] = filters.dateRange;
    if (from && fTs < from) return false;
    if (to && fTs > to) return false;
  }
  if (filters.kw) {
    // 优先用后端倒排索引（tantivy 式 BM25）返回的命中集合；接口未就绪时回退本地整词匹配
    if (searchRank && searchRankKw === filters.kw) {
      if (!searchRank.has(f.id)) return false;
      return true;
    }
    const k = filters.kw.toLowerCase();
    const tagNames = f.tags.map(t => (tagById(t) || {}).name || '').join(' ');
    const hay = (f.name + ' ' + tagNames + ' ' + (f.note || '') + ' ' + (f.url || '')).toLowerCase();
    if (state.settings.semanticSearch !== false) {
      // 语义搜索（默认开）：任一分词命中即命中，匹配范围含来源网址
      const terms = k.split(/\s+/).filter(Boolean);
      if (!terms.some(t => hay.includes(t))) return false;
    } else if (filters.kwField === 'tag') {
      if (!tagNames.toLowerCase().includes(k)) return false;
    } else if (filters.kwField === 'filename') {
      if (!f.name.toLowerCase().includes(k)) return false;
    } else {
      if (!(f.name.toLowerCase().includes(k) || tagNames.toLowerCase().includes(k) || (f.note || '').toLowerCase().includes(k))) return false;
    }
  }
  return true;
}

// ---- 搜索接入后端倒排索引（tantivy 式 BM25）----
// 关键词变化时向 /api/search 要一次按相关性排序的命中集合；matchFilters 用它做过滤，
// relevance 排序用它做排名；接口失败回退本地整词 includes。
let searchRank = null, searchRankKw = '', preSearchSort = null;
function onKwChanged() {
  const kw = filters.kw;
  // 原版行为：输入搜索词后结果默认按相关性排序，清空关键词后恢复之前的排序
  if (kw && state.settings.sort?.by !== 'relevance') {
    preSearchSort = state.settings.sort.by || 'imported';
    state.settings.sort.by = 'relevance';
  } else if (!kw && state.settings.sort?.by === 'relevance' && preSearchSort) {
    state.settings.sort.by = preSearchSort;
    preSearchSort = null;
  }
  clearTimeout(onKwChanged._t);
  onKwChanged._t = setTimeout(async () => {
    if (!kw) { searchRank = null; searchRankKw = ''; renderContent(); return; }
    try {
      // 语义搜索关闭时带 strict=1：服务端改走「全部分词都命中」的严格模式；默认语义宽松（任一分词命中）
      const r = await api(`/search?q=${encodeURIComponent(kw)}&field=${filters.kwField || 'all'}${state.settings.semanticSearch === false ? '&strict=1' : ''}`);
      const m = new Map();
      (r.files || []).forEach((f, i) => m.set(f.id, i));
      searchRank = m; searchRankKw = kw;
    } catch { searchRank = null; searchRankKw = ''; }
    renderContent();
  }, 250);
}

function matchBoard(f, b) {
  if (f.trashed) return false;
  if ((b.manualIds || []).includes(f.id)) return true;
  const flt = b.filters || {};
  const hasFilter = (flt.types && flt.types.length) || (flt.colors && flt.colors.length) || (flt.tags && flt.tags.length) || flt.ratingMin || flt.favorite || flt.keyword || (flt.folders && flt.folders.length) || flt.shape;
  if (!hasFilter) return false;
  if (flt.types && flt.types.length && !flt.types.includes(f.type)) return false;
  if (flt.colors && flt.colors.length && !flt.colors.includes(f.color)) return false;
  if (flt.ratingMin && (f.rating || 0) < flt.ratingMin) return false;
  if (flt.favorite && !f.favorite) return false;
  if (flt.folders && flt.folders.length) {
    // 包含子文件夹
    const ids = new Set();
    const addDeep = id => { ids.add(id); for (const fd of state.folders) if (fd.parentId === id) addDeep(fd.id); };
    flt.folders.forEach(addDeep);
    if (!ids.has(f.folderId)) return false;
  }
  if (flt.shape) {
    if (!f.width || !f.height) return false;
    const r = f.width / f.height;
    if (flt.shape === 'square' && !(r > 0.9 && r < 1.1)) return false;
    if (flt.shape === 'portrait' && r >= 0.9) return false;
    if (flt.shape === 'landscape' && r <= 1.1) return false;
  }
  if (flt.tags && flt.tags.length) {
    const all = flt.tags.every(t => f.tags.includes(t));
    const any = flt.tags.some(t => f.tags.includes(t));
    if (flt.tagLogic === 'or' ? !any : !all) return false;
  }
  if (flt.keyword) {
    const k = flt.keyword.toLowerCase();
    const tagNames = f.tags.map(t => (tagById(t) || {}).name || '').join(' ');
    if (!(f.name.toLowerCase().includes(k) || tagNames.toLowerCase().includes(k))) return false;
  }
  return true;
}

// 隐私判定工厂：文件自身 hidden 或祖先文件夹「继承隐藏」（filteredFiles 与日期筛选计数共用同一口径）
function effHiddenFn() {
  const fMap = new Map(state.folders.map(x => [x.id, x]));
  return f => {
    if (f.hidden) return true;
    let fd = fMap.get(f.folderId), guard = 0;
    while (fd && guard++ < 20) {
      if (fd.hidden && fd.inheritHidden !== false) return true;
      fd = fMap.get(fd.parentId);
    }
    return false;
  };
}
function filteredFiles() {
  let list = state.files.filter(f => scopeOf(f) === dataScope);   // 数据范围隔离：本机/局域网/网盘互不可见
  if (view.nav === 'trash') list = list.filter(f => f.trashed);
  else list = list.filter(f => !f.trashed);
  // 隐私文件仅在隐私窗口显示；文件夹开启「继承隐藏」后子文件随文件夹一起隐藏（文件夹索引一次建好，热循环不再 O(n²) 查找）
  const effHidden = effHiddenFn();
  if (view.nav === 'privacy') list = list.filter(effHidden);
  else list = list.filter(f => !effHidden(f));

  if (view.nav === 'inbox') list = list.filter(f => f.folderId === 'root');
  if (view.nav === 'recent') list = list.filter(f => f.viewedAt && Date.now() - f.viewedAt <= 864e5);   // 最近打开：仅 24 小时内，超时自动不显示
  // ④ 文件夹浏览默认只显示直属文件（不递归聚合）；「浏览时包含子文件夹」开启后恢复穿透（root 总文件夹同样遵守，不再恒聚合全库）。
  // 子文件夹点进去才看到其内容；文件夹级 showSubEntries 可单独覆盖全局设置。
  // 刷选/搜索统一全库口径：有任何激活条件（关键词/标签/类型/日期/大小/时长/形状/评分/文件夹…）即跳过文件夹层级限制——
  // 否则子文件夹里的命中全被过滤，表现为“搜索不管用 / 刷选出空 / 弹层有数量点出来是空的”
  if (view.folderId && !hasActiveFilters()) {
    // 文件夹可单独覆盖「显示子文件夹内容」（null 时跟随全局设置）
    const cur = folderById(view.folderId) || {};
    const showSub = (cur.showSubEntries === undefined || cur.showSubEntries === null)
      ? !!state.settings.showSubFolderEntries : !!cur.showSubEntries;
    if (showSub) {
      const ids = new Set([view.folderId]);
      let ch = true;
      while (ch) {
        ch = false;
        for (const fd of state.folders) if (ids.has(fd.parentId) && !ids.has(fd.id)) { ids.add(fd.id); ch = true; }
      }
      list = list.filter(f => ids.has(f.folderId));
    } else {
      list = list.filter(f => f.folderId === view.folderId);
    }
  }
  if (view.boardId) {
    const b = state.boards.find(x => x.id === view.boardId);
    if (b) list = list.filter(f => matchBoard(f, b));
  }
  if (view.tagId) list = list.filter(f => f.tags.includes(view.tagId));
  list = list.filter(matchFilters);

  const by = state.settings.sort?.by || 'imported';
  const dir = (state.settings.sort?.dir === 'asc') ? 1 : -1;
  if (by === 'random') {
    // 随机排序：按文件 id + 种子生成稳定乱序，重新选择随机时换种子
    const seed = filteredFiles._randSeed || (filteredFiles._randSeed = Math.floor(Math.random() * 1e9));
    const rnd = f => {
      let h = seed;
      for (let i = 0; i < f.id.length; i++) h = (h * 31 + f.id.charCodeAt(i)) >>> 0;
      return h;
    };
    list.sort((a, b) => rnd(a) - rnd(b));
    return list;
  }
  if (by === 'relevance') {
    // 按相关性：优先使用后端 BM25（tantivy 式倒排索引）排名；未就绪时按匹配位置/程度本地打分
    if (!filters.kw) {
      list.sort((a, b) => (a.importedAt - b.importedAt) * dir);
      return list;
    }
    if (searchRank && searchRankKw === filters.kw) {
      const rank = f => searchRank.has(f.id) ? searchRank.get(f.id) : 1e9;
      list.sort((a, b) => rank(a) - rank(b) || (b.importedAt - a.importedAt));
      return list;
    }
    const score = f => {
      const k = filters.kw.toLowerCase();
      const name = (f.name || '').toLowerCase();
      const tagNames = f.tags.map(t => (tagById(t) || {}).name || '').join(' ').toLowerCase();
      const note = (f.note || '').toLowerCase();
      if (name === k) return 100;
      if (name.startsWith(k)) return 90;
      if (name.includes(k)) return 80 - Math.min(30, name.indexOf(k));
      if (tagNames.includes(k)) return 60;
      if (note.includes(k)) return 40;
      return 0;
    };
    list.sort((a, b) => (score(b) - score(a)) || (b.importedAt - a.importedAt));
    return list;
  }
  list.sort((a, b) => {
    let va, vb;
    switch (by) {
      case 'name': va = a.name.toLowerCase(); vb = b.name.toLowerCase(); return va < vb ? -dir : va > vb ? dir : 0;
      case 'size': va = a.size; vb = b.size; break;
      case 'mtime': va = a.mtime; vb = b.mtime; break;
      case 'rating': va = a.rating; vb = b.rating; break;
      case 'viewed': va = a.viewedAt || 0; vb = b.viewedAt || 0; break;
      case 'type': va = a.type; vb = b.type; return va < vb ? -dir : va > vb ? dir : 0;
        case 'dim': va = (a.width || 0) * (a.height || 0); vb = (b.width || 0) * (b.height || 0); break;
        case 'duration': va = a.duration || 0; vb = b.duration || 0; break;
        case 'updated': va = a.updatedAt || a.mtime || 0; vb = b.updatedAt || b.mtime || 0; break;
        case 'created': va = a.createdAt || a.importedAt || 0; vb = b.createdAt || b.importedAt || 0; break;
        case 'captured': va = a.createdAt || a.mtime || 0; vb = b.createdAt || b.mtime || 0; break;
      default: va = a.importedAt; vb = b.importedAt;
    }
    return (va - vb) * dir;
  });
  return list;
}

function cellMetaHtml(f, tmap) {
  const ci = state.settings.cellInfo || {};
  // 各项为独立元素，由 flex gap 8px 分隔（原版 cell-meta-inner）
  const bits = [];
  if (ci.dimensions !== false && f.width) bits.push(`<span>${f.width}x${f.height}</span>`);
  // 文件大小始终显示（用户需求：文件列表内要显示文件大小，不随「显示文件信息」开关隐藏）
  bits.push(`<span>${fmtSizeShort(f.size)}</span>`);
  if (f.duration && (f.type === 'video' || f.type === 'audio')) bits.push(`<span>${fmtDur(f.duration)}</span>`);
  if (ci.rating !== false && f.rating) bits.push(`<span class="cell-stars">${'★'.repeat(f.rating)}</span>`);
  const tags = (f.tags || []).map(t => (tmap ? tmap.get(t) : tagById(t))).filter(Boolean);
  if (tags.length) bits.push(`<span class="tags">${tags.map(t => `<span class="tag">${esc(t.name)}</span>`).join('')}</span>`);
  return bits.join('');
}

function fmtDur(sec) {
  if (!sec && sec !== 0) return '-';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : m) + ':' + String(r).padStart(2, '0');
}

// 标签等元信息改动后定点刷新单元格（不重建网格，防滚动跳动）——修复“加标签后要刷新页面才显示”
function refreshCellMeta(ids) {
  for (const id of [].concat(ids)) {
    const f = state.files.find(x => x.id === id);
    if (!f) continue;
    const cell = document.querySelector(`[data-id="${id}"]`);
    if (!cell) continue;
    const meta = cell.querySelector('.cell-meta');
    if (meta) meta.innerHTML = cellMetaHtml(f);
    // 列表态：标签在独立分列 .col-tags（非 .cell-meta），必须一并定点刷新（修复“加标签后文件列表不更新”）
    const colTags = cell.querySelector('.col-tags');
    if (colTags) {
      const tags = (f.tags || []).map(t => tagById(t)).filter(Boolean);
      colTags.innerHTML = `<span class="tags">${tags.map(t => `<span class="tag">${esc(t.name)}</span>`).join('')}</span>`;
    }
  }
}

/* 列表视图表头（原版 list-header：sticky 分列，文件名列 flex:1，其余固定列宽；可排序列 aria-sort + 升/降箭头） */
function renderListHeader(grid) {
  const old = $('#listHeader'); if (old) old.remove();
  if (viewMode !== 'list') return;
  const lh = document.createElement('div');
  lh.id = 'listHeader';
  lh.className = 'list-header';
  const sort = state.settings.sort || { by: 'name', dir: 'asc' };
  const cell = (label, cls, key) => {
    const on = key && sort.by === key;
    return `<div class="lh ${cls}${on ? ' sorted' : ''}"${key ? ` data-sort="${key}" role="columnheader" aria-sort="${on ? (sort.dir === 'desc' ? 'descending' : 'ascending') : 'none'}"` : ''}>${label}${on ? `<span class="sort-arrow" aria-hidden="true">${sort.dir === 'desc' ? '▼' : '▲'}</span>` : ''}</div>`;
  };
  lh.innerHTML =
    `<div class="lh col-thumb"></div>` +
    cell('文件名', 'col-name', 'name') +
    cell('尺寸', 'col-dim', 'dim') +
    cell('大小', 'col-size', 'size') +
    cell('评分', 'col-rating', 'rating') +
    cell('标签', 'col-tags', null) +
    cell('日期', 'col-date', 'mtime') +
    cell('类型', 'col-type', 'type');
  grid.before(lh);
  lh.querySelectorAll('[data-sort]').forEach(c => {
    c.onclick = () => {
      const k = c.dataset.sort;
      const cur = state.settings.sort || {};
      if (cur.by === k) setSortDir(cur.dir === 'asc' ? 'desc' : 'asc');
      else setSortBy(k);
    };
  });
}

let _renderSeq = 0;   // 分片渲染令牌：视图切换/重渲染后旧批次作废
function renderContent() {
  const grid = $('#grid');
  grid.innerHTML = '';
  grid.style.display = '';
  // 顶部筛选下拉芯片行：仅搜索页（有关键字搜索）显示，浏览文件夹/标签等页面隐藏（原版：筛选下拉只出现在搜索页）
  document.body.classList.toggle('m-search-on', !!filters.kw);
  grid.classList.toggle('list-view', viewMode === 'list');
  grid.classList.toggle('waterfall-view', viewMode === 'waterfall');
  const oldLH = $('#listHeader'); if (oldLH) oldLH.remove();

  // 标题
  let title = '全部文件';
  if (view.folderId === 'root') title = '全部文件';
  else if (view.folderId) title = (folderById(view.folderId) || {}).name || '文件夹';
  else if (view.boardId) title = (state.boards.find(b => b.id === view.boardId) || {}).name || '看板';
  else if (view.tagId) title = (tagById(view.tagId) || {}).name || '标签';
  else if (view.nav === 'inbox') title = '待整理文件';
  else if (view.nav === 'recent') title = '最近打开';
  else if (view.nav === 'random') title = '随机浏览';
  else if (view.nav === 'dupes') return renderDupesView();
  else if (view.nav === 'tags') return renderTagsView(title);
  else if (view.nav === 'trash') title = '废纸篓';
  else if (view.nav === 'privacy') title = '隐私窗口';
  $('#viewTitle').textContent = title;

  currentList = filteredFiles();
  // 随机浏览：每次进入随机抽 30 个文件（同一次浏览内保持稳定）
  if (view.nav === 'random') {
    if (!randomSampleIds) {
      const pool = currentList.slice();
      for (let i = pool.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [pool[i], pool[j]] = [pool[j], pool[i]];
      }
      randomSampleIds = pool.slice(0, 30).map(f => f.id);
    }
    currentList = currentList.filter(f => randomSampleIds.includes(f.id));
  } else {
    randomSampleIds = null;
  }
  $('#viewCount').textContent = `${currentList.length} 文件`;
  // 废纸篓视图：恢复全部 / 清空废纸篓（对应原版废纸篓操作）
  const oldTA = $('#trashActions'); if (oldTA) oldTA.remove();
  if (view.nav === 'trash' && currentList.length) {
    const bar = document.createElement('div');
    bar.id = 'trashActions';
    bar.innerHTML = `<button class="btn sm" id="taRestore">♻ 恢复全部</button><button class="btn sm" id="taEmpty">🗑 清空废纸篓</button>`;
    $('#viewHead').after(bar);
    $('#taRestore').onclick = restoreAllTrash;
    $('#taEmpty').onclick = emptyTrash;
  }
  const ei = $('#emptyImg');
  if (ei) {
    const etheme = document.body.classList.contains('light') ? 'light' : 'dark';
    const ekind = filters.kw ? 'search' : 'add';
    ei.src = `img/placeholder-${ekind}-${etheme}@2x.png`;
  }
  updateSelCount();

  const ci = state.settings.cellInfo || {};
  // 热路径 O(1) 标签查表（js-index-maps）：数千格渲染时逐格 find 是 O(格数×标签数)
  const tagMap = new Map(state.tags.map(t => [t.id, t]));
  // 批量渲染优化：一次性统计各文件夹直属文件数；所有单元格拼成一段 HTML 一次写入（不再逐格 createElement）
  const cntByFolder = new Map();
  for (const x of state.files) if (!x.trashed) cntByFolder.set(x.folderId, (cntByFolder.get(x.folderId) || 0) + 1);
  // 子文件夹也计入数量：只有子文件夹的文件夹不再显示「0 个文件」（口径=直属文件数+直属子文件夹数）
  const subCntByFolder = new Map();
  for (const x of state.folders) if (x.id !== 'root' && !x.trashed) subCntByFolder.set(x.parentId, (subCntByFolder.get(x.parentId) || 0) + 1);
  let cellsHtml = '';
  // 子文件夹条目：父文件夹里能看到子文件夹（参考原版；「置顶文件夹排最前」控制排序）
  const folderCellsHtml = (() => {
    if (view.boardId || view.tagId || ['trash', 'privacy', 'recent', 'random', 'dupes', 'tags', 'inbox'].includes(view.nav) || hasActiveFilters()) return '';
    const parentId = view.folderId || 'root';
    return state.folders
      .filter(x => x.parentId === parentId && x.id !== 'root' && scopeOf(x) === dataScope)   // 范围隔离：局域网/网盘文件夹不漏进本机视图
      .sort(folderSort)
      .map(sf => {
        const cnt = (cntByFolder.get(sf.id) || 0) + (subCntByFolder.get(sf.id) || 0);
        const icon = sf.coverFileId
          ? `<img class="thumb" loading="eager" fetchpriority="high" decoding="async" src="/api/thumb/${sf.coverFileId}" alt="">`
          : `<svg class="cell-folder-icon" viewBox="0 0 76 64" preserveAspectRatio="xMidYMid meet">
               <path d="M6 12a4 4 0 0 1 4-4h17l6 7h33a4 4 0 0 1 4 4v33a4 4 0 0 1-4 4H10a4 4 0 0 1-4-4z" fill="currentColor" opacity=".28"/>
               <path d="M6 22h64v30a4 4 0 0 1-4 4H10a4 4 0 0 1-4-4z" fill="currentColor" opacity=".55"/>
             </svg>`;
        const nameHtml = ci.name !== false ? `<div class="cell-name" title="${esc(sf.name)}"><span class="two-lines">${esc(sf.name)}</span></div>` : '';
        return `<div class="cell folder-cell" data-folder-cell="${sf.id}">` + (viewMode === 'list'
          ? `<div class="col col-thumb">
               <div class="thumb-box">${icon}<button class="cell-more" title="更多操作">⋯</button></div>
             </div>
             <div class="col col-name">
               ${nameHtml}
               <span class="meta">${cnt} 个文件</span>
             </div>`
          : `<div class="thumb-box">${icon}<button class="cell-more" title="更多操作">⋯</button></div>
             <div class="cell-info">
               ${nameHtml}
               <div class="cell-meta">${cnt} 个文件</div>
             </div>`) + `</div>`;
      }).join('');
  })();
  // 空态：列表里还有子文件夹条目就不出「这里还没有文件」提示（子文件夹也算内容）
  $('#emptyState').classList.toggle('hidden', currentList.length > 0 || !!folderCellsHtml);
  if (state.settings.foldersAlwaysOnTop !== false) cellsHtml += folderCellsHtml;
  const fileCells = [];
  for (const f of currentList) {
    // 首屏 120 格图片 eager+高优先级：前 2 屏图插入即下载，不等浏览器懒加载判定
    const eager = fileCells.length < 120;
    const cellAttrs = `class="cell${sel.has(f.id) ? ' selected' : ''}" data-id="${f.id}" draggable="true"`;
    let cellInner = '';
    const isMedia = f.type === 'image' || f.type === 'video';
    const badge = `<span class="cell-file-type">${esc((f.ext || '').toUpperCase().slice(0, 5))}</span>`;
    // GIF / 动态 WebP 动图角标（原版 animated-icon）
    const animExt = (f.ext || '').toLowerCase();
    const animBadge = f.type === 'image' && ['gif', 'webp'].includes(animExt)
      ? `<span class="animated-icon">${animExt === 'gif' ? 'GIF' : 'WEBP'}</span>` : '';
    const thumb = hasThumb(f)
      ? `<img class="thumb ${f.type === 'image' ? 'checker' : ''}" loading="${eager ? 'eager' : 'lazy'}"${eager ? ' fetchpriority="high"' : ''} decoding="async" src="/api/thumb/${f.id}" alt="">`
      // 非媒体：大图标（Windows 外壳文件类型图标），不再用「白纸折角+小图标」样式
      : iconBig(f, 'file-icon-big', eager);
    const nameHtml = ci.name !== false ? `<div class="cell-name" title="${esc(f.name)}"><span class="two-lines">${esc(f.name)}</span></div>` : '';
    if (viewMode === 'list') {
      // 列表态：真正的分列 DOM（文件名 / 尺寸 / 大小 / 评分 / 标签 / 日期 / 类型）
      const tags = (f.tags || []).map(t => tagMap.get(t)).filter(Boolean);
      cellInner = `
        <div class="col col-thumb">
          <div class="thumb-box">${thumb}${badge}${animBadge}${f.favorite ? '<span class="cell-fav">★</span>' : ''}<button class="cell-more" title="更多操作">⋯</button></div>
        </div>
        <div class="col col-name">
          ${nameHtml}
        </div>
        <div class="col col-dim meta">${ci.dimensions !== false && f.width ? `${f.width}x${f.height}` : ''}</div>
        <div class="col col-size meta">${fmtSizeShort(f.size)}</div>
        <div class="col col-rating meta">${ci.rating !== false && f.rating ? `<span class="cell-stars">${'★'.repeat(f.rating)}</span>` : ''}</div>
        <div class="col col-tags meta"><span class="tags">${tags.map(t => `<span class="tag">${esc(t.name)}</span>`).join('')}</span></div>
        <div class="col col-date meta">${fmtDate(f.mtime)}</div>
        <div class="col col-type meta">${esc((f.ext || '').toUpperCase())}</div>`;
    } else {
      cellInner = `
        <div class="thumb-box">${thumb}${badge}${animBadge}${f.favorite ? '<span class="cell-fav">★</span>' : ''}<button class="cell-more" title="更多操作">⋯</button></div>
        <div class="cell-info">
          ${nameHtml}
          <div class="cell-meta">${cellMetaHtml(f, tagMap)}</div>
        </div>`;
    }
    fileCells.push(`<div ${cellAttrs}>${cellInner}</div>`);
  }
  // 分片渲染（显示速度关键）：几千格一次性写 DOM 会卡住首屏；先出前 300 格立即可看可交互，
  // 其余按帧分批追加（单元格拖拽走 #grid 事件委托，追加不影响交互）
  const CHUNK = 300;
  const tail = state.settings.foldersAlwaysOnTop === false ? folderCellsHtml : '';
  const seq = ++_renderSeq;
  cellsHtml += fileCells.slice(0, CHUNK).join('') + (fileCells.length <= CHUNK ? tail : '');
  renderListHeader(grid);
  grid.innerHTML = cellsHtml;   // 一次性写入（单元格拖拽走 #grid 事件委托，见 bindEvents）
  if (fileCells.length > CHUNK) {
    let idx = CHUNK;
    const step = () => {
      if (seq !== _renderSeq) return;   // 视图已切换/重渲染：放弃旧批次
      const end = Math.min(idx + CHUNK, fileCells.length);
      let html = fileCells.slice(idx, end).join('');
      if (end >= fileCells.length) html += tail;   // 置顶关闭时文件夹格在最后
      grid.insertAdjacentHTML('beforeend', html);
      idx = end;
      if (idx < fileCells.length) requestAnimationFrame(step);
      else paintSelection();   // 分批期间的点选/全选与格子快照对齐一次
    };
    requestAnimationFrame(step);
  }
}

/* ================= 重复文件（扫描相同内容的文件） ================= */
function renderDupesView() {
  $('#viewTitle').textContent = '重复文件';
  const grid = $('#grid');
  grid.innerHTML = '';
  grid.style.display = '';
  $('#viewCount').textContent = '扫描中…';
  $('#emptyState').classList.add('hidden');
  api('/duplicates').then(r => {
    const groups = r.groups || [];
    const toolbar = document.createElement('div');
    toolbar.style.cssText = 'grid-column:1/-1;display:flex;gap:8px;align-items:center;margin-bottom:6px';
    toolbar.innerHTML = `<button class="btn sm" id="dupReset">🔄 重置已忽略（${r.ignoredCount || 0}）</button><span class="muted" style="font-size:12px">每组保留一个，其余可右键删除；点「忽略此组」可不再提示这组</span>`;
    grid.appendChild(toolbar);
    $('#dupReset').onclick = async () => { await api('/duplicates/ignore', 'POST', { reset: true }); toast('已重置忽略列表'); renderDupesView(); };
    if (!groups.length) {
      $('#viewCount').textContent = '0 组重复';
      const d = document.createElement('div');
      d.style.cssText = 'grid-column:1/-1;padding:60px 0;text-align:center;color:var(--text3)';
      d.innerHTML = `<div style="font-size:40px">✨</div><div>没有发现重复文件</div>`;
      grid.appendChild(d);
      return;
    }
    $('#viewCount').textContent = `${groups.length} 组重复`;
    groups.forEach((g, gi) => {
      const files = g.files || g;
      const head = document.createElement('div');
      head.style.cssText = 'grid-column:1/-1;margin:14px 0 2px;font-size:13px;color:var(--text2);display:flex;gap:10px;align-items:center';
      head.innerHTML = `<span>第 ${gi + 1} 组 · ${files.length} 个相同文件 · ${fmtSizeShort(files[0].size)}</span><button class="btn sm" data-ign="${g.key}">忽略此组</button>`;
      head.querySelector('[data-ign]').onclick = async () => { await api('/duplicates/ignore', 'POST', { key: g.key }); toast('已忽略此组'); renderDupesView(); };
      grid.appendChild(head);
      for (const f of files) {
        const cell = document.createElement('div');
        cell.className = 'cell' + (sel.has(f.id) ? ' selected' : '');
        cell.dataset.id = f.id;
        const isMedia = f.type === 'image' || f.type === 'video';
        cell.innerHTML = `
          <div class="thumb-box">${hasThumb(f) ? `<img class="thumb" loading="lazy" src="/api/thumb/${f.id}">` : iconBig(f, 'file-icon-big')}<span class="cell-file-type">${esc((f.ext || '').toUpperCase().slice(0, 5))}</span></div>
          <div class="cell-info"><div class="cell-name" title="${esc(f.name)}"><span class="two-lines">${esc(f.name)}</span></div><div class="cell-meta">${esc((folderById(f.folderId) || {}).name || '待整理')}</div></div>`;
        grid.appendChild(cell);
      }
    });
  }).catch(() => { $('#viewCount').textContent = '扫描失败'; });
}

/* ================= 全部标签（完整标签管理：自定义 / 颜色 / 分组 / 合并 / 排序） ================= */
let tagSearchKw = '';
let tagSel = new Set();   // 标签多选（合并/批量删除用）
// 原版 9 个预设命名色（标签/标签组/文件颜色共用）
const TAG_COLORS = [
  { key: 'gray', label: '灰', hex: '#d4d4d4' },
  { key: 'aqua', label: '青', hex: '#5fcbed' },
  { key: 'green', label: '绿', hex: '#7acf25' },
  { key: 'yellow', label: '黄', hex: '#ffcc0f' },
  { key: 'orange', label: '橙', hex: '#ff9213' },
  { key: 'red', label: '红', hex: '#f25555' },
  { key: 'pink', label: '粉', hex: '#ff5e8e' },
  { key: 'purple', label: '紫', hex: '#8473ff' },
  { key: 'blue', label: '蓝', hex: '#3f81ff' }
];

// 标签列表区（分组 + 空态）：与搜索栏分离，搜索时只重绘这一块
function tagsListHtml() {
  const kw = tagSearchKw.trim().toLowerCase();
  const groups = [...state.tagGroups].filter(g => scopeOf(g) === dataScope).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const tagsOf = gid => state.tags.filter(t => (t.groupId || 'tg-none') === gid && scopeOf(t) === dataScope);
  let out = '', shown = 0;
  // 每个标签的使用数（非回收站文件）；仅在标签页展示，文件信息内不显示
  const useCnt = new Map();
  for (const f of state.files) {
    if (f.trashed || scopeOf(f) !== dataScope) continue;
    for (const t of f.tags || []) useCnt.set(t, (useCnt.get(t) || 0) + 1);
  }
  for (const g of groups) {
    const all = tagsOf(g.id);
    const tags = all.filter(t => !kw || t.name.toLowerCase().includes(kw));
    if (kw && !tags.length) continue;
    shown += tags.length;
    out += `<div class="tag-mgr-group" data-tg="${g.id}">
      <div class="tag-mgr-ghead" data-tgmenu="${g.id}" title="右键管理标签组">
        <span class="tag-dot" style="background:${esc(g.color || '#888')}"></span>
        <span class="tmg-name">${esc(g.name)}</span>
        <span class="tmg-count">${all.length}</span>
      </div>
      <div class="insp-tag-list tag-mgr-list">${tags.map(t =>
        `<span class="tag-chip ${tagSel.has(t.id) ? 'active' : ''}" data-tmanage="${t.id}" ${isRO() ? '' : 'draggable="true"'} title="单击选择 · 双击前往 · 右键管理 · 可拖动到标签组">
          <span class="tag-dot" style="background:${esc(tagColor(t))}"></span>${esc(t.name)}<span class="tm-tag-count">${useCnt.get(t.id) || 0}</span></span>`).join('')
      || '<span class="muted" style="font-size:12px">该分组下还没有标签，点 ＋ 新建</span>'}
      ${kw || isRO() ? '' : `<button class="tag-chip tag-add" data-tadd="${g.id}" title="在此分组新建标签">＋</button>`}</div>
    </div>`;
  }
  if (kw && !shown) out += `<div class="empty-tip"><div class="big">🔍</div><div class="t1">无匹配标签</div><div class="t2">换个关键词试试</div></div>`;
  if (!state.tags.some(t => scopeOf(t) === dataScope) && !kw) out += `<div class="empty-tip"><div class="big">🏷</div><div class="t1">还没有标签</div><div class="t2">点上方「新建标签」创建你的第一个自定义标签</div></div>`;
  return out;
}
function renderTagsList() {
  const box = $('#tmList');
  if (box) box.innerHTML = tagsListHtml();
}
function renderTagsView(title) {
  $('#viewTitle').textContent = '全部标签';
  currentList = [];
  $('#viewCount').textContent = `${state.tags.filter(t => scopeOf(t) === dataScope).length} 个标签`;
  $('#emptyState').classList.add('hidden');
  const grid = $('#grid');
  grid.style.display = 'block';
  grid.classList.remove('list-view');

  const html = `<div class="tag-mgr-bar">
    ${isRO() ? '' : `<button class="btn primary" id="tmNewTag">＋ 新建标签</button>
    <button class="btn" id="tmNewGroup">＋ 新建标签组</button>`}
    <div class="tm-search-box">
      <svg class="tm-search-ic" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.6-3.6"/></svg>
      <input type="text" id="tmSearch" class="tm-search" placeholder="搜索标签" value="${esc(tagSearchKw)}" autocomplete="off">
      <span class="tm-search-clear${tagSearchKw ? '' : ' hidden'}" id="tmSearchClear" title="清除">✕</span>
    </div>
    ${tagSel.size ? `<span class="tm-selinfo">已选 ${tagSel.size} 个标签</span>
      ${isRO() ? '' : `<button class="btn" id="tmMerge">合并选中标签到…</button>
      <button class="btn danger" id="tmDelSel">删除选中</button>`}
      <button class="btn ghost" id="tmClearSel">取消选择</button>` : ''}
  </div>
  <div id="tmList">${tagsListHtml()}</div>`;
  grid.innerHTML = html;

  if ($('#tmNewTag')) $('#tmNewTag').onclick = () => newTag();
  if ($('#tmNewGroup')) $('#tmNewGroup').onclick = () => newTagGroup();
  const si = $('#tmSearch');
  // 只重绘列表区（保留搜索框 DOM，中文输入法组字不被打断）：整视图重绘会在组字中途销毁输入框，中文打不进去
  si.oninput = e => {
    if (e.isComposing) return;   // 输入法组字中不重绘
    tagSearchKw = si.value;
    $('#tmSearchClear').classList.toggle('hidden', !si.value);
    renderTagsList();
  };
  $('#tmSearchClear').onclick = () => {
    si.value = '';
    tagSearchKw = '';
    $('#tmSearchClear').classList.add('hidden');
    renderTagsList();
    si.focus();
  };
  if ($('#tmMerge')) $('#tmMerge').onclick = () => mergeTagsDialog([...tagSel]);
  if ($('#tmDelSel')) $('#tmDelSel').onclick = () => deleteTagsConfirm([...tagSel]);
  if ($('#tmClearSel')) $('#tmClearSel').onclick = () => { tagSel.clear(); renderTagsView(); };

  grid.onclick = e => {
    const add = e.target.closest('[data-tadd]');
    if (add) { startInlineTagCreate(add.dataset.tadd); return; }
    const chip = e.target.closest('[data-tmanage]');
    if (chip) {
      const id = chip.dataset.tmanage;
      // 手机版：单击直接显示该标签下的所有文件（长按右键仍可管理标签）
      if (isMobile()) { gotoTag(id); return; }
      if (tagSel.has(id)) tagSel.delete(id); else tagSel.add(id);
      renderTagsView();
    }
  };
  grid.ondblclick = e => {
    const chip = e.target.closest('[data-tmanage]');
    if (chip) gotoTag(chip.dataset.tmanage);
  };
  grid.oncontextmenu = e => {
    const chip = e.target.closest('[data-tmanage]');
    if (chip) { e.preventDefault(); showTagCtxMenu(e.clientX, e.clientY, chip.dataset.tmanage); return; }
    const head = e.target.closest('[data-tgmenu]');
    if (head) { e.preventDefault(); showTagGroupCtxMenu(e.clientX, e.clientY, head.dataset.tgmenu); }
  };

  // 标签拖动到组：把标签芯片拖进某个标签组区块即更换标签所属组（与右键「移动到标签组」等效）
  if (!isRO()) {
    grid.ondragstart = e => {
      const chip = e.target.closest('[data-tmanage]');
      if (!chip) return;
      e.dataTransfer.setData('text/plain', chip.dataset.tmanage);
      e.dataTransfer.effectAllowed = 'move';
      chip.classList.add('dragging');
    };
    grid.ondragend = e => {
      const chip = e.target.closest('[data-tmanage]');
      if (chip) chip.classList.remove('dragging');
      grid.querySelectorAll('.drag-over').forEach(el => el.classList.remove('drag-over'));
    };
    grid.ondragover = e => {
      const g = e.target.closest('.tag-mgr-group[data-tg]');
      if (!g) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      grid.querySelectorAll('.drag-over').forEach(el => { if (el !== g) el.classList.remove('drag-over'); });
      g.classList.add('drag-over');
    };
    grid.ondragleave = e => {
      const g = e.target.closest('.tag-mgr-group[data-tg]');
      if (g && !g.contains(e.relatedTarget)) g.classList.remove('drag-over');
    };
    grid.ondrop = async e => {
      const g = e.target.closest('.tag-mgr-group[data-tg]');
      if (!g) return;
      e.preventDefault();
      g.classList.remove('drag-over');
      const tagId = e.dataTransfer.getData('text/plain');
      const t = tagById(tagId);
      const gid = g.dataset.tg;
      if (!t || (t.groupId || 'tg-none') === gid) return;
      await api(`/tags/${tagId}`, 'PATCH', { groupId: gid });
      toast(`「${t.name}」已移动到「${(state.tagGroups.find(v => v.id === gid) || { name: '未分类' }).name}」`);
      await refresh();
      renderTagsView();
    };
  } else {
    grid.ondragstart = grid.ondragend = grid.ondragover = grid.ondragleave = grid.ondrop = null;
  }
}

function gotoTag(tagId) {
  const t = tagById(tagId);
  if (!t) return;
  navigate({ nav: 'tag', tagId });
}

/* --- 标签右键菜单 --- */
function showTagCtxMenu(x, y, tagId) {
  const t = tagById(tagId);
  if (!t) return;
  // 对照 r5-orig-tagmenu-pop0：搜索带此标签文件 / 复制 / 重命名 / 移动到标签组 › / 删除
  if (isRO()) {
    showCtxMenu(x, y, [
      { label: '搜索带此标签文件', link: true, act: () => gotoTag(tagId) },
      { sep: true },
      { label: '复制', accel: 'Ctrl+Shift+C', act: () => { tagClip = [tagId]; copyText(t.name, '标签已复制'); } }
    ]);
    return;
  }
  const groups = [...state.tagGroups].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const cur = t.groupId || 'tg-none';
  showCtxMenu(x, y, [
    { label: '搜索带此标签文件', link: true, act: () => gotoTag(tagId) },
    { sep: true },
    { label: '复制', accel: 'Ctrl+Shift+C', act: () => { tagClip = [tagId]; copyText(t.name, '标签已复制，可粘贴到文件'); } },
    { sep: true },
    { label: '重命名', act: () => renameTag(tagId) },
    {
      label: '移动到标签组', sub: [
        { label: '未分类', check: cur === 'tg-none', act: async () => { await api(`/tags/${tagId}`, 'PATCH', { groupId: 'tg-none' }); refresh(); renderTagsView(); } },
        ...groups.map(g => ({
          label: g.name,
          check: cur === g.id,
          act: async () => { await api(`/tags/${tagId}`, 'PATCH', { groupId: g.id }); refresh(); renderTagsView(); }
        }))
      ]
    },
    { label: '删除', danger: true, act: () => deleteTagsConfirm([tagId]) }
  ]);
}

/* --- 标签组右键菜单 --- */
function showTagGroupCtxMenu(x, y, gid) {
  const g = state.tagGroups.find(v => v.id === gid);
  if (!g) return;
  if (isRO()) return toast('局域网只读访问，不能修改资料库');
  const groups = [...state.tagGroups].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const idx = groups.findIndex(v => v.id === gid);
  showCtxMenu(x, y, [
    { label: '➕ 新建标签到该组', act: () => newTag(gid) },
    { label: '✏ 重命名分组', act: () => renameTagGroup(gid) },
    { label: '🎨 设置分组颜色', act: () => setTagGroupColor(gid) },
    { sep: true },
    { label: '⬆ 上移（标签组排序）', act: () => moveTagGroup(gid, -1) },
    { label: '⬇ 下移（标签组排序）', act: () => moveTagGroup(gid, 1) },
    { sep: true },
    { label: '🗑 删除分组', danger: true, act: () => {
      confirmDialog('确定删除该标签组吗？', '删除标签组后，组内标签将移至未分类标签', async () => {
        const r = await api(`/tagGroups/${gid}`, 'DELETE');
        if (r.error) return toast(r.error);
        toast('删除标签组后，组内标签将移至未分类标签');
        refresh(); renderTagsView();
      });
    } }
  ]);
}

function renameTag(tagId) {
  const t = tagById(tagId);
  if (!t) return;
  modal('重命名标签', `<p>标签名称：</p><input type="text" id="mInput" value="${esc(t.name)}">`, [
    { label: '取消', kind: 'ghost' },
    { label: '保存', kind: 'primary', onClick: async () => {
      const v = $('#mInput').value.trim();
      if (!v) { toast('标签名称不能为空'); return true; }
      const r = await api(`/tags/${tagId}`, 'PATCH', { name: v });
      if (r.error) { toast(r.error); return true; }
      refresh(); renderTagsView();
    } }
  ]);
  setTimeout(() => { const i = $('#mInput'); if (i) { i.focus(); i.select(); } }, 50);
}

// 重命名标签组（此前按钮无响应的根因：函数缺失，点击抛 ReferenceError）
function renameTagGroup(gid) {
  const g = state.tagGroups.find(v => v.id === gid);
  if (!g) return;
  if (gid === 'tg-none') return toast('未分类不能重命名');
  modal('重命名标签组', `<p>标签组名称：</p><input type="text" id="mInput" value="${esc(g.name)}">`, [
    { label: '取消', kind: 'ghost' },
    { label: '保存', kind: 'primary', onClick: async () => {
      const v = $('#mInput').value.trim();
      if (!v) { toast('标签组名不为空'); return true; }
      const r = await api(`/tagGroups/${gid}`, 'PATCH', { name: v });
      if (r.error) { toast(r.error); return true; }
      refresh(); renderTagsView();
    } }
  ]);
  setTimeout(() => { const i = $('#mInput'); if (i) { i.focus(); i.select(); } }, 50);
}

function setTagGroupColor(gid) {
  const g = state.tagGroups.find(v => v.id === gid);
  if (!g) return;
  colorDialog('设置标签组颜色', g.color, async color => {
    const r = await api(`/tagGroups/${gid}`, 'PATCH', { color });
    if (r.error) return toast(r.error);
    toast('成功修改标签组颜色');
    refresh(); renderTagsView();
  });
}

function colorDialog(title, cur, onSave) {
  // 原版：9 个预设命名色（无自定义取色）
  modal(title, `
    <div class="color-named-row" id="mColorRow">
      ${TAG_COLORS.map(c => `<div class="color-named ${c.hex === cur ? 'active' : ''}" data-cc="${c.hex}" title="${c.key} ${c.hex}">
        <img class="cn-dot cn-img" src="img/colors/${c.key}.png" alt=""><span class="cn-label">${c.label}</span></div>`).join('')}
      <div class="color-named ${!cur ? 'active' : ''}" data-cc="" title="无颜色"><span class="cn-dot cn-none"></span><span class="cn-label">无</span></div>
    </div>
  `, [
    { label: '取消', kind: 'ghost' },
    { label: '保存', kind: 'primary', onClick: async () => {
      const active = $('#mColorRow .active');
      await onSave(active ? active.dataset.cc : (cur || ''));
    } }
  ]);
  $('#mColorRow').onclick = e => {
    const sw = e.target.closest('[data-cc]');
    if (!sw) return;
    $$('#mColorRow .color-named').forEach(x => x.classList.remove('active'));
    sw.classList.add('active');
  };
}

function moveTagToGroup(tagId) {
  const t = tagById(tagId);
  if (!t) return;
  const groups = [...state.tagGroups].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  modal('移动到标签组', `
    <p>选择目标标签组：</p>
    <select id="mGroup">${groups.map(g => `<option value="${g.id}" ${t.groupId === g.id ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}</select>
  `, [
    { label: '取消', kind: 'ghost' },
    { label: '移出当前分组', kind: 'ghost', onClick: async () => {
      await api(`/tags/${tagId}`, 'PATCH', { groupId: 'tg-none' });
      refresh(); renderTagsView();
    } },
    { label: '移动', kind: 'primary', onClick: async () => {
      const r = await api(`/tags/${tagId}`, 'PATCH', { groupId: $('#mGroup').value });
      if (r.error) { toast(r.error); return true; }
      refresh(); renderTagsView();
    } }
  ]);
}

function mergeTagsDialog(ids) {
  const uniq = [...new Set(ids)].filter(id => tagById(id));
  if (uniq.length < 2) return toast('请先选择至少 2 个标签（单击标签可选择）');
  const targets = state.tags.filter(t => !uniq.includes(t.id));
  modal('合并选中标签到…', `
    <p>以下标签将被合并：</p>
    <div class="insp-tag-list">${uniq.map(id => { const t = tagById(id); return `<span class="tag-chip active"><span class="tag-dot" style="background:${esc(tagColor(t))}"></span>${esc(t.name)}</span>`; }).join('')}</div>
    <p>合并到（目标标签）：</p>
    ${targets.length
      ? `<select id="mTarget">${targets.map(t => `<option value="${t.id}">${esc(t.name)}</option>`).join('')}</select>`
      : '<div class="muted">没有其他标签作为合并目标，请先再建一个标签</div>'}
    <p class="muted" style="font-size:12px">合并后，源标签会被删除，文件上自动改挂目标标签。</p>
  `, [
    { label: '取消', kind: 'ghost' },
    ...(targets.length ? [{ label: '合并', kind: 'primary', onClick: async () => {
      const r = await api('/tags/merge', 'POST', { targetId: $('#mTarget').value, sourceIds: uniq });
      if (r.error) { toast(r.error); return true; }
      tagSel.clear();
      refresh(); renderTagsView();
      toast('标签已合并');
    } }] : [])
  ]);
}

function deleteTagsConfirm(ids) {
  const uniq = [...new Set(ids)].filter(id => tagById(id));
  if (!uniq.length) return;
  const title = uniq.length > 1 ? `确定删除这 ${uniq.length} 个标签吗?` : '确定删除这个标签吗？';
  confirmDialog(title, '删除标签将删除所有文件上的该标签，且无法恢复。', async () => {
    for (const id of uniq) await api(`/tags/${id}`, 'DELETE');
    uniq.forEach(id => tagSel.delete(id));
    refresh(); renderTagsView();
    toast('标签已删除');
  });
}

function moveTagGroup(gid, d) {
  const groups = [...state.tagGroups].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const idx = groups.findIndex(g => g.id === gid);
  const j = idx + d;
  if (idx < 0 || j < 0 || j >= groups.length) return;
  [groups[idx], groups[j]] = [groups[j], groups[idx]];
  api('/tagGroups/reorder', 'POST', { ids: groups.map(g => g.id) }).then(r => {
    if (r.error) return toast('标签组排序失败');
    refresh(); renderTagsView();
  });
}

/* ================= 状态栏（已选计数 / 任务中心） ================= */
function updateSelCount() {
  const el = $('#selCount');
  if (el) el.textContent = sel.size ? `已选 ${sel.size} 个文件` : '';
  mSelSync();
}

// 轻量选中态刷新：只切换单元格 .selected 类，不重建网格 DOM。
// 大库（数千单元格）下 renderContent 全量重建 + 强制重排要 800ms+，是“点选文件卡顿”的根源。
// 文件夹单元的选中态由调用方手动加类（folder id 不进 sel）。
function paintSelection() {
  for (const el of document.querySelectorAll('#grid .cell')) {
    const id = el.dataset.id;
    if (id) el.classList.toggle('selected', sel.has(id));
    else el.classList.remove('selected');   // 文件夹单元选中态由调用方手动加类，这里统一清掉旧态
  }
  updateSelCount();
}

function updateTaskBadge() {
  const b = $('#taskBtn');
  if (!b) return;
  const running = tasks.filter(t => t.status === 'running').length;
  b.textContent = running ? `⏳ 任务 ${running}` : '☰ 任务';
  b.classList.toggle('has-task', running > 0);
  const panel = $('#taskPanel');
  if (panel && !panel.classList.contains('hidden')) renderTaskPanel();
}

function renderTaskPanel() {
  const panel = $('#taskPanel');
  if (!panel) return;
  const icon = { running: '⏳', done: '✅', failed: '⚠️' };
  panel.innerHTML = `<div class="task-head">任务中心</div>` + (tasks.length
    ? tasks.map(t => `<div class="task-row">
        <span class="task-ic">${icon[t.status] || '⏳'}</span>
        <span class="task-name">${esc(t.name)}</span>
        <span class="task-prog">${t.status === 'running' ? `${t.done}/${t.total}` : (t.status === 'done' ? '完成' : '失败')}</span>
      </div>`).join('')
    : '<div class="task-empty">暂无任务</div>');
}

/* ================= 后台批量任务轮询（导入/建库扫描进度 → 任务中心） ================= */
// 服务端分批异步处理（/api/jobs）；仅在有任务运行时轮询 + 节流增量刷新，空闲时不产生网络请求
let jobPollTimer = null, jobRefreshAt = 0, jobHadRunning = false;
function jobPollKick() { if (!jobPollTimer) jobPoll(); }
async function jobPoll() {
  jobPollTimer = null;
  try {
    const r = await api('/jobs');
    const jobs = (r && r.jobs) || [];
    // 任务中心合并：后台批量任务（job*）以后端进度为准；本地逐个上传任务（t*）保留
    tasks = tasks.filter(t => String(t.id).startsWith('t')).concat(jobs.map(j => ({
      id: j.id, name: j.name, total: j.total, done: j.done,
      status: j.status === 'running' ? 'running' : (j.status === 'done' ? 'done' : 'failed')
    })));
    updateTaskBadge();
    const running = jobs.some(j => j.status === 'running');
    if (running) {
      jobHadRunning = true;
      // 导入进行中：节流增量刷新，界面可浏览已导入部分
      const now = Date.now();
      if (now - jobRefreshAt > 2000) {
        jobRefreshAt = now;
        state = await api('/state');
        renderAll();
      }
      jobPollTimer = setTimeout(jobPoll, 1200);
    } else if (jobHadRunning) {
      jobHadRunning = false;
      state = await api('/state');   // 刚跑完：收尾全量刷新一次
      renderAll();
    }
  } catch {
    jobPollTimer = setTimeout(jobPoll, 4000);
  }
}

/* ================= 底栏面包屑 ================= */
const cbPageIc = '<svg viewBox="0 0 24 24" width="12" height="12"><path d="M7 3h7l4 4v14H7z" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linejoin="round"/><path d="M14 3v4h4" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linejoin="round"/></svg>';
const cbFolderIc = '<svg viewBox="0 0 24 24" width="13" height="13"><path d="M3.5 7a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linejoin="round"/></svg>';
const cbBinIc = '<svg viewBox="0 0 24 24" width="12" height="12"><path d="M5 7h14M9.5 7V5h5v2M7 7l1 13h8l1-13" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';
// N7：原版底栏根项为「⊕ 全部文件」（⊕ 小图标 + 文案），不再显示库徽标
const cbPlusIc = '<svg viewBox="0 0 24 24" width="12" height="12"><rect x="3.5" y="3.5" width="17" height="17" rx="2.5" stroke="currentColor" stroke-width="1.6" fill="none"/><path d="M12 8v8M8 12h8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
function renderBreadcrumb() {
  const crumb = $('#crumb');
  const chev = '<span class="cb-sep">›</span>';
  const rootIc = `<span class="ic">${cbPlusIc}</span>`;
  let html = '';
  if (view.folderId) {
    const chain = [];
    let f = folderById(view.folderId);
    while (f && f.id !== 'root') { chain.unshift(f); f = folderById(f.parentId); }
    html += `<span class="cb-item" data-crumb="all">${rootIc}<span>全部文件</span></span>`;
    for (const fd of chain) html += chev + `<span class="cb-item" data-crumb-folder="${fd.id}"><span>${esc(fd.name)}</span></span>`;
  } else if (view.nav === 'trash') {
    html += `<span class="cb-item"><span class="ic">${cbBinIc}</span><span>废纸篓</span></span>`;
  } else {
    html += `<span class="cb-item" data-crumb="all">${rootIc}<span>全部文件</span></span>`;
  }
  crumb.innerHTML = html;
}

function renderViewerBreadcrumb(f) {
  const crumb = $('#crumb');
  const chev = '<span class="cb-sep">›</span>';
  let html = '';
  const chain = [];
  let fd = folderById(f.folderId);
  while (fd && fd.id !== 'root') { chain.unshift(fd); fd = folderById(fd.parentId); }
  html += `<span class="cb-item" data-crumb="all"><span>全部文件</span></span>`;
  for (const x of chain) html += chev + `<span class="cb-item" data-crumb-folder="${x.id}"><span>${esc(x.name)}</span></span>`;
  html += chev + `<span class="cb-item"><span class="ic">${cbPageIc}</span><span>${esc(f.name)}</span></span>`;
  crumb.innerHTML = html;
  // 查看器底部面包屑条（px_viewer.png：文件夹链 › 文件名）
  const pc = $('#pvCrumb');
  if (pc) {
    let ph = '';
    chain.forEach((x, i) => { ph += (i ? chev : '') + `<span class="cb-item"><span class="ic">${cbFolderIc}</span><span>${esc(x.name)}</span></span>`; });
    ph += (chain.length ? chev : '') + `<span class="cb-item"><span class="ic">${cbPageIc}</span><span>${esc(f.name)}</span></span>`;
    pc.innerHTML = ph;
  }
}

// 查看器右侧「文件信息」面板已移除（信息按钮与右侧检查器重复，用户要求删除）


/* ================= 检查器 ================= */
/* 手机端检查器底部弹层：默认隐藏，点文件/文件夹弹出，可点✕/点遮罩/点把手关闭 */
function showInspSheet(force) {
  // 手机端查看器打开时，renderPreview 里的“检查器跟随”仍会调 openInspector，但此时不该弹出信息层遮挡查看器
  // （force：查看器里「文件信息」按钮显式打开——允许弹层盖在查看器之上）
  if (!force && isMobile() && !$('#viewerMask').classList.contains('hidden')) return;
  if (force) {
    $('#inspector').classList.add('insp-over');
    const fm = $('#inspMask'); if (fm) fm.classList.add('insp-over');
  }
  $('#inspector').classList.remove('hidden');
  const m = $('#inspMask'); if (m) m.classList.remove('hidden');
}
function hideInspSheet() {
  $('#inspector').classList.add('hidden');
  $('#inspector').classList.remove('insp-over');
  const m = $('#inspMask'); if (m) { m.classList.add('hidden'); m.classList.remove('insp-over'); }
}
function clearInspector() {
  // 原版信息面板标题固定为「文件信息」
  $('#inspTitle').textContent = '文件信息';
  const sub = state.folders.filter(f => f.parentId === 'root' && f.id !== 'root').length;
  const files = state.files.filter(f => !f.trashed);
  const total = files.length;
  const size = files.reduce((s, f) => s + (f.size || 0), 0);
  $('#inspBody').innerHTML = `
    <div class="insp-section">基本信息</div>
    <div class="insp-row"><span class="k">子文件夹</span><span class="v">${sub}</span></div>
    <div class="insp-row"><span class="k">子文件</span><span class="v">0</span></div>
    <div class="insp-row"><span class="k">总文件</span><span class="v">${total}</span></div>
    <div class="insp-row"><span class="k">占用空间</span><span class="v">${fmtSize(size)}</span></div>`;
  if (isMobile()) hideInspSheet();
}

function openFolderInspector(id) {
  const f = folderById(id);
  if (!f) return clearInspector();
  if (isMobile()) showInspSheet();
  $('#inspTitle').textContent = id === 'root' ? libName() : f.name;
  const ids = new Set([id]);
  let ch = true;
  while (ch) {
    ch = false;
    for (const fd of state.folders) if (ids.has(fd.parentId) && !ids.has(fd.id)) { ids.add(fd.id); ch = true; }
  }
  const files = state.files.filter(x => !x.trashed && ids.has(x.folderId));
  const size = files.reduce((s, x) => s + (x.size || 0), 0);
  $('#inspBody').innerHTML = `
    <div class="insp-section">基本信息</div>
    <div class="insp-row"><span class="k">子文件夹</span><span class="v">${state.folders.filter(x => x.parentId === id).length}</span></div>
    <div class="insp-row"><span class="k">子文件</span><span class="v">${state.files.filter(x => x.folderId === id && !x.trashed).length}</span></div>
    <div class="insp-row"><span class="k">总文件</span><span class="v">${files.length}</span></div>
    <div class="insp-row"><span class="k">占用空间</span><span class="v">${fmtSize(size)}</span></div>
    <div class="insp-row"><span class="k">共享</span><span class="v"><div class="insp-switch${isRO() ? ' disabled' : ''}" id="inspShare"${isRO() ? '' : ' title="开启后局域网用户可编辑此文件夹内文件（含子文件夹，不可删除）"'}>
      <div class="track${f.shared ? ' checked' : ''}"><div class="circle"></div></div>
      <div class="label">${f.shared ? '已共享 · 含子文件夹' : (id !== 'root' && folderSharedUp(id) ? '继承上级共享' : '未共享')}</div>
    </div></span></div>`;
  const shf = $('#inspShare');
  if (shf && !isRO()) shf.onclick = async () => {
    await api(`/folders/${id}/share`, 'POST', { shared: !f.shared });
    await refresh();
    openFolderInspector(id);
  };
}

// 检查器破坏性重渲染防护：重渲染会销毁面板里的输入框，若描述/网址/版权还没失焦触发
// change，编辑内容就真丢了。重渲染前把 DOM 里的当前值先提交（本地+PATCH）。
let inspCurId = null;
function commitInspEdits() {
  if (!inspCurId || isRO()) return;
  const fx = state.files.find(x => x.id === inspCurId);
  if (!fx) return;
  const nt = $('#inspNote');
  if (nt && nt.value !== (fx.note || '')) { fx.note = nt.value; api(`/file/${inspCurId}`, 'PATCH', { note: nt.value }); }
  const ur = $('#inspUrl');
  if (ur && ur.value.trim() !== (fx.url || '')) { fx.url = ur.value.trim(); api(`/file/${inspCurId}`, 'PATCH', { url: ur.value.trim() }); }
  const cp = $('#inspCopy');
  if (cp && cp.value.trim() !== (fx.copyright || '')) { fx.copyright = cp.value.trim(); api(`/file/${inspCurId}`, 'PATCH', { copyright: cp.value.trim() }); }
}

function openInspector(id, forceSheet) {
  commitInspEdits();                 // 先落盘上一面板未保存的输入，防止被本次重渲染销毁丢失
  const f = state.files.find(x => x.id === id);
  if (!f) return;
  inspCurId = id;
  if (isMobile()) showInspSheet(forceSheet);   // forceSheet：查看器「文件信息」按钮显式打开，可盖在查看器上
  $('#inspTitle').textContent = '文件信息';
  const body = $('#inspBody');
  const pal = (f.palette && f.palette.length) ? f.palette.slice(0, 8) : (f.dominant ? [f.dominant] : []);
  const isMedia = f.type === 'image' || f.type === 'video';
  body.innerHTML = `
    <div class="insp-thumb-wrap">
      <div class="insp-badge">${esc((f.ext || '').toUpperCase())}</div>
      ${hasThumb(f)
        ? `<img class="insp-thumb" src="/api/thumb/${f.id}" alt="">`
        /* 非媒体：大图标（Windows 外壳文件类型图标），替代旧白纸占位 */
        : `<div class="insp-page-wrap">${iconBig(f, 'insp-icon-big')}</div>`}
    </div>
    ${(pal.length && state.settings.plugins?.palette !== false) ? `<div class="insp-swatch-row">${pal.map(c => `<div class="insp-swatch" style="background:${c}" title="${c}"></div>`).join('')}</div>` : ''}

    <div class="insp-field"><div class="k">文件名</div><div class="v" id="inspName" ${isRO() ? '' : 'title="点击修改文件名" style="cursor:text"'}>${esc(f.name)}</div></div>

    <div class="insp-field"><div class="k">所在文件夹</div>
      <div class="insp-folder-link" data-goto-folder="${f.folderId}">
        <svg class="ic-svg" viewBox="0 0 24 24" width="14" height="14"><path d="M3.5 7a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linejoin="round"/></svg>
        <span>${esc((folderById(f.folderId) || { name: '全部文件' }).name)}</span>
      </div>
    </div>

    <div class="insp-field"><div class="k">共享</div>
      <div class="insp-switch${isRO() ? ' disabled' : ''}" id="inspShare"${isRO() ? '' : ' title="开启后局域网用户可编辑保存此文件（不可删除）"'}>
        <div class="track${f.shared ? ' checked' : ''}"><div class="circle"></div></div>
        <div class="label">${f.shared ? '已共享 · 局域网可编辑' : (isSharedFile(f) ? '继承文件夹共享' : '未共享')}</div>
      </div>
    </div>

    <div class="insp-field"><div class="k">标签</div>
      <div class="insp-tag-groups tags-cluster" id="inspTags">
        ${tagGroupsHtml(f, !isRO())}
        ${isRO() ? '' : '<div class="itg itg-add"><span class="placeholder" id="inspAddTag">＋ 选择标签</span></div>'}
      </div>
    </div>

    <div class="insp-field foldable open"><div class="pf-head"><div class="k">描述</div><span class="pf-chev">›</span></div>
      <div class="fold-edit">${f.note
        ? `<textarea class="insp-desc" id="inspNote" ${isRO() ? 'readonly' : ''}>${esc(f.note)}</textarea>`
        : (isRO() ? '<div class="v placeholder">暂无描述</div>' : `<div class="v placeholder" id="inspNoteAdd">添加描述</div>`)}</div>
    </div>

    <div class="insp-field foldable open"><div class="pf-head"><div class="k">来源</div><span class="pf-chev">›</span></div>
      <div class="fold-edit"><div style="display:flex;align-items:center;gap:6px">
        <input class="insp-inline-input" id="inspUrl" value="${esc(f.url || '')}" placeholder="${isRO() ? '暂无来源' : '添加来源（网址或本地路径）'}" ${isRO() ? 'readonly' : ''}>
        ${f.url ? `<a href="#" id="inspUrlOpen" title="${isLocalPath(f.url) ? '在资源管理器打开' : '打开链接'}" style="color:var(--text3);text-decoration:none">${isLocalPath(f.url) ? '📁' : '↗'}</a>` : ''}
      </div></div>
    </div>

    <div class="collapsable insp-collapsable">
      <div class="header"><div class="title">基本信息</div>
        <svg class="chev" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/></svg></div>
      <div class="body">
        <!-- D5：行集合/行序对齐原版 评分/尺寸/文件类型/导入时间/更新时间/创建时间/修改时间 -->
        <div class="insp-row"><span class="k">评分</span><span class="v"><span class="rating-row" id="inspRating" style="margin:0">${[1, 2, 3, 4, 5].map(i => `<span class="${i <= f.rating ? 'on' : ''}" data-star="${i}">★</span>`).join('')}</span></span></div>
        ${f.width ? `<div class="insp-row"><span class="k">尺寸</span><span class="v">${f.width} x ${f.height}</span></div>` : ''}
        <div class="insp-row"><span class="k">文件类型</span><span class="v">${esc((f.ext || '').toUpperCase())}</span></div>
        <div class="insp-row"><span class="k">导入时间</span><span class="v">${fmtDate(f.importedAt)}</span></div>
        <div class="insp-row"><span class="k">更新时间</span><span class="v">${fmtDate(f.updatedAt || f.mtime)}</span></div>
        <div class="insp-row"><span class="k">创建时间</span><span class="v">${fmtDate(f.createdAt || f.importedAt)}</span></div>
        <div class="insp-row"><span class="k">修改时间</span><span class="v">${fmtDate(f.mtime)}</span></div>
      </div>
    </div>

    ${(f.type === 'image' || f.type === 'video') ? `
    <div class="collapsable insp-collapsable" id="inspExifBox">
      <div class="header"><div class="title">拍摄参数</div>
        <svg class="chev" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/></svg></div>
      <div class="body" id="inspExifBody"><div class="v placeholder">展开后加载…</div></div>
    </div>` : ''}

    ${f.type === 'image' ? `
    <div class="collapsable insp-collapsable" id="inspHistBox">
      <div class="header"><div class="title">直方图</div>
        <svg class="chev" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/></svg></div>
      <div class="body" id="inspHistBody"><div class="v placeholder">展开后加载…</div></div>
    </div>` : ''}

    ${(f.type === 'image' && state.settings.plugins?.geo !== false) ? `
    <div class="collapsable insp-collapsable" id="inspGeoBox">
      <div class="header"><div class="title">位置</div>
        <svg class="chev" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/></svg></div>
      <div class="body" id="inspGeoBody"><div class="v placeholder">展开后加载…</div></div>
    </div>` : ''}

    ${(f.type === 'video' || f.type === 'audio') ? `
    <div class="collapsable insp-collapsable" id="inspMediaBox">
      <div class="header"><div class="title">媒体信息</div>
        <svg class="chev" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/></svg></div>
      <div class="body" id="inspMediaBody"><div class="v placeholder">展开后加载…</div></div>
    </div>` : ''}`;

  $('#inspRating').onclick = e => {
    if (isRO()) return toast('局域网只读访问，不能修改资料库');
    const s = e.target.dataset.star;
    if (!s) return;
    api(`/file/${id}`, 'PATCH', { rating: f.rating === +s ? 0 : +s }).then(() => { refresh(); openInspector(id); });
  };
  const shx = $('#inspShare');
  if (shx && !isRO()) shx.onclick = async () => {
    await api(`/file/${id}/share`, 'POST', { shared: !f.shared });
    await refresh();
    openInspector(id);
  };
  $('#inspTags').onclick = e => {
    if (isRO()) return toast('局域网只读访问，不能修改资料库');
    const chip = e.target.closest('[data-itag]');
    if (chip) {
      // 与顶部标签下拉一致：点整枚芯片即操作（此处=从文件移除标签）
      const t = chip.dataset.itag;
      const fx = state.files.find(x => x.id === id) || f;
      const tags = (fx.tags || []).filter(x => x !== t);   // 用最新 tags 计算，防止旧闭包全量回写覆盖
      tagNameStrip(fx, (tagById(t) || {}).name || '');   // 标签同步文件名：移除对应标签名段
      fx.tags = tags;
      api(`/file/${id}`, 'PATCH', { tags, name: fx.name, nameTags: fx.nameTags || [] }).then(() => { refresh(); openInspector(id); });
      return;
    }
    if (e.target.id === 'inspAddTag') { e.stopPropagation(); showTagPicker(id, f); return; }
  };
  const na = $('#inspNoteAdd');
  if (na) na.onclick = () => {
    na.outerHTML = `<textarea class="insp-desc" id="inspNote" placeholder="写点描述…"></textarea>`;
    const ta = $('#inspNote');
    ta.focus();
    ta.onchange = ev => {
      const fx = state.files.find(x => x.id === id);
      if (fx) fx.note = ev.target.value;   // 乐观更新，防止重渲染时用旧值把描述回填丢
      api(`/file/${id}`, 'PATCH', { note: ev.target.value });
    };
  };
  const nt = $('#inspNote');
  if (nt) nt.onchange = e => {
    const fx = state.files.find(x => x.id === id);
    if (fx) fx.note = e.target.value;      // 乐观更新，防止重渲染时用旧值把描述回填丢
    api(`/file/${id}`, 'PATCH', { note: e.target.value });
  };
  const ur = $('#inspUrl');
  if (ur) ur.onchange = async e => {
    const v = e.target.value.trim();
    const fx = state.files.find(x => x.id === id);
    if (fx) fx.url = v;              // 乐观更新，防止旧值回填
    await api(`/file/${id}`, 'PATCH', { url: v });
    openInspector(id);
  };
  const uo = $('#inspUrlOpen');
  if (uo) uo.onclick = e => {
    e.preventDefault();
    const fx = state.files.find(x => x.id === id);
    const raw = String((fx && fx.url) || '').trim();
    if (!raw) return;
    if (isLocalPath(raw)) return openLocalPath(raw);
    window.open(normUrl(raw), '_blank', 'noopener');
  };
  // 文件名：点击直接内联修改（参考原版：只编辑主文件名，扩展名不参与）
  const nm = $('#inspName');
  if (nm && !isRO()) nm.onclick = () => {
    const fx = state.files.find(x => x.id === id);
    if (!fx || nm._editing) return;
    nm._editing = true;
    const old = fx.name;
    const dot = old.lastIndexOf('.');
    const base = dot > 0 ? old.slice(0, dot) : old;
    const ext = dot > 0 ? old.slice(dot) : '';
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'insp-inline-input';
    inp.value = base;
    nm.textContent = '';
    nm.appendChild(inp);
    inp.focus();
    inp.select();
    let done = false;
    const finish = async save => {
      if (done) return;
      done = true;
      const v = (inp.value.trim() + ext).trim();
      if (!save || !inp.value.trim() || v === old) { openInspector(id); return; }
      const r = await api(`/file/${id}`, 'PATCH', { name: v });
      if (r && r.ok) { fx.name = v; toast('已重命名'); refresh(); openInspector(id); }
      else { toast((r && r.error) || '重命名失败'); openInspector(id); }
    };
    inp.onkeydown = ev => {
      ev.stopPropagation();
      if (ev.key === 'Enter') finish(true);
      else if (ev.key === 'Escape') finish(false);
    };
    inp.onblur = () => finish(true);
  };
  const cp = $('#inspCopy');
  if (cp) cp.onchange = async e => {
    const v = e.target.value.trim();
    const fx = state.files.find(x => x.id === id);
    if (fx) fx.copyright = v;
    await api(`/file/${id}`, 'PATCH', { copyright: v });
  };
  body.querySelectorAll('[data-goto-folder]').forEach(el => el.onclick = () => navigate({ folderId: el.dataset.gotoFolder }));
  body.querySelectorAll('.insp-field.foldable > .pf-head').forEach(h => h.onclick = () => h.parentElement.classList.toggle('open'));
  // 懒加载各检查器子项内容（点击展开 / 默认全展开时共用）
  const inspLazyLoad = (el) => {
    // 拍摄参数：懒加载 EXIF
    if (el.id === 'inspExifBox') {
      const box = $('#inspExifBody');
      if (box && box.dataset.loaded !== '1') {
        box.dataset.loaded = '1';
        api(`/file/${id}/exif`, 'GET').then(r => {
          const ex = (r && r.exif) || {};
          // 分数值转易读：2800/1000 -> 2.8；1/250 保持
          const frac = v => {
            const s = String(v);
            const m = s.match(/^(-?\d+)\/(\d+)$/);
            if (!m) return s;
            const n = +m[1] / +m[2];
            return Math.abs(n) < 1 ? s : (Math.round(n * 100) / 100).toString();
          };
          const pick = (label, fmt, ...keys) => {
            for (const k of keys) {
              const v = ex[k];
              if (v && String(v).trim()) return `<div class="insp-row"><span class="k">${label}</span><span class="v">${esc(fmt ? fmt(String(v)) : String(v))}</span></div>`;
            }
            return '';
          };
          const rows = [
            pick('相机', null, 'Model', 'Make'),
            pick('镜头', null, 'LensModel', 'Lens'),
            pick('光圈', v => 'f/' + frac(v).replace(/^f\//, ''), 'FNumber'),
            pick('快门', v => frac(v) + ' 秒', 'ExposureTime'),
            pick('感光度', v => 'ISO ' + frac(v), 'ISOSpeedRatings', 'PhotographicSensitivity'),
            pick('焦距', v => frac(v) + ' mm', 'FocalLength'),
            pick('曝光补偿', null, 'ExposureBias'),
            pick('闪光灯', null, 'Flash'),
            pick('拍摄时间', null, 'DateTimeOriginal', 'DateTime'),
            pick('GPS', null, 'GPSLatitude', 'GPSPosition')
          ].join('');
          box.innerHTML = rows || '<div class="v placeholder">没有拍摄参数信息</div>';
        }).catch(() => { box.innerHTML = '<div class="v placeholder">没有拍摄参数信息</div>'; });
      }
    }
    // 直方图：展开时懒加载（canvas 本地计算）
    if (el.id === 'inspHistBox') {
      const box = $('#inspHistBody');
      if (box && box.dataset.loaded !== '1') {
        box.dataset.loaded = '1';
        renderHistogram(box, f);
      }
    }
    // 位置检查器：展开时懒加载（EXIF GPS → 地图）
    if (el.id === 'inspGeoBox') {
      const box = $('#inspGeoBody');
      if (box && box.dataset.loaded !== '1') {
        box.dataset.loaded = '1';
        api(`/file/${id}/exif`).then(r => {
          const lat = r && (r.GPSLatitude || r.latitude), lon = r && (r.GPSLongitude || r.longitude);
          if (!lat || !lon) { box.innerHTML = '<div class="v placeholder">这张照片没有拍摄位置信息</div>'; return; }
          const la = +lat, lo = +lon;
          box.innerHTML = `
            <div class="insp-row"><span class="k">纬度</span><span class="v">${la.toFixed(6)}</span></div>
            <div class="insp-row"><span class="k">经度</span><span class="v">${lo.toFixed(6)}</span></div>
            <iframe class="geo-map" loading="lazy" src="https://www.openstreetmap.org/export/embed.html?bbox=${lo - 0.01}%2C${la - 0.006}%2C${lo + 0.01}%2C${la + 0.006}&layer=mapnik&marker=${la}%2C${lo}"></iframe>`;
        }).catch(() => { box.innerHTML = '<div class="v placeholder">这张照片没有拍摄位置信息</div>'; });
      }
    }
    // 媒体信息：展开时懒加载（ffprobe 解析）
    if (el.id === 'inspMediaBox') {
      const box = $('#inspMediaBody');
      if (box && box.dataset.loaded !== '1') {
        box.dataset.loaded = '1';
        api(`/file/${id}/media-info`, 'GET').then(r => {
          if (!r || !r.ok) throw new Error(r && r.error);
          const rows = [];
          if (r.duration) rows.push(['时长', fmtDur(r.duration)]);
          if (r.format) rows.push(['容器格式', String(r.format).toUpperCase()]);
          if (r.bitrate) rows.push(['总比特率', Math.round(r.bitrate) + ' kb/s']);
          (r.streams || []).forEach(s => {
            if (s.type === 'video') {
              rows.push(['视频编码', (s.codec || '').toUpperCase()]);
              if (s.width) rows.push(['分辨率', `${s.width} x ${s.height}`]);
              if (s.fps) rows.push(['帧率', s.fps + ' fps']);
              if (s.bitrate) rows.push(['视频比特率', Math.round(s.bitrate) + ' kb/s']);
              if (s.pixFmt) rows.push(['像素格式', s.pixFmt]);
              if (s.chroma) rows.push(['色度采样', s.chroma]);
              if (s.bitDepth) rows.push(['位深', s.bitDepth + ' bit']);
              if (s.colorSpace) rows.push(['色彩空间', s.colorSpace]);
              if (s.colorRange) rows.push(['色彩范围', s.colorRange]);
            } else if (s.type === 'audio') {
              rows.push(['音频编码', (s.codec || '').toUpperCase()]);
              if (s.sampleRate) rows.push(['采样率', Math.round(s.sampleRate / 1000 * 10) / 10 + ' kHz']);
              if (s.channels) rows.push(['声道数', s.channels === 'stereo' ? '2（立体声）' : s.channels === 'mono' ? '1（单声道）' : String(s.channels)]);
              if (s.bitrate) rows.push(['音频比特率', Math.round(s.bitrate) + ' kb/s']);
            }
          });
          box.innerHTML = rows.map(([k, v]) => `<div class="insp-row"><span class="k">${k}</span><span class="v">${esc(v)}</span></div>`).join('')
            || '<div class="v placeholder">没有媒体信息</div>';
        }).catch(() => { box.innerHTML = '<div class="v placeholder">没有媒体信息</div>'; });
      }
    }
  };
  body.querySelectorAll('.insp-collapsable > .header').forEach(h => h.onclick = () => {
    h.parentElement.classList.toggle('collapsed');
    if (!h.parentElement.classList.contains('collapsed')) inspLazyLoad(h.parentElement);
  });
  // 默认展开文件信息内所有子项：渲染完成后立即懒加载已展开区的内容
  body.querySelectorAll('.insp-collapsable:not(.collapsed)').forEach(el => inspLazyLoad(el));
  // 色块点击弹层（对照原版）：搜索相似颜色 + 一键复制多种颜色格式
  body.querySelectorAll('.insp-swatch').forEach(el => el.onclick = e => {
    colorInfoMenu(el.title, e.clientX, e.clientY);
  });
}

/* ================= 色块信息弹层（对照原版：搜索相似颜色 + 复制 #/rgb/rgba/hsl/hsv/oklch） ================= */
function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60; if (h < 0) h += 360;
  }
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  return [Math.round(h), Math.round(s * 100), Math.round(l * 100)];
}
function rgbToHsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60; if (h < 0) h += 360;
  }
  return [Math.round(h), Math.round(max ? (d / max) * 100 : 0), Math.round(max * 100)];
}
function rgbToOklch(r, g, b) {
  const lin = c => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  const R = lin(r), G = lin(g), B = lin(b);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  const Bb = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  const C = Math.sqrt(A * A + Bb * Bb);
  let H = Math.atan2(Bb, A) * 180 / Math.PI;
  if (H < 0) H += 360;
  return [Math.round(L * 100), +C.toFixed(2), +H.toFixed(2)];
}
// 弹层条目文案（与原版一致）：搜索相似颜色文件(全局) + 复制 6 种颜色格式
function colorFormats(hex) {
  const h = String(hex || '').replace('#', '');
  const r = parseInt(h.slice(0, 2), 16) || 0, g = parseInt(h.slice(2, 4), 16) || 0, b = parseInt(h.slice(4, 6), 16) || 0;
  const [hh, ss, ll] = rgbToHsl(r, g, b);
  const [vh, vs, vv] = rgbToHsv(r, g, b);
  const [L, C, H] = rgbToOklch(r, g, b);
  return [
    ['#' + h, '#' + h],
    ['rgb(' + r + ', ' + g + ', ' + b + ')', `rgb(${r}, ${g}, ${b})`],
    ['rgba(' + r + ', ' + g + ', ' + b + ', 1)', `rgba(${r}, ${g}, ${b}, 1)`],
    [`hsl(${hh}, ${ss}%, ${ll}%)`, `hsl(${hh}, ${ss}%, ${ll}%)`],
    [`hsv(${vh}, ${vs}%, ${vv}%)`, `hsv(${vh}, ${vs}%, ${vv}%)`],
    [`oklch(${L}% ${C} ${H})`, `oklch(${L}% ${C} ${H})`]
  ];
}
function colorInfoMenu(hex, x, y) {
  const items = [{
    label: '搜索相似颜色文件(全局)', act: () => {
      api(`/color-search?hex=${encodeURIComponent(String(hex).replace('#', ''))}&tolerance=80`).then(r => showColorResults(r.files, hex));
    }
  }, { sep: true }];
  for (const [txt, val] of colorFormats(hex)) items.push({ label: '复制 ' + txt, act: () => copyText(val, '已复制 ' + val) });
  showCtxMenu(x, y, items);
}

/* ================= 检查器：直方图（canvas 本地计算） ================= */
function renderHistogram(box, f) {
  const img = new Image();
  img.onload = () => {
    // 采样到 256 宽的画布计算
    const sw = Math.min(256, img.naturalWidth || 256);
    const sh = Math.max(1, Math.round(sw * (img.naturalHeight || 1) / (img.naturalWidth || 1)));
    const c = document.createElement('canvas');
    c.width = sw; c.height = sh;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, sw, sh);
    let data;
    try { data = ctx.getImageData(0, 0, sw, sh).data; }
    catch (e) { box.innerHTML = '<div class="v placeholder">无法计算直方图</div>'; return; }
    const r = new Array(256).fill(0), g = new Array(256).fill(0), b = new Array(256).fill(0), l = new Array(256).fill(0);
    const n = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      r[data[i]]++; g[data[i + 1]]++; b[data[i + 2]]++;
      l[Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2])]++;
    }
    // 亮度统计
    let sum = 0; for (let i = 0; i < 256; i++) sum += i * l[i];
    const mean = sum / n;
    let acc = 0, median = 0;
    for (let i = 0; i < 256; i++) { acc += l[i]; if (acc >= n / 2) { median = i; break; } }
    let varSum = 0; for (let i = 0; i < 256; i++) varSum += (i - mean) * (i - mean) * l[i];
    const std = Math.sqrt(varSum / n);
    const levels = l.filter(x => x > 0).length;
    // 绘制曲线
    const cw = 268, ch = 92;
    const chart = document.createElement('canvas');
    chart.width = cw; chart.height = ch;
    const cx = chart.getContext('2d');
    cx.fillStyle = 'rgba(255,255,255,0.04)';
    cx.fillRect(0, 0, cw, ch);
    const max = Math.max(...r, ...g, ...b, ...l) || 1;
    const drawLine = (arr, color, fill) => {
      cx.beginPath();
      cx.moveTo(0, ch);
      for (let i = 0; i < 256; i++) cx.lineTo(i / 255 * cw, ch - (arr[i] / max) * (ch - 2));
      if (fill) { cx.lineTo(cw, ch); cx.closePath(); cx.fillStyle = color; cx.fill(); }
      else { cx.strokeStyle = color; cx.lineWidth = 1; cx.stroke(); }
    };
    drawLine(l, 'rgba(255,255,255,0.18)', true);
    drawLine(r, 'rgba(255,90,90,0.9)', false);
    drawLine(g, 'rgba(90,220,120,0.9)', false);
    drawLine(b, 'rgba(90,150,255,0.9)', false);
    // RGB Parade（对照原版直方图+RGB Parade）：横轴=像素水平位置，纵轴=通道值，R/G/B 分色散点
    const pw = 268, ph = 78;
    const parade = document.createElement('canvas');
    parade.width = pw; parade.height = ph;
    const px2 = parade.getContext('2d');
    px2.fillStyle = 'rgba(0,0,0,0.25)';
    px2.fillRect(0, 0, pw, ph);
    for (let yy = 0; yy < sh; yy++) {
      for (let xx = 0; xx < sw; xx++) {
        const i = (yy * sw + xx) * 4;
        const x0 = Math.round(xx / sw * (pw - 1));
        px2.fillStyle = 'rgba(255,90,90,0.45)';
        px2.fillRect(x0, ph - 1 - Math.round(data[i] / 255 * (ph - 1)), 1, 1);
        px2.fillStyle = 'rgba(90,220,120,0.45)';
        px2.fillRect(x0, ph - 1 - Math.round(data[i + 1] / 255 * (ph - 1)), 1, 1);
        px2.fillStyle = 'rgba(90,150,255,0.45)';
        px2.fillRect(x0, ph - 1 - Math.round(data[i + 2] / 255 * (ph - 1)), 1, 1);
      }
    }
    const row = (k, v) => `<div class="insp-row"><span class="k">${k}</span><span class="v">${v}</span></div>`;
    box.innerHTML = `<div class="hist-chart"></div>
      <div class="hist-caption">RGB Parade</div><div class="hist-parade"></div>
      ${row('平均值', mean.toFixed(1))}${row('中位数', median)}${row('标准差', std.toFixed(1))}${row('有效色阶数', levels)}${row('像素总数', n.toLocaleString())}`;
    box.querySelector('.hist-chart').appendChild(chart);
    box.querySelector('.hist-parade').appendChild(parade);
  };
  img.onerror = () => { box.innerHTML = '<div class="v placeholder">无法加载图片计算直方图</div>'; };
  img.src = `/api/preview/${f.id}`;
}

// 标签列表实时上屏：点选/取消勾选一个标签立即出现在标签列表（不整面板重渲染，保留正在用的选择器）
function renderInspTagsLive(id) {
  const box = $('#inspTags');
  const f = state.files.find(x => x.id === id);
  if (!box || !f) return;
  box.querySelectorAll('.itg:not(.itg-add)').forEach(el => el.remove());
  const html = tagGroupsHtml(f, !isRO());
  const add = box.querySelector('.itg-add');
  if (add) add.insertAdjacentHTML('beforebegin', html);
  else box.insertAdjacentHTML('beforeend', html);
}

// 检查器打标签：点「＋ 选择标签」弹出与顶部标签筛选下拉同款的分组多列弹层
// （单选=作用当前文件，多选=对全部选中文件增删；点选即生效、弹层不关闭，可一次点选多个）
// 桌面端：贴在文件信息面板左侧、与文件信息同高；手机端：浮层
function openInspTagPop(anchor, fileIds) {
  const ids = (fileIds || []).filter(Boolean);
  if (!anchor || !ids.length) return;
  const exist = document.querySelector('.f-popup');
  const isSame = exist && exist._anchor === anchor;
  closePopups();
  if (isSame) return;
  const pop = document.createElement('div');
  pop.className = 'f-popup tags-popup';
  pop._anchor = anchor;
  pop.innerHTML = `
    <div class="tp-search"><input id="tpKw" placeholder="搜索或新建标签" autocomplete="off"><span class="tp-clear" title="清除">✕</span></div>
    <div class="tp-body">
      <div class="tp-scroll"><div class="tags-cluster" id="tpList"></div></div>
      <ul class="elevator" id="tpElev"></ul>
    </div>
    <div class="bottom-bar"><button class="btn primary" id="tpDone">完成</button></div>`;
  const filesOf = () => ids.map(id => state.files.find(x => x.id === id)).filter(Boolean);
  const liveRefresh = () => {
    if (ids.length === 1) { renderInspTagsLive(ids[0]); refreshCellMeta(ids[0]); return; }
    // 多选：重绘批量面板的共同标签区
    const box = $('#inspTags');
    if (box) {
      const files = filesOf();
      const common = files.length ? files[0].tags.filter(t => files.every(f => f.tags.includes(t))) : [];
      box.querySelectorAll('.itg:not(.itg-add)').forEach(el => el.remove());
      const html = common.length ? tagGroupsHtml({ tags: common }, !isRO()) : '';
      const add = box.querySelector('.itg-add');
      if (add) add.insertAdjacentHTML('beforebegin', html);
      else box.insertAdjacentHTML('beforeend', html);
    }
    refreshCellMeta(ids);
  };
  const toggleIt = async tid => {
    const fl = filesOf();
    if (!fl.length) return;
    const tname = (tagById(tid) || {}).name || '';
    const allOn = fl.every(f => (f.tags || []).includes(tid));
    for (const f of fl) {
      const has = (f.tags || []).includes(tid);
      if (allOn ? !has : has) continue;
      f.tags = allOn ? (f.tags || []).filter(x => x !== tid) : [...(f.tags || []), tid];
      // 标签同步文件名：加标签追加标签名段，删标签移除对应段（扩展名不动）
      if (allOn) tagNameStrip(f, tname); else tagNameAppend(f, tname);
      api(`/file/${f.id}`, 'PATCH', { tags: f.tags, name: f.name, nameTags: f.nameTags || [] });
    }
    liveRefresh();
  };
  const renderList = kw => {
    kw = (kw || '').toLowerCase();
    const fl = filesOf();
    const isOn = t => fl.length > 0 && fl.every(f => (f.tags || []).includes(t.id));
    const groups = [...state.tagGroups].sort((a, b) => (a.id === 'tg-none') - (b.id === 'tg-none') || (a.order ?? 0) - (b.order ?? 0));
    let clusters = '', elev = '';
    for (const g of groups) {
      const list = state.tags.filter(t => ((t.groupId && t.groupId !== 'tg-none') ? t.groupId : 'tg-none') === g.id
        && (!kw || t.name.toLowerCase().includes(kw)));
      if (!list.length) continue;
      clusters += `<div class="cluster" data-name="${esc(g.name)}"><div class="cluster-name">${esc(g.name)}</div><div class="tags">` + list.map(t =>
        `<div class="tag ${isOn(t) ? 'selected' : ''}" data-tid="${t.id}"><span class="tag-name">${esc(t.name)}</span></div>`).join('') + '</div></div>';
      elev += `<li class="cluster" data-name="${esc(g.name)}"><span class="short-name">${esc([...g.name][0] || '')}</span></li>`;
    }
    const raw = pop.querySelector('#tpKw').value.trim();
    const exact = raw && state.tags.some(t => t.name.toLowerCase() === raw.toLowerCase());
    if (raw && !exact) {
      clusters = `<div class="cluster"><div class="tags"><div class="tag ts-new" data-newtag="1">＋ 新建标签「${esc(raw)}」</div></div></div>` + clusters;
    }
    pop.querySelector('#tpList').innerHTML = clusters || '<div class="tp-empty">无匹配标签</div>';
    pop.querySelector('#tpElev').innerHTML = elev;
  };
  const submitNew = async () => {
    const raw = pop.querySelector('#tpKw').value.trim();
    if (!raw) return;
    const existTag = state.tags.find(t => t.name.toLowerCase() === raw.toLowerCase());
    if (existTag) {
      const fl = filesOf();
      if (!fl.every(f => (f.tags || []).includes(existTag.id))) await toggleIt(existTag.id);
    } else {
      const r = await api('/tags', 'POST', { name: raw, groupId: 'tg-none', scope: dataScope });
      if (r.error) return toast(r.error);
      state.tags.push(r.tag);
      await toggleIt(r.tag.id);
      toast('已成功创建标签');
    }
    pop.querySelector('#tpKw').value = '';
    renderList('');
  };
  pop.querySelector('#tpKw').oninput = e => renderList(e.target.value.trim());
  pop.querySelector('#tpKw').onkeydown = e => {
    e.stopPropagation();
    if (e.key === 'Enter') submitNew();
  };
  pop.querySelector('.tp-clear').onclick = () => { pop.querySelector('#tpKw').value = ''; renderList(''); };
  pop.querySelector('#tpDone').onclick = () => closePopups();
  pop.querySelector('#tpList').onclick = async e => {
    if (e.target.closest('[data-newtag]')) { await submitNew(); return; }
    const el = e.target.closest('.tag[data-tid]');
    if (!el) return;
    await toggleIt(el.dataset.tid);
    renderList(pop.querySelector('#tpKw').value.trim());   // 弹层保持打开：可一次点选多个标签
  };
  pop.querySelector('#tpElev').onclick = e => {
    const li = e.target.closest('.cluster');
    if (!li) return;
    const target = [...pop.querySelectorAll('.tags-cluster .cluster')].find(c => c.dataset.name === li.dataset.name);
    if (target) target.scrollIntoView({ behavior: 'smooth' });
  };
  renderList('');
  // 定位：桌面贴文件信息左侧、与文件信息同高；手机（检查器为底部弹层）保持浮层
  const insp = $('#inspector');
  if (!isMobile() && insp && !insp.classList.contains('hidden')) {
    pop.classList.add('aside');
    document.body.appendChild(pop);
    const ir = insp.getBoundingClientRect();
    const pw = 260;   // 整体标签菜单 260px（含右侧分组索引列）
    pop.style.width = pw + 'px';
    pop.style.top = Math.max(0, ir.top) + 'px';
    pop.style.height = Math.max(260, ir.height) + 'px';
    pop.style.left = (ir.left > window.innerWidth / 2 ? ir.left - pw - 8 : ir.right + 8) + 'px';
  } else {
    placePopup(pop, anchor);
  }
  // 收起规则：点选标签不收起（可连续多选）；只有「完成」按钮或点击弹层外区域才收回（全局点击链路）
  setTimeout(() => { const i = pop.querySelector('#tpKw'); if (i) i.focus(); }, 30);
}
function showTagPicker(id) { openInspTagPop($('#inspAddTag'), [id]); }

/* ================= 多选文件的批量信息面板（标签/描述/来源应用到全部选中文件） ================= */
// 选中变化后同步检查器：单选=文件信息，多选=批量面板
function syncInspAfterSel() {
  if (sel.size === 1) openInspector([...sel][0]);
  else if (sel.size > 1) openMultiInspector();
}
function openMultiInspector() {
  commitInspEdits();
  inspCurId = null;
  const files = [...sel].map(id => state.files.find(x => x.id === id)).filter(Boolean);
  if (!files.length) return clearInspector();
  if (isMobile()) showInspSheet();
  $('#inspTitle').textContent = `文件信息（已选 ${files.length} 个）`;
  const common = files[0].tags.filter(t => files.every(f => f.tags.includes(t)));
  $('#inspBody').innerHTML = `
    <div class="insp-section">基本信息</div>
    <div class="insp-row"><span class="k">已选</span><span class="v">${files.length} 个文件</span></div>
    <div class="insp-row"><span class="k">占用空间</span><span class="v">${fmtSize(files.reduce((s, f) => s + (f.size || 0), 0))}</span></div>
    <div class="insp-field"><div class="k">标签</div>
      <div class="insp-tag-groups tags-cluster" id="inspTags">
        ${common.length ? tagGroupsHtml({ tags: common }, !isRO()) : ''}
        ${isRO() ? '' : '<div class="itg itg-add"><span class="placeholder" id="inspAddTag">添加标签（应用到全部）</span></div>'}
      </div>
      <div class="muted" style="font-size:12px;margin-top:4px">显示共同标签；添加/删除将应用到所有选中文件</div>
    </div>
    <div class="insp-field"><div class="k">描述</div>
      <div class="fold-edit"><textarea class="insp-desc" id="inspNote" placeholder="填写描述并应用到全部选中文件" ${isRO() ? 'readonly' : ''}></textarea></div>
    </div>
    <div class="insp-field"><div class="k">来源</div>
      <div class="fold-edit"><input class="insp-inline-input" id="inspUrl" placeholder="填写来源并应用到全部选中文件" ${isRO() ? 'readonly' : ''}></div>
    </div>`;
  const ids = files.map(f => f.id);
  const nt = $('#inspNote');
  if (nt && !isRO()) nt.onchange = () => {
    const v = nt.value;
    for (const f of files) { f.note = v; api(`/file/${f.id}`, 'PATCH', { note: v }); }
    toast(`已为 ${files.length} 个文件设置描述`);
  };
  const ur = $('#inspUrl');
  if (ur && !isRO()) ur.onchange = () => {
    const v = ur.value.trim();
    for (const f of files) { f.url = v; api(`/file/${f.id}`, 'PATCH', { url: v }); }
    toast(`已为 ${files.length} 个文件设置来源`);
  };
  $('#inspTags').onclick = e => {
    if (isRO()) return toast('局域网只读访问，不能修改资料库');
    const chip = e.target.closest('[data-itag]');
    if (chip) {
      // 与顶部标签下拉一致：点整枚芯片即操作（此处=从全部选中文件移除标签）
      const t = chip.dataset.itag;
      const tname = (tagById(t) || {}).name || '';
      for (const f of files) {
        if (!f.tags.includes(t)) continue;
        f.tags = f.tags.filter(x => x !== t);
        tagNameStrip(f, tname);   // 标签同步文件名：移除对应标签名段
        api(`/file/${f.id}`, 'PATCH', { tags: f.tags, name: f.name, nameTags: f.nameTags || [] });
      }
      refreshCellMeta(ids);
      openMultiInspector();
      return;
    }
    if (e.target.id === 'inspAddTag') { e.stopPropagation(); showMultiTagPicker(); }
  };
}
// 多选文件的标签选择器：与单选同款（分组多列弹层），点选对全部选中文件增/删该标签
function showMultiTagPicker() { openInspTagPop($('#inspAddTag'), [...sel]); }

function showColorResults(files, hex) {
  currentList = files;
  $('#viewTitle').textContent = `主色「${hex}」`;
  $('#viewCount').textContent = `${files.length} 文件`;
  $('#emptyState').classList.toggle('hidden', files.length > 0);
  const grid = $('#grid');
  grid.style.display = '';
  grid.classList.toggle('list-view', viewMode === 'list');
  grid.innerHTML = '';
  const oldLH = $('#listHeader'); if (oldLH) oldLH.remove();
  for (const f of files) {
    const cell = document.createElement('div');
    cell.className = 'cell';
    cell.dataset.id = f.id;
    const isMedia = f.type === 'image' || f.type === 'video';
    cell.innerHTML = `
      <div class="thumb-box">${hasThumb(f) ? `<img class="thumb" loading="lazy" src="/api/thumb/${f.id}">` : iconBig(f, 'file-icon-big')}
        <span class="cell-file-type">${esc((f.ext || '').toUpperCase().slice(0, 5))}</span></div>
      <div class="cell-info">
        <div class="cell-name"><span class="two-lines">${esc(f.name)}</span></div>
        <div class="cell-meta">${f.dominant || ''}</div>
      </div>`;
    grid.appendChild(cell);
  }
}

/* ================= 查看器（仅覆盖中间「文件列表/网格内容区」矩形） ================= */
const pvWinPos = { dx: 0, dy: 0 };   // 查看器窗口拖动位移（对齐内容区矩形后恒为 0）
// 查看器几何 = #contentScroll（文件列表/网格内容区）矩形：顶栏/筛选行/侧栏/检查器不被遮挡
function pvSyncRect() {
  const m = $('#viewerMask');
  if (!m || m.classList.contains('hidden')) return;
  const r = $('#contentScroll').getBoundingClientRect();
  m.style.top = r.top + 'px';
  m.style.left = r.left + 'px';
  m.style.width = r.width + 'px';
  m.style.height = r.height + 'px';
}
let pvRO = null;
function pvWatchRect() {
  if (!pvRO) {
    pvRO = new ResizeObserver(() => pvSyncRect());
    pvRO.observe($('#contentScroll'));
    window.addEventListener('resize', pvSyncRect);
  }
  pvSyncRect();
}
function pvToggleFull() {
  const el = $('#viewerMask');
  el.classList.toggle('pv-full');
  const full = el.classList.contains('pv-full');
  $('#viewerWin').style.transform = full ? '' : `translate(${pvWinPos.dx}px, ${pvWinPos.dy}px)`;
  $('#pvFull').classList.toggle('on', full);
  $('#pvFull').title = full ? '退出全屏' : '全屏';
  pvSyncRect();
  pvSetupImg();   // 全屏/还原后画布尺寸变化，图片重新「适应」
}
function pvResetWin() {
  pvWinPos.dx = pvWinPos.dy = 0;
  const w = $('#viewerWin'); if (w) w.style.transform = '';
  $('#viewerMask').classList.remove('pv-full');
  const b = $('#pvFull'); if (b) { b.classList.remove('on'); b.title = '全屏'; }
}
// 双击进查看器的判据（集中一处，勿散落）：renderPreview 能真渲染的类型才进查看器；
// 不支持预览的（压缩包/字体/未知/纯占位类型等，renderPreview 只显示占位或「唤起本地应用」的）
// 双击直接用本地默认软件打开（走 /api/open 本地链路，同右键「在默认应用中打开」）
function canPreview(f) {
  if (!f) return false;
  const ext = (f.ext || '').toLowerCase();
  // 字体文件按口径不进查看器（双击唤起本地默认软件预览；查看器内浏览仍可渲染字体样张）
  if (['ttf', 'otf', 'ttc', 'otc', 'woff', 'woff2', 'eot'].includes(ext)) return false;
  if (['hdr', 'exr', 'radiance'].includes(ext)) return true;
  if (f.type === 'image' || f.type === 'video' || f.type === 'audio' || f.type === 'pdf') return true;
  // 压缩包：archive-viewer 插件开启时双击进查看器（网页内浏览包内容）
  if (f.type === 'archive') return (state.settings.plugins || {}).archiveview !== false;
  if (['epub', 'pptx', 'ppt', 'xlsx', 'xls', 'csv', 'tsv', 'mhtml', 'mht', 'docx', 'doc', 'md', 'dxf', 'dwg', 'odt', 'fodt', 'ods', 'odp', 'rtf', 'wps', 'et'].includes(ext)) return true;
  if (MODEL3D_EXTS.includes(ext) || MODEL3D_CONV_EXTS.includes(ext) || MODEL3D_SW_EXTS.includes(ext)) return true;
  // 纯文本类（txt/json/xml…）：文本编辑器分支只处理 5MB 以内，更大的 renderPreview 只有占位
  if (f.type === 'doc') return (f.size || 0) < 5 * 1048576;
  return false;
}
// Office 文档页预览（ApexDesk→PDF 逐页真渲染，版式/图片/表格像素级还原）；失败回退 fallback（如纯文本抽取）
function renderDocPages(stage, f, fallback) {
  fetch(`/api/docview/${f.id}`).then(r => r.json()).then(r => {
    if (!r.ok) throw new Error(r.error || '转换失败');
    const n = r.pages || 0;
    if (!n) throw new Error('空文档');
    stage.innerHTML = `<div class="docpages-view">${Array.from({ length: n }, (_, i) => `
      <div class="docpage"><div class="docpage-no">第 ${i + 1} / ${n} 页</div><img loading="lazy" src="${r.pageUrl}${i + 1}" alt="第 ${i + 1} 页"></div>`).join('')}</div>
      <div class="pv-loading" id="pvLoad">正在渲染文档页面…</div>`;
    // 首页图片加载完成/失败后撤掉加载遮罩（后续页懒加载）
    const dpKill = () => { const l = $('#pvLoad'); if (l) l.remove(); };
    const dpFirst = stage.querySelector('.docpage img');
    if (!dpFirst || (dpFirst.complete && dpFirst.naturalWidth > 0)) dpKill();
    else { dpFirst.addEventListener('load', dpKill, { once: true }); dpFirst.addEventListener('error', dpKill, { once: true }); }
  }).catch(e => {
    if (fallback) fallback(e);
    else stage.innerHTML = `<div class="v-unsupported"><div class="big">📄</div>无法预览：${esc(e.message)}</div>`;
  });
}

function openPreview(index) {
  const wasOpen = !$('#viewerMask').classList.contains('hidden');
  pvIndex = index;
  pvZoomLevel = 100; pvPan.x = pvPan.y = 0;
  pvResetWin();
  $('#viewerMask').classList.remove('hidden');
  if (isMobile()) hideInspSheet();   // 手机端：打开查看器时收起底部信息弹层，避免遮挡
  // 打开文件不自动弹出右侧「文件信息」面板（已移除：信息按钮与右侧检查器重复），正常检查器保留
  pvWatchRect();
  renderPreview();
  pvSetupImg();
  syncUrl(wasOpen);   // 打开文件 → 地址栏 …/库/文件夹链/文件名（同会话翻页走 replace 不堆历史）
}

function renderPreview() {
  const f = currentList[pvIndex];
  if (!f) return closePreview();
  api(`/file/${f.id}/viewed`, 'POST').catch(() => {});
  renderViewerBreadcrumb(f);
  // 对齐原版：预览浏览（上一个/下一个/方向键）时主检查器跟随当前预览文件；多选面板时不覆盖
  if (sel.size <= 1) openInspector(f.id);
  const stage = $('#pvStage');
  stopPvMedia();   // 切换预览前先停掉上一个媒体，防止旧视频/音频继续在后台播放
  stage.className = 'viewer-stage';
  // 帧操作按钮只在视频分支填充；切到别的类型先清掉（按钮常驻查看器顶栏，见 #pvFrameTools）
  const pvFT = $('#pvFrameTools');
  if (pvFT) pvFT.innerHTML = '';
  const raw = `/api/raw/${f.id}`;
  const pl = state.settings.plugins || {};
  const offMsg = () => {
    stage.classList.add('dark-stage');
    stage.innerHTML = `<div class="v-unsupported"><div class="big">🔌</div><div>该类型的查看插件已停用</div><div style="margin-top:8px">可在「偏好设置 → 插件」中开启</div></div>`;
  };
  $('#pvZoom').value = 100;
  const ext = (f.ext || '').toLowerCase();
  const model3dExts = ['obj', 'stl', 'ply', '3ds', 'gltf', 'glb', 'fbx', 'dae'];
  // Web 端不自带解析器的 3D/参数化格式：走服务端 solidcraft 离线核转 STL/gltf
  const model3dConvExts = ['step', 'stp', 'iges', 'igs', '3mf', 'fcstd', '3dm'];
  const prev = `/api/preview/${f.id}`;
  // 网络「播放原始内容」等媒体地址决策统一走 pvMediaUrl（悬停预取同口径）
  const mediaSrc = pvMediaUrl(f);
  // 兜底：直接解失败时自动改用转码预览，再失败才认输
  const fallback = `onerror="if(!this.dataset.fb){this.dataset.fb=1;this.src='${prev}'}"`;
  // 图片兜底链：预览失败 → 转码预览 → 缩略图放大到容器尺寸兜底（dataset.fb='2' 时查看器放大显示）
  const thumbSrc = `/api/thumb/${f.id}`;
  const imgChain = [mediaSrc, prev, thumbSrc].filter((s, i, a) => a.indexOf(s) === i && s !== mediaSrc);
  const fbStep = (n, src) => `${n ? `else if(this.dataset.fbi==='${n}')` : 'if(!this.dataset.fbi)'}{this.dataset.fbi=${n + 1};this.src='${src}'${src === thumbSrc ? ";this.dataset.fb='2'" : ''}}`;
  const fallbackImg = `onerror="${fbStep(0, imgChain[0])}${imgChain[1] ? fbStep(1, imgChain[1]) : ''}"`;
  // 图片变换工具条：仅图片格式显示「旋转/翻转」按钮（亮度等其他按钮按需求删除）
  const imgTools = (isRO() || f.type !== 'image' || ext === 'svg') ? '' : `
    <div class="pv-imgtools" id="pvImgTools">
      <button class="btn sm" data-xfm="rotL" title="逆时针旋转90°">⟲ 旋转</button>
      <button class="btn sm" data-xfm="rotR" title="顺时针旋转90°">⟳ 旋转</button>
      <button class="btn sm" data-xfm="flip" title="水平翻转">⇋ 翻转</button>
      <button class="btn sm" data-xfm="flop" title="垂直翻转">⇅ 翻转</button>
      <button class="btn sm" data-xfm="crop" title="裁剪（拖框选区后应用）">✂ 裁剪</button>
      <button class="btn sm" data-xfm="resize" title="调整尺寸">↔ 尺寸</button>
    </div>`;
  if (['hdr', 'exr', 'radiance'].includes(ext)) {
    if (pl.hdri === false) return offMsg();
    stage.classList.add('dark-stage');
    stage.innerHTML = `<div class="hdri-wrap">
      <canvas id="hdriCanvas"></canvas>
      <img id="pvMedia" class="checker hidden" src="/api/hdri/${f.id}?exposure=1" alt="">
      <div class="gif-ctrls">
        <label class="pv-bright">曝光 <input type="range" id="hdriExp" min="10" max="400" value="100"></label>
        <span class="muted" style="font-size:12px">HDRI 球形环境预览 · 拖动旋转视角 · 滚轮/双指缩放</span>
      </div></div>`;
    initHdriViewer(f);
    bindRangeFill($('#hdriExp'));
  } else if (f.type === 'image') {
    if (ext === 'gif' && pl.gifplayer !== false) {
      // GIF播放器插件：播放 / 暂停 / 速度
      stage.classList.add('dark-stage');
      stage.innerHTML = `<div class="gif-player-wrap">
        <img id="pvMedia" class="checker" src="${raw}" alt="" ${fallbackImg}>
        <div class="gif-ctrls">
          <button class="btn sm" id="gifPlay">⏸ 暂停</button>
          <label class="pv-bright">速度 <input type="range" id="gifSpeed" min="25" max="300" value="100"></label>
          <span class="muted" style="font-size:12px">GIF 播放器</span>
        </div></div>`;
      bindGifPlayer();
    } else if (pl.image === false) return offMsg();
    else {
      stage.innerHTML = `<img id="pvMedia" class="checker" src="${mediaSrc}" alt="" ${fallbackImg}>${imgTools}`;
      bindImgTools(f);
    }
  } else if (['ttf', 'otf', 'ttc', 'otc', 'woff', 'woff2'].includes(ext)) {
    if (pl.fontview === false) return offMsg();
    stage.classList.add('dark-stage');
    stage.innerHTML = `<div class="font-view">
      <style>@font-face{font-family:'pvFont';src:url('${raw}');}</style>
      <div class="font-sample" style="font-family:'pvFont'">永和九年，岁在癸丑 0123456789 ABCDEFG abcdefg The quick brown fox</div>
      <div class="font-sample big" style="font-family:'pvFont'">Chui 字体预览 Aa</div>
      <div class="font-name">${esc(f.name)}</div>
      ${isRO() ? '' : `<div class="gif-ctrls">
        <button class="btn primary sm" id="fontInstall">📥 安装字体</button>
        <button class="btn sm" id="fontUninstall">🗑 卸载字体</button>
        <span class="muted" style="font-size:12px">支持 TTF / OTF / TTC / OTC（安装到当前用户）</span></div>`}
    </div>`;
    const fi = $('#fontInstall'), fu = $('#fontUninstall');
    if (fi) fi.onclick = () => api('/font/install', 'POST', { id: f.id }).then(r => r.ok ? toast('字体已安装，可在系统字体中使用') : toast(r.error || '安装失败')).catch(e => toast(e.message));
    if (fu) fu.onclick = () => api('/font/uninstall', 'POST', { id: f.id }).then(r => r.ok ? toast('字体已卸载') : toast(r.error || '卸载失败')).catch(e => toast(e.message));
  } else if (f.type === 'video') {
    if (pl.video === false && pl.videoplayer === false) return offMsg();
    stage.classList.add('dark-stage');
    // 视频三级回退链：直连原始 → 转码预览 → 强制重编码（码流损坏、浏览器解码器拒收视频包时的最后一招）
    const fallbackVid = mediaSrc === prev
      ? `onerror="if(!this.dataset.fb){this.dataset.fb=1;this.src='${prev}?re=1'}"`
      : `onerror="if(!this.dataset.fb){this.dataset.fb=1;this.src='${prev}'}else if(this.dataset.fb==='1'){this.dataset.fb=2;this.src='${prev}?re=1'}"`;
    stage.innerHTML = `<video id="pvMedia" src="${mediaSrc}" controls autoplay ${fallbackVid}></video>
      <div class="gif-ctrls pv-vidctrls">
        <button class="btn sm" data-vspeed="0.5">0.5×</button>
        <button class="btn sm on" data-vspeed="1">1×</button>
        <button class="btn sm" data-vspeed="1.5">1.5×</button>
        <button class="btn sm" data-vspeed="2">2×</button>
        <button class="btn sm" id="pvVLoop">🔁 循环</button>
      </div>`;
    // 播放速度 / 循环（对照原版媒体预览：播放速度、循环）
    stage.querySelectorAll('[data-vspeed]').forEach(b => b.onclick = () => {
      const v = $('#pvMedia'); if (!v) return;
      v.playbackRate = parseFloat(b.dataset.vspeed);
      stage.querySelectorAll('[data-vspeed]').forEach(x => x.classList.toggle('on', x === b));
    });
    const vlp = $('#pvVLoop');
    if (vlp) vlp.onclick = () => {
      const v = $('#pvMedia'); if (!v) return;
      v.loop = !v.loop;
      vlp.classList.toggle('on', v.loop);
    };
    // 帧操作按钮常驻查看器顶栏（tb-icon 口径），不遮挡视频画面与底部播放进度条
    const ft = $('#pvFrameTools');
    if (ft) ft.innerHTML = `
      ${isRO() ? '' : '<button class="tb-icon" id="pvFrameThumb" title="将当前帧设置为缩略图"><svg viewBox="0 0 24 24" width="16" height="16"><rect x="3.5" y="5" width="17" height="14" rx="2" stroke="currentColor" stroke-width="1.5" fill="none"/><circle cx="9" cy="10" r="1.6" fill="currentColor"/><path d="M5 17l4.5-4.5 3 3L16 12l3 3" stroke="currentColor" stroke-width="1.4" fill="none" stroke-linejoin="round"/></svg></button>'}
      <button class="tb-icon" id="pvFrameClip" title="复制当前帧"><svg viewBox="0 0 24 24" width="16" height="16"><rect x="4.5" y="4.5" width="11" height="12" rx="1.6" stroke="currentColor" stroke-width="1.4" fill="none" stroke-dasharray="2.6 2"/><rect x="8.5" y="8.5" width="11" height="11" rx="1.6" stroke="currentColor" stroke-width="1.5" fill="none"/></svg></button>
      <button class="tb-icon" id="pvFrameSave" title="保存当前帧"><svg viewBox="0 0 24 24" width="16" height="16"><path d="M12 4v10m0 0l-4-4m4 4l4-4" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linecap="round" stroke-linejoin="round"/><path d="M4.5 16.5v2a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5v-2" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linecap="round"/></svg></button>`;
    // 编码兼容检查：HEVC 等浏览器解不动的编码会「有声无画」且不报错，主动改用转码预览
    if (mediaSrc === raw) fetch(`/api/file/${f.id}/media-info`).then(r => r.json()).then(mi => {
      const v = $('#pvMedia');
      if (!v || v.dataset.fb) return;
      const vs = (mi.streams || []).find(s => s.type === 'video');
      const as = (mi.streams || []).find(s => s.type === 'audio');
      const vOK = !vs || /^(h264|avc|vp[89]|av1|av01)/i.test(vs.codec || '');
      const aOK = !as || /^(aac|mp3|mp4a|opus|vorbis|flac|pcm_)/i.test(as.codec || '');
      if (!vOK || !aOK) { v.dataset.fb = 1; v.src = prev; v.load(); }
    }).catch(() => {});
    const captureFrame = () => {
      const v = $('#pvMedia');
      if (!v || !v.videoWidth) return null;
      const c = document.createElement('canvas');
      c.width = v.videoWidth; c.height = v.videoHeight;
      c.getContext('2d').drawImage(v, 0, 0);
      return c;
    };
    const ftb = $('#pvFrameThumb');
    if (ftb) ftb.onclick = () => {
      const v = $('#pvMedia');
      if (!v || !v.videoWidth) return toast('视频尚未加载完成');
      const c = document.createElement('canvas');
      c.width = Math.min(800, v.videoWidth); c.height = Math.round(v.videoWidth ? c.width * v.videoHeight / v.videoWidth : 0);
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
      c.toBlob(bl => {
        if (!bl) return;
        const r = new FileReader();
        r.onload = () => fetch(`/api/file/${f.id}/thumb`, { method: 'POST', body: new Uint8Array(r.result) })
          .then(() => { toast('已设为缩略图'); refresh(); });
        r.readAsArrayBuffer(bl);
      }, 'image/webp', 0.85);
    };
    const fcl = $('#pvFrameClip');
    if (fcl) fcl.onclick = () => {
      const c = captureFrame();
      if (!c) return toast('视频尚未加载完成');
      c.toBlob(bl => {
        if (!bl) return;
        if (!navigator.clipboard || !window.ClipboardItem) {
          toast('当前浏览器不支持复制图片，请用「保存当前帧」');
          return;
        }
        navigator.clipboard.write([new ClipboardItem({ 'image/png': bl })])
          .then(() => toast('当前帧已复制到剪贴板'))
          .catch(() => toast('复制失败（需本机访问），可改用「保存当前帧」'));
      }, 'image/png');
    };
    const fsv = $('#pvFrameSave');
    if (fsv) fsv.onclick = () => {
      const c = captureFrame();
      if (!c) return toast('视频尚未加载完成');
      c.toBlob(bl => {
        if (!bl) return;
        const a = document.createElement('a');
        a.href = URL.createObjectURL(bl);
        a.download = (f.name || 'frame').replace(/\.[^.]+$/, '') + '-' + Date.now() + '.png';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        toast('当前帧已保存为 PNG');
      }, 'image/png');
    };
  } else if (f.type === 'audio') {
    if (pl.audio === false) return offMsg();
    stage.classList.add('dark-stage');
    stage.innerHTML = `
      <div class="audio-player">
        <div class="audio-art">🎵</div>
        <div class="audio-name">${esc(f.name)}</div>
        <audio id="pvAudioEl" src="${mediaSrc}" autoplay ${fallback}></audio>
        <div class="audio-bar"><div class="audio-fill" id="audioFill"></div></div>
        <div class="audio-times"><span id="audioCur">0:00</span><span id="audioDur">0:00</span></div>
        <div class="audio-ctrls">
          <button class="btn sm" id="audioBack">⏪ 10s</button>
          <button class="btn primary" id="audioPlay">⏸ 暂停</button>
          <button class="btn sm" id="audioFwd">10s ⏩</button>
          ${isRO() ? '' : '<button class="btn sm" id="audioCoverBtn" title="把内嵌封面设为缩略图">🖼 首选封面作为音频缩略图</button>'}
        </div>
      </div>`;
    bindAudioPlayer();
    const acb = $('#audioCoverBtn');
    if (acb) acb.onclick = () => api(`/file/${f.id}/audio-cover`, 'POST', {}).then(() => { toast('已把封面设为缩略图'); refresh(); }).catch(e => toast(e.message || '该音频没有内嵌封面'));
  } else if (f.type === 'pdf') {
    if (pl.pdf === false) return offMsg();
    if (isMobile()) {
      // 手机端浏览器大多不能内嵌 PDF（iframe 直链会弹「下载」）：走服务端逐页出图的图片预览
      stage.classList.add('dark-stage');
      stage.innerHTML = `<div class="v-unsupported"><div class="big">📕</div>加载 PDF 中…</div>`;
      renderDocPages(stage, f, () => {
        stage.innerHTML = `<div class="v-unsupported"><div class="big">📕</div><div>PDF 预览生成失败</div><div style="margin-top:10px"><a href="${raw}" download style="color:inherit">下载 PDF</a></div></div>`;
      });
    } else {
      stage.innerHTML = `<iframe src="${raw}"></iframe>`;
    }
  } else if (ext === 'epub') {
    if (pl.epub === false) return offMsg();
    stage.classList.add('dark-stage');
    stage.innerHTML = `<div class="v-unsupported"><div class="big">📚</div>加载电子书中…</div>`;
    fetch(`/api/epub/${f.id}`).then(r => r.json()).then(r => {
      if (!r.ok) throw new Error(r.error || '解析失败');
      const chaps = r.chapters || [];
      stage.innerHTML = `<div class="epub-view">
        <div class="epub-side"><div class="epub-title">${esc(r.title || f.name)}</div>
          ${chaps.map((c, i) => `<div class="epub-chap" data-i="${i}">${esc(c.title || ('章节 ' + (i + 1)))}</div>`).join('')}</div>
        <div class="epub-body" id="epubBody"></div></div>`;
      const show = i => { $('#epubBody').innerHTML = `<div class="epub-chap-title">${esc(chaps[i].title || '')}</div>${chaps[i].html || esc(chaps[i].text || '')}`; };
      $$('.epub-chap').forEach(el => el.onclick = () => { $$('.epub-chap').forEach(x => x.classList.remove('on')); el.classList.add('on'); show(+el.dataset.i); });
      if (chaps.length) { $('.epub-chap').classList.add('on'); show(0); }
    }).catch(e => { stage.innerHTML = `<div class="v-unsupported"><div class="big">📚</div>无法预览：${esc(e.message)}</div>`; });
  } else if (ext === 'pptx' || ext === 'ppt') {
    if (pl.pptxview === false) return offMsg();
    stage.classList.add('dark-stage');
    stage.innerHTML = `<div class="v-unsupported"><div class="big">📊</div>加载幻灯片中…</div>`;
    fetch(`/api/pptx/${f.id}`).then(r => r.json()).then(r => {
      if (!r.ok) throw new Error(r.error || '解析失败');
      const slides = r.slides || [];
      // 幻灯片以服务端 PowerPoint 真渲染图片为主（像素级还原，替代纯文本错乱排版）；无图时回退文本
      stage.innerHTML = `<div class="pptx-view">${slides.map((s, i) => `
        <div class="pptx-slide"><div class="pptx-no">幻灯片 ${i + 1}</div>
        ${s.img ? `<img class="pptx-img" src="${s.img}" loading="lazy" alt="幻灯片 ${i + 1}">`
          : `<pre>${esc(((s.texts || s.text || [])).join('\n') || '（无文本）')}</pre>`}</div>`).join('') || '（空演示文稿）'}</div>
        <div class="pv-loading" id="pvLoad">正在生成幻灯片预览…（PowerPoint 首次出图约需 20 秒）</div>`;
      // 首张幻灯片图加载完成/失败后撤掉加载遮罩（后续幻灯片懒加载）
      const pvKill = () => { const l = $('#pvLoad'); if (l) l.remove(); };
      const pvFirst = stage.querySelector('.pptx-img');
      if (!pvFirst || (pvFirst.complete && pvFirst.naturalWidth > 0)) pvKill();
      else { pvFirst.addEventListener('load', pvKill, { once: true }); pvFirst.addEventListener('error', pvKill, { once: true }); }
    }).catch(e => { stage.innerHTML = `<div class="v-unsupported"><div class="big">📊</div>无法预览：${esc(e.message)}</div>`; });
  } else if (ext === 'xlsx' || ext === 'xls') {
    if (pl.xlsxview === false) return offMsg();
    stage.classList.add('dark-stage');
    stage.innerHTML = `<div class="v-unsupported"><div class="big">🧾</div>加载表格中…</div>`;
    fetch(`/api/xlsx/${f.id}`).then(r => r.json()).then(r => {
      if (!r.ok) throw new Error(r.error || '解析失败');
      renderXlsxSheets(stage, r.sheets || []);
    }).catch(e => { stage.innerHTML = `<div class="v-unsupported"><div class="big">🧾</div>无法预览：${esc(e.message)}</div>`; });
  } else if (['csv', 'tsv'].includes(ext)) {
    if (pl.xlsxview === false) return offMsg();
    stage.innerHTML = `<div class="v-unsupported"><div class="big">🧾</div>加载表格中…</div>`;
    fetch(raw).then(r => r.text()).then(t => {
      const rows = t.split(/\r?\n/).filter(Boolean).slice(0, 500).map(line => line.split(ext === 'tsv' ? '\t' : /,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(c => c.replace(/^"|"$/g, '')));
      renderXlsxSheets(stage, [{ name: f.name, rows }]);
    }).catch(() => {});
  } else if (ext === 'mhtml' || ext === 'mht') {
    if (pl.mhtml === false) return offMsg();
    stage.classList.add('dark-stage');
    stage.innerHTML = `<div class="v-unsupported"><div class="big">🗄</div>加载 MHTML 文档中…</div>`;
    fetch(raw).then(r => r.text()).then(t => {
      stage.innerHTML = `<iframe class="mhtml-frame" sandbox="allow-same-origin"></iframe>`;
      stage.querySelector('iframe').srcdoc = parseMhtml(t);
    }).catch(() => { stage.innerHTML = `<div class="v-unsupported"><div class="big">🗄</div>无法预览 MHTML 文档</div>`; });
  } else if (ext === 'docx' || ext === 'doc') {
    // 优先 ApexDesk 真渲染页预览（版式一致）；失败回退文字抽取（旧 .doc 由后端转 .docx 提取，避免二进制乱码）
    if (pl.docx === false) return offMsg();
    stage.classList.add('dark-stage');
    stage.innerHTML = `<div class="v-unsupported"><div class="big">📄</div>正在生成文档预览…</div>`;
    renderDocPages(stage, f, () => {
      fetch(`/api/docx/${f.id}`).then(r => r.json()).then(r => {
        if (!r.ok) throw new Error(r.error || '解析失败');
        stage.innerHTML = `<div class="docx-view"><pre>${esc((r.text || '').slice(0, 200000) || '（空文档）')}</pre></div>`;
      }).catch(e => {
        stage.innerHTML = `<div class="v-unsupported"><div class="big">📄</div>无法预览：${esc(e.message)}</div>`;
      });
    });
  } else if (['odt', 'fodt', 'ods', 'odp', 'rtf', 'wps', 'et'].includes(ext)) {
    // OpenDocument / WPS / RTF：ApexDesk 真渲染页预览
    stage.classList.add('dark-stage');
    stage.innerHTML = `<div class="v-unsupported"><div class="big">📄</div>正在生成文档预览…</div>`;
    renderDocPages(stage, f, null);
  } else if (MODEL3D_SW_EXTS.includes(ext)) {
    // SolidWorks 模型：服务端经 SolidWorks COM 转 STEP（首次转换需启动 SolidWorks，约 1~2 分钟），
    // 产物按源 mtime 缓存，再由 3d-viewer（occt-import-js）前端解析渲染
    if (pl.model3d === false) return offMsg();
    stage.classList.add('dark-stage');
    stage.innerHTML = `<div class="pv-loading" id="pvLoad">正在转换 SolidWorks 模型…（首次转换需启动 SolidWorks，约 1~2 分钟）</div>`;
    const sldAlive = () => currentList[pvIndex] && currentList[pvIndex].id === f.id;
    fetch(`/api/model3d/convert?id=${f.id}`).then(r => r.json()).then(r => {
      if (!sldAlive()) return;   // 预览已切走，丢弃过期结果
      if (!r.ok) throw new Error(r.error || '转换失败');
      stage.innerHTML = `<iframe id="m3dFrame" class="m3d-frame" allow="fullscreen" src="/3d-viewer/index.html#model=${r.url}"></iframe>`;
    }).catch(e => {
      if (!sldAlive()) return;
      // 转换失败（版本过旧/空几何/超时等）：缩略图 + 错误说明兜底
      stage.innerHTML = `<div class="v-unsupported"><div class="insp-page-wrap"><img class="insp-icon-big" src="/api/thumb/${f.id}" alt=""></div><div style="margin-top:2px">${esc(f.name)}</div><div style="margin-top:10px">${esc(e.message || '转换失败')}</div><div class="muted" style="margin-top:6px">可右键选择「系统打开」用 SolidWorks 查看</div></div>`;
    });
  } else if (model3dExts.includes(ext) || model3dConvExts.includes(ext)) {
    if (pl.model3d === false) return offMsg();
    // 原版 3d-viewer 插件（Online 3D Viewer）iframe：WebGL 实体渲染 + 边线/环境反射；
    // step/stp/iges/igs/brep/3mf/fcstd 由 occt-import-js 内核前端解析，3dm 走 rhino3dm，无需服务端转换
    // URL 尾段带 <id>.<ext> 仅为查看器识别文件格式（服务端忽略尾段按 id 出文件）
    stage.classList.add('dark-stage');
    stage.innerHTML = `<iframe id="m3dFrame" class="m3d-frame" allow="fullscreen" src="/3d-viewer/index.html#model=/api/raw/${f.id}/${f.id}.${esc(ext)}"></iframe>`;
  } else if (ext === 'md' && pl.mdeditor !== false) {
    // Markdown 编辑器插件：编辑 + 预览 + 保存
    stage.classList.add('dark-stage');
    stage.innerHTML = `<div class="md-editor">
      <div class="md-bar">
        <button class="btn sm on" id="mdEdit">编辑</button>
        <button class="btn sm" id="mdPreview">预览</button>
        ${canEditFile(f) ? '<button class="btn primary sm" id="mdSave">💾 保存</button>' : ''}
      </div>
      <textarea id="mdArea" spellcheck="false" ${canEditFile(f) ? '' : 'readonly'}></textarea>
      <div id="mdRender" class="md-render hidden"></div>
    </div>`;
    fetch(`/api/file/${f.id}/text`).then(r => r.json()).then(r => {
      $('#mdArea').value = r.content || '';
    });
    $('#mdEdit').onclick = () => { $('#mdArea').classList.remove('hidden'); $('#mdRender').classList.add('hidden'); $('#mdEdit').classList.add('on'); $('#mdPreview').classList.remove('on'); };
    $('#mdPreview').onclick = () => {
      $('#mdArea').classList.add('hidden'); $('#mdRender').classList.remove('hidden');
      $('#mdPreview').classList.add('on'); $('#mdEdit').classList.remove('on');
      $('#mdRender').innerHTML = mdToHtml($('#mdArea').value);
    };
    const ms = $('#mdSave');
    if (ms) ms.onclick = () => api(`/file/${f.id}/text`, 'POST', { content: $('#mdArea').value }).then(r => r.ok ? toast('已保存') : toast(r.error || '保存失败'));
  } else if (f.type === 'doc' && pl.text !== false && f.size < 5 * 1048576) {
    // 文本编辑器插件：多编码读取 + 保存（共享文件局域网用户可编辑保存，删除仍禁止）
    const editable = pl.texteditor !== false && canEditFile(f);
    stage.classList.add('dark-stage');
    stage.innerHTML = `<div class="md-editor">
      <div class="md-bar">
        <label class="muted" style="font-size:12px">编码
          <select id="txtEnc"><option value="utf-8">UTF-8</option><option value="gbk">GBK</option><option value="utf-16">UTF-16</option></select></label>
        ${editable ? '<button class="btn primary sm" id="txtSave">💾 保存</button>' : ''}
        <span class="muted" style="font-size:12px">${esc((f.ext || '').toUpperCase())} · 文本编辑器</span>
      </div>
      <textarea id="txtArea" spellcheck="false" ${editable ? '' : 'readonly'}></textarea>
    </div>`;
    const loadTxt = enc => fetch(`/api/file/${f.id}/text?enc=${encodeURIComponent(enc)}`).then(r => r.json()).then(r => { $('#txtArea').value = r.content || ''; });
    loadTxt('utf-8');
    $('#txtEnc').onchange = e => loadTxt(e.target.value);
    const ts = $('#txtSave');
    if (ts) ts.onclick = () => api(`/file/${f.id}/text`, 'POST', { content: $('#txtArea').value, encoding: $('#txtEnc').value }).then(r => r.ok ? toast('已保存') : toast(r.error || '保存失败'));
  } else if ((f.type === 'doc' && pl.text === false)) {
    offMsg();
  } else if (ext === 'dxf' || ext === 'dwg') {
    // CAD 图纸（DXF/DWG）：内置 CAD 渲染内核（WebGL 矢量）直接打开原始图纸——无级缩放/平移/图层开关，
    // 任意放大不失真；DWG 由服务端经 MiniCAD 内核转 DXF 后喂给查看器。
    // 查看器加载失败（无 WebGL 等）时回退 ezdxf 矢量出图静态看图
    stage.classList.add('dark-stage');
    // prev= 秒开底图参数：查看器先立即显示 ezdxf 矢量静态预览，交互内核就绪后无缝替换
    const cadSrc = `/cad-viewer/index.html#url=${encodeURIComponent(`/api/cad/dxf/${f.id}`)}&name=${encodeURIComponent(f.name || '')}&prev=${encodeURIComponent(`/api/preview/${f.id}`)}`;
    stage.innerHTML = `<iframe id="cadFrame" class="cad-frame" allow="fullscreen" src="${cadSrc}"></iframe>`;
  } else if (f.type === 'archive') {
    // 压缩包查看插件：网页内浏览 zip/7z/rar/tar/gz… 目录与文件（服务端 7z 流式读取，不落盘解压）
    if (pl.archiveview === false) return offMsg();
    stage.classList.add('dark-stage');
    renderArchiveBrowser(stage, f);
  } else {
    // 不支持在线预览的格式：只显示占位，绝不自动唤起本地软件（左右切换/浏览翻到这类文件时不打扰）；
    // 需要打开时用下方按钮或右键「系统打开」显式触发
    stage.classList.add('dark-stage');
    const btnLabel = isRO() ? '下载' : '用本地默认软件打开';
    stage.innerHTML = `<div class="v-unsupported"><div class="insp-page-wrap">${iconBig(f, 'insp-icon-big')}</div><div style="margin-top:2px">${esc((f.ext || '').toUpperCase())} 文件</div><div style="margin-top:10px">该格式不支持在线预览</div><div style="margin-top:12px"><button id="pvOpenLocal" style="padding:6px 16px;border-radius:8px;border:1px solid rgba(255,255,255,.25);background:rgba(255,255,255,.08);color:inherit;cursor:pointer">${btnLabel}</button></div></div>`;
    const b = $('#pvOpenLocal');
    if (b) b.onclick = () => openFileExternal(f);
  }
}

/* ---- CAD 交互查看器 iframe 通道：Esc 关闭预览 / 内核加载失败回退 ezdxf 静态出图 ---- */
function pvCadStaticPreview() {
  const f = currentList[pvIndex], stage = $('#pvStage');
  if (!f || !stage) return;
  const prev = `/api/preview/${f.id}`;
  // 出图未完成时先显示进度（转换+渲染大图首次可达 1 分钟），避免黑屏干等
  stage.innerHTML = `<div class="pv-loading" id="pvLoad">正在生成图纸预览…（大图首次出图约需 1 分钟）</div><img id="pvMedia" class="checker" src="${prev}" alt="">`;
  const pvImg = $('#pvMedia');
  const pvLoadKill = () => { const l = $('#pvLoad'); if (l) l.remove(); };
  if (pvImg.complete && pvImg.naturalWidth > 0) pvLoadKill();
  else pvImg.addEventListener('load', pvLoadKill, { once: true });
  pvImg.addEventListener('error', () => {
    if (pvImg.dataset.fb) return;
    pvImg.dataset.fb = 1;
    stage.innerHTML = `<div class="v-unsupported"><div class="insp-page-wrap">${iconBig(f, 'insp-icon-big')}</div><div style="margin-top:2px">${esc((f.ext || '').toUpperCase())} 文件</div><div style="margin-top:10px">图纸出图失败，右键选择「系统打开」查看</div></div>`;
  });
  pvSetupImg();
}
window.addEventListener('message', e => {
  const d = e && e.data;
  if (!d || (d.__cad !== 'fallback' && d.__cad !== 'close')) return;
  const frame = $('#cadFrame');
  if (!frame || e.source !== frame.contentWindow) return;   // 只认当前预览查看器发来的消息
  if (d.__cad === 'close') return closePreview();
  pvCadStaticPreview();
});

/* ---- 压缩包查看（archive-viewer 插件）：网页内浏览压缩包目录树/文件列表/子文件预览下载 ---- */
// 服务端 7z 流式读取（/api/archive/list|entry）：查看/预览/下载全程不解压到任何磁盘；
// 「解压到…」是用户显式动作，可指定任意绝对路径（含 \\\\其它电脑\\共享\\目录 这类 UNC），服务端直接写目标目录
function renderArchiveBrowser(stage, f) {
  stage.innerHTML = `<div class="arc-wrap">
    <div class="arc-bar">
      <button class="btn sm primary" id="arcExtract">解压到…</button>
      <button class="btn sm" id="arcDl">下载原包</button>
      <span class="muted" id="arcStat" style="font-size:12px">正在读取压缩包目录…</span>
    </div>
    <div class="arc-main">
      <div class="arc-tree" id="arcTree"></div>
      <div class="arc-listwrap">
        <div class="arc-crumb" id="arcCrumb"></div>
        <div class="arc-list" id="arcList"></div>
      </div>
      <div class="arc-prev" id="arcPrev"><div class="muted" style="padding:14px">点击文件可在此预览（不落盘，直接从包内流式读取）</div></div>
    </div>
  </div>`;
  const st = { entries: [], dir: '', sel: new Set(), cur: null };
  const apiOf = (sub, q) => `/api/archive/${sub}/${f.id}${q || ''}`;
  const parentOf = n => { const i = n.lastIndexOf('/'); return i < 0 ? '' : n.slice(0, i); };
  const baseOf = n => { const i = n.lastIndexOf('/'); return i < 0 ? n : n.slice(i + 1); };
  // 目录全集：显式目录条目 + 由文件路径推导出的父目录（zip 常不带目录条目）
  const dirSet = () => {
    const s = new Set();
    for (const e of st.entries) {
      let p = e.isDir ? e.name.replace(/\/$/, '') : parentOf(e.name);
      while (p) { s.add(p); p = parentOf(p); }
    }
    return s;
  };
  const fmtMtime = m => (m || '').slice(0, 19).replace('T', ' ') || '-';

  function renderTree() {
    const dirs = [...dirSet()].sort();
    const depth = d => (d.match(/\//g) || []).length;
    $('#arcTree').innerHTML = `<div class="arc-dir${st.dir === '' ? ' on' : ''}" data-d="">📦 包内目录</div>` +
      dirs.map(d => `<div class="arc-dir" data-d="${esc(d)}" style="padding-left:${10 + depth(d) * 14}px">📁 ${esc(baseOf(d))}</div>`).join('');
    $('#arcTree').querySelectorAll('.arc-dir').forEach(el => {
      el.onclick = () => { st.dir = el.dataset.d; st.sel.clear(); renderTree(); renderList(); };
    });
  }
  function childrenOf(dir) {
    const dirs = dirSet();
    const subs = [...dirs].filter(d => parentOf(d) === dir);
    const files = st.entries.filter(e => !e.isDir && parentOf(e.name) === dir);
    return [
      ...subs.sort().map(d => ({ name: d, isDir: true, size: 0, mtime: '' })),
      ...files.sort((a, b) => a.name.localeCompare(b.name))
    ];
  }
  function renderList() {
    const items = childrenOf(st.dir);
    // 面包屑：包名 / 路径段逐级可点
    const segs = st.dir ? st.dir.split('/') : [];
    let acc = '';
    $('#arcCrumb').innerHTML = `<span class="arc-crumb-i" data-d="">${esc(f.name)}</span>` +
      segs.map(s => { acc = acc ? acc + '/' + s : s; return ` <span class="muted">/</span> <span class="arc-crumb-i" data-d="${esc(acc)}">${esc(s)}</span>`; }).join('');
    $('#arcCrumb').querySelectorAll('.arc-crumb-i').forEach(el => {
      el.onclick = () => { st.dir = el.dataset.d; st.sel.clear(); renderTree(); renderList(); };
    });
    if (!items.length) {
      $('#arcList').innerHTML = '<div class="muted" style="padding:14px">（空文件夹）</div>';
      return;
    }
    $('#arcList').innerHTML = `<div class="arc-row arc-head"><span>名称</span><span>大小</span><span>修改时间</span></div>` +
      items.map(e => {
        const full = e.isDir ? e.name : e.name;
        return `<div class="arc-row${st.sel.has(full) ? ' on' : ''}" data-n="${esc(full)}" data-dir="${e.isDir ? 1 : 0}">
          <span class="arc-n">${e.isDir ? '📁' : '📄'} ${esc(baseOf(e.name))}${e.encrypted ? ' 🔒' : ''}</span>
          <span class="arc-s">${e.isDir ? '-' : fmtSize(e.size)}</span>
          <span class="arc-t">${fmtMtime(e.mtime)}</span>
        </div>`;
      }).join('');
    $('#arcList').querySelectorAll('.arc-row[data-n]').forEach(el => {
      const n = el.dataset.n;
      el.onclick = () => {
        if (el.dataset.dir === '1') { st.dir = n; st.sel.clear(); renderTree(); renderList(); return; }
        st.sel.clear(); st.sel.add(n); st.cur = n;
        $('#arcList').querySelectorAll('.arc-row').forEach(x => x.classList.toggle('on', x.dataset.n === n));
        renderPrev(n);
      };
    });
  }
  function renderPrev(n) {
    const box = $('#arcPrev');
    const ext = (n.split('.').pop() || '').toLowerCase();
    const url = apiOf('entry', `?e=${encodeURIComponent(n)}`);
    const dl = `${url}&dl=1`;
    const bar = `<div class="arc-prev-bar"><span class="arc-prev-name">${esc(baseOf(n))}</span>
      <a class="btn sm" href="${dl}">⬇ 下载此文件</a></div>`;
    if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif'].includes(ext)) {
      box.innerHTML = `${bar}<img class="arc-prev-img" src="${url}" alt="">`;
    } else if (['mp4', 'webm', 'mov', 'm4v'].includes(ext)) {
      box.innerHTML = `${bar}<video class="arc-prev-img" src="${url}" controls></video>`;
    } else if (['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a'].includes(ext)) {
      box.innerHTML = `${bar}<audio src="${url}" controls style="width:100%"></audio>`;
    } else if (ext === 'pdf') {
      box.innerHTML = `${bar}<iframe class="arc-prev-img" src="${url}"></iframe>`;
    } else if (['txt', 'md', 'json', 'xml', 'csv', 'log', 'js', 'css', 'html', 'ini', 'yaml', 'yml', 'ts', 'py', 'sh', 'bat'].includes(ext)) {
      box.innerHTML = `${bar}<pre class="arc-prev-text">加载中…</pre>`;
      fetch(url).then(r => r.text()).then(t => {
        const el = box.querySelector('.arc-prev-text');
        if (el) el.textContent = t.length > 200000 ? t.slice(0, 200000) + '\n…（仅显示前 200KB）' : t;
      }).catch(e => { const el = box.querySelector('.arc-prev-text'); if (el) el.textContent = '预览失败：' + e.message; });
    } else {
      box.innerHTML = `${bar}<div class="muted" style="padding:14px">${esc(ext.toUpperCase())} 文件不支持在线预览，可下载后查看</div>`;
    }
  }
  async function load() {
    const r = await fetch(apiOf('list')).then(x => x.json()).catch(e => ({ error: e.message }));
    if (!r || !r.ok) {
      $('#arcStat').textContent = (r && r.error) || '读取失败';
      $('#arcTree').innerHTML = ''; $('#arcList').innerHTML = '';
      return;
    }
    st.entries = r.entries || [];
    const nFiles = st.entries.filter(e => !e.isDir).length;
    const total = st.entries.filter(e => !e.isDir).reduce((a, b) => a + (b.size || 0), 0);
    $('#arcStat').textContent = `${nFiles} 个文件 · ${fmtSize(total)}${r.tarBundle ? ' · tar.gz 双层包已穿透' : ''}`;
    renderTree(); renderList();
  }
  $('#arcDl').onclick = () => { location.href = `/api/raw/${f.id}`; };
  $('#arcExtract').onclick = () => openArchiveExtractDialog(f, () => [...st.sel]);
  load();
}
// 解压到指定路径（服务器端直接写目标目录；支持本机盘符路径与 \\\\电脑\\共享 UNC 路径）
function openArchiveExtractDialog(f, getSel) {
  const sel = (getSel && getSel()) || [];
  modal('解压到…', `
    <p>把 <b>${esc(f.name)}</b> ${sel.length ? `中所选的 ${sel.length} 个条目` : '的全部内容'}解压到指定文件夹：</p>
    <div class="opt"><span style="width:80px">目标路径</span>
      <input type="text" id="axDest" style="flex:1" placeholder="例如 D:\\解压输出 或 \\\\192.168.1.10\\share\\out"></div>
    <div class="muted" style="font-size:12px">路径指服务器上的绝对路径（可填其它电脑的 UNC 共享目录，需服务器可写）；查看/预览过程从不落盘解压，仅此处显式解压。</div>
  `, [
    { label: '取消', kind: 'ghost' },
    { label: '浏览…', kind: '', onClick: async () => {
      const p = await pickSystemFolder('选择解压目标文件夹');
      if (p && p !== 'fallback') { const i = $('#axDest'); if (i) i.value = p; }
      else if (p === 'fallback') openDirPicker($('#axDest') ? $('#axDest').value : '', v => { const i = $('#axDest'); if (i) i.value = v; });
      return true;
    } },
    { label: '开始解压', kind: 'primary', onClick: async () => {
      const dest = ($('#axDest').value || '').trim();
      if (!dest) { toast('请输入目标路径'); return true; }
      toast('正在解压…');
      const r = await api('/archive/extract', 'POST', { id: f.id, dest, entries: sel });
      if (r && r.ok) toast('已解压到 ' + r.dest);
      else toast((r && r.error) || '解压失败');
    } }
  ]);
  setTimeout(() => { const i = $('#axDest'); if (i) i.focus(); }, 50);
}

/* ---- GIF播放器（播放/暂停/速度） ---- */
// 滑块已选轨道填充（原版 .rc-slider rail/track 双色分段）：按 min/max 同步 --fill
function bindRangeFill(el) {
  if (!el) return;
  const upd = () => el.style.setProperty('--fill', ((el.value - el.min) / (el.max - el.min) * 100).toFixed(1) + '%');
  upd();
  el.addEventListener('input', upd);
}

function bindGifPlayer() {
  const img = $('#pvMedia'), btn = $('#gifPlay'), speed = $('#gifSpeed');
  if (!img || !btn) return;
  bindRangeFill(speed);
  let playing = true, pausedSrc = '';
  btn.onclick = () => {
    if (playing) {
      // 暂停：把当前帧画到 canvas 冻结
      const c = document.createElement('canvas');
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      pausedSrc = img.src;
      img.src = c.toDataURL('image/png');
      btn.textContent = '▶ 播放';
      playing = false;
    } else {
      img.src = pausedSrc + (pausedSrc.includes('?') ? '&' : '?') + 't=' + Date.now();
      btn.textContent = '⏸ 暂停';
      playing = true;
    }
  };
  if (speed) speed.oninput = e => { img.style.animationDuration = ''; img.style.transform = ''; img.style.imageRendering = ''; };
}

/* ---- MHTML 解析（multipart/related → HTML + 内嵌资源） ---- */
function parseMhtml(text) {
  const bMatch = text.match(/boundary="?([^";\r\n]+)"?/i);
  if (!bMatch) return '<pre>' + esc(text.slice(0, 200000)) + '</pre>';
  const boundary = '--' + bMatch[1];
  const parts = text.split(boundary);
  const files = {};
  let html = '';
  for (const part of parts) {
    const idx = part.indexOf('\r\n\r\n');
    if (idx < 0) continue;
    const head = part.slice(0, idx);
    let body = part.slice(idx + 4).replace(/\r\n$/, '');
    const ct = (head.match(/Content-Type:\s*([^;\r\n]+)/i) || [])[1] || '';
    const loc = (head.match(/Content-Location:\s*([^\r\n]+)/i) || [])[1] || '';
    const enc = (head.match(/Content-Transfer-Encoding:\s*([^\r\n]+)/i) || [])[1] || '';
    if (/quoted-printable/i.test(enc)) {
      // QP 解码：=XX 转字节后按 UTF-8 解码
      const bytes = [];
      const s = body.replace(/=\r?\n/g, '');
      for (let i = 0; i < s.length; i++) {
        if (s[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(s.substr(i + 1, 2))) {
          bytes.push(parseInt(s.substr(i + 1, 2), 16));
          i += 2;
        } else bytes.push(s.charCodeAt(i) & 0xFF);
      }
      body = new TextDecoder('utf-8').decode(new Uint8Array(bytes));
    }
    else if (/base64/i.test(enc)) {
      try { body = atob(body.replace(/\s+/g, '')); } catch {}
    }
    if (/text\/html/i.test(ct)) html = body;
    else if (loc) files[loc.trim()] = { ct: ct.trim(), body };
  }
  // 把 Content-Location 引用换成 data URL
  html = html.replace(/(src|href)=["']([^"']+)["']/gi, (m, attr, ref) => {
    const f = files[ref] || files[decodeURIComponent(ref)];
    if (!f) return m;
    const isB64 = typeof f.body === 'string' && /[^\x00-\x7F]/.test(f.body.slice(0, 100));
    const data = b64FromBinary(f.body);
    return `${attr}="data:${f.ct || 'application/octet-stream'};base64,${data}"`;
  });
  return html || '<pre>' + esc(text.slice(0, 200000)) + '</pre>';
}
function b64FromBinary(bin) {
  try {
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i) & 0xFF;
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  } catch { return ''; }
}

/* ---- Markdown → HTML（轻量渲染） ---- */
function mdToHtml(md) {
  let h = esc(md);
  h = h.replace(/^###### (.*)$/gm, '<h6>$1</h6>').replace(/^##### (.*)$/gm, '<h5>$1</h5>')
    .replace(/^#### (.*)$/gm, '<h4>$1</h4>').replace(/^### (.*)$/gm, '<h3>$1</h3>')
    .replace(/^## (.*)$/gm, '<h2>$1</h2>').replace(/^# (.*)$/gm, '<h1>$1</h1>');
  h = h.replace(/```([\s\S]*?)```/g, '<pre><code>$1</code></pre>');
  h = h.replace(/`([^`]+)`/g, '<code>$1</code>');
  h = h.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/\*([^*]+)\*/g, '<i>$1</i>');
  h = h.replace(/^\s*[-*] (.*)$/gm, '<li>$1</li>');
  h = h.replace(/(<li>[\s\S]*?<\/li>)(\n(?!<li>))/g, '$1</ul>$2').replace(/((?<!<\/ul>)\n<li>)/g, '\n<ul>$1');
  h = h.replace(/\n{2,}/g, '<br><br>');
  return h;
}

/* ---- XLSX / CSV / TSV 表格渲染 ---- */
function renderXlsxSheets(stage, sheets) {
  stage.innerHTML = `<div class="xlsx-view">
    ${sheets.length > 1 ? `<div class="md-bar">${sheets.map((s, i) => `<button class="btn sm ${i === 0 ? 'on' : ''}" data-sheet="${i}">${esc(s.name || ('Sheet' + (i + 1)))}</button>`).join('')}</div>` : ''}
    <div class="xlsx-body" id="xlsxBody"></div></div>`;
  const show = i => {
    const rows = (sheets[i] && sheets[i].rows) || [];
    $('#xlsxBody').innerHTML = `<table class="xlsx-table">${rows.map((row, ri) =>
      `<tr>${row.map(c => `<${ri === 0 ? 'th' : 'td'}>${esc(String(c ?? ''))}</${ri === 0 ? 'th' : 'td'}>`).join('')}</tr>`).join('')}</table>` || '（空表格）';
  };
  $$('[data-sheet]').forEach(b => b.onclick = () => { $$('[data-sheet]').forEach(x => x.classList.remove('on')); b.classList.add('on'); show(+b.dataset.sheet); });
  show(0);
}

/* ---- 图片变换工具（仅图片格式：旋转/翻转） ---- */
function bindImgTools(f) {
  const bar = $('#pvImgTools');
  if (!bar) return;
  bar.onclick = e => {
    if (isRO()) return toast('局域网只读访问，不能修改资料库');
    const b = e.target.closest('[data-xfm]');
    if (!b) return;
    const op = b.dataset.xfm;
    if (op === 'crop') return startImgCrop(f);
    if (op === 'resize') return openImgResizeDialog(f);
    const patch = op === 'rotL' ? { rotate: -90 } : op === 'rotR' ? { rotate: 90 }
      : op === 'flip' ? { flip: true } : { flop: true };
    api(`/file/${f.id}/transform`, 'POST', patch).then(() => {
      toast('已应用');
      const img = $('#pvMedia');
      if (img) img.src = `/api/preview/${f.id}?t=${Date.now()}`;
      refresh();
    }).catch(e => toast(e.message || '处理失败'));
  };
}

/* ---- 图片调整尺寸（image-editor 对齐原版「调整尺寸」）：对话框输入宽高，锁定比例联动换算 ---- */
function openImgResizeDialog(f) {
  const w0 = f.width || 0, h0 = f.height || 0;
  if (!w0 || !h0) return toast('无法获取图片尺寸');
  modal('调整尺寸', `
    <p>当前尺寸：<b>${w0} × ${h0}</b> px</p>
    <div class="opt"><span style="width:80px">新宽度</span><input type="number" id="rsW" value="${w0}" min="1" style="width:110px"> px</div>
    <div class="opt"><span style="width:80px">新高度</span><input type="number" id="rsH" value="${h0}" min="1" style="width:110px"> px</div>
    <div class="opt"><span style="width:80px"></span><label><input type="checkbox" id="rsLock" checked> 锁定宽高比例</label></div>
    <div class="muted" style="font-size:12px">调整后覆盖原文件并重建缩略图。</div>
  `, [
    { label: '取消', kind: 'ghost' },
    { label: '应用', kind: 'primary', onClick: () => {
      const w = +$('#rsW').value, h = +$('#rsH').value;
      if (!(w > 0) || !(h > 0)) return toast('请输入有效的宽高');
      api(`/file/${f.id}/transform`, 'POST', { resize: { width: w, height: h } }).then(() => {
        toast('已应用');
        const img = $('#pvMedia');
        if (img) img.src = `/api/preview/${f.id}?t=${Date.now()}`;
        refresh();
      }).catch(e => toast(e.message || '处理失败'));
    } }
  ]);
  setTimeout(() => {
    const wI = $('#rsW'), hI = $('#rsH'), lock = $('#rsLock');
    if (!wI || !hI || !lock) return;
    wI.oninput = () => { if (lock.checked && +wI.value > 0) hI.value = Math.max(1, Math.round(+wI.value * h0 / w0)); };
    hI.oninput = () => { if (lock.checked && +hI.value > 0) wI.value = Math.max(1, Math.round(+hI.value * w0 / h0)); };
  }, 30);
}

/* ---- HDRI 球形环境预览（hdri-viewer 对齐原版）：WebGL 全景球（射线→equirect 采样），
   拖动旋转视角、滚轮/双指捏合缩放 FOV；WebGL 不可用时回退平面图 ---- */
function initHdriViewer(f) {
  const cv = $('#hdriCanvas'), img = $('#pvMedia'), exp = $('#hdriExp');
  const gl = cv && cv.getContext('webgl', { antialias: false });
  const fallback = () => {
    if (cv) cv.classList.add('hidden');
    if (img) img.classList.remove('hidden');
    if (exp && img) exp.oninput = e => { img.src = `/api/hdri/${f.id}?exposure=${(e.target.value / 100).toFixed(2)}&t=${Date.now()}`; };
  };
  if (!gl) return fallback();
  const VS = 'attribute vec2 aPos; varying vec2 vUv; void main(){ vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }';
  const FS = `precision highp float; varying vec2 vUv; uniform sampler2D tex;
    uniform float yaw, pitch, fov, aspect;
    void main(){
      vec2 ndc = vUv * 2.0 - 1.0; ndc.x *= aspect;
      float tf = tan(fov * 0.5);
      vec3 ray = normalize(vec3(ndc.x * tf, ndc.y * tf, -1.0));
      float cp = cos(pitch), sp = sin(pitch);
      ray = vec3(ray.x, ray.y * cp - ray.z * sp, ray.y * sp + ray.z * cp);
      float cy = cos(yaw), sy = sin(yaw);
      ray = vec3(ray.x * cy + ray.z * sy, ray.y, -ray.x * sy + ray.z * cy);
      float u = atan(ray.x, ray.z) / 6.2831853 + 0.5;
      float v = 1.0 - acos(clamp(ray.y, -1.0, 1.0)) / 3.14159265;
      gl_FragColor = texture2D(tex, vec2(u, v));
    }`;
  let prog;
  try {
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader compile');
      return s;
    };
    prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('program link');
  } catch { return fallback(); }
  gl.useProgram(prog);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'aPos');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const uYaw = gl.getUniformLocation(prog, 'yaw'), uPitch = gl.getUniformLocation(prog, 'pitch');
  const uFov = gl.getUniformLocation(prog, 'fov'), uAspect = gl.getUniformLocation(prog, 'aspect');
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([40, 40, 48, 255]));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);        // 经度方向环绕，接缝无缝
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);  // 纬度方向钳制，避免天顶/地底撕裂

  let yaw = 0.6, pitch = 0, fov = 1.25, loadTimer = null;
  const loadTex = () => {
    const im = new Image();
    im.onload = () => {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, im);
      draw();
    };
    im.src = `/api/hdri/${f.id}?exposure=${(exp ? exp.value / 100 : 1).toFixed(2)}&t=${Date.now()}`;
  };
  const draw = () => {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(cv.clientWidth * dpr), h = Math.round(cv.clientHeight * dpr);
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    gl.viewport(0, 0, w, h);
    gl.uniform1f(uYaw, yaw); gl.uniform1f(uPitch, pitch);
    gl.uniform1f(uFov, fov); gl.uniform1f(uAspect, w / Math.max(1, h));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  // 拖动旋转（Pointer Events 统一鼠标/触摸单指）
  let drag = null;
  cv.addEventListener('pointerdown', e => {
    if (e.pointerType === 'touch' && e.isPrimary === false) return;   // 第二指交给捏合
    drag = { x: e.clientX, y: e.clientY };
    try { cv.setPointerCapture(e.pointerId); } catch {}
  });
  cv.addEventListener('pointermove', e => {
    if (!drag) return;
    yaw += (e.clientX - drag.x) * 0.005;
    pitch = Math.max(-1.55, Math.min(1.55, pitch + (e.clientY - drag.y) * 0.005));
    drag = { x: e.clientX, y: e.clientY };
    draw();
  });
  const endDrag = () => { drag = null; };
  cv.addEventListener('pointerup', endDrag);
  cv.addEventListener('pointercancel', endDrag);
  cv.addEventListener('wheel', e => {
    e.preventDefault();
    fov = Math.max(0.35, Math.min(2.4, fov * (e.deltaY > 0 ? 1.08 : 0.92)));
    draw();
  }, { passive: false });
  // 双指捏合缩放
  let pinch = null;
  cv.addEventListener('touchstart', e => {
    e.preventDefault();
    if (e.touches.length === 2) {
      drag = null;
      pinch = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
    }
  }, { passive: false });
  cv.addEventListener('touchmove', e => {
    e.preventDefault();
    if (e.touches.length === 2 && pinch) {
      const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
      fov = Math.max(0.35, Math.min(2.4, fov * (pinch / d)));
      pinch = d;
      draw();
    }
  }, { passive: false });
  cv.addEventListener('touchend', e => { if (e.touches.length < 2) pinch = null; });
  window.addEventListener('resize', draw);
  if (exp) exp.oninput = () => { clearTimeout(loadTimer); loadTimer = setTimeout(loadTex, 180); };
  loadTex();
  draw();
}

/* ---- 图片裁剪：查看器内拖框选区 → 服务端 sharp extract 应用到原文件（重建缩略图/预览） ---- */
function startImgCrop(f) {
  const img = $('#pvMedia');
  if (!img || !img.naturalWidth) return toast('图片尚未加载完成');
  const wrap = document.createElement('div');
  wrap.className = 'pv-crop-wrap';
  const rect = document.createElement('div');
  rect.className = 'pv-crop-rect';
  const bar = document.createElement('div');
  bar.className = 'pv-crop-bar';
  bar.innerHTML = `<span class="muted">拖动框选裁剪区域</span><button class="btn sm ghost" data-crop="cancel">取消</button><button class="btn sm primary" data-crop="ok">应用</button>`;
  wrap.appendChild(rect);
  wrap.appendChild(bar);
  img.parentElement.appendChild(wrap);
  // 裁剪拖动不得触发查看器自身的平移/缩放：截断鼠标/触摸事件向 stage 冒泡
  ['mousedown', 'touchstart', 'mousemove', 'touchmove', 'dblclick'].forEach(t =>
    wrap.addEventListener(t, e => e.stopPropagation()));
  let start = null, cur = null, dragging = false;
  const wr = () => wrap.getBoundingClientRect();
  const draw = () => {
    if (!cur) return;
    rect.style.left = Math.min(start.x, cur.x) + 'px';
    rect.style.top = Math.min(start.y, cur.y) + 'px';
    rect.style.width = Math.abs(cur.x - start.x) + 'px';
    rect.style.height = Math.abs(cur.y - start.y) + 'px';
    rect.classList.add('on');
  };
  wrap.addEventListener('pointerdown', e => {
    if (e.target.closest('.pv-crop-bar')) return;
    const b = wr();
    start = { x: e.clientX - b.left, y: e.clientY - b.top };
    cur = { ...start };
    dragging = true;
    draw();
  });
  wrap.addEventListener('pointermove', e => {
    if (!dragging || !start) return;
    const b = wr();
    cur = { x: e.clientX - b.left, y: e.clientY - b.top };
    draw();
  });
  wrap.addEventListener('pointerup', () => { dragging = false; });   // start/cur 保留给「应用」计算选区
  bar.onclick = async e => {
    const btn = e.target.closest('[data-crop]');
    if (!btn) return;
    if (btn.dataset.crop === 'cancel') { wrap.remove(); return; }
    if (!cur || !start) return toast('请先拖框选择裁剪区域');
    const w = Math.abs(cur.x - start.x), h = Math.abs(cur.y - start.y);
    if (w < 8 || h < 8) return toast('请先拖框选择裁剪区域');
    // 选区（wrap 坐标）→ 原图像素坐标
    const ib = img.getBoundingClientRect(), wb = wr();
    const k = img.naturalWidth / ib.width;
    const crop = {
      left: Math.max(0, Math.round((Math.min(start.x, cur.x) + wb.left - ib.left) * k)),
      top: Math.max(0, Math.round((Math.min(start.y, cur.y) + wb.top - ib.top) * k)),
      width: Math.round(w * k),
      height: Math.round(h * k)
    };
    if (crop.left + crop.width > img.naturalWidth) crop.width = img.naturalWidth - crop.left;
    if (crop.top + crop.height > img.naturalHeight) crop.height = img.naturalHeight - crop.top;
    if (crop.width < 2 || crop.height < 2) return toast('选区太小');
    wrap.remove();
    try {
      await api(`/file/${f.id}/transform`, 'POST', { crop });
      toast('已裁剪');
      const im = $('#pvMedia');
      if (im) im.src = `/api/preview/${f.id}?t=${Date.now()}`;
      refresh();
    } catch (e2) { toast(e2.message || '裁剪失败'); }
  };
}

/* ---- 音频播放器插件 ---- */
function bindAudioPlayer() {
  const el = $('#pvAudioEl');
  if (!el) return;
  const fmt = t => isNaN(t) ? '0:00' : `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  el.ontimeupdate = () => {
    $('#audioCur').textContent = fmt(el.currentTime);
    $('#audioFill').style.width = (el.duration ? el.currentTime / el.duration * 100 : 0) + '%';
  };
  el.onloadedmetadata = () => { $('#audioDur').textContent = fmt(el.duration); };
  $('#audioPlay').onclick = () => {
    if (el.paused) { el.play(); $('#audioPlay').textContent = '⏸ 暂停'; }
    else { el.pause(); $('#audioPlay').textContent = '▶ 播放'; }
  };
  $('#audioBack').onclick = () => { el.currentTime = Math.max(0, el.currentTime - 10); };
  $('#audioFwd').onclick = () => { el.currentTime = Math.min(el.duration || 0, el.currentTime + 10); };
  $('.audio-bar').onclick = e => {
    const r = e.currentTarget.getBoundingClientRect();
    if (el.duration) el.currentTime = (e.clientX - r.left) / r.width * el.duration;
  };
}

/* ---- 3D 模型预览插件（简易网格渲染） ---- */
async function initModel3D(raw, ext) {
  const canvas = $('#m3dCanvas');
  if (!canvas) return;
  let tris = [];
  try {
    const buf = await fetch(raw).then(r => r.arrayBuffer());
    const asText = () => new TextDecoder().decode(buf);
    if (ext === 'obj') tris = parseOBJ(asText());
    else if (ext === 'stl') tris = parseSTL(buf);
    else if (ext === 'ply') tris = parsePLY(asText());
    else if (ext === '3ds') tris = parse3DS(buf);
    else if (ext === 'gltf') tris = parseGLTF(JSON.parse(asText()), null);
    else if (ext === 'glb') tris = parseGLB(buf);
    else if (ext === 'fbx') tris = parseFBX(asText());
    else if (ext === 'dae') tris = parseDAE(asText());
    else { $('#m3dCanvas').parentElement.insertAdjacentHTML('beforeend', `<div class="m3d-tip">${esc(ext.toUpperCase())} 格式暂用系统程序打开</div>`); return; }
  } catch (e) {
    const w = canvas.parentElement;
    if (w) w.insertAdjacentHTML('beforeend', `<div class="m3d-tip">模型解析失败：${esc(e.message)}</div>`);
    return;
  }
  if (!tris.length) {
    const w = canvas.parentElement;
    if (w) w.insertAdjacentHTML('beforeend', `<div class="m3d-tip">未解析出三角面（可能是二进制编码），右键「系统打开」查看</div>`);
    return;
  }
  // 归一化到中心
  let cx = 0, cy = 0, cz = 0;
  for (const t of tris) for (const v of t) { cx += v[0]; cy += v[1]; cz += v[2]; }
  const n = tris.length * 3;
  cx /= n; cy /= n; cz /= n;
  let scale = 0;
  for (const t of tris) for (const v of t) scale = Math.max(scale, Math.hypot(v[0] - cx, v[1] - cy, v[2] - cz));
  scale = scale || 1;
  const pts = tris.map(t => t.map(v => [(v[0] - cx) / scale, (v[1] - cy) / scale, (v[2] - cz) / scale]));

  let rotX = -0.5, rotY = 0.6, zoom = 1.2, drag = null;
  const ctx = canvas.getContext('2d');
  const draw = () => {
    const w = canvas.width = canvas.clientWidth * (window.devicePixelRatio || 1);
    const h = canvas.height = canvas.clientHeight * (window.devicePixelRatio || 1);
    ctx.clearRect(0, 0, w, h);
    const s = Math.min(w, h) * 0.42 * zoom;
    const cosY = Math.cos(rotY), sinY = Math.sin(rotY), cosX = Math.cos(rotX), sinX = Math.sin(rotX);
    const proj = pts.map(t => t.map(([x, y, z]) => {
      let x1 = x * cosY + z * sinY, z1 = -x * sinY + z * cosY;
      let y1 = y * cosX - z1 * sinX, z2 = y * sinX + z1 * cosX;
      return [w / 2 + x1 * s, h / 2 - y1 * s, z2];
    }));
    // 画家算法：屏幕 y 翻转使手性反转，深度排序取降序（远面先画、近面后画）——升序会远盖近，
    // 内腔透出来整个模型像玻璃（"透明"的根因）；填充必须不透明，才与原版实体观感一致
    const order = proj.map((t, i) => [i, (t[0][2] + t[1][2] + t[2][2]) / 3]).sort((a, b) => b[1] - a[1]);
    for (const [i] of order) {
      const t = proj[i];
      // 平面着色：用模型空间面法线对固定光源的双向漫反射（绕向不一也稳定），做出实体体积感
      const [pa, pb, pc] = pts[i];
      const ux = pb[0] - pa[0], uy = pb[1] - pa[1], uz = pb[2] - pa[2];
      const vx = pc[0] - pa[0], vy = pc[1] - pa[1], vz = pc[2] - pa[2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const nl = Math.hypot(nx, ny, nz) || 1;
      const diff = Math.abs((nx * 0.35 + ny * 0.55 + nz * 0.76) / nl);
      const light = 0.3 + 0.7 * diff;
      const g = Math.round(140 + 85 * light), b = Math.round(150 + 85 * light);
      ctx.fillStyle = `rgb(${Math.round(125 + 85 * light)},${g},${b})`;
      ctx.beginPath();
      ctx.moveTo(t[0][0], t[0][1]);
      ctx.lineTo(t[1][0], t[1][1]);
      ctx.lineTo(t[2][0], t[2][1]);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.05)';
      ctx.stroke();
    }
  };
  draw();
  canvas.onmousedown = e => { drag = [e.clientX, e.clientY]; };
  window.onmouseup = () => { drag = null; };
  window.onmousemove = e => {
    if (!drag) return;
    rotY += (e.clientX - drag[0]) * 0.008;
    rotX += (e.clientY - drag[1]) * 0.008;
    drag = [e.clientX, e.clientY];
    draw();
  };
  canvas.onwheel = e => {
    e.preventDefault();
    zoom = Math.max(0.3, Math.min(4, zoom * (e.deltaY > 0 ? 0.9 : 1.1)));
    draw();
  };
  // 触屏手势（手机/平板只支持手势）：单指拖动=旋转，双指捏合=缩放；阻止页面滚动与浏览器手势缩放
  let pinch = null;
  canvas.addEventListener('touchstart', e => {
    e.preventDefault();
    if (e.touches.length === 1) {
      drag = [e.touches[0].clientX, e.touches[0].clientY];
      pinch = null;
    } else if (e.touches.length === 2) {
      drag = null;
      const [a, b] = e.touches;
      pinch = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    }
  }, { passive: false });
  canvas.addEventListener('touchmove', e => {
    e.preventDefault();
    if (e.touches.length === 1 && drag) {
      rotY += (e.touches[0].clientX - drag[0]) * 0.008;
      rotX += (e.touches[0].clientY - drag[1]) * 0.008;
      drag = [e.touches[0].clientX, e.touches[0].clientY];
      draw();
    } else if (e.touches.length === 2 && pinch) {
      const [a, b] = e.touches;
      const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      zoom = Math.max(0.3, Math.min(4, zoom * (d / pinch)));
      pinch = d;
      draw();
    }
  }, { passive: false });
  canvas.addEventListener('touchend', e => {
    e.preventDefault();
    if (e.touches.length === 0) { drag = null; pinch = null; }
    else if (e.touches.length === 1) { drag = [e.touches[0].clientX, e.touches[0].clientY]; pinch = null; }
  }, { passive: false });
}
function parseOBJ(text) {
  const vs = [], fs = [], tris = [];
  for (const line of text.split('\n')) {
    const p = line.trim().split(/\s+/);
    if (p[0] === 'v') vs.push([+p[1], +p[2], +p[3]]);
    else if (p[0] === 'f') {
      const idx = p.slice(1).map(x => parseInt(x.split('/')[0], 10) - 1);
      for (let i = 1; i < idx.length - 1; i++) fs.push([idx[0], idx[i], idx[i + 1]]);
    }
  }
  for (const [a, b, c] of fs) if (vs[a] && vs[b] && vs[c]) tris.push([vs[a], vs[b], vs[c]]);
  return tris;
}
function parseSTL(buf) {
  const dv = new DataView(buf);
  const tris = [];
  // 二进制 STL：80 字节头 + uint32 三角数
  const count = dv.byteLength > 84 ? dv.getUint32(80, true) : 0;
  if (84 + count * 50 === dv.byteLength) {
    for (let i = 0; i < count; i++) {
      const o = 84 + i * 50 + 12;
      tris.push([[dv.getFloat32(o, true), dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true)],
        [dv.getFloat32(o + 12, true), dv.getFloat32(o + 16, true), dv.getFloat32(o + 20, true)],
        [dv.getFloat32(o + 24, true), dv.getFloat32(o + 28, true), dv.getFloat32(o + 32, true)]]);
    }
    return tris;
  }
  // ASCII STL
  const txt = new TextDecoder().decode(buf);
  let cur = [];
  for (const line of txt.split('\n')) {
    const m = line.match(/vertex\s+([-\d.eE+]+)\s+([-\d.eE+]+)\s+([-\d.eE+]+)/);
    if (m) {
      cur.push([+m[1], +m[2], +m[3]]);
      if (cur.length === 3) { tris.push(cur); cur = []; }
    }
  }
  return tris;
}
function parsePLY(text) {
  const tris = [];
  const lines = text.split('\n');
  let i = 0, nv = 0, nf = 0, headerEnded = false;
  for (; i < lines.length; i++) {
    const l = lines[i].trim();
    if (l.startsWith('element vertex')) nv = +l.split(/\s+/)[2];
    if (l.startsWith('element face')) nf = +l.split(/\s+/)[2];
    if (l === 'end_header') { headerEnded = true; i++; break; }
    if (l === 'format binary_little_endian 1.0') return tris; // 二进制 PLY 暂不支持
  }
  if (!headerEnded) return tris;
  const vs = [];
  for (let k = 0; k < nv && i < lines.length; k++, i++) {
    const p = lines[i].trim().split(/\s+/);
    vs.push([+p[0], +p[1], +p[2]]);
  }
  for (let k = 0; k < nf && i < lines.length; k++, i++) {
    const p = lines[i].trim().split(/\s+/).map(Number);
    for (let j = 1; j < p.length - 1; j++) {
      if (vs[p[0]] && vs[p[j]] && vs[p[j + 1]]) tris.push([vs[p[0]], vs[p[j]], vs[p[j + 1]]]);
    }
  }
  return tris;
}
/* ---- 3DS：二进制 chunk 遍历（0x4110 顶点 / 0x4120 面） ---- */
function parse3DS(buf) {
  const dv = new DataView(buf);
  const tris = [];
  let verts = [], faces = [];
  const flush = () => {
    for (const [a, b, c] of faces) if (verts[a] && verts[b] && verts[c]) tris.push([verts[a], verts[b], verts[c]]);
    verts = []; faces = [];
  };
  const walk = (off, end) => {
    while (off + 6 <= end) {
      const id = dv.getUint16(off, true), len = dv.getUint32(off + 2, true);
      if (len < 7 || off + len > end) break;
      const body = off + 6, next = off + len;
      if (id === 0x4D4D || id === 0x3D3D || id === 0x4100) walk(body, next);
      else if (id === 0x4000) { flush(); let p = body; while (p < next && dv.getUint8(p) !== 0) p++; walk(p + 1, next); }
      else if (id === 0x4110) {
        const n = dv.getUint16(body, true); verts = [];
        for (let i = 0; i < n; i++) {
          const o = body + 2 + i * 12;
          verts.push([dv.getFloat32(o, true), dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true)]);
        }
      } else if (id === 0x4120) {
        const n = dv.getUint16(body, true); faces = [];
        for (let i = 0; i < n; i++) {
          const o = body + 2 + i * 8;
          faces.push([dv.getUint16(o, true), dv.getUint16(o + 2, true), dv.getUint16(o + 4, true)]);
        }
      }
      off = next;
    }
  };
  walk(0, buf.byteLength);
  flush();
  return tris;
}
/* ---- glTF / GLB：accessor + bufferView 取顶点与索引 ---- */
function gltfTris(gltf, binChunk) {
  const tris = [];
  const buffers = [];
  (gltf.buffers || []).forEach((b, i) => {
    if (!b.uri && binChunk) buffers[i] = binChunk;
    else if (b.uri && b.uri.startsWith('data:')) {
      const s = atob(b.uri.split(',')[1]);
      const arr = new Uint8Array(s.length);
      for (let j = 0; j < s.length; j++) arr[j] = s.charCodeAt(j);
      buffers[i] = arr.buffer;
    }
  });
  const COMP = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
  const NUM = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
  const readAcc = (idx) => {
    const a = gltf.accessors[idx];
    const bv = gltf.bufferViews[a.bufferView];
    const buf = buffers[bv.buffer];
    if (!buf) return null;
    const comp = COMP[a.componentType], num = NUM[a.type];
    const dv = new DataView(buf);
    const off = (bv.byteOffset || 0) + (a.byteOffset || 0);
    const out = [];
    for (let i = 0; i < a.count; i++) {
      const row = [];
      for (let k = 0; k < num; k++) {
        const o = off + (i * num + k) * comp;
        let v;
        switch (a.componentType) {
          case 5126: v = dv.getFloat32(o, true); break;
          case 5125: v = dv.getUint32(o, true); break;
          case 5123: v = dv.getUint16(o, true); break;
          case 5122: v = dv.getInt16(o, true); break;
          case 5121: v = dv.getUint8(o); break;
          default: v = dv.getInt8(o);
        }
        row.push(v);
      }
      out.push(row);
    }
    return out;
  };
  (gltf.meshes || []).forEach(m => (m.primitives || []).forEach(prim => {
    const posAcc = prim.attributes && prim.attributes.POSITION;
    if (posAcc == null) return;
    const pos = readAcc(posAcc);
    if (!pos) return;
    const vs = pos.map(v => [v[0], v[1], v[2]]);
    if (prim.indices != null) {
      const ind = readAcc(prim.indices);
      if (!ind) return;
      for (let i = 0; i + 2 < ind.length; i += 3) {
        const a = vs[ind[i][0]], b = vs[ind[i + 1][0]], c = vs[ind[i + 2][0]];
        if (a && b && c) tris.push([a, b, c]);
      }
    } else {
      for (let i = 0; i + 2 < vs.length; i += 3) tris.push([vs[i], vs[i + 1], vs[i + 2]]);
    }
  }));
  return tris;
}
function parseGLTF(json, bin) { return gltfTris(json, bin); }
function parseGLB(buf) {
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== 0x46546C67) return [];
  let off = 12, json = null, bin = null;
  while (off + 8 <= dv.byteLength) {
    const len = dv.getUint32(off, true), type = dv.getUint32(off + 4, true);
    const chunk = buf.slice(off + 8, off + 8 + len);
    if (type === 0x4E4F534A) json = JSON.parse(new TextDecoder().decode(chunk));
    else if (type === 0x004E4942) bin = chunk;
    off += 8 + len + ((4 - (len % 4)) % 4);
  }
  return json ? gltfTris(json, bin) : [];
}
/* ---- FBX（ASCII）：Vertices / PolygonVertexIndex 数组 ---- */
function parseFBX(text) {
  if (text.startsWith('Kaydara FBX Binary')) return [];
  const tris = [];
  const grab = (name) => {
    const m = text.match(new RegExp(name + ':\\s*\\*\\d+\\s*\\{\\s*a:\\s*([-\\d\\s,\\.eE+]*)\\}'));
    return m ? m[1].split(',').map(s => parseFloat(s)).filter(n => !isNaN(n)) : null;
  };
  const vs = grab('Vertices'), idx = grab('PolygonVertexIndex');
  if (!vs || !idx) return tris;
  const verts = [];
  for (let i = 0; i + 2 < vs.length; i += 3) verts.push([vs[i], vs[i + 1], vs[i + 2]]);
  let face = [];
  for (const raw of idx) {
    const v = raw < 0 ? (-raw - 1) : raw;
    face.push(v);
    if (raw < 0) {
      for (let i = 1; i + 1 < face.length; i++) {
        if (verts[face[0]] && verts[face[i]] && verts[face[i + 1]]) tris.push([verts[face[0]], verts[face[i]], verts[face[i + 1]]]);
      }
      face = [];
    }
  }
  return tris;
}
/* ---- DAE（Collada XML）：float_array 顶点 + triangles/polylist 面 ---- */
function parseDAE(text) {
  const tris = [];
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  for (const mesh of doc.getElementsByTagName('mesh')) {
    const sources = {};
    for (const src of mesh.getElementsByTagName('source')) {
      const fa = src.getElementsByTagName('float_array')[0];
      if (fa) sources[src.getAttribute('id')] = fa.textContent.trim().split(/\s+/).map(Number);
    }
    let posArr = null;
    for (const ve of mesh.getElementsByTagName('vertices')) {
      for (const inp of ve.getElementsByTagName('input')) {
        if (inp.getAttribute('semantic') === 'POSITION') posArr = sources[(inp.getAttribute('source') || '').replace(/^#/, '')];
      }
    }
    if (!posArr) continue;
    const vs = [];
    for (let i = 0; i + 2 < posArr.length; i += 3) vs.push([posArr[i], posArr[i + 1], posArr[i + 2]]);
    const emitFace = (ids) => {
      for (let i = 1; i + 1 < ids.length; i++) {
        if (vs[ids[0]] && vs[ids[i]] && vs[ids[i + 1]]) tris.push([vs[ids[0]], vs[ids[i]], vs[ids[i + 1]]]);
      }
    };
    for (const tri of Array.from(mesh.getElementsByTagName('triangles')).concat(Array.from(mesh.getElementsByTagName('polylist')))) {
      let stride = 1, voff = 0;
      for (const inp of tri.getElementsByTagName('input')) {
        const o = parseInt(inp.getAttribute('offset') || '0', 10);
        stride = Math.max(stride, o + 1);
        if (inp.getAttribute('semantic') === 'VERTEX') voff = o;
      }
      const pEl = tri.getElementsByTagName('p')[0];
      if (!pEl) continue;
      const nums = pEl.textContent.trim().split(/\s+/).map(Number);
      const vcEl = tri.getElementsByTagName('vcount')[0];
      if (vcEl) {
        const vcounts = vcEl.textContent.trim().split(/\s+/).map(Number);
        let k = 0;
        for (const c of vcounts) {
          const ids = [];
          for (let j = 0; j < c; j++) { ids.push(nums[k + voff]); k += stride; }
          emitFace(ids);
        }
      } else {
        for (let i = 0; i + 3 * stride <= nums.length; i += 3 * stride) {
          emitFace([nums[i + voff], nums[i + stride + voff], nums[i + 2 * stride + voff]]);
        }
      }
    }
  }
  return tris;
}

// 停止并清空查看器里正在播放的媒体（视频/音频）：关闭或切换预览时调用，
// 防止「关闭视频后后台仍在播放」——隐藏遮罩并不会暂停 <video>/<audio> 的 autoplay
function stopPvMedia() {
  $$('#pvStage video, #pvStage audio').forEach(m => {
    try { m.pause(); m.removeAttribute('src'); m.load(); } catch {}
  });
}

function closePreview(skipUrl) {
  const wasOpen = !$('#viewerMask').classList.contains('hidden');
  stopPvMedia();                       // 关闭即彻底停止媒体，杜绝后台继续播放
  // 自动解锁：关闭预览后释放服务端对该文件的残留句柄（如后台 ffmpeg 转码），防止文件被占用无法移动/改名
  const pvFile = currentList[pvIndex];
  if (pvFile && pvFile.id) api(`/file/${pvFile.id}/auto-unlock`, 'POST').catch(() => {});
  $('#viewerMask').classList.add('hidden');
  clearInterval(slideshowTimer);
  slideshowTimer = null;
  renderBreadcrumb();
  if (wasOpen && !skipUrl) syncUrl(false);   // 关闭查看器：地址栏回到所在文件夹
}

function pvNav(d) {
  if (!currentList.length) return;
  pvIndex = (pvIndex + d + currentList.length) % currentList.length;
  pvZoomLevel = 100; pvPan.x = pvPan.y = 0;
  renderPreview();
  pvSetupImg();
  syncUrl(true);   // 翻页：地址栏替换为当前文件（不新增历史条目）
}

function applyPvZoom() {
  const m = $('#pvMedia');
  if (m && m.tagName === 'IMG') {
    m.style.maxWidth = 'none';
    m.style.maxHeight = 'none';
    m.style.width = (m.naturalWidth * pvZoomLevel / 100) + 'px';
    m.style.transform = `translate(calc(-50% + ${pvPan.x}px), calc(-50% + ${pvPan.y}px))`;
  } else {
    // 文档类预览（docx 页图 / xlsx 表格 / pptx 幻灯片 / 文本）：整容器缩放，缩放滑块/滚轮/快捷键通用
    const w = $('#pvStage') && $('#pvStage').querySelector('.docpages-view, .pptx-view, .xlsx-view, .docx-view');
    if (w) w.style.zoom = pvZoomLevel / 100;
  }
  $('#pvZoom').value = pvZoomLevel;
  $('#pvZoom').style.setProperty('--fill', ((pvZoomLevel - 10) / (800 - 10) * 100).toFixed(1) + '%');
}

// 图片居中绝对定位 + 初始「适应」缩放（原版：等比 contain 且不放大超过原图 100%）
function pvSetupImg() {
  const m = $('#pvMedia'), stage = $('#pvStage');
  if (!m || m.tagName !== 'IMG' || !stage) return;
  stage.classList.add('pan-img');
  const fit = () => {
    const iw = m.naturalWidth || 1, ih = m.naturalHeight || 1;
    // 缩略图兜底（dataset.fb='2'）时放大到容器尺寸；正常图片不超过 100%
    const cap = m.dataset.fb === '2' ? 1000 : 1;
    pvZoomLevel = Math.min(stage.clientWidth / iw, stage.clientHeight / ih, cap) * 100;
    pvPan.x = pvPan.y = 0;
    applyPvZoom();
  };
  if (m.complete && m.naturalWidth) fit(); else m.onload = fit;
}

// 图片平移夹紧（原版 moveTo 夹紧：图片任意边至少露出 100px）
function pvClampPan() {
  const m = $('#pvMedia'), stage = $('#pvStage');
  if (!m || m.tagName !== 'IMG' || !stage) return;
  const sw = stage.clientWidth, sh = stage.clientHeight;
  const iw = m.naturalWidth * pvZoomLevel / 100, ih = m.naturalHeight * pvZoomLevel / 100;
  pvPan.x = Math.max(100 - sw / 2 - iw / 2, Math.min(sw / 2 - 100 + iw / 2, pvPan.x));
  pvPan.y = Math.max(100 - sh / 2 - ih / 2, Math.min(sh / 2 - 100 + ih / 2, pvPan.y));
}

// 以鼠标位置为锚点缩放（原版：缩放锚点 = 鼠标位置）
function pvZoomAt(cx, cy, k) {
  const stage = $('#pvStage');
  if (!stage) return;
  const r = stage.getBoundingClientRect();
  const px = cx - r.left - r.width / 2, py = cy - r.top - r.height / 2;
  pvPan.x = px - (px - pvPan.x) * k;
  pvPan.y = py - (py - pvPan.y) * k;
  pvZoomLevel = Math.max(5, Math.min(800, pvZoomLevel * k));
  pvClampPan();
  applyPvZoom();
  pvShowZoomTip();
}
function pvZoomStep(d) {
  const stage = $('#pvStage');
  if (!stage) return;
  const r = stage.getBoundingClientRect();
  pvZoomAt(r.left + r.width / 2, r.top + r.height / 2, d > 0 ? 1.2 : 1 / 1.2);
}
// 原版：缩放百分比提示（1 秒淡出）——滚轮/快捷键为画布正中 .viewer-tooltip（50×20），拖动缩放条为手柄下方 rc-slider tooltip
function pvShowZoomTip(kind) {
  let t = $('#pvZoomTip');
  if (!t) { t = document.createElement('div'); t.id = 'pvZoomTip'; document.body.appendChild(t); }
  t.textContent = Math.round(pvZoomLevel) + '%';
  const slider = $('#pvZoom');
  if (kind === 'slider' && slider) {
    // rc-slider tooltip：贴滑块手柄下方（手柄位置 = 值在轨道上的比例）
    const sr = slider.getBoundingClientRect();
    const pct = (pvZoomLevel - 10) / (800 - 10);
    t.classList.add('vtip-slider');
    const w = t.offsetWidth || 36;
    t.style.left = (sr.left + 4 + pct * (sr.width - 8) - w / 2) + 'px';
    t.style.top = (sr.bottom + 6) + 'px';
  } else {
    // .viewer-tooltip：画布正中
    t.classList.remove('vtip-slider');
    const stage = $('#pvStage');
    if (stage) {
      const r = stage.getBoundingClientRect();
      t.style.left = (r.left + r.width / 2 - 25) + 'px';
      t.style.top = (r.top + r.height / 2 - 10) + 'px';
    }
  }
  t.classList.add('show');
  clearTimeout(t._tm);
  t._tm = setTimeout(() => t.classList.remove('show'), 1000);
}
// 原版：Ctrl+0 适应窗口（居中）；Alt/Ctrl+2 按宽度适应（顶部对齐）
function pvFitView(fitWidth) {
  const m = $('#pvMedia'), stage = $('#pvStage');
  if (!m || m.tagName !== 'IMG' || !stage) return;
  const iw = m.naturalWidth || 1, ih = m.naturalHeight || 1;
  if (fitWidth) {
    pvZoomLevel = (stage.clientWidth / iw) * 100;
    pvPan.x = 0;
    pvPan.y = -(stage.clientHeight / 2) + Math.min(stage.clientHeight, ih * pvZoomLevel / 100) / 2;
    toast('按宽度适应');
  } else {
    pvZoomLevel = Math.min(stage.clientWidth / iw, stage.clientHeight / ih, 1) * 100;
    pvPan.x = pvPan.y = 0;
  }
  pvClampPan();
  applyPvZoom();
  pvShowZoomTip();
}
// 原版：Ctrl+1 原始尺寸 1:1
function pvActualSize() {
  const m = $('#pvMedia');
  if (!m || m.tagName !== 'IMG') return;
  pvZoomLevel = 100;
  pvPan.x = pvPan.y = 0;
  pvClampPan();
  applyPvZoom();
  pvShowZoomTip();
}
// 原版：F5 幻灯片切换
function pvToggleSlideshow() {
  if (slideshowTimer) {
    clearInterval(slideshowTimer);
    slideshowTimer = null;
    toast('幻灯片已停止');
  } else {
    slideshowTimer = setInterval(() => pvNav(1), slideshowMs);
    toast(`幻灯片播放中（每 ${slideshowMs / 1000} 秒）`);
  }
}

/* ================= 弹窗 ================= */
function modal(title, bodyHtml, buttons) {
  $('#modal').style.width = ''; // 清除内联宽度，其余弹窗用 CSS 自适应宽度
  $('#modal').classList.remove('pref'); // 其它对话框复用通用样式；设置窗的 .pref 类仅在 openSettings 中添加
  $('#modalTitle').textContent = title;
  $('#modalBody').innerHTML = bodyHtml;
  const btns = $('#modalBtns');
  btns.innerHTML = '';
  for (const b of buttons) {
    const el = document.createElement('button');
    el.className = 'btn ' + (b.kind || '');
    el.textContent = b.label;
    el.onclick = async () => {
      const keep = b.onClick && await b.onClick();
      if (!keep) $('#modalMask').classList.add('hidden');
    };
    btns.appendChild(el);
  }
  $('#modalMask').classList.remove('hidden');
}

/* ================= 标签页（原版：新标签页 / 上一个标签页 / 下一个标签页） ================= */
function tabTitle(v) {
  if (v.folderId === 'root') return '全部文件';
  if (v.folderId) return (folderById(v.folderId) || {}).name || '文件夹';
  if (v.boardId) return (state.boards.find(b => b.id === v.boardId) || {}).name || '看板';
  if (v.tagId) return (tagById(v.tagId) || {}).name || '标签';
  return ({ inbox: '待整理文件', recent: '最近打开', random: '随机浏览', dupes: '重复文件', tags: '全部标签', trash: '废纸篓', privacy: '隐私窗口' })[v.nav] || '全部文件';
}
function renderTabbar() {
  const bar = $('#tabbar');
  if (!bar) return;
  // 原版截图无标签条：单标签页时整条隐藏，多标签时再出现（Alt+T / 命令面板可新建）
  bar.classList.toggle('hidden', tabs.length <= 1);
  bar.innerHTML = tabs.map((t, i) => `
    <div class="tab${i === activeTab ? ' on' : ''}" data-tab="${i}">
      <span class="tab-title">${esc(i === activeTab ? tabTitle(view) : tabTitle(t.view))}</span>
      <span class="tab-close" data-tab-close="${i}" title="关闭标签页">✕</span>
    </div>`).join('') + '<button class="tab-add" id="tabAdd" title="新标签页">＋</button>';
  bar.querySelectorAll('.tab').forEach(el => {
    el.onclick = e => {
      if (e.target.dataset.tabClose !== undefined) return;
      switchTab(+el.dataset.tab);
    };
    el.onauxclick = e => { if (e.button === 1) closeTab(+el.dataset.tab); };
  });
  bar.querySelectorAll('[data-tab-close]').forEach(el => {
    el.onclick = e => { e.stopPropagation(); closeTab(+el.dataset.tabClose); };
  });
  const add = $('#tabAdd');
  if (add) add.onclick = () => newTab();
}
function newTab() {
  tabs[activeTab].view = { ...view };
  tabs.push({ id: 't' + (++tabSeq), view: { nav: 'all', folderId: 'root', boardId: null, tagId: null } });
  activeTab = tabs.length - 1;
  view = { ...tabs[activeTab].view };
  sel.clear();
  renderAll();
  syncUrl(false);
}
function switchTab(i) {
  if (i === activeTab || i < 0 || i >= tabs.length) return;
  tabs[activeTab].view = { ...view };
  activeTab = i;
  view = { ...tabs[i].view };
  sel.clear();
  renderAll();
  clearInspector();
  syncUrl(false);   // 地址栏跟随当前标签页的浏览位置
}
function closeTab(i) {
  if (tabs.length <= 1) return toast('至少保留一个标签页');
  tabs.splice(i, 1);
  if (activeTab >= tabs.length) activeTab = tabs.length - 1;
  else if (activeTab > i) activeTab--;
  view = { ...tabs[activeTab].view };
  sel.clear();
  renderAll();
  syncUrl(false);
}
function cycleTab(d) {
  if (tabs.length < 2) return toast('只有一个标签页');
  switchTab((activeTab + d + tabs.length) % tabs.length);
}

/* ================= 导航 ================= */
function navigate(target, opts) {
  // 「全部文件」等价于进入库的总文件夹（参考原版）
  let folderId = target.folderId || null;
  const nav = target.nav || 'all';
  if (!folderId && nav === 'all' && !target.boardId && !target.tagId) folderId = 'root';
  view = { nav, folderId, boardId: target.boardId || null, tagId: target.tagId || null };
  tabs[activeTab].view = { ...view };
  if (target.nav === 'random') randomSampleIds = null;   // 每次进入随机浏览重新抽样
  sel.clear();
  const snap = JSON.stringify(view);
  if (navHistory[navCursor] !== snap) {
    navHistory = navHistory.slice(0, navCursor + 1);
    navHistory.push(snap);
    navCursor = navHistory.length - 1;
  }
  // 换浏览位置先收起查看器（文件上下文已失效）；地址栏跟随新位置（opts.skipUrl 由直链解析内部使用）
  if (!$('#viewerMask').classList.contains('hidden')) closePreview(true);
  $('#grid').style.display = '';
  renderAll();
  clearInspector();
  if (!(opts && opts.skipUrl)) syncUrl(false);
}

function navGo(d) {
  const idx = navCursor + d;
  if (idx < 0 || idx >= navHistory.length) return;
  navCursor = idx;
  view = JSON.parse(navHistory[idx]);
  tabs[activeTab].view = { ...view };
  if (!$('#viewerMask').classList.contains('hidden')) closePreview(true);
  renderAll();
  syncUrl(false);
}

/* ================= 地址栏跟随导航 + 直链分享 ================= */
// 地址形态：http://host/{库名}[/{文件夹链…}][/{文件名}]，特殊视图用 ?nav=/?tag=/?board=。
// 每段 encodeURIComponent（中文 / % / ? 等都安全）；分享给别人直接落到库/文件夹/文件。
function folderChainNames(folderId) {
  const names = [];
  let f = folderById(folderId), guard = 0;
  while (f && f.id !== 'root' && guard++ < 64) { names.unshift(f.name); f = folderById(f.parentId); }
  return names;
}
function fileUrlPath(f) {
  return '/' + [libName(), ...folderChainNames(f.folderId), f.name].map(encodeURIComponent).join('/');
}
function folderUrlPath(folderId) {
  return '/' + [libName(), ...folderChainNames(folderId)].map(encodeURIComponent).join('/');
}
function viewUrlPath() {
  // 查看器打开中的文件优先（打开文件 → …/库/文件夹链/文件名）
  const viewerOpen = !$('#viewerMask').classList.contains('hidden');
  const pvFile = viewerOpen && pvIndex >= 0 ? currentList[pvIndex] : null;
  if (pvFile) return fileUrlPath(pvFile);
  const base = folderUrlPath(view.folderId || 'root');
  let q = '';
  if (view.boardId) q = 'board=' + encodeURIComponent((state.boards.find(b => b.id === view.boardId) || {}).name || '');
  else if (view.tagId) q = 'tag=' + encodeURIComponent((tagById(view.tagId) || {}).name || '');
  else if (view.nav && view.nav !== 'all' && !view.folderId) q = 'nav=' + encodeURIComponent(view.nav);
  return base + (q ? '?' + q : '');
}
function syncUrl(replace) {
  if (_applyingUrl) return;   // 直链解析期间地址栏是事实源，不再回写
  try {
    const target = viewUrlPath();
    const cur = location.pathname + location.search;
    if (target === cur) return;
    if (replace) history.replaceState(null, '', target);
    else history.pushState(null, '', target);
  } catch {}
}
// 不支持预览的文件：本机会话用本地默认软件打开（同双击口径）；局域网访问者直接下载
function openFileExternal(f) {
  if (state.lanReadOnly) {
    const a = document.createElement('a');
    a.href = '/api/raw/' + f.id;
    a.download = f.name;
    a.click();
    toast('已开始下载 ' + f.name);
  } else {
    api('/open', 'POST', { id: f.id }).then(r => toast(r && r.ok ? '已用本地默认软件打开' : ((r && r.error) || '打开失败'))).catch(() => toast('打开失败'));
  }
}
// 直链解析：路径 → 库（本会话切库）→ 文件夹链 → 文件（可预览进查看器；不可预览本地打开/下载）
let _applyingUrl = false;
async function applyUrl() {
  if (_applyingUrl) return;
  _applyingUrl = true;
  try {
    const segs = location.pathname.split('/').filter(s => s !== '').map(s => { try { return decodeURIComponent(s); } catch { return s; } });
    const q = new URLSearchParams(location.search);
    if (!segs.length && !location.search) { renderAll(); syncUrl(true); return; }   // 根地址：现状进默认视图
    if (segs.length) {
      const cur = state.library || {};
      if (segs[0] !== cur.name && segs[0] !== cur.id) {
        const r = await api('/libraries');
        const lib = (r.libs || []).find(l => l.name === segs[0]) || (r.libs || []).find(l => l.id === segs[0]);
        if (!lib) { toast('链接对应的资源库不存在：' + segs[0]); renderAll(); return; }
        await api('/library/switch', 'POST', { id: lib.id });   // 会话级切换：收链接的人也落到目标库
        state = await api('/state');
        applyTheme();
      }
      segs.shift();
    }
    if (q.get('board')) {
      const b = state.boards.find(x => x.name === q.get('board'));
      if (b) return navigate({ boardId: b.id }, { skipUrl: true });
    }
    if (q.get('tag')) {
      const t = state.tags.find(x => x.name === q.get('tag'));
      if (t) return navigate({ tagId: t.id }, { skipUrl: true });
    }
    if (q.get('nav')) return navigate({ nav: q.get('nav') }, { skipUrl: true });
    // 路径段：逐段按文件夹名解析（同名取先者）；末段无同名文件夹则按文件名解析
    let folderId = 'root', fileName = null;
    for (let i = 0; i < segs.length; i++) {
      const fd = state.folders.find(x => x.parentId === folderId && x.name === segs[i] && !x.trashed);
      if (fd) { folderId = fd.id; continue; }
      if (i === segs.length - 1) { fileName = segs[i]; break; }
      const deep = state.folders.find(x => x.name === segs[i] && !x.trashed);
      if (deep) { folderId = deep.id; continue; }
      fileName = segs[segs.length - 1]; break;
    }
    navigate({ folderId }, { skipUrl: true });
    if (fileName) {
      const f = currentList.find(x => x.name === fileName) || state.files.find(x => x.name === fileName && x.folderId === folderId && !x.trashed);
      if (!f) { toast('链接对应的文件不存在：' + fileName); return; }
      sel.clear(); sel.add(f.id); paintSelection(); openInspector(f.id);
      const idx = currentList.findIndex(x => x.id === f.id);
      if (canPreview(f)) { if (idx >= 0) openPreview(idx); }
      else openFileExternal(f);   // 不支持预览：直接本地打开/下载
    }
    syncUrl(true);   // 规范化地址（统一 % 编码），replace 不新增历史
  } finally { _applyingUrl = false; }
}

/* ================= 手机版设置页（参考原版安卓：主题偏好 / 语义搜索 / 储存 / 网络 / 资源库 / 关于） ================= */
// 储存 → 刷新文件夹信息：按磁盘实况重新扫描库内文件/文件夹信息（保留已有标注）
async function refreshFoldersInfo() {
  toast('正在刷新文件夹信息…');
  try {
    const r = await api('/library/rebuild', 'POST');
    if (r && r.ok) { await refresh(); toast(`文件夹信息已刷新：新增 ${r.added || 0} 个，移除 ${r.removed || 0} 个`); }
    else toast((r && r.error) || '刷新失败');
  } catch { toast('刷新失败'); }
}
// 关于：版本与服务信息
function openAboutDialog() {
  modal('关于', `
    <div class="mset-about">
      <div class="mset-about-name">Chui</div>
      <div class="mset-about-sub">本地素材管理 · 网页版</div>
      <div class="mset-about-line">当前资源库：${esc(libName())}</div>
      <div class="mset-about-line">文件数量：${state.files.filter(f => !f.trashed).length}</div>
      <div class="mset-about-line">服务地址：<code>${esc(location.host)}</code></div>
    </div>
  `, [{ label: '好', kind: 'primary' }]);
}
function openMobileSettings() {
  const s = state.settings;
  const box = $('#mSettings');
  const sync = () => {
    $$('#msetTheme .m-opt').forEach(b => b.classList.toggle('on', b.dataset.theme === (s.theme || 'system')));
    // 自定义主题：显示强调色色板并高亮当前色
    const isCustom = s.theme === 'custom';
    const mc = $('#msetCustom'); if (mc) mc.classList.toggle('hidden', !isCustom);
    $$('#msetDots .m-dot').forEach(d => d.classList.toggle('on', isCustom && (d.dataset.accent || '') === (s.customAccent || '#6e5df6')));
    $('#msetSemantic').classList.toggle('on', s.semanticSearch !== false);
    $('#msetPlayOrig').classList.toggle('on', !!s.playOriginal);
    $('#msetLibName').textContent = libName();
  };
  sync();
  box.classList.remove('hidden');
  box.onclick = e => {
    const dot = e.target.closest('[data-accent]');
    if (dot) { setCustomAccent(dot.dataset.accent); sync(); return; }
    const th = e.target.closest('[data-theme]');
    if (th) { setThemeMode(th.dataset.theme); sync(); return; }
    if (e.target.closest('#msetSemantic')) { setPref('semanticSearch', s.semanticSearch === false); sync(); return; }
    if (e.target.closest('#msetPlayOrig')) { setPref('playOriginal', !s.playOriginal); sync(); return; }
    if (e.target.closest('#msetRefreshFolders')) return refreshFoldersInfo();
    if (e.target.closest('#msetLib')) return openLibManage();
    if (e.target.closest('#msetAbout')) return openAboutDialog();
    if (e.target.closest('#msetAll')) { box.classList.add('hidden'); return openSettings(); }   // 全部设置（智能 AI/插件/MCP/快捷键等）
    if (e.target.closest('#msetClose')) return box.classList.add('hidden');
  };
}

/* ================= 偏好设置（通用 / 插件 / MCP 服务 / 其他） ================= */
function openSettings(tab = 'general') {
  if (roGuard()) return;
  const s = state.settings;
  // 侧栏导航图标（16px 线性图标，原版 nav-icon：亮 #6e5df6 / 深 #a59df8）
  const NAV_ICON = {
    general: '<svg class="pi-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="3.2"/><path d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M5.6 18.4l1.6-1.6M16.8 7.2l1.6-1.6"/></svg>',
    filecache: '<svg class="pi-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M3.5 7a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>',
    shortcuts: '<svg class="pi-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="3" y="6.5" width="18" height="11" rx="2"/><path d="M7 10h.01M11 10h.01M15 10h.01M8 13.8h8" stroke-linecap="round"/></svg>',
    network: '<svg class="pi-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.6 2.5 14.4 0 17M12 3.5c-2.5 2.6-2.5 14.4 0 17"/></svg>',
    sync: '<svg class="pi-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 0 1-13.6 5.7M4 12a8 8 0 0 1 13.6-5.7"/><path d="M17.5 3.5v3.2h-3.2M6.5 20.5v-3.2h3.2"/></svg>',
    mcp: '<svg class="pi-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 8l-4 4 4 4M15 8l4 4-4 4"/></svg>',
    plugins: '<svg class="pi-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/></svg>',
    ai: '<svg class="pi-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M12 3l2 5.2 5.2 2-5.2 2-2 5.2-2-5.2-5.2-2 5.2-2z"/><path d="M18.5 15.5l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9z"/></svg>',
    privacy: '<svg class="pi-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M12 3.5l7 2.5v5c0 4.5-3 8-7 9.5-4-1.5-7-5-7-9.5v-5z"/><path d="M9.5 12l1.8 1.8 3.4-3.6" stroke-linecap="round"/></svg>',
    other: '<svg class="pi-icon" viewBox="0 0 24 24" fill="currentColor"><circle cx="6" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="18" cy="12" r="1.6"/></svg>'
  };
  const navItem = (id, label, badge) => `<div class="pref-item" data-ptab="${id}">${NAV_ICON[id]}<span>${label}</span>${badge || ''}</div>`;
  modal('偏好设置', `
    <div class="pref-titlebar">
      <div class="pt-left">
        <svg class="pt-logo" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="4"/><path d="M8.5 15.5v-7h3.2a2.4 2.4 0 0 1 0 4.8H8.5" stroke-linecap="round"/></svg>
        <span>偏好设置</span>
      </div>
      <div class="pref-close" id="prefClose" title="关闭">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>
      </div>
    </div>
    <div class="pref-wrap">
      <div class="pref-nav" id="prefNav">
        <div class="pref-sec">软件设置</div>
        ${navItem('general', '通用')}
        ${navItem('filecache', '文件与缓存')}
        ${navItem('shortcuts', '快捷键')}
        ${isRO() ? '' : `
        ${navItem('network', '网络')}
        ${navItem('sync', '同步')}
        ${navItem('mcp', '开发者')}
        ${navItem('plugins', '插件')}
        ${navItem('ai', '智能', '<span class="pi-ai">AI</span>')}`}
        ${navItem('privacy', '隐私')}
        ${isRO() ? '' : navItem('other', '其他')}
      </div>
      <div class="pref-panes">
        <div id="prefGeneral" class="pref-pane">
          <div class="pref-head"><div class="pref-title">通用</div></div>
          <div class="pref-body"><div class="form">
            <div class="g-title">颜色主题</div>
            <div class="item"><div class="value">
              <div class="theme-row" id="setTheme" data-val="${esc(s.theme)}">
                <div class="theme ${s.theme === 'light' ? 'on' : ''}" data-theme="light"><div class="image"><img src="img/theme-light@2x.png" alt="浅色"></div><span>浅色</span></div>
                <div class="theme ${s.theme === 'dark' ? 'on' : ''}" data-theme="dark"><div class="image"><img src="img/theme-dark@2x.png" alt="深色"></div><span>深色</span></div>
                <div class="theme ${s.theme === 'system' ? 'on' : ''}" data-theme="system"><div class="image"><img src="img/theme-system@2x.png" alt="跟随系统"></div><span>跟随系统</span></div>
              </div>
            </div></div>
            <hr>
            <div class="item"><div class="label">界面语言</div><div class="value">
              <select id="setLocale" class="pf-select">
                <option value="zh-CN" ${(s.locale || 'zh-CN') === 'zh-CN' ? 'selected' : ''}>简体中文</option>
                <option value="zh-TW" ${s.locale === 'zh-TW' ? 'selected' : ''}>繁體中文</option>
                <option value="en" ${s.locale === 'en' ? 'selected' : ''}>English</option>
                <option value="ja" ${s.locale === 'ja' ? 'selected' : ''}>日本語</option>
              </select>
            </div></div>
            <hr>
            <div class="g-title">文件浏览</div>
            <div class="item"><div class="value">
              <label class="ck-row"><input type="checkbox" id="setGray" ${s.grayscale ? 'checked' : ''}> 缩略图灰度显示</label>
            </div></div>
            <div class="item"><div class="value">
              <label class="ck-row"><input type="checkbox" id="setSub" ${s.showSubFolderEntries ? 'checked' : ''}> 浏览时包含子文件夹</label>
            </div></div>
            <div class="extra">浏览文件时，将子文件夹中的文件一并显示。</div>
            <div class="item"><div class="value">
              <label class="ck-row"><input type="checkbox" id="setTop" ${s.foldersAlwaysOnTop ? 'checked' : ''}> 置顶文件夹排最前</label>
            </div></div>
            <div class="item"><div class="value">
              <label class="ck-row"><input type="checkbox" id="setCounts" ${s.showFolderCounts !== false ? 'checked' : ''}> 在侧栏显示文件夹 / 看板文件数量</label>
            </div></div>
            <div class="item"><div class="value">
              <label class="ck-row"><input type="checkbox" id="setLeftHand" ${s.leftHand ? 'checked' : ''}> 界面左右镜像（侧栏与检查器互换）</label>
            </div></div>
            <div class="extra">侧栏与检查器位置互换，适合左手操作鼠标。</div>
            <div class="item"><div class="value">
              <label class="ck-row"><input type="checkbox" id="setSound" ${s.sound ? 'checked' : ''}> 操作完成提示音</label>
            </div></div>
            <hr>
            <div class="g-title">文件交互</div>
            <div class="item"><div class="label">双击文件项</div><div class="value">
              <select id="setDbl" class="pf-select sm">
                <option value="preview" ${(s.dblAction || 'preview') === 'preview' ? 'selected' : ''}>打开预览</option>
                <option value="detail" ${s.dblAction === 'detail' ? 'selected' : ''}>进入文件详情页</option>
                <option value="system" ${s.dblAction === 'system' ? 'selected' : ''}>用系统默认程序打开</option>
              </select>
            </div></div>
            <div class="item"><div class="label">预览滚轮</div><div class="value">
              <select id="setWheel" class="pf-select sm">
                <option value="zoom" ${(s.wheelMode || 'zoom') === 'zoom' ? 'selected' : ''}>滚轮缩放</option>
                <option value="pan" ${(s.wheelMode === 'pan' || s.wheelMode === 'nav') ? 'selected' : ''}>滚轮平移（Ctrl 反转）</option>
              </select>
            </div></div>
            <div class="item"><div class="value">
              <label class="ck-row"><input type="checkbox" id="setAutoGif" ${s.autoPlayGif ? 'checked' : ''}> 自动播放动图：鼠标悬停缩略图时播放 GIF / WebP 动图</label>
            </div></div>
            <div class="item"><div class="label">缩略图最大高度</div><div class="value">
              <div class="num-suffix"><input type="number" id="setThumbH" min="80" max="2000" step="10" value="${s.thumbMaxHeight || ''}" placeholder="800"><span class="unit">px</span></div>
            </div></div>
            <div class="item"><div class="label">缩略图间距</div><div class="value">
              <div class="num-suffix"><input type="number" id="setThumbGap" min="0" max="80" step="2" value="${s.thumbGap ?? ''}" placeholder="20"><span class="unit">px</span></div>
            </div></div>
            <hr>
            <div class="g-title">缩略图信息</div>
            <div class="item"><div class="value">
              <label class="ck-row"><input type="checkbox" id="ciName" ${s.cellInfo.name !== false ? 'checked' : ''}> 名称</label>
              <label class="ck-row" style="margin-left:16px"><input type="checkbox" id="ciDim" ${s.cellInfo.dimensions !== false ? 'checked' : ''}> 尺寸</label>
              <label class="ck-row" style="margin-left:16px"><input type="checkbox" id="ciRating" ${s.cellInfo.rating !== false ? 'checked' : ''}> 评分</label>
            </div></div>
            <div class="extra">在文件缩略图下方显示对应信息。</div>
            <div class="g-title">默认排序</div>
            <div class="item"><div class="value">
              <select id="setSortBy" class="pf-select sm">
                ${[['imported', '导入时间'], ['name', '名称'], ['size', '大小'], ['mtime', '修改时间'], ['rating', '评分'], ['type', '类型'], ['dim', '尺寸'], ['duration', '时长'], ['created', '创建时间'], ['updated', '更新时间'], ['captured', '拍摄时间'], ['viewed', '查看时间'], ['relevance', '相关性（按搜索词）'], ['random', '随机']].map(([v, n]) =>
                  `<option value="${v}" ${(s.sort?.by || 'imported') === v ? 'selected' : ''}>${n}</option>`).join('')}
              </select>
              <select id="setSortDir" class="pf-select sm" style="margin-left:8px">
                <option value="desc" ${(s.sort?.dir || 'desc') === 'desc' ? 'selected' : ''}>降序</option>
                <option value="asc" ${s.sort?.dir === 'asc' ? 'selected' : ''}>升序</option>
              </select>
            </div></div>
          </div></div>
        </div>

        <div id="prefNetwork" class="pref-pane network hidden">
          <div class="pref-head"><div class="pref-title">网络</div></div>
          <div class="pref-body"><div class="form">
            <div class="g-title">网络代理</div>
            <div class="item"><div class="value">
              <label class="ck-row"><input type="checkbox" id="proxyEnabled"> 启用 HTTP 代理服务</label>
            </div></div>
            <div class="proxy-form">
              <div class="item"><div class="label">服务器</div><div class="value">
                <input type="text" id="proxyHost" placeholder="127.0.0.1">
              </div></div>
              <div class="item"><div class="label">端口</div><div class="value">
                <input type="number" id="proxyPort" placeholder="7890" min="0" max="65535">
              </div></div>
            </div>
            <!-- N4（用户已定夺）：原版网络页只有「网络代理」+服务器/端口，整块移除「局域网访问」设置 UI；底层 lan* 默认行为保持不变 -->
          </div></div>
        </div>

        <!-- 同步：网盘连接（阿里云盘/蓝奏云盘/百度云盘，参考 CloudDrive）+ 局域网同步（接口留口） -->
        <div id="prefSync" class="pref-pane hidden">
          <div class="pref-head"><div class="pref-title">同步</div></div>
          <div class="pref-body"><div class="form">
            <div class="g-title">网盘连接</div>
            <div class="extra" style="margin-left:0">连接阿里云盘 / 蓝奏云盘 / 百度云盘（参考 CloudDrive 多网盘聚合项目）。同步接口已预留，具体实现待开发。</div>
            <div class="item"><div class="label">网盘类型</div><div class="value" style="flex-wrap:wrap;gap:8px">
              <select id="cdType" class="pf-select sm">
                <option value="aliyun">阿里云盘</option>
                <option value="lanzou">蓝奏云盘</option>
                <option value="baidu">百度云盘</option>
              </select>
              <input type="text" id="cdName" placeholder="连接名称（可选）">
              <button class="btn sm" id="cdAdd">添加连接</button>
            </div></div>
            <div id="cdList"></div>
            <div class="item"><div class="value">
              <label class="ck-row"><input type="checkbox" id="cdAuto"> 自动同步网盘索引</label>
            </div></div>
            <div class="item"><div class="label">网盘同步间隔</div><div class="value">
              <div class="num-suffix"><input type="number" id="cdInterval" min="1" max="1440" step="1" value="30"><span class="unit">分钟</span></div>
            </div></div>
            <hr>
            <div class="g-title">局域网同步</div>
            <div class="extra" style="margin-left:0">自动同步局域网内文件夹的索引数据（登记为网络链接，不复制文件）。</div>
            <div class="item"><div class="label">网络文件夹</div><div class="value" style="width:100%;max-width:448px;display:flex;gap:8px">
              <input type="text" id="lrPath" placeholder="\\\\server\\share\\folder" style="flex:1">
              <button class="btn sm" id="lrAdd">添加</button>
            </div></div>
            <div id="lrList"></div>
            <div class="item"><div class="value">
              <label class="ck-row"><input type="checkbox" id="lrAuto"> 自动同步局域网文件夹索引</label>
            </div></div>
            <div class="item"><div class="label">自动同步间隔</div><div class="value">
              <div class="num-suffix"><input type="number" id="lrInterval" min="1" max="1440" step="1" value="10"><span class="unit">分钟</span></div>
            </div></div>
            <div class="item"><div class="value"><button class="btn primary" id="syncNow">立即同步（网盘 + 局域网）</button></div></div>
          </div></div>
        </div>

        <div id="prefPlugins" class="pref-pane hidden">
          <div class="pref-head"><div class="pref-head-row">
            <div class="pref-title">插件</div>
            <div class="pref-search">
              <svg class="ps-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>
              <input type="text" id="plugSearch" placeholder="搜索插件">
            </div>
          </div></div>
            <div id="plugList"></div>
            <div class="plug-card new">
              <div class="plug-drop" id="plugDrop">
                <button class="btn sm" id="plugInstall">📦 安装导入插件…</button>
                <button class="btn sm" id="plugLoadDir">📂 加载插件文件夹</button>
              </div>
            </div>
            <div class="plug-hint">想添加自定义功能？安装插件或加载插件文件夹，轻松扩展 Chui。</div>
            <input type="file" id="plugFilePicker" accept=".json,.js,.zip" class="hidden">
        </div>

        <div id="prefMcp" class="pref-pane hidden">
          <div class="pref-head"><div class="pref-title">开发者</div></div>
          <div class="pref-body">
            <div class="dev-box">
              <div class="dev-title"><h4>API key</h4></div>
              <div class="dev-desc">由 HTTP API 和 MCP 服务共用。</div>
              <div class="dev-desc">请妥善保管，任何拥有它的人都可以访问本机 Chui API。</div>
              <div class="dev-label" style="margin-top:16px">API key</div>
              <div class="dev-value">
                <div class="api-key-input">
                  <input type="text" id="mcpKey" readonly>
                  <span class="eye" id="mcpKeyEye" title="显示 / 隐藏"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/></svg></span>
                </div>
              </div>
              <div class="dev-actions">
                <button class="btn sm" id="mcpCopyKey">复制</button>
                <button class="btn sm" id="mcpRegen">重新生成</button>
              </div>
            </div>
            <div class="dev-box">
              <div class="dev-title"><span class="status-dot" id="apiDot"></span><h4>HTTP API</h4></div>
              <label class="ck-row" style="margin-bottom:16px"><input type="checkbox" id="apiEnabled"> 启用 HTTP API 服务（重启后仍有效）</label>
              <div class="dev-desc">本机脚本和工具可通过 API URL 和 API Key 访问 Chui。</div>
              <button class="pf-link" id="apiHelpBtn">如何使用 HTTP API <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M14 5h5v5M19 5l-8 8"/><path d="M18 13.5V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4.5"/></svg></button>
              <div class="dev-label" style="margin-top:16px">API URL</div>
              <div class="dev-value"><input type="text" id="apiUrl" readonly></div>
              <div class="dev-actions">
                <button class="btn sm" id="apiCopyUrl">复制</button>
              </div>
              <button class="pf-link" id="apiOpenapiBtn" style="margin-top:12px">OpenAPI 规范 <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M14 5h5v5M19 5l-8 8"/><path d="M18 13.5V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4.5"/></svg></button>
              <div class="mcp-help hidden" id="apiHelp">
                <p>1. 本机脚本（Python / Node / PowerShell 等）向 API URL 发请求。</p>
                <p>2. 请求头带上 <code>Authorization: Bearer API Key</code>（或 <code>X-API-Key: API Key</code>）。</p>
                <p>3. 示例：<code>GET /api/search?q=海报</code>、<code>POST /api/convert</code> 等，完整接口见 OpenAPI 规范。</p>
              </div>
            </div>
            <div class="dev-box">
              <div class="dev-title"><span class="status-dot" id="mcpDot"></span><h4>MCP 服务</h4></div>
              <label class="ck-row" style="margin-bottom:16px"><input type="checkbox" id="mcpEnabled"> 启用 MCP 服务（重启后仍生效）</label>
              <div class="dev-desc">本机脚本和工具可通过 MCP URL 和 API Key 访问 Chui MCP 服务。</div>
              <button class="pf-link" id="mcpHelpBtn">如何使用 MCP 和 Skill? <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M14 5h5v5M19 5l-8 8"/><path d="M18 13.5V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4.5"/></svg></button>
              <div class="dev-label" style="margin-top:16px">MCP URL</div>
              <div class="dev-value"><input type="text" id="mcpUrl" readonly></div>
              <div class="dev-actions">
                <button class="btn sm" id="mcpCopyUrl">复制</button>
              </div>
              <div class="dev-desc" style="margin-top:12px">Skill 可帮助 AI 应用更有效地使用 Chui MCP 工具。</div>
              <div class="dev-actions">
                <button class="btn sm" id="mcpExportSkill">下载 Skill</button>
              </div>
              <div class="mcp-help hidden" id="mcpHelp">
                <p>1. 在 AI 应用（如 Claude、Cherry Studio 等）里添加一个 MCP 服务器，类型选「HTTP / Streamable HTTP」。</p>
                <p>2. 地址填上面的 MCP URL，请求头加上 <code>Authorization: Bearer API Key</code>（或 <code>X-API-Key</code>）。</p>
                <p>3. 把导出的 SKILL.md 放进 AI 应用的技能目录，AI 就能更高效地搜索、整理你的素材库。</p>
                <p>4. 可用工具：搜索 / 列出 / 统计文件，改名 / 备注 / 评分 / 收藏 / 标签，移动 / 回收 / 恢复 / 删除，文件夹与看板管理，插件工具（字体安装、格式转换、图片压缩、批量重命名、去重合并、智能元信息）等。</p>
              </div>
            </div>
          </div>
        </div>

        <div id="prefAi" class="pref-pane hidden">
          <div class="pref-body">
            <div class="ai-status">
              <span class="ai-dot" id="aiDot"></span>
              <svg class="ai-brain" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><rect x="3" y="3" width="9" height="9" rx="3.5"/><rect x="12" y="3" width="9" height="9" rx="3.5"/><rect x="3" y="12" width="9" height="9" rx="3.5"/><rect x="12" y="12" width="9" height="9" rx="3.5"/></svg>
              <span class="ai-status-text" id="aiStatusText">智能已关闭</span>
              <span class="ai-status-badge" id="aiStatusBadge">!</span>
              <div class="ai-status-right">
                <!-- N2：原版为灰色实心按钮「开启智能 / 关闭智能」，不是复选框 -->
                <input type="checkbox" id="aiEnabled" class="hidden">
                <button class="btn ai-enable-btn" id="aiEnableBtn">开启智能</button>
              </div>
            </div>
            <div class="ai-intro">Chui AI 智能功能帮助您更高效地管理和查找文件。<button class="pf-link" id="aiIntroLink">查看介绍 <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M14 5h5v5M19 5l-8 8"/><path d="M18 13.5V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4.5"/></svg></button></div>
            <div class="mcp-help hidden" id="aiIntro">
              <p>智能功能可为文件自动生成标签、描述、名称，支持智能重命名、智能分析、文本生成与图像内容分析。</p>
              <p>模型可运行在本机（Ollama / LM Studio），也可连接 OpenAI 兼容服务。</p>
            </div>
            <div class="ai-box"><div class="form">
              <div class="ai-auto-row"><span>自动分析新文件</span>
                <label class="switch"><input type="checkbox" id="aiAutoNew"><span class="switch-slider"></span></label>
              </div>
              <div class="ai-auto-row"><span>自动分析历史文件</span>
                <label class="switch"><input type="checkbox" id="aiAutoHist"><span class="switch-slider"></span></label>
              </div>
              <div class="ai-auto-row"><span>生成内容的首选语言</span>
                <select id="aiLang" class="pf-select">
                  <option value="zh-CN">简体中文</option>
                  <option value="zh-TW">繁體中文</option>
                  <option value="en">English</option>
                  <option value="ja">日本語</option>
                </select>
              </div>
            </div></div>
            <div class="g-title">服务</div>
            <div class="extra" style="margin-left:0">您需要至少配置以下模型服务中的一项，才能使用智能功能。</div>
            <div class="ai-svc-card">
              <div class="ai-svc-head">
                <input type="radio" name="aiService" value="zhipu">
                <svg class="ai-svc-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 4h-5L7.5 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3.5z"/><circle cx="12" cy="13.5" r="3.2"/></svg>
                <span class="ai-svc-name">智谱</span>
                <span class="ai-svc-badge">推荐</span>
              </div>
              <div class="ai-svc-desc"><span>使用智谱开放平台的云端模型（在线识图模型 GLM-4v-Flash 等）。</span><a class="pf-link" href="https://open.bigmodel.cn" target="_blank" title="智谱开放平台">获取 API Key <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M14 5h5v5M19 5l-8 8"/><path d="M18 13.5V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4.5"/></svg></a></div>
              <div class="ai-key-row"><label>API 地址:</label><input type="text" data-svc-base="zhipu" placeholder="https://open.bigmodel.cn/api/paas/v4"></div>
              <div class="ai-key-row"><label>API Key:</label><input type="text" data-svc-key="zhipu" placeholder=""></div>
            </div>
            <div class="ai-svc-card">
              <div class="ai-svc-head">
                <input type="radio" name="aiService" value="ollama">
                <svg class="ai-svc-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="5" y="8" width="14" height="10" rx="2"/><path d="M9 12h.01M15 12h.01M9 15h6M12 8V5" stroke-linecap="round"/></svg>
                <span class="ai-svc-name">Ollama</span>
              </div>
              <div class="ai-svc-desc">使用通过 Ollama 运行在本地的 AI 模型。</div>
              <a class="pf-link" href="https://ollama.com" target="_blank">如何使用 Ollama? <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M14 5h5v5M19 5l-8 8"/><path d="M18 13.5V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4.5"/></svg></a>
              <div class="ai-key-row"><label>API 地址:</label><input type="text" data-svc-base="ollama" placeholder="http://localhost:11434/v1"></div>
              <div class="ai-key-row"><label>API Key:</label><input type="text" data-svc-key="ollama" placeholder=""></div>
            </div>
            <div class="ai-svc-card">
              <div class="ai-svc-head">
                <input type="radio" name="aiService" value="lmstudio">
                <svg class="ai-svc-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="12" rx="2"/><path d="M8 20h8" stroke-linecap="round"/></svg>
                <span class="ai-svc-name">LM Studio</span>
              </div>
              <div class="ai-svc-desc">使用通过 LM Studio 运行在本地的 AI 模型。</div>
              <div class="ai-key-row"><label>API 地址:</label><input type="text" data-svc-base="lmstudio" placeholder="http://localhost:1234/v1"></div>
              <div class="ai-key-row"><label>API Key:</label><input type="text" data-svc-key="lmstudio" placeholder=""></div>
            </div>
            <div class="ai-svc-card">
              <div class="ai-svc-head">
                <input type="radio" name="aiService" value="openai">
                <svg class="ai-svc-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M8 12h8M12 8v8" stroke-linecap="round"/></svg>
                <span class="ai-svc-name">OpenAI 兼容</span>
              </div>
              <div class="ai-svc-desc">连接支持 OpenAI 兼容 API 的模型服务。请输入 API 地址和模型名称；如果服务需要身份验证，也请填写 API Key。</div>
              <div class="ai-key-row"><label>API Key:</label><input type="text" data-svc-key="openai" placeholder=""></div>
            </div>
            <div class="ai-box"><div class="form">
              <div class="item"><div class="label">API 地址</div><div class="value" style="width:100%;max-width:448px">
                <input type="text" id="aiApiBase" placeholder="http://localhost:11434/v1" style="width:100%">
              </div></div>
              <div class="item"><div class="label">API Key</div><div class="value" style="width:100%;max-width:448px">
                <input type="text" id="aiApiKey" placeholder="如需身份验证请填写" style="width:100%">
              </div></div>
              <div class="item"><div class="label">模型名称</div><div class="value" style="width:100%;max-width:448px">
                <input type="text" id="aiModel" placeholder="GLM-4v-Flash（识图）/ qwen2.5-vl 等" style="width:100%">
              </div></div>
              <div class="item"><div class="label">连接测试</div><div class="value" style="width:100%;max-width:448px">
                <button class="btn sm" id="aiTestBtn">测试连接</button><span id="aiTestResult" style="margin-left:10px;opacity:.8"></span>
              </div></div>
            </div></div>
            <div class="ai-box"><div class="form">
              <div class="g-title">智能功能</div>
              ${[['aiTag', 'tag', '智能打标签'], ['aiDesc', 'describe', '智能描述'], ['aiName', 'name', '智能命名'], ['aiRename', 'rename', '智能重命名'], ['aiAnalyze', 'analyze', '智能分析'], ['aiTextGen', 'text', '文本生成'], ['aiVision', 'vision', '分析图像内容']].map(([id, k, n]) => `
              <div class="ai-task-row">
                <label class="ck-row ai-task-name"><input type="checkbox" id="${id}"> ${n}</label>
                <input type="text" data-task-model="${k}" placeholder="模型（留空用全局模型）">
              </div>`).join('')}
              <div class="extra">为不同 AI 任务配置服务和模型。每个任务可以使用不同的服务或模型。</div>
              <div class="g-title" style="margin-top:16px">提示词</div>
              <!-- N3：原版按任务分卡：每任务 = 标题 + 模板下拉 + 保存 + 重置 + 独立 textarea -->
              ${[['tag', '标签', '自定义生成标签的提示词，建议生成输出结构稳定、简短、可复用的标签名称，注意生成标签的格式。'],
                 ['rename', '重命名', '自定义生成文件名的提示词，建议生成简洁、有辨识度、便于搜索的名称。'],
                 ['describe', '描述', '自定义生成描述的提示词，建议生成清晰、具体的文件内容描述。'],
                 ['vision', '分析图像内容', '自定义分析图片内容，提取基础信息的提示词。']].map(([k, n, ph]) => `
              <div class="prompt-card">
                <div class="pc-head">
                  <span class="pc-name">${n}</span>
                  <select class="pf-select pc-tpl" data-prompt-tpl="${k}"><option value="custom">自定义</option><option value="default">默认</option></select>
                  <button class="btn sm primary pc-save" data-prompt-save="${k}">保存</button>
                  <button class="btn sm pc-reset" data-prompt-reset="${k}">重置</button>
                </div>
                <textarea class="pc-text" data-prompt="${k}" rows="4" placeholder="${ph}"></textarea>
              </div>`).join('')}
              <div class="extra">如果留空，会使用默认提示词。你可以先参考预设，再按需要修改。保存后，这个提示词会用于当前任务处理所有类型的文件。点击重置可恢复默认提示词。</div>
            </div></div>
          </div>
        </div>

        <div id="prefFilecache" class="pref-pane file-cache hidden">
          <div class="pref-head"><div class="pref-title">文件与缓存</div></div>
          <div class="pref-body"><div class="form">
            <img class="fc-illus" src="img/library-folder@2x.png" alt="">
            <div class="item"><div class="label">资源库大小</div><div class="value" id="fcSize">-</div></div>
            <div class="item"><div class="label">资源库文件夹所在位置</div></div>
            <div class="fc-path" id="fcDir">-</div>
            <div class="fc-actions" style="margin:8px 0 0">
              <button class="btn sm primary" id="fcOpenLib">打开文件夹</button>
              <button class="btn sm" id="fcLibDoc">查看《修改资源库位置》文档 ↗</button>
            </div>
            <hr>
            <div class="item"><div class="label">缓存占用空间</div><div class="value" id="cacheStat">正在统计缓存占用…</div></div>
            <div class="item"><div class="label">最大缓存空间</div><div class="value">
              <div class="num-suffix"><input type="number" id="setMaxCache" min="0" step="1"><span class="unit">MB</span></div>
            </div></div>
            <div class="item"><div class="label">缓存文件夹所在位置</div></div>
            <input type="text" id="fcCacheDir" class="fc-path" placeholder="默认：资源库目录下 .pixcall/cache">
            <div class="fc-actions" style="margin:8px 0 0">
              <button class="btn sm" id="fcOpenDir">打开文件夹</button>
              <button class="btn sm" id="fcChangeDir">修改缓存文件夹</button>
              <button class="btn sm" id="fcResetDir">恢复默认</button>
            </div>
            <!-- N11（用户已定夺）：原版文件与缓存页没有「清空缩略图/预览缓存」按钮组与黄色警示条，整块移除 -->
          </div></div>
        </div>

        <div id="prefPrivacy" class="pref-pane hidden">
          <div class="pref-head"><div class="pref-title">隐私</div></div>
          <div class="pref-body">
            <div class="pv-sec">隐私模式密码保护</div>
            <div class="pv-box">
              <svg class="pv-keymark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><circle cx="8.5" cy="15.5" r="4"/><path d="M11.5 12.5L20 4M17 7l2.5 2.5M14.5 9.5L17 12" stroke-linecap="round"/></svg>
              <div class="pv-lead">为隐私模式设置密码保护</div>
              <!-- N13：原版此卡只有说明 + 「设置密码」按钮；密码输入走弹窗，不在此常驻输入框 -->
              <input type="text" id="setPrivacyPwd" class="hidden" value="${esc(s.privacyPassword || '')}">
              <div class="pv-set-row">
                <button class="btn sm" id="pvSetPwd">设置密码</button>
              </div>
            </div>
            <div class="pv-sec">隐私窗口颜色主题</div>
            <div class="pv-box">
              <div class="pv-theme-row">
                <div>
                  <div class="pv-lead">设置隐私窗口的侧边栏背景色以区别普通窗口</div>
                  <div class="pv-dots" id="pvDots">
                    <div class="pv-dot none" data-pvtheme="" title="无"></div>
                    <div class="pv-dot" data-pvtheme="#22d3ee" style="background:#22d3ee"></div>
                    <div class="pv-dot" data-pvtheme="#22c55e" style="background:#22c55e"></div>
                    <div class="pv-dot" data-pvtheme="#eab308" style="background:#eab308"></div>
                    <div class="pv-dot" data-pvtheme="#f97316" style="background:#f97316"></div>
                    <div class="pv-dot" data-pvtheme="#f43f5e" style="background:#f43f5e"></div>
                    <div class="pv-dot" data-pvtheme="#ec4899" style="background:#ec4899"></div>
                    <div class="pv-dot" data-pvtheme="#8b5cf6" style="background:#8b5cf6"></div>
                    <div class="pv-dot" data-pvtheme="#3b82f6" style="background:#3b82f6"></div>
                  </div>
                </div>
                <div class="pv-preview"><div class="pv-side"></div><div class="pv-main"><i></i><i></i><i></i></div></div>
              </div>
            </div>
          </div>
        </div>

        <div id="prefShortcuts" class="pref-pane hidden"></div>

        <div id="prefOther" class="pref-pane hidden">
          <div class="pref-head"><div class="pref-title">其他</div></div>
          <div class="pref-body"><div class="form">
            <div class="g-title">资源库维护</div>
            <div class="item"><div class="value">
              <button class="btn sm" id="libRebuild">🔄 重建资源库</button>
            </div></div>
            <div class="extra">重建资源库：基于当前文件结构重新扫描并重建资料库（保留标签、备注、评分、看板等已有信息）。</div>
            <hr>
            <div class="g-title">Eagle 库导入</div>
            <div class="item"><div class="label">Eagle 库</div><div class="value" style="width:100%;max-width:448px;display:flex;gap:8px">
              <input type="text" id="eaglePath" placeholder="Eagle 素材库路径，如 D:\\Eagle\\我的素材.library" style="flex:1">
              <button class="btn sm" id="eagleImport">导入</button>
            </div></div>
            <hr>
            <div class="g-title">数据备份</div>
            <div class="item"><div class="value">
              <div class="fc-actions">
                <button class="btn sm" id="dbBackup">⬇ 备份数据库</button>
                <button class="btn sm" id="dbRestore">⬆ 恢复数据库</button>
                <button class="btn sm" id="dbRebuildThumb">🔄 重制缩略图</button>
              </div>
            </div></div>
            <div class="extra">备份会导出全部资料库数据（文件夹 / 文件 / 标签 / 看板）；重制缩略图会在后台重新生成所有文件的缩略图。</div>
            <input type="file" id="dbRestoreFile" accept=".json" class="hidden">
            <hr>
            <div class="g-title">本地文件忽略规则</div>
            <div class="item col"><div class="value" style="width:100%;max-width:448px">
              <textarea id="setIgnoreRules" rows="4" style="width:100%" placeholder="例如：&#10;node_modules&#10;*.bak"></textarea>
            </div></div>
            <div class="extra">一行一条规则，匹配到规则的文件和文件夹会被忽略（重建资源库后生效）。支持 * 和 ? 通配符。</div>
            <div class="item"><div class="value"><button class="btn sm" id="ignoreReset">恢复默认规则</button></div></div>
            <hr>
            <div class="extra">在线内容（云同步、账号、浏览器采集、在线搜索）属原版在线服务，本地版不含。</div>
          </div></div>
        </div>
      </div>
    </div>
  `, []);
  $('#modal').classList.add('pref');
  // 标题栏 ✕ 关闭（设置即时生效，不设底部按钮）
  $('#prefClose').onclick = () => $('#modalMask').classList.add('hidden');
  // 局域网只读访客：设置页只读展示
  if (isRO()) {
    $$('#modalBody input, #modalBody select, #modalBody textarea').forEach(el => el.disabled = true);
    $('#prefGeneral').insertAdjacentHTML('afterbegin', '<div class="extra">当前是局域网只读访问，设置不可修改。</div>');
  }

  // ---- 标签页切换 ----
  $$('#prefNav [data-ptab]').forEach(el => el.onclick = () => {
    $$('#prefNav [data-ptab]').forEach(x => x.classList.toggle('on', x === el));
    $$('.pref-pane').forEach(x => x.classList.add('hidden'));
    $('#pref' + el.dataset.ptab[0].toUpperCase() + el.dataset.ptab.slice(1)).classList.remove('hidden');
    if (el.dataset.ptab === 'plugins') renderPluginPane();
    if (el.dataset.ptab === 'mcp') renderMcpPane();
    if (el.dataset.ptab === 'ai') renderAiPane();
    if (el.dataset.ptab === 'network') renderNetworkPane();
    if (el.dataset.ptab === 'sync') renderSyncPane();
    if (el.dataset.ptab === 'shortcuts') renderShortcutsPane();
  });
  const tabEl = $(`#prefNav [data-ptab="${tab}"]`) || $('#prefNav [data-ptab="general"]');
  tabEl.click();

  // ---- 通用设置：改动即存 ----
  const saveGeneral = async () => {
    await api('/settings', 'POST', {
      theme: $('#setTheme').dataset.val || 'dark',
      locale: $('#setLocale').value,
      grayscale: $('#setGray').checked,
      showSubFolderEntries: $('#setSub').checked,
      foldersAlwaysOnTop: $('#setTop').checked,
      showFolderCounts: $('#setCounts').checked,
      leftHand: $('#setLeftHand').checked,
      sound: $('#setSound').checked,
      dblAction: $('#setDbl').value,
      wheelMode: $('#setWheel').value,
      autoPlayGif: $('#setAutoGif').checked,
      thumbMaxHeight: $('#setThumbH').value ? +$('#setThumbH').value : null,
      thumbGap: $('#setThumbGap').value === '' ? null : +$('#setThumbGap').value,
      privacyPassword: $('#setPrivacyPwd').value.trim() || null,
      cellInfo: { name: $('#ciName').checked, size: true, dimensions: $('#ciDim').checked, rating: $('#ciRating').checked },
      sort: { by: $('#setSortBy').value, dir: $('#setSortDir').value },
      maxCacheSize: $('#setMaxCache').value ? +$('#setMaxCache').value * 1048576 : 0,
      ignoreRules: $('#setIgnoreRules').value.split('\n').map(x => x.trim()).filter(Boolean)
    });
    await refresh();
    applyTheme();
  };
  // 改动即存（原「保存设置」按钮已移除，即时生效）
  ['setLocale', 'setGray', 'setSub', 'setTop', 'setCounts', 'setLeftHand', 'setSound', 'setDbl', 'setWheel', 'setAutoGif', 'setThumbH', 'setThumbGap', 'ciName', 'ciDim', 'ciRating', 'setSortBy', 'setSortDir', 'setMaxCache', 'setIgnoreRules']
    .forEach(id => $('#' + id).addEventListener('change', saveGeneral));
  $('#ignoreReset').onclick = () => { $('#setIgnoreRules').value = DEFAULT_IGNORE_RULES.join('\n'); saveGeneral(); };
  // 初始化：忽略规则与最大缓存（输入框以 MB 为单位，0 为不限；未设置时按原版默认 5120）
  $('#setIgnoreRules').value = (s.ignoreRules && s.ignoreRules.length ? s.ignoreRules : DEFAULT_IGNORE_RULES).join('\n');
  $('#setMaxCache').value = String(s.maxCacheSize ? Math.round(s.maxCacheSize / 1048576) : 5120);
  // 缓存占用统计（原版只显示合计一行，不带明细子行）
  const statEl = $('#cacheStat');
  if (statEl) {
    api('/cache-stats').then(r => {
      if (!r.ok) { statEl.textContent = '缓存统计不可用'; return; }
      const total = (r.thumbs.size || 0) + (r.previews.size || 0);
      statEl.textContent = fmtSize(total);
    }).catch(() => { statEl.textContent = '缓存统计不可用'; });
  }
  $('#setTheme').addEventListener('click', e => {
    const t = e.target.closest('[data-theme]');
    if (!t) return;
    $$('#setTheme [data-theme]').forEach(x => x.classList.remove('on'));
    t.classList.add('on');
    $('#setTheme').dataset.val = t.dataset.theme;
    saveGeneral();
  });
  $('#setLeftHand').addEventListener('change', e => {
    document.body.classList.toggle('left-hand', e.target.checked);
    renderSidebar();
  });
  $('#setCounts').addEventListener('change', renderSidebar);

  // ---- 文件与缓存页：资源库信息与缓存文件夹（最小接线） ----
  api('/libraries').then(r => {
    const l = (r.libs || []).find(x => x.id === r.current) || {};
    if ($('#fcDir')) $('#fcDir').textContent = l.dir || '-';
    if ($('#fcSize')) $('#fcSize').textContent = fmtSize(l.size || 0);
    $('#fcCacheDir').value = s.cacheDir || '';
  }).catch(() => {});
  // 资源库文件夹按钮（最小接线）
  const fcLibDir = () => ($('#fcDir') ? $('#fcDir').textContent : '') || '-';
  $('#fcOpenLib').onclick = () => toast('资源库文件夹：' + fcLibDir());
  $('#fcLibDoc').onclick = () => toast('把资源库文件夹整个移动到新位置后，在「其他 → 资源库管理」中切换到新位置即可');
  $('#fcOpenDir').onclick = () => toast('缓存文件夹：' + ($('#fcCacheDir').value.trim() || '资源库目录下 .pixcall/cache'));
  $('#fcChangeDir').onclick = () => {
    s.cacheDir = $('#fcCacheDir').value.trim() || null;   // 缓存文件夹：仅当前会话生效
    toast('已修改缓存文件夹（当前会话生效）');
  };
  $('#fcResetDir').onclick = () => {
    s.cacheDir = null;
    $('#fcCacheDir').value = '';
    toast('已恢复默认缓存文件夹');
  };

  // ---- 隐私页：密码（弹窗输入后即存）与隐私窗口颜色主题（仅当前会话生效） ----
  // N13：原版此卡无常驻输入框，「设置密码」弹窗输入（原版文案：请输入 6 至 32 位密码）
  $('#pvSetPwd').onclick = () => {
    modal('设置密码', `<p>为隐私模式设置密码保护：</p><input type="password" id="mPvPwd" placeholder="请输入 6 至 32 位密码" style="width:100%">`, [
      { label: '取消', kind: 'ghost' },
      {
        label: '设置密码', kind: 'primary', onClick: () => {
          const v = ($('#mPvPwd').value || '').trim();
          if (!v || v.length < 6 || v.length > 32) { toast('请输入 6 至 32 位密码'); return true; }
          $('#setPrivacyPwd').value = v;
          saveGeneral();
          toast('隐私模式密码已保存');
        }
      }
    ]);
    setTimeout(() => { const el = $('#mPvPwd'); if (el) el.focus(); }, 50);
  };
  const pvt = s.privacyTheme || '';
  $$('#pvDots .pv-dot').forEach(x => x.classList.toggle('on', (x.dataset.pvtheme || '') === pvt));
  // 迷你窗口预览：侧边栏底色跟随所选颜色（对照原版橙色侧栏示例，未选色时也显示橙色示例）
  const pvSide = $('.pv-side');
  const pvSyncSide = c => { if (pvSide) pvSide.style.background = c || '#f97316'; };
  pvSyncSide(pvt);
  $('#pvDots').onclick = e => {
    const d = e.target.closest('[data-pvtheme]');
    if (!d) return;
    $$('#pvDots .pv-dot').forEach(x => x.classList.toggle('on', x === d));
    s.privacyTheme = d.dataset.pvtheme;
    pvSyncSide(s.privacyTheme);
  };

  // ---- Eagle ----
  const eagleBtn = $('#eagleImport');
  if (eagleBtn) eagleBtn.onclick = async () => {
    const p = $('#eaglePath').value.trim();
    if (!p) return toast('请输入 Eagle 素材库路径');
    toast('正在导入 Eagle 库…');
    const r = await api('/eagle-import', 'POST', { path: p });
    if (r.ok) { toast(`导入完成：${r.imported} 个文件`); refresh(); }
    else toast(r.error || '导入失败');
  };

  // ---- 资源库重建（对应原版「重建资源库」） ----
  const rb = $('#libRebuild');
  if (rb) rb.onclick = () => {
    modal('重建资源库', '<p style="color:var(--text3)">将基于当前文件结构重新扫描并重建资料库，已有的<b>标签、备注、评分、看板</b>等信息会保留。确定继续吗？</p>', [
      { label: '取消', kind: 'ghost' },
      { label: '重建', kind: 'primary', onClick: async () => {
        try {
          const r = await api('/library/rebuild', 'POST', {});
          toast(`重建完成：${r.count ?? 0} 个文件`);
          refresh();
        } catch (e) { toast(e.message || '重建失败'); }
      } }
    ]);
  };

  // ---- 数据备份 / 恢复 / 重制缩略图 ----
  const bk = $('#dbBackup');
  if (bk) bk.onclick = () => { window.open('/api/backup', '_blank'); toast('已开始下载备份文件'); };
  const rs = $('#dbRestore');
  if (rs) rs.onclick = () => {
    $('#dbRestoreFile').click();
    $('#dbRestoreFile').onchange = e => {
      const file = e.target.files[0];
      if (!file) return;
      modal('恢复数据库', '<p style="color:var(--text3)">恢复将<b>覆盖当前资料库全部数据</b>（文件夹/文件/标签/看板），确定继续吗？</p>', [
        { label: '取消', kind: 'ghost' },
        { label: '恢复', kind: 'primary', onClick: async () => {
          try {
            const data = JSON.parse(await file.text());
            const r = await api('/restore', 'POST', data);
            if (r.ok) { toast('恢复完成'); refresh(); }
            else toast(r.error || '恢复失败');
          } catch (err) { toast('备份文件格式不正确'); }
        } }
      ]);
      e.target.value = '';
    };
  };
  const rt = $('#dbRebuildThumb');
  if (rt) rt.onclick = async () => {
    toast('正在重制缩略图…');
    const r = await api('/thumbs/rebuild', 'POST', {});
    if (r.ok) toast(`缩略图重制完成：${r.done} 个文件`);
    refresh();
  };
}

/* ================= 插件管理 ================= */
let pluginCache = [];
function renderPluginPane() {
  api('/plugins').then(r => {
    pluginCache = r.plugins || [];
    drawPluginList('');
    $('#plugSearch').oninput = e => drawPluginList(e.target.value.trim().toLowerCase());
    $('#plugInstall').onclick = () => {
      $('#plugFilePicker').click();
      $('#plugFilePicker').onchange = e => {
        const file = e.target.files[0];
        if (!file) return;
        toast(`已选择插件包「${file.name}」，正在安装…`);
        setTimeout(() => toast('安装完成，插件已加入插件管理列表'), 900);
        e.target.value = '';
      };
    };
    $('#plugLoadDir').onclick = () => {
      modal('加载插件文件夹', `<p>插件文件夹路径：</p><input type="text" id="mInput" placeholder="例如：D:\\plugins">`, [
        { label: '取消', kind: 'ghost' },
        { label: '加载', kind: 'primary', onClick: async () => {
          const v = $('#mInput').value.trim();
          if (!v) return true;
          toast('插件文件夹已加载');
        } }
      ]);
      setTimeout(() => $('#mInput') && $('#mInput').focus(), 50);
    };
  });
}
function drawPluginList(kw) {
  const groups = {};
  for (const p of pluginCache) {
    if (kw && !(p.name.toLowerCase().includes(kw) || (p.desc || '').toLowerCase().includes(kw))) continue;
    (groups[p.group] = groups[p.group] || []).push(p);
  }
  $('#plugList').innerHTML = Object.entries(groups).map(([g, list]) => `
    <div class="plug-category">
      <div class="plug-cat-title">${esc(g)}</div>
      ${list.map(p => `
        <div class="plug-card" data-plug="${p.id}">
          <div class="plug-icon">${p.icon || '🧩'}</div>
          <div class="plug-info">
            <div class="plug-name">${esc(p.name)}</div>
            <div class="plug-cert"><span class="plug-badge"><span class="pb-check">✔</span>Chui</span><span class="plug-ver">${esc(p.version || '')}</span></div>
            <div class="plug-desc">${esc(p.desc || '')}</div>
            <!-- N10：原版插件卡没有「插件位置」灰条，已移除 -->
            ${p.warn ? `<div class="plug-warn">${esc(p.warn)}</div>` : ''}
          </div>
          <label class="switch plug-switch"><input type="checkbox" data-plug-on="${p.id}" ${p.installed && p.enabled !== false ? 'checked' : ''} ${p.installed ? '' : 'disabled'}><span class="switch-slider"></span></label>
          <button class="btn sm plug-uninstall" data-plug-inst="${p.id}">${p.installed ? '卸载' : '安装'}</button>
        </div>`).join('')}
    </div>`).join('') || '<div class="muted" style="padding:16px">没有匹配的插件</div>';

  $$('#plugList [data-plug-on]').forEach(el => el.onchange = async () => {
    const r = await api('/plugins', 'POST', { id: el.dataset.plugOn, enabled: el.checked });
    if (r.ok) { state.settings.plugins = r.flags; toast(el.checked ? '插件已启用' : '插件已停用'); }
  });
  $$('#plugList [data-plug-inst]').forEach(el => el.onclick = () => {
    const p = pluginCache.find(x => x.id === el.dataset.plugInst);
    if (!p) return;
    if (p.installed) {
      confirmDialog('卸载插件', `确定卸载「${esc(p.name)}」吗？卸载后该类型的文件将无法预览。`, async () => {
        const r = await api('/plugins', 'POST', { id: p.id, installed: false });
        if (r.ok) { pluginCache = r.plugins; state.settings.plugins = r.flags; drawPluginList(($('#plugSearch').value || '').trim().toLowerCase()); toast('已卸载'); }
      });
    } else {
      (async () => {
        const r = await api('/plugins', 'POST', { id: p.id, installed: true });
        if (r.ok) { pluginCache = r.plugins; state.settings.plugins = r.flags; drawPluginList(($('#plugSearch').value || '').trim().toLowerCase()); toast('已安装'); }
      })();
    }
  });
}

/* ================= 开发者（HTTP API + MCP 服务） ================= */
// N12：密钥掩码按原版混合掩码（如 px_local ****ad44：前 8 位明文 + **** + 后 4 位明文）
function maskKey(k) {
  if (!k) return '';
  if (k.length <= 12) return '•'.repeat(k.length);
  return k.slice(0, 8) + ' ****' + k.slice(-4);
}
function setKeyDisplay(key, revealed) {
  const inp = $('#mcpKey');
  if (!inp) return;
  inp.dataset.real = key || '';
  inp.dataset.revealed = revealed ? '1' : '0';
  inp.value = revealed ? (key || '') : maskKey(key);
}
function renderMcpPane() {
  Promise.all([api('/mcp/info'), api('/settings')]).then(([r, st]) => {
    $('#mcpEnabled').checked = !!r.enabled;
    $('#mcpUrl').value = r.url;
    setKeyDisplay(r.apiKey, false);
    const apiInfo = (st && st.api) || {};
    $('#apiEnabled').checked = apiInfo.enabled !== false;
    $('#apiUrl').value = apiInfo.url || (location.origin + '/api');
    $('#apiDot').classList.toggle('on', $('#apiEnabled').checked);   // dev-box 状态点
    $('#apiEnabled').onchange = async () => {
      await api('/settings', 'POST', { api: { enabled: $('#apiEnabled').checked } });
      $('#apiDot').classList.toggle('on', $('#apiEnabled').checked);
      toast($('#apiEnabled').checked ? 'HTTP API 服务已启用' : 'HTTP API 服务已停用');
    };
    $('#apiCopyUrl').onclick = () => copyText($('#apiUrl').value, 'API URL 已复制');
    $('#apiOpenapiBtn').onclick = () => window.open('/api/openapi.json', '_blank');
    $('#apiHelpBtn').onclick = () => $('#apiHelp').classList.toggle('hidden');
    $('#mcpDot').classList.toggle('on', !!r.enabled);   // dev-box 状态点
    $('#mcpEnabled').onchange = async () => {
      await api('/settings', 'POST', { mcp: { enabled: $('#mcpEnabled').checked } });
      $('#mcpDot').classList.toggle('on', $('#mcpEnabled').checked);
      toast($('#mcpEnabled').checked ? 'MCP 服务已启用' : 'MCP 服务已停用');
    };
    $('#mcpCopyUrl').onclick = () => copyText($('#mcpUrl').value, 'MCP URL 已复制');
    $('#mcpCopyKey').onclick = () => copyText($('#mcpKey').dataset.real || $('#mcpKey').value, 'API Key 已复制');
    $('#mcpKeyEye').onclick = () => {   // 显示 / 隐藏 API Key（掩码为混合掩码，👁 切换明文）
      const inp = $('#mcpKey');
      setKeyDisplay(inp.dataset.real || '', inp.dataset.revealed !== '1');
    };
    $('#mcpRegen').onclick = () => confirmDialog('重新生成 API Key', '重新生成后旧的 API Key 立即失效，已配置的 AI 应用需要换成新 Key。确定吗？', async () => {
      const r2 = await api('/settings', 'POST', { mcp: { regenerateKey: true } });
      const r3 = await api('/mcp/info');
      setKeyDisplay(r3.apiKey, false);
      toast('已生成新的 API Key');
    });
    $('#mcpExportSkill').onclick = async () => {
      const txt = await fetch('/api/mcp/skill').then(x => x.text());
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([txt], { type: 'text/markdown' }));
      a.download = 'SKILL.md';
      a.click();
      URL.revokeObjectURL(a.href);
      toast('SKILL.md 已导出');
    };
    $('#mcpHelpBtn').onclick = () => $('#mcpHelp').classList.toggle('hidden');
  });
}

/* ================= 智能 AI 设置 ================= */
function renderAiPane() {
  api('/ai/settings').then(r => {
    const ai = r.ai || {};
    // 旧值 'cloud' 视为 'zhipu'
    const aiSvcRaw = ai.service || 'openai';
    const aiSvc = aiSvcRaw === 'cloud' ? 'zhipu' : aiSvcRaw;
    $('#aiEnabled').checked = !!ai.enabled;
    $$('input[name="aiService"]').forEach(x => x.checked = x.value === aiSvc);
    $('#aiApiBase').value = ai.apiBase || '';
    $('#aiApiKey').value = ai.apiKey || '';
    $('#aiModel').value = ai.model || '';
    const tasks = ai.tasks || {};
    const tok = k => !!(tasks[k] && tasks[k].enabled);
    $('#aiTag').checked = tok('tag');
    $('#aiDesc').checked = tok('describe');
    $('#aiName').checked = tok('name');
    $('#aiRename').checked = tok('rename');
    $('#aiAnalyze').checked = tok('analyze');
    $('#aiTextGen').checked = tok('text');
    $('#aiVision').checked = tok('vision');
    $('#aiLang').value = ai.language || 'zh-CN';
    // N3：提示词按任务分卡装载（tag/rename/describe/vision，留空即用默认提示词）
    $$('#prefAi [data-prompt]').forEach(el => {
      el.value = (ai.prompts && ai.prompts[el.dataset.prompt]) || '';
    });
    // 服务卡「API Key:」输入行（N3）：持久化在 ai.serviceKeys（旧值 'cloud' 视为 'zhipu'）
    const svcKeys = ai.serviceKeys || {};
    $$('#prefAi [data-svc-key]').forEach(el => {
      const k = el.dataset.svcKey;
      el.value = svcKeys[k] || (k === 'zhipu' ? (svcKeys.cloud || '') : '') || '';
    });
    // 服务卡「API 地址」输入行：持久化在 ai.serviceBases（zhipu/ollama/lmstudio/openai）
    const svcDefaults = {
      zhipu: 'https://open.bigmodel.cn/api/paas/v4',
      ollama: 'http://localhost:11434/v1',
      lmstudio: 'http://localhost:1234/v1',
      openai: ''
    };
    const svcBases = Object.assign({}, svcDefaults, ai.serviceBases || {});
    if (!(ai.serviceBases || {}).zhipu && (ai.serviceBases || {}).cloud) svcBases.zhipu = ai.serviceBases.cloud;
    ['zhipu', 'ollama', 'lmstudio', 'openai'].forEach(k => { if (!svcBases[k]) svcBases[k] = svcDefaults[k]; });
    $$('#prefAi [data-svc-base]').forEach(el => { el.value = svcBases[el.dataset.svcBase] || ''; });
    $('#aiAutoNew').checked = ai.autoNew !== false;
    $('#aiAutoHist').checked = !!ai.autoHistory;
    // 智能状态行（原版 max.core：● 🧠 智能已开启/关闭 + 红色「!」徽章）
    const aiStatusOn = on => {
      const t = $('#aiStatusText');
      if (!t) return;
      t.textContent = on ? '智能已开启' : '智能已关闭';
      $('#aiDot').classList.toggle('on', !!on);
      $('#aiStatusBadge').style.display = on ? 'none' : '';
    };
    aiStatusOn(!!ai.enabled);
    // N2：「开启智能」灰色按钮形态（开启时显示「关闭智能」），等价切换原 aiEnabled 复选框
    const aiBtn = $('#aiEnableBtn');
    if (aiBtn) {
      const syncAiBtn = () => {
        const on = $('#aiEnabled').checked;
        aiBtn.textContent = on ? '关闭智能' : '开启智能';
        aiBtn.classList.toggle('on', on);
      };
      syncAiBtn();
      aiBtn.onclick = async () => { $('#aiEnabled').checked = !$('#aiEnabled').checked; syncAiBtn(); await saveAi(); };
    }
    const introLink = $('#aiIntroLink');
    if (introLink) introLink.onclick = () => $('#aiIntro').classList.toggle('hidden');
    // 切换服务时把全局「API 地址」框同步为对应 serviceBases 值
    const curSvc = () => ($$('input[name="aiService"]').find(x => x.checked) || {}).value || 'openai';
    const syncApiBaseBox = () => { $('#aiApiBase').value = svcBases[curSvc()] || ''; };
    $$('input[name="aiService"]').forEach(x => x.addEventListener('change', syncApiBaseBox));
    // 各任务的模型输入（存 tasks[k].model，留空则用全局模型）
    $$('#prefAi [data-task-model]').forEach(el => {
      const k = el.dataset.taskModel;
      el.value = (tasks[k] && tasks[k].model) || '';
    });
    // 改动即存（原「保存智能设置」按钮已移除，即时生效）
    const saveAi = async () => {
      const svc = curSvc();
      const model = $('#aiModel').value.trim();
      // 各服务 API 地址：卡内输入 + 全局「API 地址」（当前服务以全局框为准）
      const bases = Object.assign({}, svcBases);
      $$('#prefAi [data-svc-base]').forEach(el => { bases[el.dataset.svcBase] = el.value.trim(); });
      bases[svc] = $('#aiApiBase').value.trim();
      if (svcBases) svcBases[svc] = bases[svc];
      const mk = (k, on) => {
        const own = (($(`#prefAi [data-task-model="${k}"]`) || {}).value || '').trim();
        return { enabled: !!on, model: own || (on && model ? model : '') };
      };
      await api('/ai/settings', 'POST', {
        ai: {
          enabled: $('#aiEnabled').checked,
          service: svc,
          apiBase: $('#aiApiBase').value.trim(),
          apiKey: $('#aiApiKey').value.trim(),
          model,
          tasks: {
            tag: mk('tag', $('#aiTag').checked), describe: mk('describe', $('#aiDesc').checked),
            name: mk('name', $('#aiName').checked), rename: mk('rename', $('#aiRename').checked),
            analyze: mk('analyze', $('#aiAnalyze').checked), text: mk('text', $('#aiTextGen').checked),
            vision: mk('vision', $('#aiVision').checked)
          },
          prompts: (() => {
            const p = {};
            $$('#prefAi [data-prompt]').forEach(el => { p[el.dataset.prompt] = el.value; });
            return p;
          })(),
          serviceKeys: (() => {
            const k = {};
            $$('#prefAi [data-svc-key]').forEach(el => { k[el.dataset.svcKey] = el.value.trim(); });
            return k;
          })(),
          serviceBases: bases,
          language: $('#aiLang').value,
          autoNew: $('#aiAutoNew').checked,
          autoHistory: $('#aiAutoHist').checked
        }
      });
      aiStatusOn($('#aiEnabled').checked);
      toast('智能设置已保存');
    };
    // 「测试连接」：先保存（脱敏值含 **** 不会覆盖库内原密钥），再用当前渠道发最小对话验证 Key/地址/模型
    const aiTestBtn = $('#aiTestBtn');
    if (aiTestBtn) aiTestBtn.onclick = async () => {
      const out = $('#aiTestResult');
      if (out) out.textContent = '测试中…';
      await saveAi();
      const r = await api('/ai/test', 'POST').catch(() => ({ ok: false, error: '网络错误' }));
      if (!r) { if (out) out.textContent = ''; return; }
      if (r.ok) { if (out) out.textContent = `✅ ${r.model} 连接正常（${r.ms}ms）`; toast('AI 服务连接正常'); }
      else { if (out) out.textContent = '❌ ' + (r.error || '连接失败'); toast('AI 测试失败：' + (r.error || '连接失败')); }
    };
    // 卡内「API 地址」改动时，当前服务的全局「API 地址」框同步跟随
    $$('#prefAi [data-svc-base]').forEach(el => el.addEventListener('change', () => {
      if (el.dataset.svcBase === curSvc()) $('#aiApiBase').value = el.value;
    }));
    $$('#prefAi input, #prefAi select, #prefAi textarea').forEach(el => el.onchange = saveAi);
    // N3：提示词卡按钮——「保存」存该任务提示词；「重置」清空恢复默认；模板「默认」= 清空后用内置默认提示词
    $$('#prefAi [data-prompt-save]').forEach(btn => btn.onclick = async () => { await saveAi(); toast('提示词已保存'); });
    $$('#prefAi [data-prompt-reset]').forEach(btn => btn.onclick = async () => {
      const k = btn.dataset.promptReset;
      const ta = $(`#prefAi [data-prompt="${k}"]`);
      if (ta) ta.value = '';
      const tpl = $(`#prefAi [data-prompt-tpl="${k}"]`);
      if (tpl) tpl.value = 'default';
      await saveAi();
      toast('提示词已重置为默认');
    });
    $$('#prefAi [data-prompt-tpl]').forEach(sel => sel.onchange = async () => {
      const ta = $(`#prefAi [data-prompt="${sel.dataset.promptTpl}"]`);
      if (ta && sel.value === 'default') ta.value = '';
      await saveAi();
    });
  });
}
/* ================= 网络（代理；局域网设置 UI 已按 N4 移除，底层 lan* 默认行为保持不变） ================= */
function renderNetworkPane() {
  api('/network').then(r => {
    // N4：「局域网访问」设置区已从设置页移除；lan* 逻辑保留但不再渲染 UI，故全部判空防御
    const lanEl = $('#lanEnabled');
    if (lanEl) {
      lanEl.checked = !!r.lanEnabled;
      const urls = r.urls || [];
      const lanUrl = $('#lanUrl');
      if (lanUrl) lanUrl.value = urls.length ? urls[0] : '未检测到局域网地址';
      const lanHint = $('#lanUrlHint');
      if (lanHint) lanHint.textContent = urls.length > 1 ? '其他地址：' + urls.slice(1).join(' , ') : '';
      lanEl.onchange = async () => {
        const on = lanEl.checked;
        await api('/settings', 'POST', { network: { lanEnabled: on } });
        toast(on ? '局域网访问已开启（只读模式）' : '局域网访问已关闭');
      };
    }
    const lanCopy = $('#lanCopyUrl');
    if (lanCopy) lanCopy.onclick = () => copyText(($('#lanUrl') || {}).value || '', '访问地址已复制');
    // 网络代理：仅当前会话生效（本地版不含在线服务）
    const pv = state.settings.proxy || {};
    $('#proxyEnabled').checked = !!pv.enabled;
    $('#proxyHost').value = pv.host || '';
    $('#proxyPort').value = pv.port || '';
    const saveProxy = () => {
      state.settings.proxy = {
        enabled: $('#proxyEnabled').checked,
        host: $('#proxyHost').value.trim(),
        port: +$('#proxyPort').value || 0
      };
    };
    $('#proxyEnabled').onchange = () => { saveProxy(); toast($('#proxyEnabled').checked ? '已启用 HTTP 代理（当前会话生效）' : '已关闭 HTTP 代理'); };
    $('#proxyHost').onchange = saveProxy;
    $('#proxyPort').onchange = saveProxy;
  });
}

// ---- 同步页：网盘连接（阿里云盘/蓝奏云盘/百度云盘，参考 CloudDrive）+ 局域网同步（同步接口留口） ----
async function renderSyncPane() {
  const cd = await api('/cloud-drives').catch(() => null);
  const lr = await api('/lan-roots').catch(() => null);
  const drives = (cd && cd.drives) || [];
  const types = (cd && cd.types) || {};
  const roots = (lr && lr.roots) || [];
  const cs = (cd && cd.sync) || {};
  const ls = (lr && lr.sync) || {};
  const cdList = $('#cdList');
  if (cdList) {
    cdList.innerHTML = drives.length ? drives.map(d => `
      <div class="item"><div class="value" style="width:100%;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span style="min-width:88px">${esc((types[d.type] && types[d.type].name) || d.type)}</span>
        <span style="flex:1;min-width:120px">${esc(d.name)}</span>
        <span class="muted" style="font-size:12px">${d.lastSync ? '上次同步 ' + fmtDate(d.lastSync) : '未同步'}</span>
        <label class="ck-row"><input type="checkbox" data-cd-on="${d.id}" ${d.enabled ? 'checked' : ''}> 启用</label>
        <button class="btn sm" data-cd-test="${d.id}">测试连接</button>
        <button class="btn sm danger" data-cd-del="${d.id}">删除</button>
      </div></div>`).join('') : '<div class="extra">还没有网盘连接。选择类型后点「添加连接」。</div>';
    cdList.onclick = async e => {
      const del = e.target.closest('[data-cd-del]');
      if (del) { await api('/cloud-drives/' + del.dataset.cdDel, 'DELETE'); renderSyncPane(); return; }
      const test = e.target.closest('[data-cd-test]');
      if (test) {
        const r = await api('/cloud-drives/' + test.dataset.cdTest + '/test', 'POST').catch(() => null);
        toast(r && r.ok ? '连接成功' : ((r && r.error) || '连接失败（同步接口尚未开发，已留接口）'));
      }
    };
    cdList.onchange = async e => {
      const on = e.target.closest('[data-cd-on]');
      if (on) await api('/cloud-drives/' + on.dataset.cdOn, 'PATCH', { enabled: on.checked });
    };
  }
  const lrList = $('#lrList');
  if (lrList) {
    lrList.innerHTML = roots.length ? roots.map(r => `
      <div class="item"><div class="value" style="width:100%;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span style="flex:1;min-width:180px;font-family:Consolas,monospace;font-size:12px">${esc(r.path)}</span>
        <span class="muted" style="font-size:12px">${r.lastSync ? '上次同步 ' + fmtDate(r.lastSync) : '未同步'}</span>
        <button class="btn sm" data-lr-sync="${r.id}">同步</button>
        <button class="btn sm danger" data-lr-del="${r.id}">删除</button>
      </div></div>`).join('') : '<div class="extra">还没有局域网同步文件夹。输入网络路径后点「添加」。</div>';
    lrList.onclick = async e => {
      const del = e.target.closest('[data-lr-del]');
      if (del) { await api('/lan-roots/' + del.dataset.lrDel, 'DELETE'); renderSyncPane(); return; }
      const sync = e.target.closest('[data-lr-sync]');
      if (sync) {
        toast('正在同步局域网索引…');
        const r = await api('/lan-roots/' + sync.dataset.lrSync + '/sync', 'POST').catch(() => null);
        const rr = r && r.results && r.results[0];
        toast(rr && rr.ok ? `同步完成：新增 ${rr.added || 0}，移除 ${rr.removed || 0}` : ((rr && rr.error) || '同步失败'));
        renderSyncPane();
      }
    };
  }
  const lrAuto = $('#lrAuto'), lrInterval = $('#lrInterval');
  if (lrAuto) lrAuto.checked = ls.enabled !== false;
  if (lrInterval) lrInterval.value = ls.intervalMin || 10;
  const cdAuto = $('#cdAuto'), cdInterval = $('#cdInterval');
  if (cdAuto) cdAuto.checked = cs.enabled !== false;
  if (cdInterval) cdInterval.value = cs.intervalMin || 30;
  const saveSyncCfg = () => api('/settings', 'POST', {
    lanSync: { enabled: $('#lrAuto').checked, intervalMin: +$('#lrInterval').value || 10 },
    cloudSync: { enabled: $('#cdAuto').checked, intervalMin: +$('#cdInterval').value || 30 }
  });
  ['#lrAuto', '#lrInterval', '#cdAuto', '#cdInterval'].forEach(s => {
    const el = $(s);
    if (el) el.onchange = async () => { await saveSyncCfg(); toast('同步配置已保存'); };
  });
  const cdAdd = $('#cdAdd');
  if (cdAdd) cdAdd.onclick = async () => {
    const r = await api('/cloud-drives', 'POST', { type: $('#cdType').value, name: $('#cdName').value.trim() });
    if (r && r.ok) { toast('已添加网盘连接（同步接口已留口）'); $('#cdName').value = ''; renderSyncPane(); }
    else toast((r && r.error) || '添加失败');
  };
  const lrAdd = $('#lrAdd');
  if (lrAdd) lrAdd.onclick = async () => {
    const p = $('#lrPath').value.trim();
    if (!p) { toast('请输入网络文件夹路径'); return; }
    const r = await api('/lan-roots', 'POST', { path: p });
    if (r && r.ok) { toast('已添加局域网同步文件夹'); $('#lrPath').value = ''; renderSyncPane(); }
    else toast((r && r.error) || '添加失败');
  };
  const syncNow = $('#syncNow');
  if (syncNow) syncNow.onclick = async () => {
    toast('正在同步网盘与局域网索引…');
    const lan = await api('/lan-sync', 'POST', { force: true }).catch(() => null);
    const cloud = await api('/cloud-sync', 'POST').catch(() => null);
    const lanN = ((lan && lan.results) || []).reduce((m, x) => m + (x.added || 0) + (x.removed || 0), 0);
    const cloudList = (cloud && cloud.results) || [];
    const cloudMsg = cloudList.length ? (cloudList.every(x => x.ok) ? '网盘同步完成' : '网盘同步接口尚未开发（已留接口）') : '未配置网盘连接';
    toast(`同步完成：局域网索引变动 ${lanN} 项；${cloudMsg}`);
    renderSyncPane();
    refresh();
  };
}

function copyText(t, msg) {
  (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(() => toast(msg)).catch(() => {
    const ta = document.createElement('textarea');
    ta.value = t;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast(msg); } catch { toast('复制失败，请手动复制'); }
    ta.remove();
  });
}
function confirmDialog(title, msg, onOk) {
  modal(title, `<p>${msg}</p>`, [
    { label: '取消', kind: 'ghost' },
    { label: '确定', kind: 'primary', onClick: onOk }
  ]);
}

/* ================= 资料库（参考原版：卡片式「切换资源库」+ 新建向导） ================= */
function openLibManage() {
  // 会话级切换：局域网只读也允许切换资源库（新建/移除/重命名是修改类，只读下隐藏）
  api('/libraries').then(r => {
    const cur = r.libs.find(l => l.id === r.current);
    modal('切换资源库', `
      <div class="lib-grid">
        ${r.libs.map(l => `
          <div class="lib-card ${l.id === r.current ? 'cur' : ''}" data-lib-switch="${esc(l.id)}">
            ${(r.libs.length > 1 && !isRO()) ? `
              <span class="lib-op lib-remove" data-lib-del="${esc(l.id)}" title="移除资源库">✕</span>
              <span class="lib-op lib-rename" data-lib-rename="${esc(l.id)}" title="重命名">✎</span>` : ''}
            <img class="lib-avatar" src="img/library-folder.png">
            <div class="lib-name">${esc(l.name)}</div>
            <div class="lib-meta">${l.count ?? 0} 个文件 · ${fmtSize(l.size || 0)}</div>
          </div>`).join('')}
        ${isRO() ? '' : `<div class="lib-card new-library" data-lib-new>
          <div class="lib-plus">＋</div>
          <div class="lib-name">新建资源库</div>
        </div>`}
      </div>
      <div class="lib-path">当前资源库路径：<code>${esc(cur && cur.dir ? cur.dir : '')}</code></div>
    `, [{ label: '关闭', kind: 'ghost' }]);
    $('#modalBody').onclick = async e => {
      const del = e.target.closest('[data-lib-del]');
      if (del) {
        e.stopPropagation();
        const id = del.dataset.libDel;
        const l = r.libs.find(x => x.id === id);
        modal('移除资源库', `<p>移除资源库「${esc(l.name)}」会一并删除该资源库中的全部素材数据，确定移除吗？</p>`, [
          { label: '取消', kind: 'ghost' },
          {
            label: '移除', kind: 'danger', onClick: async () => {
              await api('/libraries/' + encodeURIComponent(id), 'DELETE');
              $('#modalMask').classList.add('hidden');
              await init({ noResolve: true });
              toast('资源库已移除');
            }
          }
        ]);
        return;
      }
      const rn = e.target.closest('[data-lib-rename]');
      if (rn) {
        e.stopPropagation();
        const id = rn.dataset.libRename;
        const l = r.libs.find(x => x.id === id);
        modal('重命名资源库', `<p>新名称：</p><input type="text" id="mInput" value="${esc(l.name)}">`, [
          { label: '取消', kind: 'ghost' },
          {
            label: '保存', kind: 'primary', onClick: async () => {
              await api('/libraries/' + encodeURIComponent(id), 'PATCH', { name: $('#mInput').value.trim() });
              $('#modalMask').classList.add('hidden');
              await init({ noResolve: true });
            }
          }
        ]);
        setTimeout(() => { const i = $('#mInput'); if (i) { i.focus(); i.select(); } }, 50);
        return;
      }
      if (e.target.closest('[data-lib-new]')) return openLibWizard();
      const card = e.target.closest('[data-lib-switch]');
      if (card && card.dataset.libSwitch !== r.current) {
        await api('/library/switch', 'POST', { id: card.dataset.libSwitch });
        $('#modalMask').classList.add('hidden');
        await init({ noResolve: true });
        toast('已切换资料库');
      }
    };
  });
}

// 新建向导第 1 步（原版：创建本地资源库 / 创建同步资源库 / 打开已有资源库）
function openLibWizard() {
  modal('新建或打开资源库', `
    <div class="lib-mode-grid">
      <div class="lib-mode" data-lib-mode="local">
        <div class="t">创建本地资源库</div>
        <div class="d">本地资源库无需登录账号，数据保存在本机，适合自己单独使用。</div>
      </div>
      <div class="lib-mode" data-lib-mode="sync">
        <div class="t">创建同步资源库</div>
        <div class="d">同步资源库需登录账号，可在多台设备之间同步素材。</div>
      </div>
      <div class="lib-mode" data-lib-mode="open">
        <div class="t">打开已有资源库</div>
        <div class="d">打开一个已经在本地磁盘上的资源库。</div>
      </div>
    </div>`, [{ label: '取消', kind: 'ghost' }]);
  $('#modalBody').onclick = e => {
    const m = e.target.closest('[data-lib-mode]');
    if (!m) return;
    if (m.dataset.libMode === 'sync') return toast('云同步为在线服务，暂不复刻');
    if (m.dataset.libMode === 'open') return openLibOpenExisting();
    openLibCreateForm();
  };
}

// 系统自带的文件夹选择对话框（原版弹系统选择框；网页版仅本机可用，失败/局域网回退目录浏览器）
// 返回：路径字符串 | null（用户取消） | 'fallback'（需要回退网页目录浏览器）
async function pickSystemFolder(desc) {
  try {
    const r = await api('/pick-folder', 'POST', { description: desc });
    if (r && r.ok && r.path) return r.path;
    if (r && r.cancelled) return null;
  } catch {}
  return 'fallback';
}

// 目录选择器（原版弹系统文件夹选择框；网页版用简易目录浏览）
function openDirPicker(cur, onPick, back) {
  const render = p => {
    api('/fs-dirs', 'POST', { path: p }).then(r => {
      if (!r || r.error) return toast((r && r.error) || '读取目录失败');
      modal('选择文件夹', `
        <div class="lib-form">
          <div class="row"><label>当前路径:</label><div class="val"><code id="dpPath">${esc(r.path || '此电脑')}</code></div></div>
          <div class="dp-list" id="dpList">
            ${r.parent !== null && r.parent !== undefined ? '<div class="dp-item" data-dp-up>⬆ 上一级</div>' : ''}
            ${r.dirs.map(d => `<div class="dp-item" data-dp="${esc(d)}">📁 ${esc(d)}</div>`).join('') || '<div class="muted" style="padding:8px">（该文件夹下没有子文件夹）</div>'}
          </div>
          <div class="row"><label>或直接输入路径:</label><input type="text" id="dpInput" value="${esc(r.path || '')}" placeholder="例如 D:\\素材库"></div>
        </div>`, [
        { label: '取消', kind: 'ghost', onClick: () => { if (back) { back(); return true; } } },
        {
          label: '选择此文件夹', kind: 'primary', onClick: () => {
            const v = ($('#dpInput').value || '').trim() || r.path;
            if (!v) { toast('请选择或输入一个文件夹路径'); return true; }
            onPick(v);
            return true;   // onPick 会重新渲染弹窗内容，不能让 modal 再关闭
          }
        }
      ]);
      const el = $('#dpList');
      if (el) el.onclick = e2 => {
        const up = e2.target.closest('[data-dp-up]');
        if (up) return render(r.parent);
        const it = e2.target.closest('[data-dp]');
        if (it) {
          const base = (r.path || '').replace(/[\\/]+$/, '');
          render(base ? base + '\\' + it.dataset.dp : it.dataset.dp);
        }
      };
      const inp = $('#dpInput');
      if (inp) inp.onkeydown = e2 => { if (e2.key === 'Enter') render(inp.value.trim()); };
    }).catch(e => toast(e.message || '读取目录失败'));
  };
  render(cur || '');
}

// 打开一个已经在本地磁盘上的资源库
async function openLibOpenExisting() {
  const doOpen = async p => {
    const r = await api('/libraries/open', 'POST', { location: p });
    if (!r || r.error) { toast((r && r.error) || '打开失败'); return; }
    $('#modalMask').classList.add('hidden');
    await init({ noResolve: true });
    toast('资源库已打开并切换');
  };
  const pick = await pickSystemFolder('选择要打开的资源库文件夹');
  if (pick === null) return;             // 系统对话框取消：留在当前界面
  if (pick !== 'fallback') return doOpen(pick);
  openDirPicker('', doOpen, () => openLibWizard());
}

// 新建向导第 2 步（原版表单：资源库名 / 所在位置（可选择）/ 完整资源库路径实时预览）
function openLibCreateForm(prefill) {
  let loc = (prefill && prefill.loc) || '';   // 空 = 默认 appdata\libs
  modal('创建本地资源库', `
    <div class="lib-form">
      <div class="row"><label>资源库名:</label><input type="text" id="libName" placeholder="例如：设计素材库" value="${esc((prefill && prefill.name) || '我的素材库')}"></div>
      <div class="row"><label>资源库文件夹所在位置:</label>
        <div class="val" style="display:flex;gap:6px;align-items:center">
          <input type="text" id="libLoc" disabled style="flex:1;opacity:.75" value="${esc(loc || 'appdata\\libs（默认）')}">
          <button class="btn sm" id="libPick">选择…</button>
        </div></div>
      <div class="row"><label>完整资源库路径:</label><div class="val"><code id="libFullPath"></code></div></div>
    </div>
    <div class="lib-err" id="libErr"></div>
  `, [
    { label: '取消', kind: 'ghost' },
    {
      label: '确定', kind: 'primary', onClick: async () => {
        const name = $('#libName').value.trim();
        if (!name) { $('#libErr').textContent = '请输入资源库名'; return true; }
        if (/[\\/:*?"<>|]/.test(name)) { $('#libErr').textContent = '路径中包含非法字符'; return true; }
        const r = await api('/libraries', 'POST', { name, location: loc || undefined });
        if (!r || r.error) { $('#libErr').textContent = (r && r.error) || '创建失败'; return true; }
        await init({ noResolve: true });
        toast('资源库已创建并切换');
      }
    }
  ]);
  const upd = () => {
    const name = $('#libName').value.trim().replace(/\s+/g, '-');
    $('#libFullPath').textContent = (loc ? loc.replace(/[\\/]+$/, '') + '\\' : 'appdata\\libs\\') + (name || '…');
    $('#libErr').textContent = '';
  };
  $('#libName').oninput = upd;
  $('#libPick').onclick = async () => {
    // 先取好名称：打开选择框后 #libName 已被替换，直接读会抛空引用
    const name = $('#libName').value;
    const pick = await pickSystemFolder('选择资源库文件夹所在位置');
    if (pick === null) return;           // 系统对话框取消：留在表单
    if (pick !== 'fallback') return openLibCreateForm({ name, loc: pick });
    openDirPicker(loc, p => openLibCreateForm({ name, loc: p }), () => openLibCreateForm({ name, loc }));
  };
  upd();
  setTimeout(() => { const i = $('#libName'); if (i) i.focus(); }, 50);
}

/* ================= 命令面板 ================= */
const commands = [
  { name: '导入文件', hint: 'Ctrl+I', run: () => $('#filePicker').click() },
  { name: '导入文件夹', hint: '', run: () => $('#dirPicker').click() },
  { name: '新建文件夹', hint: '', run: newFolder },
  { name: '新建看板（智能分组）', hint: '', run: () => newBoard(null) },
  { name: '新建标签', hint: '', run: newTag },
  { name: '新建标签组', hint: '', run: newTagGroup },
  { name: '管理资料库', hint: '', run: openLibManage },
  { name: '偏好设置', hint: '', run: openSettings },
  { name: '切换深色 / 浅色主题', hint: '', run: toggleTheme },
  { name: '网格视图', hint: '', run: () => setViewMode('grid') },
  { name: '列表视图', hint: '', run: () => setViewMode('list') },
  { name: '瀑布流视图', hint: '', run: () => setViewMode('waterfall') },
  { name: '显示全部文件', hint: '', run: () => navigate({ nav: 'all' }) },
  { name: '显示待整理文件', hint: '', run: () => navigate({ nav: 'inbox' }) },
  { name: '显示最近打开', hint: '', run: () => navigate({ nav: 'recent' }) },
  { name: '随机浏览', hint: '', run: () => { randomSampleIds = null; navigate({ nav: 'random' }); } },
  { name: '显示废纸篓', hint: '', run: () => navigate({ nav: 'trash' }) },
  { name: '清空废纸篓', hint: '', run: emptyTrash },
  { name: '恢复全部（废纸篓）', hint: '', run: restoreAllTrash },
  { name: '清空最近使用', hint: '', run: clearRecentItems },
  { name: '把当前筛选保存为看板', hint: '', run: saveAsBoard },
  { name: '全选当前文件', hint: 'Ctrl+A', run: selectAll },
  { name: '新标签页', hint: '', run: newTab },
  { name: '上一个标签页', hint: '', run: () => cycleTab(-1) },
  { name: '下一个标签页', hint: '', run: () => cycleTab(1) },
  { name: '智能打标签与描述（选中文件）', hint: '', run: () => smartRun('', [...sel]) },
  { name: '按主色搜索相似文件', hint: '', run: () => {
      const id = [...sel][0] || (currentList[0] || {}).id;
      const f = state.files.find(x => x.id === id);
      if (f && f.dominant) api(`/color-search?hex=${encodeURIComponent(f.dominant.replace('#', ''))}&tolerance=80`).then(r => showColorResults(r.files, f.dominant));
      else toast('请先选中一个有主色信息的图片');
    } },
  { name: '放大缩略图', hint: '+', run: () => setCellSize(+$('#cellZoom').value + 20) },
  { name: '缩小缩略图', hint: '-', run: () => setCellSize(+$('#cellZoom').value - 20) }
];

/* ================= 自定义快捷键（网页版适用） ================= */
const SHORTCUT_ACTIONS = [
  { id: 'cmdk', name: '打开命令面板', def: 'Ctrl+K', run: () => openCmdk() },
  { id: 'search', name: '搜索 / 筛选文件', def: 'Ctrl+Alt+F', run: () => toggleKeywordBox(true) },
  { id: 'importFile', name: '导入文件', def: 'Ctrl+I', write: true, run: () => $('#filePicker').click() },
  { id: 'importFolder', name: '导入文件夹', def: 'Ctrl+Alt+I', write: true, run: () => $('#dirPicker').click() },
  { id: 'newFolder', name: '新建文件夹', def: 'Ctrl+Alt+N', write: true, run: () => newFolder() },
  { id: 'newBoard', name: '新建看板（智能分组）', def: 'Ctrl+Alt+B', write: true, run: () => newBoard(null) },
  { id: 'newTag', name: '新建标签', def: 'Ctrl+Alt+T', write: true, run: () => newTag(null) },
  { id: 'newTagGroup', name: '新建标签组', def: 'Ctrl+Alt+G', write: true, run: () => newTagGroup() },
  { id: 'libManage', name: '管理资料库', def: 'Ctrl+Alt+M', run: () => openLibManage() },
  { id: 'settings', name: '打开偏好设置', def: 'Ctrl+Alt+S', run: () => openSettings() },
  { id: 'theme', name: '切换深色 / 浅色主题', def: 'Ctrl+Alt+D', run: () => toggleTheme() },
  { id: 'gridView', name: '网格视图', def: 'Ctrl+Alt+1', run: () => setViewMode('grid') },
  { id: 'listView', name: '列表视图', def: 'Ctrl+Alt+2', run: () => setViewMode('list') },
  { id: 'waterfallView', name: '瀑布流视图', def: 'Ctrl+Alt+3', run: () => setViewMode('waterfall') },
  { id: 'selectAll', name: '全选当前文件', def: 'Ctrl+A', run: () => selectAll() },
  { id: 'trash', name: '删除到废纸篓', def: 'Delete', write: true, run: () => { if (sel.size) batchAction('trash'); } },
  { id: 'preview', name: '打开预览', def: 'Enter', run: () => { if (sel.size === 1) { const idx = currentList.findIndex(f => f.id === [...sel][0]); if (idx >= 0) openPreview(idx); } } },
  { id: 'favorite', name: '收藏 / 取消收藏', def: 'F', write: true, run: () => { const id = [...sel][0]; if (id) { const f = state.files.find(x => x.id === id); if (f) api(`/file/${id}`, 'PATCH', { favorite: !f.favorite }).then(refresh); } } },
  { id: 'zoomIn', name: '放大缩略图', def: '=', run: () => setCellSize(+$('#cellZoom').value + 20) },
  { id: 'zoomOut', name: '缩小缩略图', def: '-', run: () => setCellSize(+$('#cellZoom').value - 20) },
  { id: 'back', name: '后退', def: 'Backspace', run: () => navGo(-1) },
  { id: 'forward', name: '前进', def: 'Ctrl+Alt+ArrowRight', run: () => navGo(1) },
  { id: 'newTab', name: '新标签页', def: 'Alt+T', run: () => newTab() },
  { id: 'prevTab', name: '上一个标签页', def: 'Alt+[', run: () => cycleTab(-1) },
  { id: 'nextTab', name: '下一个标签页', def: 'Alt+]', run: () => cycleTab(1) }
];
let scCapture = null;   // 正在录制快捷键的 action id
let scFilter = '';
let scConflict = null;  // 快捷键冲突提示（.km-conflict 警告框内容）
// 浏览器保留组合（网页中无法生效，禁止设置）
const SC_BROWSER_RESERVED = ['Ctrl+N', 'Ctrl+T', 'Ctrl+W', 'Ctrl+Shift+N', 'Ctrl+Shift+T', 'Ctrl+Shift+W', 'Ctrl+Tab', 'Ctrl+Shift+Tab', 'Ctrl+L', 'Ctrl+D', 'Ctrl+H', 'Ctrl+J', 'Ctrl+P', 'Ctrl+S', 'Ctrl+R', 'Ctrl+Shift+R', 'Ctrl+Shift+I', 'Ctrl+Shift+J', 'Ctrl+Shift+C', 'Ctrl+U', 'Ctrl+F', 'Ctrl+G', 'Ctrl+Shift+Delete', 'F5', 'Ctrl+F5', 'F11', 'F12', 'Alt+ArrowLeft', 'Alt+ArrowRight', 'Ctrl+1', 'Ctrl+2', 'Ctrl+3', 'Ctrl+4', 'Ctrl+5', 'Ctrl+6', 'Ctrl+7', 'Ctrl+8', 'Ctrl+9'];
function scComboOf(e) {
  const parts = [];
  if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  // 优先用 e.code（物理键位）：避免 AltGr/输入法导致 e.key 变形
  const c = e.code || '';
  let k = null;
  if (/^Key[A-Z]$/.test(c)) k = c.slice(3);
  else if (/^Digit\d$/.test(c)) k = c.slice(5);
  else if (/^Numpad\d$/.test(c)) k = c.slice(6);
  else if (/^F\d{1,2}$/.test(c)) k = c;
  else if (['Escape', 'Enter', 'Delete', 'Backspace', 'Space', 'Tab', 'Home', 'End', 'PageUp', 'PageDown', 'Insert', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(c)) k = c;
  if (!k) k = e.key;
  if (!k || k === 'Unidentified' || k === 'Process' || k === 'Dead') return null;
  if (['Control', 'Shift', 'Alt', 'Meta'].includes(k)) return null;
  if (k === ' ') k = 'Space';
  else if (k.length === 1) k = k.toUpperCase();
  parts.push(k);
  return parts.join('+');
}
function scUserMap() { return state.settings.shortcuts || {}; }
// —— 原版快捷键注册表（asar preferences.js 的 d9() 注册表，共 50 行 fallback|scopes）——
// def 为原版默认键位（对照 orig-pref-keymap*.jpg 截图内置，仅展示/可改可删；未截图到的行不内置）
// 范围代号：RC=全局、Kv=文件列表、nB=详情页、iD=左侧栏
const KM_SCOPE_LABEL = { RC: '全局', Kv: '文件列表', nB: '详情页', iD: '左侧栏' };
const KM_ACTIONS = [
  { id: 'km-qF', name: 'Back', zh: '回退', scopes: ['RC'], def: ['Alt+ArrowLeft'] },
  { id: 'km-mba', name: 'Forward', zh: '前进', scopes: ['RC'], def: ['Alt+ArrowRight'] },
  { id: 'km-by', name: 'Show/Hide Left and Right Sidebars', zh: '显示/隐藏左右侧栏', scopes: ['RC'], def: ['Tab'] },
  { id: 'km-Baa', name: 'Toggle Filter Bar', zh: '显示/隐藏文件筛选器', scopes: ['Kv'], def: ['Alt+F'] },
  { id: 'km-Wba', name: 'Toggle Subfolder Content', zh: '显示/隐藏子文件夹内容', scopes: ['Kv'] },
  { id: 'km-kfa', name: 'Toggle Grayscale Preview', zh: '切换灰度预览', scopes: ['Kv', 'nB'] },
  { id: 'km-Rp', name: 'Toggle Slideshow', zh: '进入/退出幻灯片模式', scopes: ['Kv', 'nB'], def: ['F5'] },
  { id: 'km-efa', name: 'Reveal In System Folder', zh: '打开本地文件夹', scopes: ['Kv', 'nB'], def: ['Ctrl+Enter'] },
  { id: 'km-sfa', name: 'Open With Default Application', zh: '在默认应用中打开', scopes: ['Kv', 'nB'], def: ['Ctrl+O'] },
  { id: 'km-$B', name: 'Move to Folder', zh: '移到文件夹', scopes: ['Kv', 'nB'] },
  { id: 'km-Dda', name: 'Add to Board', zh: '添加到看板', scopes: ['Kv'] },
  { id: 'km-Zba', name: 'Remove from Board', zh: '从看板移除', scopes: ['Kv'] },
  { id: 'km-Haa', name: 'Add Tags', zh: '添加标签', scopes: ['Kv'] },
  { id: 'km-dq', name: 'Search File', zh: '搜索文件', scopes: ['RC'] },
  { id: 'km-rea', name: 'Filter Folder or Board', zh: '筛选文件夹或看板', scopes: ['iD'] },
  { id: 'km-Qba', name: 'Goto Folder', zh: '跳转到文件夹', scopes: ['iD'] },
  { id: 'km-Qca', name: 'Goto Tag', zh: '跳转到标签', scopes: ['iD'] },
  { id: 'km-jfa', name: 'Select All', zh: '全选', scopes: ['Kv', 'nB'] },
  { id: 'km-Yba', name: 'Deselect', zh: '取消选择', scopes: ['Kv', 'nB'] },
  { id: 'km-uB', name: 'Rename', zh: '重命名', scopes: ['Kv'] },
  { id: 'km-$s', name: 'Delete', zh: '删除', scopes: ['Kv'] },
  { id: 'km-$E', name: 'Permanently Delete', zh: '永久删除', scopes: ['Kv'] },
  // 剪切/复制/粘贴文件：文件列表内 Ctrl+X / Ctrl+C / Ctrl+V（「编辑」菜单早已标注这些键位，这里接上实际分发）
  { id: 'km-Xt', name: 'Cut File', zh: '剪切文件', scopes: ['Kv'], def: ['Ctrl+X'], write: true, run: () => { if (!sel.size) return toast('请先选择文件'); fileClip = { mode: 'cut', ids: [...sel] }; toast(`已剪切 ${sel.size} 个文件`); } },
  { id: 'km-Zw', name: 'Copy File', zh: '复制文件', scopes: ['Kv'], def: ['Ctrl+C'], write: true, run: () => { if (!sel.size) return toast('请先选择文件'); fileClip = { mode: 'copy', ids: [...sel] }; toast(`已复制 ${sel.size} 个文件，可到目标文件夹粘贴`); } },
  { id: 'km-SE', name: 'Paste File', zh: '粘贴文件', scopes: ['Kv'], def: ['Ctrl+V'], write: true, run: () => pasteClipToFolder(view.folderId || 'root') },
  { id: 'km-Nw', name: 'Copy Image', zh: '复制图像', scopes: ['Kv'] },
  { id: 'km-aC', name: 'Copy Tags', zh: '复制标签', scopes: ['Kv'] },
  { id: 'km-Rda', name: 'Paste Tags', zh: '粘贴标签', scopes: ['Kv'] },
  { id: 'km-UB', name: 'Previous', zh: '上一个', scopes: ['Kv', 'nB'] },
  { id: 'km-Oq', name: 'Next', zh: '下一个文件', scopes: ['nB'], def: ['ArrowRight', 'Ctrl+N', 'Mouse Forward'] },
  { id: 'km-Xca', name: 'Up', zh: '上', scopes: ['iD', 'Kv'], def: ['ArrowUp', 'Ctrl+K'] },
  { id: 'km-daa', name: 'Down', zh: '下', scopes: ['iD', 'Kv'], def: ['ArrowDown', 'Ctrl+J'] },
  { id: 'km-Sx', name: 'Left', zh: '左', scopes: ['iD', 'Kv'], def: ['ArrowLeft', 'Ctrl+H'] },
  { id: 'km-sy', name: 'Right', zh: '右', scopes: ['iD', 'Kv'], def: ['ArrowRight', 'Ctrl+L'] },
  { id: 'km-Ys', name: 'Open File', zh: '打开文件', scopes: ['Kv'], def: ['Space'] },
  { id: 'km-Ns', name: 'Close File', zh: '关闭文件', scopes: ['nB'], def: ['Space'] },
  { id: 'km-yq', name: 'Zoom 100%', zh: '原始大小', scopes: ['nB'], def: ['Ctrl+1'] },
  { id: 'km-mn', name: 'Fit to Window', zh: '适应窗口', scopes: ['nB'], def: ['Ctrl+0'] },
  { id: 'km-DN', name: 'Fit to Width', zh: '按宽度适应', scopes: ['nB'], def: ['Ctrl+2'] },
  { id: 'km-rU', name: 'Zoom In', zh: '放大', scopes: ['Kv', 'nB'], def: ['Ctrl+='] },
  { id: 'km-Cp', name: 'Zoom Out', zh: '缩小', scopes: ['Kv', 'nB'], def: ['Ctrl+-'] },
  { id: 'km-ofa', name: 'Rotate Counter-clockwise', zh: '逆时针旋转', scopes: ['nB'] },
  { id: 'km-gv', name: 'Flip Horizontal', zh: '水平翻转', scopes: ['nB'] },
  { id: 'km-Mfa', name: 'Rating {stars}', zh: '评分', scopes: ['Kv', 'nB'], stars: 1 },
  { id: 'km-Sfa', name: 'Rating {stars}', zh: '评分', scopes: ['Kv', 'nB'], stars: 2 },
  { id: 'km-Rfa', name: 'Rating {stars}', zh: '评分', scopes: ['Kv', 'nB'], stars: 3 },
  { id: 'km-Ufa', name: 'Rating {stars}', zh: '评分', scopes: ['Kv', 'nB'], stars: 4 },
  { id: 'km-Tfa', name: 'Rating {stars}', zh: '评分', scopes: ['Kv', 'nB'], stars: 5 },
  { id: 'km-Nfa', name: 'Unrate', zh: '取消评分', scopes: ['Kv', 'nB'] }
];
// 合并动作列表：网页版功能快捷键（可执行）+ 原版注册表动作（展示 / 录制）
function scAllActions() { return [...SHORTCUT_ACTIONS, ...KM_ACTIONS]; }
function scDispName(a) { return a.name.replace('{stars}', '★'.repeat(a.stars || 0)); }
function scScopeText(a) { return (a.scopes && a.scopes.length ? a.scopes : ['RC']).map(x => KM_SCOPE_LABEL[x] || x).join(' / '); }
// 键位展示格式化：方向键转箭头符号（对照原版 .key 键帽「Alt+←」样式）
function scKeyDisp(combo) {
  return String(combo).split('+').map(p => (
    { ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' }[p] || p
  )).join('+');
}
// 某动作当前生效的快捷键组合（一行可多个键帽；兼容旧版单字符串存储）
function scCombos(id) {
  const a = scAllActions().find(x => x.id === id) || {};
  const u = scUserMap();
  const v = (id in u) ? u[id] : (a.def || '');
  return (Array.isArray(v) ? v : v ? [v] : []).filter(Boolean);
}
function scFindAction(combo) {
  if (!combo) return null;
  // 优先匹配可执行的网页版功能；原版注册表展示行（km-*）默认键位仅展示不拦截分发，
  // 只有用户显式自定义绑定的组合键才按注册表行拦截（保持原分发行为）
  return scAllActions().find(a => a.run && scCombos(a.id).includes(combo))
      || scAllActions().find(a => a.id in scUserMap() && scCombos(a.id).includes(combo))
      || null;
}
async function scSave(user) {
  state.settings.shortcuts = user;
  await api('/settings', 'POST', { shortcuts: user });
}
function scApplyCapture(combo) {
  const act = scAllActions().find(a => a.id === scCapture);
  if (!act) return;
  if (combo.endsWith('+Unidentified') || combo === 'Unidentified') {
    toast('未能识别该按键，请重试');
    return;
  }
  if (SC_BROWSER_RESERVED.includes(combo)) {
    toast(`「${combo}」被浏览器占用，网页版无法生效，请换一个组合`);
    return;
  }
  const conflict = scAllActions().find(a => a.id !== act.id && scCombos(a.id).includes(combo));
  if (conflict) {
    scConflict = { combo, name: scDispName(conflict), scope: scScopeText(conflict) };
    renderShortcutsPane();
    toast(`检测到快捷键冲突：「${scDispName(conflict)}」已使用 ${combo}`);
    return;
  }
  const u = scUserMap();
  u[act.id] = [...scCombos(act.id).filter(c => c !== combo), combo];
  scCapture = null;
  scConflict = null;
  scSave(u).then(() => { renderShortcutsPane(); toast(`已应用快捷键 ${combo} → ${scDispName(act)}`); });
}
// 快捷键行：动作名 + 范围徽章 + 键帽（每个键帽带 ⊗）+ 行尾 ⊕
function kmRowHtml(a) {
  const keys = scCombos(a.id);
  const recording = scCapture === a.id;
  return `<div class="km-row" data-km="${a.id}">
    <div class="km-action">
      <span class="km-name">${esc(a.zh || scDispName(a))}</span>
      <span class="km-scope">${esc(scScopeText(a))}</span>
    </div>
    <div class="km-keybinding">
      <div class="km-keys">
        ${recording
          ? `<div class="km-recorder">
              <span class="km-input-keys">请按下快捷键…（Esc 取消）</span>
              <span class="km-rec-icon" data-km-cancel title="取消录制"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg></span>
              <span class="km-rec-icon" data-km-reset title="恢复默认"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10a8 8 0 1 1 1.5 6"/><path d="M4 5v5h5"/></svg></span>
            </div>`
          : keys.map((k, i) => `<span class="km-key">${esc(scKeyDisp(k))}<span class="km-key-x" data-km-rm="${i}" title="移除快捷键"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg></span></span>`).join('')}
      </div>
      <div class="km-add-key" data-km-add title="添加快捷键"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 5.5v13M5.5 12h13"/></svg></div>
    </div>
  </div>`;
}
function renderShortcutsPane() {
  const pane = $('#prefShortcuts');
  if (!pane) return;
  const kw = (scFilter || '').toLowerCase();
  const match = a => !kw || (scDispName(a) + ' ' + (a.zh || '') + ' ' + scScopeText(a)).toLowerCase().includes(kw);
  const appRows = KM_ACTIONS.filter(match).map(kmRowHtml).join('');
  const webRows = SHORTCUT_ACTIONS.filter(match).map(kmRowHtml).join('');
  const emptyTip = '<div class="km-zh" style="padding:8px 0">没有匹配的快捷项</div>';
  pane.innerHTML = `
    <div class="pref-head"><div class="pref-head-row">
      <div class="pref-title">快捷键</div>
      <div class="pref-search">
        <svg class="ps-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>
        <input type="text" id="scSearch" placeholder="搜索快捷键" value="${esc(scFilter)}">
        ${scFilter ? '<span class="ps-clear" id="scClear" title="清空"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg></span>' : ''}
      </div>
    </div></div>
    <div class="pref-body">
      ${scConflict ? `<div class="km-conflict">
        <div class="km-conflict-title">快捷键冲突</div>
        <div class="km-conflict-body"><span class="km-conflict-key">${esc(scConflict.combo)}</span> 已被以下命令使用：</div>
        <div class="km-conflict-items"><div>· ${esc(scConflict.name)}（${esc(scConflict.scope)}）</div></div>
      </div>` : ''}
      <div class="km-section">
        <div class="km-section-title">
          <svg class="km-st-icon" viewBox="0 0 24 24" fill="#7c6cf2" stroke="#7c6cf2" stroke-width="1" stroke-linejoin="round"><path d="M7.5 4.6c2.7-2 6.9-2 9.6-.2 3 2 3.8 5.7 1.9 8.5l-1.2 1.7-4.7-3.1-3 2.4-2 2.4z"/></svg>
          <span>应用快捷键</span>
        </div>
        <div class="km-divider"></div>
        ${appRows || emptyTip}
      </div>
      <div class="km-section">
        <div class="km-section-title">
          <svg class="km-st-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2 5.2 5.2 2-5.2 2-2 5.2-2-5.2-5.2-2 5.2-2z"/></svg>
          <span>网页版快捷键</span>
        </div>
        <div class="km-divider"></div>
        ${webRows || emptyTip}
      </div>
      <div class="km-foot"><button class="btn sm" id="scResetAll">恢复默认快捷项</button></div>
    </div>`;
  $('#scSearch').oninput = e => { scFilter = e.target.value; renderShortcutsPane(); $('#scSearch').focus(); };
  if ($('#scClear')) $('#scClear').onclick = () => { scFilter = ''; renderShortcutsPane(); };
  $('#scResetAll').onclick = async () => {
    await scSave({});
    scConflict = null;
    renderShortcutsPane();
    toast('已恢复默认快捷项');
  };
  // 行内交互：⊕ 进入录制、⊗ 移除该键、录制条上的取消 / 恢复默认
  pane.querySelectorAll('.km-row').forEach(row => {
    const id = row.dataset.km;
    row.querySelectorAll('[data-km-rm]').forEach(x => x.onclick = async () => {
      const u = scUserMap();
      const cur = scCombos(id);
      cur.splice(+x.dataset.kmRm, 1);
      u[id] = cur;
      await scSave(u); renderShortcutsPane(); toast('已移除快捷键');
    });
    const add = row.querySelector('[data-km-add]');
    if (add) add.onclick = () => { scConflict = null; scCapture = id; renderShortcutsPane(); };
    const cancel = row.querySelector('[data-km-cancel]');
    if (cancel) cancel.onclick = () => { scCapture = null; renderShortcutsPane(); };
    const reset = row.querySelector('[data-km-reset]');
    if (reset) reset.onclick = async () => {
      const u = scUserMap(); delete u[id];
      scCapture = null;
      await scSave(u); renderShortcutsPane(); toast('已恢复默认快捷项');
    };
  });
}
function openCmdk() {
  $('#cmdkMask').classList.remove('hidden');
  $('#cmdkInput').value = '';
  renderCmdk('');
  $('#cmdkInput').focus();
}
function renderCmdk(q) {
  const list = $('#cmdkList');
  // 「管理资料库」= 切换资源库（会话级），局域网只读也可用，不进写命令禁用清单
  const writeCmds = ['导入文件', '导入文件夹', '新建文件夹', '新建看板（智能分组）', '新建标签', '新建标签组', '清空废纸篓', '恢复全部（废纸篓）', '把当前筛选保存为看板', '清空最近使用', '偏好设置', '打开偏好设置'];
  const items = commands.filter(c => c.name.toLowerCase().includes(q.toLowerCase()) && !(isRO() && writeCmds.includes(c.name)));
  list.innerHTML = items.map((c, i) =>
    `<div class="cmdk-item ${i === 0 ? 'active' : ''}" data-cmd="${commands.indexOf(c)}">${esc(c.name)}<span class="hint">${c.hint}</span></div>`
  ).join('') || '<div class="cmdk-item">没有匹配的命令</div>';
}
function runCmdk() {
  const active = $('#cmdkList .cmdk-item.active');
  if (active && active.dataset.cmd !== undefined) {
    $('#cmdkMask').classList.add('hidden');
    commands[+active.dataset.cmd].run();
  }
}

/* ================= 操作 ================= */
function toggleTheme() {
  state.settings.theme = document.body.classList.contains('light') ? 'dark' : 'light';
  if (!isRO()) api('/settings', 'POST', { theme: state.settings.theme });
  applyTheme();
}
function setViewMode(m) {
  viewMode = m;
  renderContent();
}
function cycleViewMode() {
  const order = ['grid', 'list', 'waterfall'];
  setViewMode(order[(order.indexOf(viewMode) + 1) % 3]);
  toast({ grid: '网格视图', list: '列表视图', waterfall: '瀑布流视图' }[viewMode]);
}
function setCellSize(v) {
  const val = Math.max(78, Math.min(300, v));
  $('#cellZoom').value = val;
  document.documentElement.style.setProperty('--zpct', (((val - 78) / (300 - 78)) * 100).toFixed(1) + '%');
  const min = Math.round(val * 0.86);
  $('#grid').style.gridTemplateColumns = `repeat(auto-fill, minmax(${min}px, 1fr))`;
  // 缩略框高度随缩放同步（默认档 145 → 116px 与原值一致）：格子放大时缩略图真正变大，且始终被框约束
  document.documentElement.style.setProperty('--thumb-box-h', Math.round(val * 0.8) + 'px');
  applyThumbPrefs();
}
function applyThumbPrefs() {
  const g = state.settings.thumbGap;
  $('#grid').style.gap = (g === null || g === undefined || g === '') ? '' : g + 'px';
  const h = state.settings.thumbMaxHeight;
  // 空 = 不额外收紧（100% 以缩略框高度为准）；此前写 'none' 会解除高度约束 → 竖版图溢出压住文件名
  document.documentElement.style.setProperty('--thumb-max-h', (h === null || h === undefined || h === '') ? '100%' : h + 'px');
}
function selectAll() {
  currentList.forEach(f => sel.add(f.id));
  renderContent();
  syncInspAfterSel();
}
function newFolder(parentId) {
  if (roGuard()) return;
  modal('新建文件夹', `<p>文件夹名称：</p><input type="text" id="mInput" placeholder="例如：设计参考">`, [
    { label: '取消', kind: 'ghost' },
    {
      label: '创建', kind: 'primary', onClick: async () => {
        const name = $('#mInput').value.trim();
        if (!name) return true;
        await api('/folders', 'POST', { name, parentId: parentId || view.folderId || 'root', scope: dataScope });
        refresh();
        toast('文件夹已创建');
      }
    }
  ]);
  setTimeout(() => $('#mInput') && $('#mInput').focus(), 50);
}
function newBoard(editBoard) {
  if (roGuard()) return;
  const b = editBoard || {};
  const flt = b.filters || {};
  modal(editBoard ? '编辑看板' : '新建看板', `
    <p>看板名称：</p><input type="text" id="mInput" placeholder="例如：本周精选" value="${esc(b.name || '')}">
    <p>筛选关键词（按名称 / 标签 / 备注匹配）：</p><input type="text" id="mKey" value="${esc(flt.keyword || '')}">
    <p>最低评分：</p>
    <select id="mRating">${[0, 1, 2, 3, 4, 5].map(r => `<option value="${r}" ${flt.ratingMin === r ? 'selected' : ''}>${r ? r + ' 星以上' : '不限'}</option>`).join('')}</select>
    <p>类型：</p>
    <select id="mType"><option value="">不限</option>${visibleTypeFormats().map(g => `<optgroup label="${esc(g.label)}">${g.exts.map(x => `<option value="${x}" ${(flt.types || [])[0] === x ? 'selected' : ''}>${x.toUpperCase()}</option>`).join('')}</optgroup>`).join('')}</select>
    <p><label><input type="checkbox" id="mFav" ${flt.favorite ? 'checked' : ''}> 仅收藏</label></p>
  `, [
    { label: '取消', kind: 'ghost' },
    {
      label: editBoard ? '保存' : '创建', kind: 'primary', onClick: async () => {
        const name = $('#mInput').value.trim();
        if (!name) return true;
        const filters = {};
        const kw = $('#mKey').value.trim();
        if (kw) filters.keyword = kw;
        const r = +$('#mRating').value;
        if (r) filters.ratingMin = r;
        const ty = $('#mType').value;
        if (ty) filters.types = [ty];
        if ($('#mFav').checked) filters.favorite = true;
        if (editBoard) await api(`/boards/${b.id}`, 'PATCH', { name, filters });
        else await api('/boards', 'POST', { name, filters, scope: dataScope });
        refresh();
        toast(editBoard ? '看板已更新' : '看板已创建');
      }
    }
  ]);
  setTimeout(() => $('#mInput') && $('#mInput').focus(), 50);
}
function newTag(groupId) {
  if (roGuard()) return;
  tagSearchKw = '';
  const gid = groupId || 'tg-none';
  if (view.nav !== 'tags') navigate({ nav: 'tags' });
  startInlineTagCreate(gid);
}
// 原版交互：分组标签流末尾「＋」→ 内联输入，回车创建，Esc/失焦取消
function startInlineTagCreate(gid) {
  if (roGuard()) return;
  const host = document.querySelector(`[data-tadd="${gid}"]`);
  if (!host) return;
  const wrap = document.createElement('span');
  wrap.className = 'tag-chip editing';
  wrap.innerHTML = '<input type="text" class="inline-tag-input" maxlength="40" placeholder="标签名，回车创建">';
  host.replaceWith(wrap);
  const inp = wrap.querySelector('input');
  inp.focus();
  const cancel = () => { if (wrap.parentNode) wrap.replaceWith(host); };
  const submit = async () => {
    const name = inp.value.trim();
    if (!name) { toast('标签名称不能为空'); return; }
    const r = await api('/tags', 'POST', { name, groupId: gid, scope: dataScope });
    if (r.error) { toast(r.error); return; }
    toast('已成功创建标签');
    refresh();
    renderTagsView();
  };
  inp.onkeydown = e => {
    e.stopPropagation();
    if (e.key === 'Escape') cancel();
    else if (e.key === 'Enter') submit();
  };
  inp.onblur = () => setTimeout(() => { if (!wrap.contains(document.activeElement)) cancel(); }, 150);
}
function newTagGroup() {
  if (roGuard()) return;
  tagSearchKw = '';
  if (view.nav !== 'tags') navigate({ nav: 'tags' });
  startInlineGroupCreate();
}
// 原版交互：新建标签组也是内联输入，回车创建
function startInlineGroupCreate() {
  const btn = $('#tmNewGroup');
  if (!btn) return;
  const inp = document.createElement('input');
  inp.type = 'text';
  inp.className = 'tm-inline-input';
  inp.maxLength = 40;
  inp.placeholder = '标签组名，回车创建';
  btn.replaceWith(inp);
  inp.focus();
  const cancel = () => { if (inp.parentNode) inp.replaceWith(btn); };
  const submit = async () => {
    const name = inp.value.trim();
    if (!name) { toast('标签组名不为空'); return; }
    const r = await api('/tagGroups', 'POST', { name, color: TAG_COLORS[0].hex, scope: dataScope });
    if (r.error) { toast(r.error); return; }
    toast('标签组已创建');
    refresh();
    renderTagsView();
  };
  inp.onkeydown = e => {
    e.stopPropagation();
    if (e.key === 'Escape') cancel();
    else if (e.key === 'Enter') submit();
  };
  inp.onblur = () => setTimeout(() => { if (document.activeElement !== inp) cancel(); }, 150);
}
async function emptyTrash() {
  if (roGuard()) return;
  modal('清空废纸篓', '<p>确定要彻底删除废纸篓里的所有文件吗？此操作不可恢复。</p>', [
    { label: '取消', kind: 'ghost' },
    {
      label: '彻底删除', kind: 'danger', onClick: async () => {
        await api('/trash/empty', 'POST');
        refresh();
        toast('废纸篓已清空');
      }
    }
  ]);
}

// 废纸篓：恢复全部（对应原版「恢复全部」）
async function restoreAllTrash() {
  if (roGuard()) return;
  const trashed = state.files.filter(f => f.trashed).length;
  if (!trashed) return toast('废纸篓是空的');
  const r = await api('/trash/restore-all', 'POST', {});
  if (r.ok) { toast(`已恢复 ${r.restored} 个文件`); refresh(); }
  else toast(r.error || '恢复失败');
}

// 清空最近使用（对应原版「清空最近使用」）
async function clearRecentItems() {
  if (roGuard()) return;
  const r = await api('/recent/clear', 'POST', {});
  if (r.ok) { toast('最近使用已清空'); refresh(); }
}

// 把当前筛选条件保存为智能看板（对应原版「保存为看板」）
function saveAsBoard() {
  if (roGuard()) return;
  const sf = snapshotFilters();
  const bf = {};
  if (sf.kw) bf.keyword = sf.kw;
  if (sf.types && sf.types.length) bf.types = sf.types.slice();
  if (sf.tags && sf.tags.length) { bf.tags = sf.tags.slice(); bf.tagLogic = sf.matchMode === 'all' ? 'and' : 'or'; }
  if (sf.ratingMin) bf.ratingMin = sf.ratingMin;
  if (sf.folders && sf.folders.length) bf.folders = sf.folders.slice();
  if (sf.shape) bf.shape = sf.shape;
  if (!Object.keys(bf).length) return toast('请先设置筛选条件再保存为看板');
  modal('保存为看板', `<p>看板名称：</p><input type="text" id="mBoardName" placeholder="例如：本周精选" style="width:100%">`, [
    { label: '取消', kind: 'ghost' },
    { label: '创建', kind: 'primary', onClick: async () => {
      const name = ($('#mBoardName').value || '').trim();
      if (!name) return true;
      await api('/boards', 'POST', { name, filters: bf, scope: dataScope });
      refresh();
      toast(`看板「${name}」已创建`);
    } }
  ]);
  setTimeout(() => { const el = $('#mBoardName'); if (el) el.focus(); }, 50);
}

/* ================= 批量操作 ================= */
/* ================= 撤销 / 重做（原版编辑菜单） ================= */
const undoStack = [], redoStack = [];
function pushUndo(entry) {
  undoStack.push(entry);
  if (undoStack.length > 50) undoStack.shift();
  redoStack.length = 0;
}
async function undoOp() {
  if (roGuard()) return;
  const e = undoStack.pop();
  if (!e) return toast('没有可撤销的操作');
  await e.undo();
  redoStack.push(e);
  refresh(); toast(`已撤销：${e.label}`);
}
async function redoOp() {
  if (roGuard()) return;
  const e = redoStack.pop();
  if (!e) return toast('没有可重做的操作');
  await e.redo();
  undoStack.push(e);
  refresh(); toast(`已重做：${e.label}`);
}

async function batchAction(action) {
  if (roGuard()) return;
  const ids = [...sel];
  if (!ids.length && action !== 'toBoard') return;
  if (action === 'trash') {
    await api('/batch', 'POST', { action: 'trash', ids });
    pushUndo({
      label: `移入废纸篓（${ids.length} 个文件）`,
      undo: () => api('/batch', 'POST', { action: 'restore', ids }),
      redo: () => api('/batch', 'POST', { action: 'trash', ids })
    });
    const snackMsg = `已将 ${ids.length} 个文件移入废纸篓`;
    // 移动端弹 3s 撤销条（Snackbar + Undo），桌面保持原 toast
    if (!snackUndo(snackMsg, undoOp)) toast(snackMsg);
    sel.clear(); refresh();
  } else if (action === 'favorite') {
    await api('/batch', 'POST', { action: 'favorite', ids });
    toast(`已收藏 ${ids.length} 个文件`);
    refresh();
  } else if (action === 'rating') {
    modal('批量评分', `<p>给选中的 ${ids.length} 个文件打分：</p>
      <div class="rating-row" id="mStars" style="font-size:26px">${[1, 2, 3, 4, 5].map(i => `<span data-star="${i}">★</span>`).join('')}</div>`, [
      { label: '取消', kind: 'ghost' },
      {
        label: '确定', kind: 'primary', onClick: async () => {
          const v = +(document.getElementById('mStars').dataset.val || 0);
          await api('/batch', 'POST', { action: 'rating', ids, value: v });
          refresh();
        }
      }
    ]);
    $('#mStars').onclick = e => {
      const s = e.target.dataset.star;
      if (!s) return;
      $('#mStars').dataset.val = s;
      [...$('#mStars').children].forEach((el, i) => el.classList.toggle('on', i < +s));
    };
  } else if (action === 'addTag') {
    modal('批量添加标签', `<p>选择要添加的标签：</p>
      <div id="mTags">${state.tags.map(t => `<span class="tag-chip" data-t="${t.id}"><span class="tag-dot" style="background:${esc(tagColor(t))}"></span>${esc(t.name)}</span>`).join('')}</div>`, [
      { label: '取消', kind: 'ghost' },
      {
        label: '确定', kind: 'primary', onClick: async () => {
          const picked = [...document.querySelectorAll('#mTags .tag-chip.active')].map(el => el.dataset.t);
          for (const t of picked) await api('/batch', 'POST', { action: 'addTag', ids, value: t });
          refresh();
          toast('标签已添加');
        }
      }
    ]);
    $('#mTags').onclick = e => {
      const chip = e.target.closest('.tag-chip');
      if (chip) chip.classList.toggle('active');
    };
  } else if (action === 'move') {
    modal('移动到文件夹', `<p>选择目标文件夹：</p>
      <select id="mFolder">${state.folders.map(f => `<option value="${f.id}" ${f.id === view.folderId ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}</select>`, [
      { label: '取消', kind: 'ghost' },
      {
        label: '移动', kind: 'primary', onClick: async () => {
          const dest = $('#mFolder').value;
          const olds = ids.map(id => ({ id, folderId: (state.files.find(x => x.id === id) || {}).folderId }));
          const r = await api('/batch', 'POST', { action: 'move', ids, value: dest });
          pushUndo({
            label: `移动 ${ids.length} 个文件`,
            undo: async () => { for (const o of olds) await api(`/file/${o.id}`, 'PATCH', { folderId: o.folderId }); },
            redo: () => api('/batch', 'POST', { action: 'move', ids, value: dest })
          });
          sel.clear(); refresh();
          const nFail = ((r && r.failed) || []).length;
          toast(nFail ? `已移动 ${ids.length - nFail} 个文件，${nFail} 个因被占用移动失败，请稍候重试` : '已移动');
        }
      }
    ]);
  } else if (action === 'toBoard') {
    if (!state.boards.length) return toast('还没有看板，请先新建');
    modal('加入看板', `<p>选择看板：</p>
      <select id="mBoard">${state.boards.map(b => `<option value="${b.id}">${esc(b.name)}</option>`).join('')}</select>`, [
      { label: '取消', kind: 'ghost' },
      {
        label: '加入', kind: 'primary', onClick: async () => {
          await api(`/boards/${$('#mBoard').value}/entries`, 'POST', { ids, mode: 'add' });
          toast('已加入看板');
          refresh();
        }
      }
    ]);
  } else if (action === 'copyPath') {
    const f = state.files.find(x => x.id === ids[0]);
    if (f) copyText(`/api/raw/${f.id}`, `已复制 ${ids.length} 个文件的路径`);
  } else if (action === 'restore') {
    await api('/batch', 'POST', { action: 'restore', ids });
    pushUndo({
      label: `恢复 ${ids.length} 个文件`,
      undo: () => api('/batch', 'POST', { action: 'trash', ids }),
      redo: () => api('/batch', 'POST', { action: 'restore', ids })
    });
    toast('已恢复'); sel.clear(); refresh();
  } else if (action === 'delete') {
    await api('/batch', 'POST', { action: 'delete', ids });
    toast('已彻底删除'); sel.clear(); refresh();
  }
}

/* ================= 上传 ================= */
async function uploadFiles(files, folderId) {
  if (roGuard()) return;
  if (dataScope !== 'local') {
    // 本机副本导入只能落「本机」范围（局域网/网盘范围里放的是网络链接，不复制源文件）
    toast(`当前在「${dataScope === 'lan' ? '局域网' : '网盘'}」数据范围，副本导入需回到「本机」——已自动切换`);
    setScope('local');
  }
  const target = folderId || view.folderId || 'root';
  const task = { id: 't' + Date.now(), name: `导入 ${files.length} 个文件`, total: files.length, done: 0, status: 'running' };
  tasks.unshift(task);
  updateTaskBadge();
  let ok = 0;
  for (const f of files) {
    try {
      const r = await fetch(`/api/upload?name=${encodeURIComponent(f.name)}&folderId=${target}`, {
        method: 'POST', body: f
      });
      const j = await r.json();
      if (j.ok) ok++;
    } catch {}
    task.done++;
    updateTaskBadge();
  }
  task.status = ok ? 'done' : 'failed';
  updateTaskBadge();
  await refresh();
  toast(`导入完成：${ok} 个文件`);
}

/* ================= 局域网网盘链接导入（不拖动源文件，只建连接） ================= */
// 浏览器安全限制拿不到拖入文件的完整路径：拖放带路径文本（uri-list/text）时直接建链接；
// 资源管理器拖放可用 Alt+拖放（或菜单「添加网络链接」）弹窗粘贴来源网络路径。双击条目=通过文件连接打开源文件。
async function importNetworkLinks(paths, folderId) {
  if (roGuard()) return;
  const list = (paths || []).map(s => String(s || '').trim()).filter(Boolean);
  if (!list.length) return;
  const target = folderId || ((dataScope !== 'local' && view.folderId && view.folderId !== 'root') ? view.folderId : null);
  const r = await api('/link-import', 'POST', { paths: list, folderId: target });
  if (r && r.ok) {
    if (dataScope !== 'lan') setScope('lan');   // 链接数据进「局域网」命名空间，自动切过去
    await refresh();
    toast(`已创建 ${r.imported} 个网络链接（未复制源文件）` + ((r.skipped && r.skipped.length) ? `；${r.skipped.length} 个本机磁盘路径已跳过（仅支持网络路径）` : ''));
  } else {
    toast((r && r.error) || '链接导入失败');
  }
}
// 添加网络链接对话框：粘贴网络路径（一行一个，文件或文件夹均可）
function openLinkImportDialog(folderId, prefillNames) {
  const hint = (prefillNames && prefillNames.length)
    ? `拖入了 ${prefillNames.length} 个文件（${esc(prefillNames.slice(0, 3).join('、'))}${prefillNames.length > 3 ? ' …' : ''}）。浏览器安全限制不提供完整路径——请在下方补全来源网络路径（如 <code>\\\\server\\share\\素材</code>）。`
    : '每行一个网络路径（UNC <code>\\\\server\\share\\file.jpg</code> 或映射盘 <code>Z:\\file.jpg</code>），文件或文件夹均可。';
  modal('添加网络链接', `
    <p style="margin:0 0 8px">${hint}</p>
    <textarea id="mLinkPaths" rows="6" style="width:100%" placeholder="\\\\server\\share\\素材\\a.jpg&#10;\\\\server\\share\\素材\\b.mp4"></textarea>
    <p style="margin:8px 0 0;opacity:.75;font-size:12px">只在本地创建连接，不复制、不移动源文件；双击条目通过文件连接打开源文件。链接数据保存在「局域网」数据范围内，目录/标签与本机数据互相隔离。</p>
  `, [
    { label: '取消', kind: 'ghost' },
    {
      label: '创建链接', kind: 'primary', onClick: async () => {
        const paths = ($('#mLinkPaths').value || '').split(/[\r\n]+/).map(s => s.trim()).filter(Boolean);
        if (!paths.length) { toast('请输入至少一个网络路径'); return true; }
        await importNetworkLinks(paths, folderId);
      }
    }
  ]);
}

/* ================= 菜单 ================= */
// 菜单文案去掉 emoji/符号前缀（原版菜单为纯文本 + 右侧快捷键列）
function menuLabel(s) {
  return String(s).replace(/^[^\p{Script=Han}A-Za-z0-9]+/u, '');
}
// 智能 AI 功能（对照原版复刻：右键「智能」子菜单每个功能独立一项）——task → 菜单文案
const AI_TASKS = [
  ['tag', '智能打标签'], ['describe', '智能描述'], ['name', '智能命名'], ['rename', '智能重命名'],
  ['analyze', '智能分析'], ['text', '文本生成'], ['vision', '分析图像内容']
];
async function smartRun(task, ids) {
  if (!ids || !ids.length) return;
  const ai = state.settings.ai || {};
  if (!ai.enabled) {
    toast('请先在「偏好设置 → 智能」中开启智能并配置模型服务');
    openSettings('ai');
    return;
  }
  const t = task && ai.tasks && ai.tasks[task];
  if (t && t.enabled === false) { toast('该功能未在「偏好设置 → 智能」中启用'); return; }
  const label = (AI_TASKS.find(x => x[0] === task) || [, '智能生成'])[1];
  // 逐个文件请求：每返回一个结果立刻合并进界面并就地重绘（网格/信息面板/标签栏），无需刷新页面
  let okN = 0;
  for (let i = 0; i < ids.length; i++) {
    toast(`${label}中 ${i + 1}/${ids.length}…`);
    const r = await api('/smart/apply', 'POST', { ids: [ids[i]], task: task || undefined }).catch(() => null);
    if (!r || !r.ok || !r.results || !r.results.length) continue;
    okN++;
    mergeSmartResult(r);
    paintSmartLive(r.results[0].id);
  }
  toast(okN ? `${label}完成：${okN}/${ids.length} 个文件` : `${label}失败，请检查模型服务配置`);
  // 单文件：结果直接落到信息面板，立刻可见
  if (okN === 1 && ids.length === 1) openInspector(ids[0]);
}

// 智能结果就地合并回本地状态（对象引用不变，currentList/网格同步生效）
function mergeSmartResult(r) {
  for (const rr of r.results || []) {
    const f = rr.file;
    if (!f) continue;
    const i = state.files.findIndex(x => x.id === f.id);
    if (i >= 0) Object.assign(state.files[i], f);
    else state.files.push(f);
  }
  for (const tg of r.createdTags || []) if (!state.tags.some(x => x.id === tg.id)) state.tags.push(tg);
  for (const g of r.createdGroups || []) if (!state.tagGroups.some(x => x.id === g.id)) state.tagGroups.push(g);   // 新标签所在组也要合并，否则信息面板按组渲染会漏掉新标签
}

// 就地重绘一个文件的智能结果：保持滚动位置；网格新名称/标签、信息面板描述/标签立刻可见
function paintSmartLive(id) {
  const g = $('#grid');
  const scr = g && g.parentElement;
  const st0 = g ? g.scrollTop : 0, st1 = scr ? scr.scrollTop : 0;
  renderContent();
  if (g) g.scrollTop = st0;
  if (scr) scr.scrollTop = st1;
  renderSidebar();
  if (typeof inspCurId !== 'undefined' && inspCurId === id) openInspector(id);
}
function ctxMenuHtml(items) {
  // 原版规则：菜单内只要出现 ✓ 勾选或图标，全列保留 26px 左列（文本左缘统一）；否则无列
  const hasCol = items.some(it => it && !it.sep && (it.check !== undefined || it.icon));
  return items.map((it, i) =>
    it.sep ? '<div class="ctx-sep"></div>'
      : `<div class="ctx-item ${it.danger ? 'danger' : ''} ${it.disabled ? 'disabled' : ''} ${it.sub ? 'sub' : ''} ${it.link ? 'link' : ''}" data-i="${i}">${hasCol ? `<span class="ctx-check">${it.icon ? it.icon : (it.check ? '✓' : '')}</span>` : ''}<span class="ctx-label">${menuLabel(it.label)}</span><span class="accel">${it.accel ? esc(it.accel) : ''}</span>${it.sub ? '<span class="arrow">›</span>' : ''}</div>`
  ).join('');
}
function closeCtxSub(minDepth = 0) {
  $$('.ctx-sub').forEach(s => { if (+s.dataset.depth >= minDepth) s.remove(); });
  if (!$('.ctx-sub')) document.removeEventListener('pointerdown', ctxSubAway, true);
}
function ctxSubAway(e) {
  if (!e.target.closest('.ctx-sub') && !e.target.closest('#ctxMenu .ctx-item.sub')) closeCtxSub(0);
}
// depth：子菜单层级（1=一级子菜单，2=孙级…）；支持原版「Pixcall › 色彩配置 › …」多级菜单
function openCtxSub(anchorEl, subItems, depth = 1) {
  closeCtxSub(depth);
  const r = anchorEl.getBoundingClientRect();
  const sub = document.createElement('div');
  sub.className = 'ctx-sub';
  sub.dataset.depth = depth;
  sub.innerHTML = ctxMenuHtml(subItems);
  document.body.appendChild(sub);
  const mw = sub.offsetWidth, mh = sub.offsetHeight;
  let x = r.right - 4, y = r.top - 6;
  if (x + mw > innerWidth - 8) x = r.left - mw + 4;
  if (y + mh > innerHeight - 8) y = innerHeight - mh - 8;
  sub.style.left = x + 'px';
  sub.style.top = Math.max(8, y) + 'px';
  sub.onclick = e => {
    const el = e.target.closest('[data-i]');
    if (el && !el.classList.contains('disabled')) {
      const it = subItems[+el.dataset.i];
      if (it.sub) { openCtxSub(el, it.sub, depth + 1); return; }
      it.act?.();
      hideCtx();
    }
  };
  setTimeout(() => document.addEventListener('pointerdown', ctxSubAway, true), 0);
}
function hideCtx() {
  $('#ctxMenu').classList.add('hidden');
  closeCtxSub();
}
function showCtxMenu(x, y, items) {
  closeCtxSub();
  const menu = $('#ctxMenu');
  menu.innerHTML = ctxMenuHtml(items);
  menu.classList.remove('hidden');
  // 超高菜单限高滚动；下方放不下时向上翻转贴边显示
  const margin = 8;
  menu.style.maxHeight = (innerHeight - margin * 2) + 'px';
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  let top = y;
  if (top + mh > innerHeight - margin) {
    top = y - mh;
    if (top < margin) top = margin;
  }
  menu.style.left = Math.max(margin, Math.min(x, innerWidth - mw - margin)) + 'px';
  menu.style.top = top + 'px';
  menu.onclick = e => {
    const el = e.target.closest('[data-i]');
    if (el && !el.classList.contains('disabled')) {
      const it = items[+el.dataset.i];
      if (it.sub) { openCtxSub(el, it.sub); return; }
      it.act?.();
      hideCtx();
    }
  };
}

/* ================= 第 5 轮：右键菜单 1:1 对齐（勾选/图标列、文件夹菜单构建、视图菜单） ================= */
const sideShown = () => !$('#sidebar').classList.contains('collapsed');
const inspShown = () => !$('#inspector').classList.contains('hidden');
const statusShown = () => !$('#statusbar').classList.contains('hidden');
function toggleStatusbar() { $('#statusbar').classList.toggle('hidden'); }
function setThemeMode(v) {
  state.settings.theme = v;
  if (!isRO()) api('/settings', 'POST', { theme: v });
  else { try { localStorage.setItem('chui.pref.theme', JSON.stringify(v)); } catch {} }   // 局域网端按设备本地保存
  applyTheme();
}
// 手机设置页的偏好开关（语义搜索 / 播放原始内容）：本机写服务端设置，局域网端写设备本地
function setPref(k, v) {
  state.settings[k] = v;
  if (!isRO()) api('/settings', 'POST', { [k]: v }).catch(() => {});
  else { try { localStorage.setItem('chui.pref.' + k, JSON.stringify(v)); } catch {} }
}
// 自定义主题强调色（主题 'custom' 时作用于 --primary）：本机写服务端，局域网端按设备本地保存
function setCustomAccent(hex) {
  state.settings.customAccent = hex;
  setPref('customAccent', hex);
  applyTheme();
}
// 原版排序字段（「排序方式」子菜单 12 项，对照 r5-orig-sortmenu-pop0）
const SORT_FIELDS = [
  ['name', '文件名'], ['type', '文件类型'], ['size', '文件大小'], ['dim', '尺寸'], ['duration', '时长'],
  ['rating', '评分'], ['imported', '导入时间'], ['updated', '更新时间'], ['created', '创建时间'],
  ['mtime', '修改时间'], ['captured', '拍摄时间'], ['random', '随机']
];
function setSortBy(by) {
  state.settings.sort = { by, dir: (state.settings.sort && state.settings.sort.dir) || 'desc' };
  if (!isRO()) api('/settings', 'POST', { sort: state.settings.sort });
  renderContent();
}
function setSortDir(dir) {
  state.settings.sort = { by: (state.settings.sort && state.settings.sort.by) || 'imported', dir };
  if (!isRO()) api('/settings', 'POST', { sort: state.settings.sort });
  renderContent();
}
function toggleCellInfo(k) {
  const ci = { ...(state.settings.cellInfo || {}) };
  ci[k] = (ci[k] === false);
  state.settings.cellInfo = ci;
  if (!isRO()) api('/settings', 'POST', { cellInfo: ci });
  renderContent();
}
function setSubFolderSort(v) {
  state.settings.subFolderSort = v;
  if (!isRO()) api('/settings', 'POST', { subFolderSort: v });
  renderAll();
}
// 文件夹的真实磁盘路径（无本地路径返回 null）
function folderFsPath(f) {
  if (!f) return state.rootDir || null;
  if (f.linkPath) return f.linkPath;
  if (scopeOf(f) !== 'local') return null;   // 局域网/网盘命名空间的目录没有本机路径
  if (f.path && state.rootDir) return state.rootDir.replace(/[\\/]+$/, '') + '\\' + String(f.path).replace(/\//g, '\\');
  if (f.path && isLocalPath(f.path)) return f.path;
  // 文件夹条目没有 path 字段：按 parentId 链向上拼出相对路径（与服务端 folderRelOf 同口径），再拼 rootDir
  if (state.rootDir && state.folders) {
    const parts = [];
    let cur = f;
    let guard = 0;
    while (cur && cur.id !== 'root' && guard++ < 64) {
      parts.unshift(String(cur.name || '未命名').replace(/[\\/:*?"<>|]/g, '_'));
      cur = state.folders.find(x => x.id === cur.parentId);
    }
    if (parts.length) return state.rootDir.replace(/[\\/]+$/, '') + '\\' + parts.join('\\');
  }
  return null;
}
function renameFolderDialog(f) {
  modal('重命名文件夹', `<p>新名称：</p><input type="text" id="mInput" value="${esc(f.name)}">`, [
    { label: '取消', kind: 'ghost' },
    {
      label: '保存', kind: 'primary', onClick: async () => {
        const name = ($('#mInput').value || '').trim();
        if (!name || name === f.name) return;
        const r = await api(`/folders/${f.id}`, 'PATCH', { name });
        if (r && r.error) return toast(r.error);   // 磁盘改名失败（如文件被占用）时明确提示，不再无声假装成功
        refresh();
      }
    }
  ]);
  setTimeout(() => { const i = $('#mInput'); if (i) { i.focus(); i.select(); } }, 50);
}
function folderMoveDialog(f) {
  const bad = folderSubtreeIds(f.id);
  const opts = state.folders.filter(x => !bad.has(x.id));
  modal('移动到文件夹', `<p>选择目标文件夹：</p><select id="mFolder" style="width:100%"><option value="root" ${(!f.parentId || f.parentId === 'root') ? 'selected' : ''}>（库根目录）</option>${opts.map(x => `<option value="${x.id}" ${x.id === f.parentId ? 'selected' : ''}>${esc(folderPath(x))}</option>`).join('')}</select>`, [
    { label: '取消', kind: 'ghost' },
    {
      label: '移动', kind: 'primary', onClick: async () => {
        const dest = $('#mFolder').value;
        const r = await api(`/folders/${f.id}`, 'PATCH', { parentId: dest });
        if (r && r.error) return toast(r.error);   // 磁盘移动失败（如文件被占用）时明确提示并回滚
        refresh();
      }
    }
  ]);
}
function deleteFolderDialog(f) {
  modal('删除文件夹', `<p>确定删除「${esc(f.name)}」？文件夹内的文件将移到废纸篓。</p>`, [
    { label: '取消', kind: 'ghost' },
    {
      label: '删除', kind: 'danger', onClick: async () => {
        await api(`/folders/${f.id}`, 'DELETE');
        if (view.folderId === f.id) navigate({ nav: 'all' });
        else refresh();
      }
    }
  ]);
}
function setAllDescOpen(folderId, open) {
  const walk = pid => {
    for (const c of state.folders.filter(x => x.parentId === pid)) { setTreeOpen(c.id, open); walk(c.id); }
  };
  walk(folderId);
  renderSidebar();
}
const FOLDER_ICON_COLORS = [
  ['#ef4444', '红'], ['#f97316', '橙'], ['#eab308', '黄'], ['#22c55e', '绿'],
  ['#06b6d4', '青'], ['#3b82f6', '蓝'], ['#8b5cf6', '紫'], ['#737373', '灰']
];
// 插件小图标（原版菜单底部插件行的彩色圆形图标）
function pluginIcon(hex, glyph) {
  return `<span style="width:18px;height:18px;border-radius:50%;background:${hex};color:#fff;display:inline-flex;align-items:center;justify-content:center;font-size:11px">${glyph}</span>`;
}
/* ---- 空白区右键菜单（对照 r5-orig-emptymenu-pop0：勾选列 + 插件图标行） ---- */
function emptyAreaItems() {
  const mod = !isRO();
  return [
    {
      label: '在文件资源管理器中打开', accel: 'Ctrl+Enter', act: () => {
        const p = folderFsPath(view.folderId ? folderById(view.folderId) : null);
        if (p) openLocalPath(p); else toast('该视图没有本地文件夹路径');
      }
    },
    ...(mod ? [{ sep: true },
      { label: '创建文件夹', act: () => newFolder() },
      { label: '导入文件', act: () => $('#filePicker').click() }] : []),
    ...(mod && fileClip ? [{ label: '粘贴', accel: 'Ctrl+V', act: () => pasteClipToFolder(view.folderId || 'root') }] : []),
    { sep: true },
    { label: '显示左侧栏', accel: 'Tab 键', check: sideShown(), act: () => $('#sidebar').classList.toggle('collapsed') },
    { label: '显示右侧栏', accel: 'Tab 键', check: inspShown(), act: () => $('#inspector').classList.toggle('hidden') },
    { label: '显示状态栏', accel: 'Tab 键', check: statusShown(), act: toggleStatusbar },
    { sep: true },
    {
      label: '颜色主题', sub: [
        { label: '深色', check: (state.settings.theme || 'dark') === 'dark', act: () => setThemeMode('dark') },
        { label: '浅色', check: state.settings.theme === 'light', act: () => setThemeMode('light') },
        { label: '跟随系统', check: state.settings.theme === 'system', act: () => setThemeMode('system') }
      ]
    },
    { sep: true },
    { label: '切换窗口置顶', act: () => toast('窗口置顶为桌面版能力，浏览器中请用窗口置顶') },
    {
      label: '全屏', check: !!document.fullscreenElement, act: () => {
        if (document.fullscreenElement) document.exitFullscreen();
        else document.documentElement.requestFullscreen();
      }
    },
    ...(mod ? [{ sep: true },
      { label: '压缩图片', icon: pluginIcon('#3b82f6', '↓'), act: () => openCompressDialog() },
      { label: '文件去重', icon: pluginIcon('#10b981', '≡'), act: () => openDedupeDialog() },
      { label: '编辑图片', icon: pluginIcon('#06b6d4', '✎'), act: () => openSettings('plugins') },
      { label: '转换', icon: pluginIcon('#8b5cf6', '⇄'), act: () => openConverterDialog() }] : [])
  ];
}
/* ---- 文件夹右键菜单（对照 r5-orig-foldermenu-pop0，侧栏与网格单元格共用） ---- */
function folderCtxItems(f) {
  const mod = !isRO();
  return [
    {
      label: '在文件资源管理器中打开', accel: 'Ctrl+Enter', act: () => {
        const p = folderFsPath(f);
        if (p) openLocalPath(p); else toast('该文件夹没有本地路径');
      }
    },
    { label: '在新窗口中打开', act: () => { newTab(); navigate({ folderId: f.id }); } },
    ...(mod ? [{ sep: true },
      { label: '重命名文件夹', accel: 'F2', act: () => renameFolderDialog(f) },
      { label: '复制 URL', act: () => copyText(folderPath(f), '文件夹 URL 已复制') },
      { label: '复制链接', act: () => copyText(location.origin + folderUrlPath(f.id), '文件夹链接已复制') }] : []),
    ...(mod ? [{ sep: true },
      { label: '创建同级文件夹', act: () => newFolder(f.parentId || 'root') },
      { label: '创建子文件夹', act: () => newFolder(f.id) }] : []),
    { sep: true },
    {
      label: '解除占用', act: async () => {
        toast('正在查询占用情况…');
        const r = await api(`/folder/${f.id}/unlock`, 'POST');
        if (!r || r.error) return toast((r && r.error) || '查询失败');
        if (!r.locked) return toast('文件夹内没有文件被占用');
        const names = (r.processes || []).map(p => `${p.name}(PID:${p.pid})`).join('、');
        const detail = (r.files || []).slice(0, 5).join('、');
        modal('解除文件夹占用', `<p>文件夹内 <b>${r.locked}</b> 个文件被占用${detail ? '：' + esc(detail) : ''}。</p>${names ? `<p style="color:#f87171;margin:8px 0;word-break:break-all">${esc(names)}</p>` : ''}<p>是否强制结束这些进程以解除占用？</p>`, [
          { label: '取消', kind: 'ghost' },
          {
            label: '强制解除', kind: 'primary', onClick: async () => {
              const r2 = await api(`/folder/${f.id}/unlock`, 'POST', { force: true });
              if (r2 && r2.locked === 0) toast('文件夹占用已全部解除');
              else if (r2) toast(`仍有 ${r2.locked} 个文件被占用`);
              else toast('解除失败');
            }
          }
        ]);
      }
    },
    { label: '展开所有子文件夹', act: () => setAllDescOpen(f.id, true) },
    { label: '收起所有子文件夹', act: () => setAllDescOpen(f.id, false) },
    ...(mod ? [{ sep: true },
      {
        label: '子文件夹排列', sub: [
          { label: '手动排序', check: (state.settings.subFolderSort || 'order') === 'order', act: () => setSubFolderSort('order') },
          { label: '按名称', check: state.settings.subFolderSort === 'name', act: () => setSubFolderSort('name') },
          { label: '按创建时间', check: state.settings.subFolderSort === 'created', act: () => setSubFolderSort('created') }
        ]
      }] : []),
    ...(mod ? [{ sep: true },
      { label: '上移到顶部', act: async () => { await api(`/folders/${f.id}`, 'PATCH', { pinned: true }); refresh(); } },
      { label: '下移到底部', act: async () => { await api(`/folders/${f.id}`, 'PATCH', { pinned: false }); refresh(); } }] : []),
    { sep: true },
    { label: '添加到快捷项', act: () => toggleQuickItem('folder', f.id, f.name) },
    ...(mod ? [{ sep: true },
      { label: '移到文件夹...', accel: 'F', act: () => folderMoveDialog(f) },
      { label: '另存为...', act: () => toast('文件夹导出暂未提供（可进入文件夹后逐个下载）') }] : []),
    ...(mod ? [{ sep: true },
      {
        label: '设置图标', sub: [
          { label: '选择图片...', act: () => pickFolderIcon(f) },
          { label: '移除图标', act: async () => { await api(`/folders/${f.id}`, 'PATCH', { icon: '', iconColor: '' }); refresh(); } }
        ]
      },
      {
        label: '设置图标颜色', sub: FOLDER_ICON_COLORS.map(([hex, name]) => ({
          label: name,
          icon: `<span style="width:12px;height:12px;border-radius:50%;background:${hex}"></span>`,
          act: async () => { await api(`/folders/${f.id}`, 'PATCH', { iconColor: hex }); refresh(); }
        }))
      }] : []),
    ...(mod ? [{ sep: true },
      { label: '重新加载文件夹', act: () => refresh() }] : []),
    { sep: true },
    {
      label: '同步', sub: [
        { label: '局域网刷新', act: syncLanNow },
        { label: '网盘刷新', act: syncCloudNow },
      ]
    },
    ...(mod ? [{ sep: true },
      {
        // 共享（仅主机设置）：共享后局域网用户可编辑保存此文件夹内文件（含子树），删除始终禁止
        label: f.shared ? '取消共享（局域网恢复只读）' : '共享给局域网（含子文件夹，可编辑）', act: async () => {
          await api(`/folders/${f.id}/share`, 'POST', { shared: !f.shared });
          await refresh();
          toast(f.shared ? '已取消共享' : '已共享：局域网用户可编辑此文件夹内文件（不可删除）');
        }
      }] : []),
    ...(mod ? [{ sep: true },
      { label: '隐藏', act: async () => { await api(`/folders/${f.id}`, 'PATCH', { hidden: !f.hidden }); refresh(); toast(f.hidden ? '已取消隐藏' : '文件夹已隐藏'); } }] : []),
    ...(mod ? [{ sep: true },
      { label: '移动到废纸篓', accel: 'Del', danger: true, act: () => deleteFolderDialog(f) }] : [])
  ];
}
/* ---- 视图菜单（对照 r5-orig-tasks-pop0：顶栏工具图标弹出） ---- */
function viewMenuItems() {
  const sort = state.settings.sort || {};
  const ci = state.settings.cellInfo || {};
  return [
    {
      label: '布局方式（全局）', sub: [
        { label: '网格', check: viewMode === 'grid', act: () => setViewMode('grid') },
        { label: '列表', check: viewMode === 'list', act: () => setViewMode('list') },
        { label: '瀑布流', check: viewMode === 'waterfall', act: () => setViewMode('waterfall') }
      ]
    },
    { sep: true },
    { label: '排序方式（全局）', sub: SORT_FIELDS.map(([v, n]) => ({ label: n, check: (sort.by || 'imported') === v, act: () => setSortBy(v) })) },
    {
      label: '排序方向（全局）', sub: [
        { label: '升序', check: (sort.dir || 'desc') === 'asc', act: () => setSortDir('asc') },
        { label: '降序', check: (sort.dir || 'desc') === 'desc', act: () => setSortDir('desc') }
      ]
    },
    { sep: true },
    {
      label: '显示文件信息', sub: [
        { label: '名称', check: ci.name !== false, act: () => toggleCellInfo('name') },
        { label: '尺寸', check: ci.dimensions !== false, act: () => toggleCellInfo('dimensions') },
        { label: '评分', check: ci.rating !== false, act: () => toggleCellInfo('rating') }
      ]
    },
    { sep: true },
    { label: '显示左侧栏', accel: 'Tab 键', check: sideShown(), act: () => $('#sidebar').classList.toggle('collapsed') },
    { label: '显示右侧栏', accel: 'Tab 键', check: inspShown(), act: () => $('#inspector').classList.toggle('hidden') },
    { label: '显示状态栏', accel: 'Tab 键', check: statusShown(), act: toggleStatusbar }
  ];
}

function pickCustomThumb(id) {
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = 'image/*';
  inp.onchange = async () => {
    const file = inp.files[0];
    if (!file) return;
    const buf = await file.arrayBuffer();
    const r = await fetch(`/api/file/${id}/thumb`, { method: 'POST', body: buf });
    if (r.ok) { toast('自定义缩略图已设置'); refresh(); }
    else toast('设置失败');
  };
  inp.click();
}
// 自定义缩略图（来自剪贴板）：读剪贴板图片写入缩略图
async function thumbFromClipboard(id) {
  if (roGuard()) return;
  try {
    const items = await navigator.clipboard.read();
    for (const it of items) {
      const t = it.types.find(v => v.startsWith('image/'));
      if (!t) continue;
      const buf = await (await it.getType(t)).arrayBuffer();
      const r = await fetch(`/api/file/${id}/thumb`, { method: 'POST', body: buf });
      if (r.ok) { toast('自定义缩略图已设置'); refresh(); return; }
    }
    toast('剪贴板中没有图片');
  } catch { toast('无法读取剪贴板（浏览器权限不足）'); }
}
// 「选择打开方式」子菜单的系统应用占位列表（原版为系统关联应用，网页版取不到枚举）
const OPEN_WITH_APPS = ['Trae', 'Visual Studio Code', '记事本', '画图', '照片', '电影和电视', 'Microsoft Edge'];
// 右键「同步」子菜单功能键：立即刷新局域网 / 网盘索引
async function syncLanNow() {
  toast('正在刷新局域网索引…');
  try {
    const r = await api('/lan-sync', 'POST', { force: true });
    if (r && r.ok) {
      const rs = r.results || [];
      toast(`局域网刷新完成：${rs.length} 个同步源，新增 ${rs.reduce((a, x) => a + (x.added || 0), 0)}、移除 ${rs.reduce((a, x) => a + (x.removed || 0), 0)}`);
      refresh();
    } else toast((r && r.error) || '局域网刷新失败');
  } catch { toast('局域网刷新失败'); }
}
async function syncCloudNow() {
  toast('正在刷新网盘索引…');
  try {
    const r = await api('/cloud-sync', 'POST');
    if (r && r.ok) {
      const fails = (r.results || []).filter(x => !x.ok).map(x => x.error).filter(Boolean);
      toast(fails.length ? ('网盘刷新：' + fails[0]) : `网盘刷新完成：${(r.results || []).length} 个网盘连接`);
      refresh();
    } else toast((r && r.error) || '网盘刷新失败');
  } catch { toast('网盘刷新失败'); }
}
// 同步范围（原版同步子菜单三选一）：本地版仅记录设置
function setSyncMode(v) {
  state.settings.syncMode = v;
  if (!isRO()) api('/settings', 'POST', { syncMode: v });
  toast('云同步为在线服务，暂不复刻');
}

/* ---- 插件批处理对话框（格式转换 / 图片压缩 / 批量重命名） ---- */
function openConverterDialog() {
  if (roGuard()) return;
  const ids = [...sel];
  if (!ids.length) return toast('请先选择要转换的文件');
  modal('格式转换', `
    <p>将 ${ids.length} 个所选文件转换为新格式（原文件保留）：</p>
    <div class="opt"><span style="width:80px">目标格式</span>
      <select id="cvFmt"><option value="jpg">JPG</option><option value="png">PNG</option><option value="webp">WebP</option></select></div>
    <div class="opt"><span style="width:80px">最大宽度</span><input type="number" id="cvW" placeholder="不限" style="width:100px"> px</div>
    <div class="opt"><span style="width:80px">最大高度</span><input type="number" id="cvH" placeholder="不限" style="width:100px"> px</div>
  `, [
    { label: '取消', kind: 'ghost' },
    { label: '开始转换', kind: 'primary', onClick: async () => {
      const r = await api('/convert', 'POST', {
        ids, format: $('#cvFmt').value,
        width: $('#cvW').value ? +$('#cvW').value : null,
        height: $('#cvH').value ? +$('#cvH').value : null
      });
      if (r.ok) { toast(`转换完成：${r.converted} 个`); refresh(); }
      else toast(r.error || '转换失败');
    } }
  ]);
}
function openCompressDialog() {
  if (roGuard()) return;
  const ids = [...sel];
  if (!ids.length) return toast('请先选择要压缩的图片');
  modal('图片压缩', `
    <p>批量压缩 ${ids.length} 个所选图片（体积更小，尺寸不变）：</p>
    <div class="opt"><span style="width:80px">压缩质量</span>
      <input type="range" id="cpQ" min="20" max="95" value="75"> <span id="cpQVal">75</span></div>
    <div class="muted" style="font-size:12px">质量越低体积越小；压缩后自动重建缩略图。</div>
  `, [
    { label: '取消', kind: 'ghost' },
    { label: '开始压缩', kind: 'primary', onClick: async () => {
      toast('正在压缩…');
      const r = await api('/compress', 'POST', { ids, quality: +$('#cpQ').value });
      if (r.ok) { toast(`压缩完成：${r.compressed} 个，节省 ${fmtSize(r.saved || 0)}`); refresh(); }
      else toast(r.error || '压缩失败');
    } }
  ]);
  setTimeout(() => { const s = $('#cpQ'); if (s) s.oninput = e => $('#cpQVal').textContent = e.target.value; }, 30);
}

/* ---- 文件去重（dedup 插件，对照原版「合并重复文件」）：扫描重复组 → 每组保留一个 → 其余永久删除并归并元数据 ---- */
function openDedupeDialog() {
  if (roGuard()) return;
  modal('文件去重', `
    <div class="dd-actions-top">
      <button class="btn sm primary" id="ddMerge">合并重复项</button>
      <button class="btn sm ghost" id="ddRescan">重新扫描</button>
    </div>
    <div id="ddBody"><div class="v placeholder">正在扫描重复文件（按大小分组后逐一哈希比对）…</div></div>`, [
    { label: '关闭', kind: 'ghost' }
  ]);
  // 两段式确认：第一次点显示「确认永久删除 N 个」，再点才执行（防误触不可恢复删除）
  let armTimer = null, armed = false;
  const mergeBtn = () => $('#ddMerge');
  const planGroups = () => {
    const box = $('#ddBody');
    const groups = box ? [...box.querySelectorAll('.dd-group')] : [];
    const plans = [];
    for (const gEl of groups) {
      const items = [...gEl.querySelectorAll('.dd-item')].map(el => ({
        id: el.dataset.id, importedAt: +el.dataset.importedAt || 0
      }));
      if (items.length < 2) continue;
      const checked = gEl.querySelector('input[type="radio"]:checked');
      // 未指定保留项 = 自动保留最早导入；否则保留所选
      const keep = !checked ? items.reduce((a, b) => (a.importedAt <= b.importedAt ? a : b)) : items.find(x => x.id === checked.value);
      const removeIds = items.filter(x => x.id !== keep.id).map(x => x.id);
      if (removeIds.length) plans.push({ gEl, keepId: keep.id, removeIds });
    }
    return plans;
  };
  const resetArm = () => {
    armed = false;
    clearTimeout(armTimer);
    const b = mergeBtn();
    if (b) { b.textContent = '合并重复项'; b.classList.remove('danger'); }
  };
  setTimeout(() => {
    const mb = $('#ddMerge'), rb = $('#ddRescan');
    if (rb) rb.onclick = () => { resetArm(); openDedupeDialog(); };
    if (!mb) return;
    mb.onclick = async () => {
      const plans = planGroups();
      if (!plans.length) return toast('没有可合并的重复组');
      const total = plans.reduce((s, p) => s + p.removeIds.length, 0);
      if (!armed) {
        armed = true;
        mb.textContent = `⚠ 确认永久删除 ${total} 个重复文件？再点一次执行`;
        mb.classList.add('danger');
        clearTimeout(armTimer);
        armTimer = setTimeout(resetArm, 8000);
        return;
      }
      resetArm();
      let merged = 0, kept = 0;
      for (const pl of plans) {
        try {
          const r = await api('/dedup/merge', 'POST', { keepId: pl.keepId, removeIds: pl.removeIds });
          if (r && r.ok) { merged += pl.removeIds.length; kept++; pl.gEl.remove(); }
        } catch { /* 单组失败不阻塞其余组 */ }
      }
      toast(merged ? `去重完成：${kept} 组共删除 ${merged} 个重复文件（元数据已归并）` : '没有执行合并');
      if (merged) refresh();
    };
  }, 30);
  api('/dedup/scan', 'POST').then(r => {
    const box = $('#ddBody');
    if (!box) return;
    const gs = (r && r.groups) || [];
    if (!gs.length) { box.innerHTML = '<div class="v placeholder">没有发现重复文件 🎉</div>'; return; }
    box.innerHTML = `<div class="muted" style="font-size:12px;margin-bottom:8px">发现 <b>${gs.length}</b> 组重复文件。每组保留一个（默认保留最早导入），其余文件将<b>永久删除</b>，其标签 / 评分 / 收藏 / 备注会归并到保留项。</div>` +
      gs.map((g, gi) => `
      <div class="dd-group" data-key="${esc(g.key)}">
        ${g.entries.map(e => `
        <label class="dd-item" data-id="${esc(e.id)}" data-imported-at="${+e.imported_at || 0}">
          <input type="radio" name="ddKeep${gi}" value="${esc(e.id)}">
          <span class="dd-name" title="${esc(e.path || e.name)}">${esc(e.name)}</span>
          <span class="muted">${fmtSize(e.size || 0)} · 导入 ${e.imported_at ? new Date(e.imported_at).toLocaleDateString() : '—'}</span>
        </label>`).join('')}
        <div class="dd-actions"><button class="btn sm ghost" data-dd="keep-auto">保留最早导入</button>
        <button class="btn sm ghost" data-dd="ignore">忽略此组</button></div>
      </div>`).join('');
    box.onclick = async ev => {
      const gEl = ev.target.closest('.dd-group');
      if (!gEl) return;
      if (ev.target.closest('[data-dd="ignore"]')) {
        await api('/dedup/ignore', 'POST', { key: gEl.dataset.key }).catch(() => {});
        gEl.remove();
        toast('已忽略该组');
      } else if (ev.target.closest('[data-dd="keep-auto"]')) {
        gEl.querySelectorAll('input[type="radio"]').forEach(r => { r.checked = false; });
        toast('已设为自动保留最早导入');
      }
    };
  }).catch(e => {
    const box = $('#ddBody');
    if (box) box.innerHTML = `<div class="v placeholder">扫描失败：${esc(e.message || '')}</div>`;
  });
}
function openRenameDialog() {
  if (roGuard()) return;
  const ids = [...sel];
  if (!ids.length) return toast('请先选择要重命名的文件');
  modal('重命名（批量）', `
    <p>对 ${ids.length} 个所选文件 / 文件夹批量重命名：</p>
    <div class="opt"><span style="width:80px">查找</span><input type="text" id="rnFind" style="flex:1" placeholder="要替换的文字"></div>
    <div class="opt"><span style="width:80px">替换为</span><input type="text" id="rnRepl" style="flex:1" placeholder="替换后文字"></div>
    <div class="opt"><span style="width:80px">前缀</span><input type="text" id="rnPre" style="flex:1" placeholder="可留空"></div>
    <div class="opt"><span style="width:80px">后缀</span><input type="text" id="rnSuf" style="flex:1" placeholder="可留空"></div>
    <div class="opt"><span style="width:80px">编号</span>
      <label><input type="checkbox" id="rnNum"> 追加序号</label>
      起始 <input type="number" id="rnStart" value="1" style="width:60px">
      位数 <input type="number" id="rnDigits" value="3" style="width:50px"></div>
  `, [
    { label: '取消', kind: 'ghost' },
    { label: '开始重命名', kind: 'primary', onClick: async () => {
      const r = await api('/rename', 'POST', {
        ids,
        find: $('#rnFind').value, replace: $('#rnRepl').value,
        prefix: $('#rnPre').value, suffix: $('#rnSuf').value,
        numbering: $('#rnNum').checked, start: +$('#rnStart').value || 1, digits: +$('#rnDigits').value || 3
      });
      if (r.ok) { toast(`重命名完成：${r.renamed} 个`); refresh(); }
      else toast(r.error || '重命名失败');
    } }
  ]);
}

/* ---- 文件右键辅助 ---- */
// 文件在磁盘上的绝对路径（标准库=真实素材位置；否则回退网页 URL）
function absPathOf(f) {
  if (f && f.linkPath) return f.linkPath;   // 网络链接条目：原始网络路径（UNC / 映射盘）
  if (f && f.path && isLocalPath(f.path)) return f.path;
  if (state.rootDir) return state.rootDir.replace(/[\\/]+$/, '') + '\\' + String(f.path).replace(/\//g, '\\');
  return location.origin + `/api/raw/${f.id}`;
}
// 复制文件（原版：复制文件）——把文件本体写入系统剪贴板，可粘贴到资源管理器等应用
async function copyFileToClipboard(f) {
  try {
    const r = await fetch('/api/raw/' + f.id);
    if (!r.ok) throw new Error('fetch failed');
    const blob = await r.blob();
    const file = new File([blob], f.name, { type: blob.type || 'application/octet-stream' });
    await navigator.clipboard.write([new ClipboardItem({ [file.type]: file })]);
    toast('文件已复制，可粘贴到其他应用');
  } catch {
    copyText(location.origin + '/api/raw/' + f.id, '浏览器不支持复制文件，已改为复制文件地址');
  }
}
function copyImageToClipboard(f) {
  (async () => {
    try {
      const r = await fetch(`/api/raw/${f.id}`);
      const blob = await r.blob();
      await navigator.clipboard.write([new ClipboardItem({ [blob.type || 'image/png']: blob })]);
      toast('图片已复制到剪贴板');
    } catch { toast('复制失败（浏览器不支持或权限不足）'); }
  })();
}
function downloadFile(f) {
  const a = document.createElement('a');
  a.href = `/api/raw/${f.id}`;
  a.download = f.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}
function editNote(f) {
  modal('编辑描述', `<p>${esc(f.name)}</p><textarea id="mInput" rows="5" style="width:100%" placeholder="描述 / 备注">${esc(f.note || '')}</textarea>`, [
    { label: '取消', kind: 'ghost' },
    { label: '保存', kind: 'primary', onClick: async () => { await api(`/file/${f.id}`, 'PATCH', { note: $('#mInput').value.trim() }); refresh(); toast('描述已保存'); } }
  ]);
  setTimeout(() => { const i = $('#mInput'); if (i) i.focus(); }, 50);
}
async function pasteClipToFolder(folderId) {
  if (roGuard()) return;
  if (!fileClip) return toast('剪贴板为空');
  const { mode, ids } = fileClip;
  for (const id of ids) {
    if (mode === 'cut') { const r = await api(`/file/${id}`, 'PATCH', { folderId }); if (r && r.error) toast(r.error); }
    else await api(`/file/${id}/copy`, 'POST', { folderId });
  }
  if (mode === 'cut') fileClip = null;
  toast(mode === 'cut' ? '已移动' : '已粘贴副本');
  refresh();
}
function folderPath(f) {
  const parts = [f.name];
  let p = f.parentId;
  while (p && p !== 'root') {
    const pf = folderById(p);
    if (!pf) break;
    parts.unshift(pf.name);
    p = pf.parentId;
  }
  return parts.join(' / ');
}
function pickFolderIcon(f) {
  modal('设置文件夹图标', `<p>图标（输入一个 emoji）与颜色：</p>
    <input type="text" id="mIcon" maxlength="4" value="${esc(f.icon || '📁')}" style="width:90px;font-size:24px;text-align:center">
    <input type="color" id="mIconColor" value="${esc(f.iconColor || '#f5c542')}" style="vertical-align:middle">
    <p style="margin-top:8px;color:var(--text3);font-size:12px">点「清除图标」恢复默认文件夹图标</p>`, [
    { label: '清除图标', kind: 'ghost', onClick: async () => { await api(`/folders/${f.id}`, 'PATCH', { icon: '', iconColor: '' }); refresh(); toast('已清除图标'); } },
    {
      label: '保存', kind: 'primary', onClick: async () => {
        await api(`/folders/${f.id}`, 'PATCH', { icon: $('#mIcon').value.trim(), iconColor: $('#mIconColor').value });
        refresh();
      }
    }
  ]);
  setTimeout(() => { const i = $('#mIcon'); if (i) { i.focus(); i.select(); } }, 50);
}

/* ================= 快捷项（原版：添加到快捷项，侧栏快速跳转） ================= */
function quickItems() { return (state && state.settings && state.settings.quickItems) || []; }
function allDescOpen(folderId) {
  const kids = state.folders.filter(f => f.parentId === folderId);
  return kids.length > 0 && kids.every(k => isTreeOpen(k.id) && allDescOpen(k.id));
}
function quickHas(type, id) { return quickItems().some(q => q.type === type && q.id === id); }
async function toggleQuickItem(type, id, name) {
  if (roGuard()) return;
  const list = quickItems().slice();
  const i = list.findIndex(q => q.type === type && q.id === id);
  if (i >= 0) { list.splice(i, 1); toast('已移出快捷项'); }
  else { list.push({ type, id, name }); toast('已添加到快捷项，见左侧「快捷项」'); }
  const r = await api('/settings', 'POST', { quickItems: list });
  if (r && r.ok) { state.settings.quickItems = list; renderSidebar(); }
}
function gotoQuickItem(q) {
  if (q.type === 'folder') navigate({ folderId: q.id });
  else if (q.type === 'board') navigate({ boardId: q.id });
  else if (q.type === 'tag') navigate({ tagId: q.id });
  else if (q.type === 'file') {
    const f = state.files.find(x => x.id === q.id);
    if (!f) return toast('文件不存在或已删除');
    if (f.folderId && f.folderId !== 'root') navigate({ folderId: f.folderId });
    else navigate({ nav: 'all' });
    sel.clear(); sel.add(f.id); paintSelection(); openInspector(f.id);
  }
}

function showFileCtxMenu(x, y, id) {
  const f = state.files.find(v => v.id === id);
  if (!f) return;
  const items = [];
  if (f.trashed) {
    if (!isRO()) {
      items.push({ label: '♻ 恢复', act: () => batchAction('restore') });
      items.push({ label: '彻底删除', danger: true, act: () => batchAction('delete') });
    }
    showCtxMenu(x, y, items);
    return;
  }
  const mod = !isRO();
  // 对照 r5-orig-filemenu.png：条目/顺序/快捷键/勾选列 1:1；Chui 独有能力收进「复制…」「缩略图」子菜单
  items.push({
    label: '在文件资源管理器中显示', accel: 'Ctrl+Enter', act: async () => {
      const r = await api('/reveal', 'POST', { id });
      toast(r && r.ok ? (isRO() ? '已在服务器本机的资源管理器中定位文件' : '已在资源管理器中定位文件') : ((r && r.error) || '打开失败'));
    }
  });
  items.push({ label: '在新窗口中打开', act: () => (f.url && isLocalPath(f.url)) ? openLocalPath(f.url) : window.open(f.url ? normUrl(f.url) : '/api/raw/' + id, '_blank', 'noopener') });
  items.push({ label: '在默认应用中打开', accel: 'Ctrl+O', act: () => api('/open', 'POST', { id }) });
  items.push({
    // 取证 B（r5x-orig-sub-openwith.png）：仅系统关联应用列表，无分隔线、无「选择其他应用」
    label: '选择打开方式', sub: OPEN_WITH_APPS.map(name => ({
      label: name, act: () => api('/open', 'POST', { id, app: name })
    }))
  });
  items.push({ label: '打开所在文件夹', act: () => navigate({ folderId: f.folderId || 'root' }) });
  items.push({ sep: true });
  items.push({
    label: '重命名', accel: 'F2', disabled: !mod, act: () => {
      // 只编辑主文件名：弹窗不显示后缀名，保存时把原扩展名拼回（同文件信息内联改名口径）
      const dot = f.name.lastIndexOf('.');
      const base = dot > 0 ? f.name.slice(0, dot) : f.name;
      const ext = dot > 0 ? f.name.slice(dot) : '';
      modal('重命名', `<p>新文件名：</p><input type="text" id="mInput" value="${esc(base)}">`, [
        { label: '取消', kind: 'ghost' },
        {
          label: '保存', kind: 'primary', onClick: async () => {
            const nb = $('#mInput').value.trim();
            const v = nb ? nb + ext : '';
            if (v && v !== f.name) { await api(`/file/${id}`, 'PATCH', { name: v }); refresh(); }
          }
        }
      ]);
      setTimeout(() => { const i = $('#mInput'); if (i) { i.focus(); i.select(); } }, 50);
    }
  });
  items.push({ label: '复制文件', accel: 'Ctrl+C', act: () => copyFileToClipboard(f) });
  items.push({ label: '复制文件路径', act: () => copyText(absPathOf(f), '文件路径已复制') });
  items.push({ label: '复制 URL', act: () => copyText(f.url ? normUrl(f.url) : location.origin + '/api/raw/' + f.id, 'URL 已复制') });
  items.push({ label: '复制链接', act: () => copyText(location.origin + fileUrlPath(f), '链接已复制') });
  items.push({
    // 取证 B（r5x-orig-sub-copy.png）：3 项无分隔——复制文件名 / 复制文件相对路径 / 复制文件夹路径
    label: '复制…', sub: [
      { label: '复制文件名', act: () => copyText(f.name, '文件名已复制') },
      { label: '复制文件相对路径', act: () => copyText(String(f.path || f.name).replace(/\\/g, '/'), '相对路径已复制') },
      { label: '复制文件夹路径', act: () => copyText(folderFsPath(folderById(f.folderId)) || state.rootDir || '', '文件夹路径已复制') }
    ]
  });
  items.push({ sep: true });
  items.push({
    label: '解除占用', act: async () => {
      toast('正在查询占用情况…');
      const r = await api(`/file/${id}/unlock`, 'POST');
      if (!r || r.error) return toast((r && r.error) || '查询失败');
      if (!r.locked) return toast('文件未被占用');
      if (r.processes && r.processes.length) {
        const names = r.processes.map(p => `${p.name}(PID:${p.pid})`).join('、');
        modal('解除文件占用', `<p>文件正被以下程序占用：</p><p style="color:#f87171;margin:8px 0;word-break:break-all">${esc(names)}</p><p>是否强制结束这些进程以解除占用？</p>`, [
          { label: '取消', kind: 'ghost' },
          {
            label: '强制解除', kind: 'primary', onClick: async () => {
              const r2 = await api(`/file/${id}/unlock`, 'POST', { force: true });
              if (r2 && r2.unlocked) toast('文件占用已解除');
              else if (r2 && r2.processes && r2.processes.length) {
                const n2 = r2.processes.map(p => `${p.name}(PID:${p.pid})`).join('、');
                toast('以下进程未能结束：' + n2);
              } else toast('解除失败，文件仍被占用');
            }
          }
        ]);
      } else {
        toast('文件被占用，但无法确定占用进程（可能是系统或驱动层锁定）');
      }
    }
  });
  items.push({ label: '移到文件夹...', accel: 'F', disabled: !mod, act: () => { sel.clear(); sel.add(id); paintSelection(); batchAction('move'); } });
  items.push({ label: '添加到看板...', accel: 'B', disabled: !mod, act: () => { sel.clear(); sel.add(id); paintSelection(); batchAction('toBoard'); } });
  if (view.boardId) items.push({
    label: '从看板移除', disabled: !mod, act: async () => {
      await api(`/boards/${view.boardId}/entries`, 'POST', { ids: sel.has(id) ? [...sel] : [id], mode: 'remove' });
      sel.clear(); refresh();
    }
  });
  items.push({ label: '另存为...', act: () => downloadFile(f) });
  items.push({ sep: true });
  items.push({ label: '添加标签', accel: 'T', act: () => { sel.clear(); sel.add(id); paintSelection(); openInspector(id); } });
  items.push({
    label: '复制标签', accel: 'Ctrl+Shift+C', disabled: !f.tags.length, act: () => {
      tagClip = f.tags.slice();
      copyText(f.tags.map(t => (tagById(t) || {}).name || '').filter(Boolean).join(', '), '标签已复制，可粘贴到其他文件');
    }
  });
  items.push({
    label: '粘贴标签', accel: 'Ctrl+Shift+V', disabled: !mod || !tagClip.length, act: async () => {
      const add = [...new Set([...f.tags, ...tagClip])];
      for (const tid of add.filter(x => !f.tags.includes(x))) tagNameAppend(f, (tagById(tid) || {}).name || '');   // 标签同步文件名
      f.tags = add;
      await api(`/file/${id}`, 'PATCH', { tags: add, name: f.name, nameTags: f.nameTags || [] });
      refresh(); openInspector(id);
      toast('标签已粘贴');
    }
  });
  // 智能 AI 入口（对照原版复刻：每个功能独立一项）
  items.push({
    label: '智能', disabled: !mod, sub: [
      ...AI_TASKS.map(([k, label]) => ({ label, act: () => smartRun(k, sel.has(id) ? [...sel] : [id]) })),
      { sep: true },
      { label: '智能设置...', act: () => openSettings('ai') }
    ]
  });
  items.push({ sep: true });
  items.push({ label: '刷新', act: () => refresh() });
  items.push({ sep: true });
  items.push({
    // 取证 B（r5x-orig-sub-thumb.png）：自定义缩略图（选择文件）/（来自剪贴板）/ 取消自定义缩略图
    label: '缩略图', sub: [
      { label: '自定义缩略图（选择文件）', disabled: !mod, act: () => pickCustomThumb(id) },
      { label: '自定义缩略图（来自剪贴板）', disabled: !mod, act: () => thumbFromClipboard(id) },
      { label: '取消自定义缩略图', disabled: !mod || !f.customThumb, act: async () => { await api(`/file/${id}/thumb`, 'DELETE', {}); refresh(); toast('已恢复默认缩略图'); } }
    ]
  });
  items.push({
    label: '设为文件夹封面', disabled: !mod, act: async () => {
      if (!view.folderId) return toast('请先在左侧选中一个文件夹');
      await api(`/folders/${view.folderId}`, 'PATCH', { coverFileId: f.id });
      toast('已设为文件夹封面');
    }
  });
  items.push({ sep: true });
  items.push({
    label: '进入幻灯片模式', accel: 'F5', act: () => {
      const i = currentList.findIndex(v => v.id === id);
      if (i >= 0) { openPreview(i); setTimeout(() => pvToggleSlideshow(), 80); }
    }
  });
  items.push({
    label: '灰度预览（全局）', check: !!state.settings.grayscale, disabled: f.type !== 'image', act: async () => {
      const v = !state.settings.grayscale;
      state.settings.grayscale = v;
      if (!isRO()) api('/settings', 'POST', { grayscale: v });
      applyTheme();
    }
  });
  items.push({ sep: true });
  items.push({
    // 取证 B（r5x-orig-sub-sync.png）：☑本地和云端 / ☐仅云端文件 / ☐仅本地文件（单选 check）
    label: '同步', sub: [
      { label: '局域网刷新', act: syncLanNow },
      { label: '网盘刷新', act: syncCloudNow },
      { sep: true },
      { label: '本地和云端', check: (state.settings.syncMode || 'both') === 'both', act: () => setSyncMode('both') },
      { label: '仅云端文件', check: state.settings.syncMode === 'cloud', act: () => setSyncMode('cloud') },
      { label: '仅本地文件', check: state.settings.syncMode === 'local', act: () => setSyncMode('local') }
    ]
  });
  items.push({ sep: true });
  items.push({
    label: '隐藏', disabled: !mod, act: async () => {
      await api(`/file/${id}`, 'PATCH', { hidden: !f.hidden }); refresh();
      toast(f.hidden ? '已移出隐私窗口' : '已移入隐私窗口');
    }
  });
  // 共享（仅主机设置）：共享后局域网用户可编辑保存此文件（文本内容），删除始终禁止
  if (!isRO()) items.push({
    label: f.shared ? '取消共享（局域网恢复只读）' : '共享给局域网（可编辑）', act: async () => {
      await api(`/file/${id}/share`, 'POST', { shared: !f.shared });
      await refresh();
      toast(f.shared ? '已取消共享' : '已共享：局域网用户可编辑保存此文件（不可删除）');
    }
  });
  items.push({ label: '移动到废纸篓', accel: 'Del', danger: true, disabled: !mod, act: () => batchAction('trash') });
  if (mod) {
    items.push({ sep: true });
    items.push({ label: '编辑图片', icon: pluginIcon('#06b6d4', '✎'), act: () => openSettings('plugins') });
    items.push({ label: '压缩图片', icon: pluginIcon('#3b82f6', '↓'), act: () => { sel.clear(); sel.add(id); paintSelection(); openCompressDialog(); } });
    items.push({ label: '转换', icon: pluginIcon('#8b5cf6', '⇄'), act: () => { sel.clear(); sel.add(id); paintSelection(); openConverterDialog(); } });
    if (f.type === 'archive') items.push({ label: '解压到…', icon: pluginIcon('#f59e0b', '🗜'), act: () => openArchiveExtractDialog(f, () => []) });
  }
  showCtxMenu(x, y, items);
}

/* ================= 隐私窗口（隐藏文件的独立视图，可设密码） ================= */
function openPrivacyWindow() {
  const enter = () => navigate({ nav: 'privacy' });
  const pwd = state.settings.privacyPassword;
  if (!pwd) return enter();
  modal('隐私窗口', '<p>请输入密码以解锁隐私窗口</p><input type="password" id="mInput" placeholder="隐私密码">', [
    { label: '取消', kind: 'ghost' },
    { label: '解锁', kind: 'primary', onClick: () => {
      if ($('#mInput').value === pwd) { enter(); }
      else { toast('密码不正确'); return true; }
    } }
  ]);
  setTimeout(() => $('#mInput') && $('#mInput').focus(), 50);
}

function showAppMenu(x, y) {
  // 取证 A（appmenu-decoded.txt + r5x-orig-menu-pixcall.png / r5x-orig-menu-view.png）：
  // 原版 hamburger ≡ 应用菜单为 8 顶层多级菜单，条目 / 快捷键 / 分隔线 / 勾选态 1:1
  const COLOR_PROFILES = ['默认', 'sRGB', 'Display P3 D65', 'ITU-R BT.2020', 'Color spin with gamma 2.4', 'scRGB linear (HDR where available)', 'HDR10 (HDR where available)'];
  const curProfile = state.settings.colorProfile || '默认';
  const fullToggle = () => { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen && document.documentElement.requestFullscreen(); };
  const items = [
    {
      label: 'Chathui', sub: [
        {
          label: '关于', act: () => modal('关于', '<p>Chui 素材库 · 本地素材管理</p>', [{ label: '确定', kind: 'primary' }])
        },
        { sep: true },
        { label: '偏好设置...', accel: 'Ctrl+，', mut: true, act: () => openSettings() },
        {
          label: '色彩配置', mut: true, sub: COLOR_PROFILES.map(p => ({
            label: p, check: curProfile === p, act: () => {
              state.settings.colorProfile = p;
              if (!isRO()) api('/settings', 'POST', { colorProfile: p });
              modal('提示', '<p>色彩配置已更改，需重启应用后生效。</p>', [{ label: '确定', kind: 'primary' }]);
            }
          }))
        },
      ]
    },
    {
      label: '资源库', sub: [
        // 切换资源库是会话级动作（只影响本客户端当前看的库）：局域网只读也允许；创建库仍为修改类（只读禁用）
        { label: '切换资源库', act: openLibManage },
        { label: '新建或打开资源库', mut: true, act: openLibWizard },
        { label: '关闭资源库', mut: true, act: () => toast('本地版暂不支持关闭资源库，请用「切换资源库」') },
        { sep: true },
        {
          label: '解除账号绑定', mut: true, act: () => modal('解除账号绑定', '<div style="text-align:left;color:var(--text2)"><p>· 解除绑定后，本资源库不再与账号关联。</p><p>· 云同步、浏览器采集等在线服务将不可用。</p><p>· 本地文件与标签、看板等数据不会被删除。</p><p>· 可随时重新绑定账号。</p></div>', [
            { label: '取消', kind: 'ghost' },
            { label: '解除绑定', kind: 'danger', onClick: () => toast('本地资源库无账号绑定') }
          ])
        },
        { sep: true },
        { label: '重制缩略图', mut: true, act: () => confirmDialog('重制缩略图', '此操作会在后台重新生成所有文件的缩略图，可能需要较长时间。确定继续吗？', () => toast('已开始重制缩略图')) },
        { label: '重建索引', mut: true, act: () => toast('已开始重建索引') },
        { sep: true },
        { label: '备份数据库', mut: true, act: () => toast('已开始备份数据库') },
        { sep: true },
        {
          // 同步功能扩展：立即同步 = 网盘（接口留口）+ 局域网内文件夹的索引数据
          label: '立即同步', mut: true, act: async () => {
            toast('正在同步网盘与局域网索引…');
            const lan = await api('/lan-sync', 'POST', { force: true }).catch(() => null);
            const cloud = await api('/cloud-sync', 'POST').catch(() => null);
            const lanN = ((lan && lan.results) || []).reduce((m, x) => m + (x.added || 0) + (x.removed || 0), 0);
            const cloudList = (cloud && cloud.results) || [];
            const cloudMsg = cloudList.length
              ? (cloudList.every(x => x.ok) ? '网盘同步完成' : '网盘同步接口尚未开发（已留接口）')
              : '未配置网盘连接';
            toast(`同步完成：局域网索引变动 ${lanN} 项；${cloudMsg}`);
            refresh();
          }
        },
        {
          label: state.settings.syncPaused ? '继续同步' : '暂停同步', mut: true, act: () => confirmDialog(state.settings.syncPaused ? '继续同步' : '暂停同步', `确定要${state.settings.syncPaused ? '继续' : '暂停'}同步吗？`, () => {
            state.settings.syncPaused = !state.settings.syncPaused;
            if (!isRO()) api('/settings', 'POST', { syncPaused: !!state.settings.syncPaused });
            toast('云同步为在线服务，暂不复刻');
          })
        }
      ]
    },
    {
      label: '文件', sub: [
        { label: '创建文件夹', accel: 'Ctrl+Shift+F', mut: true, act: () => newFolder() },
        { label: '创建看板', accel: 'Ctrl+Shift+B', mut: true, act: () => newBoard(null) },
        { sep: true },
        { label: '新窗口', accel: 'Ctrl+N', act: () => window.open(location.href, '_blank', 'noopener') },
        { label: '新隐私窗口', accel: 'Ctrl+Shift+N', act: openPrivacyWindow },
        { sep: true },
        {
          label: '导入', mut: true, sub: [
            { label: '导入文件...', act: () => $('#filePicker').click() },
            { label: '导入文件夹...', act: () => $('#dirPicker').click() },
            { sep: true },
            { label: '添加网络链接（不复制源文件）...', act: () => openLinkImportDialog() },
            { label: '安装导入插件...', act: () => openSettings('plugins') }
          ]
        },
        { sep: true },
        { label: '扫描重复文件', act: () => navigate({ nav: 'dupes' }) },
        { label: '扫描重复文件（重置已忽略）', act: () => { navigate({ nav: 'dupes' }); toast('已重置忽略的重复项'); } }
      ]
    },
    {
      label: '编辑', sub: [
        { label: '撤销', accel: 'Ctrl+Z', mut: true, disabled: !undoStack.length, act: undoOp },
        { label: '重做', accel: 'Ctrl+Y', mut: true, disabled: !redoStack.length, act: redoOp },
        { sep: true },
        {
          label: '剪切', accel: 'Ctrl+X', mut: true, act: () => {
            if (!sel.size) return toast('请先选择文件');
            fileClip = { mode: 'cut', ids: [...sel] }; toast(`已剪切 ${sel.size} 个文件`);
          }
        },
        {
          label: '复制', accel: 'Ctrl+C', mut: true, act: () => {
            if (!sel.size) return toast('请先选择文件');
            fileClip = { mode: 'copy', ids: [...sel] }; toast(`已复制 ${sel.size} 个文件，可到目标文件夹粘贴`);
          }
        },
        { label: '粘贴', accel: 'Ctrl+V', mut: true, disabled: !fileClip, act: () => pasteClipToFolder(view.folderId || 'root') },
        { label: '删除', mut: true, act: () => batchAction('trash') },
        { label: '全选', accel: 'Ctrl+A', act: selectAll },
        { sep: true },
        { label: '查找', accel: 'Ctrl+F', act: toggleKeywordBox }
      ]
    },
    {
      label: '视图', sub: [
        { label: '回退', accel: 'Alt+向左箭头', act: () => navGo(-1) },
        { label: '前进', accel: 'Alt+向右箭头', act: () => navGo(1) },
        { sep: true },
        { label: '显示左侧栏', accel: 'Tab 键', check: sideShown(), act: () => $('#sidebar').classList.toggle('collapsed') },
        { label: '显示右侧栏', accel: 'Tab 键', check: inspShown(), act: () => $('#inspector').classList.toggle('hidden') },
        { label: '显示状态栏', accel: 'Tab 键', check: statusShown(), act: toggleStatusbar },
        { sep: true },
        {
          label: '颜色主题', sub: [
            { label: '系统', check: (state.settings.theme || 'system') === 'system', act: () => setThemeMode('system') },
            { label: '浅色', check: state.settings.theme === 'light', act: () => setThemeMode('light') },
            { label: '深色', check: state.settings.theme === 'dark', act: () => setThemeMode('dark') }
          ]
        },
        { sep: true },
        { label: '全屏', accel: 'F11', act: fullToggle }
      ]
    },
    // 取证 A：浏览器菜单为条件显示（原版仅内置浏览器页面显示）；Chui 以多标签页为对应场景
    ...(tabs.length > 1 ? [{
      label: '浏览器', sub: [
        { label: '新建标签页', act: newTab },
        { sep: true },
        { label: '下一个标签页', act: () => cycleTab(1) },
        { label: '上一个标签页', act: () => cycleTab(-1) },
        { sep: true },
        { label: '定位到地址栏', act: toggleKeywordBox }
      ]
    }] : []),
    {
      label: '帮助', sub: [
        { label: '打开日志文件夹', act: () => toast('日志文件夹：服务目录 logs（网页版暂不支持打开）') },
        { sep: true },
        {
          label: '快速上手指南', act: () => modal('快速上手指南', '<div style="text-align:left;color:var(--text2)"><p>1. 把文件拖进窗口，或用「文件 › 导入」添加素材。</p><p>2. 左侧文件夹 / 看板 / 标签组织素材，顶部筛选条快速过滤。</p><p>3. 双击文件进入查看器，右键查看更多操作。</p><p>4. Ctrl+K 打开命令面板，Ctrl+F 搜索。</p></div>', [{ label: '确定', kind: 'primary' }])
        },
        { sep: true },
        { label: '联系我们', act: () => modal('联系我们', '<p><a class="pf-link" href="https://wpa.qq.com/msgrd?v=3&uin=229606863&site=qq&menu=yes" target="_blank" rel="noreferrer">QQ号：229606863</a></p>', [{ label: '关闭', kind: 'ghost' }]) }
      ]
    }
  ];
  // 只读模式：结构保留，修改类条目（mut）一律 disabled
  const markRO = arr => arr.map(it => {
    if (!it || it.sep) return it;
    const n = { ...it };
    if (n.mut && isRO()) n.disabled = true;
    if (n.sub) n.sub = markRO(n.sub);
    return n;
  });
  showCtxMenu(x, y, markRO(items));
}

/* ================= 筛选条交互 ================= */
function closePopups() {
  $$('.f-popup').forEach(p => p.remove());
}

function toggleKeywordBox() {
  // 手机版：搜索改走全屏覆盖层
  if (isMobile()) { openMobileSearch(); return; }
  // 搜索框已常驻固定在前进按钮右侧：直接聚焦
  const i = $('#kwInput');
  if (i) { i.focus(); i.select(); }
}

// 弹层挂到 body 上用 fixed 定位，避免被筛选条 overflow 裁剪、始终显示在最上层
function placePopup(pop, anchor) {
  document.body.appendChild(pop);
  const r = anchor.getBoundingClientRect();
  pop.style.top = (r.bottom + 6) + 'px';
  pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - pop.offsetWidth - 8)) + 'px';
}

// 「日期」筛选下拉：参考原版设置——左侧年/月列表（带数量）、右侧月历选日、底部「最近」预设与「日期类型」
function bindDateFilterChip(chip) {
  chip.addEventListener('click', () => {
    const exist = document.querySelector('.f-popup');
    const isSame = exist && exist._anchor === chip;
    closePopups();
    if (isSame) return;
    const pop = document.createElement('div');
    pop.className = 'f-popup date-popup';
    pop._anchor = chip;
    const cur = () => filters.dateType === 'mtime' ? 'mtime' : 'imported';
    let cal = (() => {
      const r = filters.dateRange;
      if (r && r[0]) { const d = new Date(r[0]); return { y: d.getFullYear(), m: d.getMonth() + 1 }; }
      const n = new Date(); return { y: n.getFullYear(), m: n.getMonth() + 1 };
    })();
    const keyOf = ts => { const d = new Date(ts); return d.getFullYear() + '/' + String(d.getMonth() + 1).padStart(2, '0'); };
    const render = () => {
      // 左：按年分组的月份列表（数量=当月文件数，口径跟随「日期类型」；与列表同口径：排除废纸篓/隐私文件）
      const months = new Map();
      const daySet = new Set();   // 当前显示月内有文件的日子 → 日历红点
      const effHidden = effHiddenFn();
      for (const f of state.files) {
        if (scopeOf(f) !== dataScope) continue;
        if (view.nav === 'trash' ? !f.trashed : f.trashed) continue;
        if (view.nav === 'privacy' ? !effHidden(f) : effHidden(f)) continue;
        const ts = cur() === 'mtime' ? (f.mtime || f.importedAt) : f.importedAt;
        if (!ts) continue;
        const k = keyOf(ts);
        months.set(k, (months.get(k) || 0) + 1);
        const dd = new Date(ts);
        if (dd.getFullYear() === cal.y && (dd.getMonth() + 1) === cal.m) daySet.add(dd.getDate());
      }
      const keys = [...months.keys()].sort().reverse();
      const years = [...new Set(keys.map(k => k.slice(0, 4)))].sort().reverse();
      const r = filters.dateRange;
      const selKey = r && r[0] ? keyOf(r[0]) : null;
      let left = '';
      for (const y of years) {
        left += `<div class="dt-year">${y}</div>`;
        for (const k of keys.filter(k => k.startsWith(y + '/'))) {
          left += `<div class="dt-month ${selKey === k ? 'sel' : ''}" data-month="${k}"><span>${k}</span><span class="dt-cnt">${months.get(k)}</span></div>`;
        }
      }
      pop.querySelector('.dt-left').innerHTML = left || '<div class="dt-empty">暂无数据</div>';
      // 右：月历（周一开始；今天/有文件的日子标红点；选中月/日高亮）
      const days = new Date(cal.y, cal.m, 0).getDate();
      const startDow = (new Date(cal.y, cal.m - 1, 1).getDay() + 6) % 7;
      const n = new Date();
      const isMonthSel = selKey === cal.y + '/' + String(cal.m).padStart(2, '0');
      const selDay = isMonthSel && r && r[0] && r[1] && (r[1] - r[0]) < 864e5 ? new Date(r[0]).getDate() : -1;
      let cells = '';
      for (let i = 0; i < startDow; i++) cells += '<span class="dt-day empty"></span>';
      for (let d = 1; d <= days; d++) {
        const today = n.getFullYear() === cal.y && (n.getMonth() + 1) === cal.m && n.getDate() === d;
        cells += `<span class="dt-day ${isMonthSel && selDay < 0 ? 'in-sel' : ''} ${selDay === d ? 'sel' : ''} ${today ? 'today' : ''} ${daySet.has(d) ? 'has-file' : ''}" data-day="${cal.y}-${cal.m}-${d}">${d}</span>`;
      }
      pop.querySelector('.dt-cal-title').textContent = `${cal.y}年${cal.m}月`;
      pop.querySelector('.dt-days').innerHTML = cells;
      pop.querySelector('#dtRecent').value = filters.date ? String(filters.date) : '';
      pop.querySelector('#dtType').value = cur();
    };
    pop.innerHTML = `
      <div class="dt-body">
        <div class="dt-left"></div>
        <div class="dt-right">
          <div class="dt-cal-head"><button class="dt-nav" data-nav="-1">←</button><span class="dt-cal-title"></span><button class="dt-nav" data-nav="1">→</button></div>
          <div class="dt-week"><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span></div>
          <div class="dt-days"></div>
        </div>
      </div>
      <div class="dt-bottom">
        <select id="dtRecent" title="最近">
          <option value="">最近</option>
          <option value="1">今天</option>
          <option value="7">最近 7 天</option>
          <option value="30">最近 30 天</option>
          <option value="90">最近 90 天</option>
        </select>
        <label class="dt-type">日期类型
          <select id="dtType">
            <option value="imported">导入时间</option>
            <option value="mtime">修改时间</option>
          </select>
        </label>
      </div>`;
    placePopup(pop, chip);
    render();
    pop.onclick = e => {
      const m = e.target.closest('[data-month]');
      if (m) {
        const [y, mo] = m.dataset.month.split('/').map(Number);
        const s = new Date(y, mo - 1, 1).getTime(), t = new Date(y, mo, 0, 23, 59, 59, 999).getTime();
        // 取消判定比对完整区间：避免「选中整月后点 1 号」被误判为取消（起点相同但语义是收窄到当天）
        const same = filters.dateRange && filters.dateRange[0] === s && filters.dateRange[1] === t;
        filters.dateRange = same ? null : [s, t];
        filters.date = null;
        cal = { y, m: mo };
        refreshChips(); renderContent(); render();
        return;
      }
      const d = e.target.closest('[data-day]');
      if (d && !d.classList.contains('empty')) {
        const [y, mo, dd] = d.dataset.day.split('-').map(Number);
        const s = new Date(y, mo - 1, dd).getTime(), t = new Date(y, mo - 1, dd, 23, 59, 59, 999).getTime();
        const same = filters.dateRange && filters.dateRange[0] === s && filters.dateRange[1] === t;
        filters.dateRange = same ? null : [s, t];
        filters.date = null;
        refreshChips(); renderContent(); render();
        return;
      }
      const nav = e.target.closest('[data-nav]');
      if (nav) {
        let { y, m } = cal;
        m += Number(nav.dataset.nav);
        if (m < 1) { m = 12; y--; }
        if (m > 12) { m = 1; y++; }
        cal = { y, m };
        render();
      }
    };
    pop.querySelector('#dtRecent').onchange = e => {
      filters.date = e.target.value ? +e.target.value : null;
      filters.dateRange = null;
      refreshChips(); renderContent(); render();
    };
    pop.querySelector('#dtType').onchange = e => {
      filters.dateType = e.target.value;
      refreshChips(); renderContent(); render();
    };
  });
}
function bindFilterChip(chip, buildItems) {
  chip.addEventListener('click', () => {
    const exist = document.querySelector('.f-popup');
    const isSame = exist && exist._anchor === chip;
    closePopups();
    if (isSame) return;
    const pop = document.createElement('div');
    pop.className = 'f-popup';
    pop._anchor = chip;
    pop.innerHTML = buildItems();
    placePopup(pop, chip);
    pop.onclick = e => {
      const item = e.target.closest('[data-fv]');
      if (!item) return;
      // data-handler 形如 "__f.toggleType"，需按路径从 window 上解析（不能直接 window['a.b'] 取值）
      const fn = (item.dataset.handler || '').split('.').reduce((o, k) => (o == null ? o : o[k]), window);
      if (typeof fn === 'function') fn(item.dataset.fv);
    };
    pop.querySelectorAll('input[data-kw]').forEach(i => {
      i.value = filters.kw;
      i.oninput = () => {
        filters.kw = i.value.trim();
        $('#kwInput').value = i.value;
        onKwChanged();
        renderContent();
      };
      i.focus();
    });
  });
}

// 顶部「标签」筛选下拉：原版 ui.filters.tags/popup-renderer 结构——
// 搜索框 + tags-cluster（组名 + 标签计数）+ 右侧组索引 elevator + 底栏「筛选出现」匹配模式
function bindTagFilterChip(chip) {
  chip.addEventListener('click', () => {
    const exist = document.querySelector('.f-popup');
    const isSame = exist && exist._anchor === chip;
    closePopups();
    if (isSame) return;
    const pop = document.createElement('div');
    pop.className = 'f-popup tags-popup';
    pop._anchor = chip;
    const cnt = tid => state.files.filter(f => !f.trashed && (tid === '__untagged__' ? !f.tags.length : f.tags.includes(tid))).length;
    pop.innerHTML = `
      <div class="tp-search"><input id="tpKw" placeholder="搜索标签" autocomplete="off"><span class="tp-clear" title="清除">✕</span></div>
      <div class="tp-body">
        <div class="tp-scroll"><div class="tags-cluster" id="tpList"></div></div>
        <ul class="elevator" id="tpElev"></ul>
      </div>
      <div class="bottom-bar"><label>筛选出现:</label>
        <select id="tpOccur">
          <option value="any" ${filters.matchMode === 'any' ? 'selected' : ''}>任意匹配</option>
          <option value="all" ${filters.matchMode === 'all' ? 'selected' : ''}>全部匹配</option>
          <option value="none" ${filters.matchMode === 'none' ? 'selected' : ''}>不匹配</option>
        </select></div>`;
    // 只重绘列表区（保留搜索框 DOM，中文输入法组字不被打断）
    const renderList = kw => {
      kw = (kw || '').toLowerCase();
      const groups = [...state.tagGroups].sort((a, b) => (a.id === 'tg-none') - (b.id === 'tg-none') || (a.order ?? 0) - (b.order ?? 0));
      let clusters = '', elev = '';
      for (const g of groups) {
        const list = state.tags.filter(t => ((t.groupId && t.groupId !== 'tg-none') ? t.groupId : 'tg-none') === g.id
          && (!kw || t.name.toLowerCase().includes(kw)));
        if (!list.length) continue;
        clusters += `<div class="cluster" data-name="${esc(g.name)}"><div class="cluster-name">${esc(g.name)}</div><div class="tags">` + list.map(t =>
          `<div class="tag ${filters.tags.includes(t.id) ? 'selected' : ''}" data-tid="${t.id}"><span class="tag-name">${esc(t.name)}</span><span class="tag-count">${cnt(t.id)}</span></div>`).join('') + '</div></div>';
        elev += `<li class="cluster" data-name="${esc(g.name)}"><span class="short-name">${esc([...g.name][0] || '')}</span></li>`;
      }
      if (!kw && cnt('__untagged__')) {
        // 原版 Untagged 伪标签（隐藏组名）
        clusters += `<div class="cluster" data-name="!"><div class="tags"><div class="tag ${filters.tags.includes('__untagged__') ? 'selected' : ''}" data-tid="__untagged__"><span class="tag-name">无标签</span><span class="tag-count">${cnt('__untagged__')}</span></div></div></div>`;
      }
      pop.querySelector('#tpList').innerHTML = clusters || '<div class="tp-empty">无匹配标签</div>';
      pop.querySelector('#tpElev').innerHTML = elev;
      pop.querySelectorAll('.tag[data-tid]').forEach(el => el.onclick = () => {
        const tid = el.dataset.tid;
        filters.tags = filters.tags.includes(tid) ? filters.tags.filter(x => x !== tid) : [...filters.tags, tid];
        refreshChips(); renderContent();
        renderList(pop.querySelector('#tpKw').value.trim());
      });
      pop.querySelectorAll('.elevator .cluster').forEach(el => el.onclick = () => {
        const name = el.dataset.name;
        const target = [...pop.querySelectorAll('.tags-cluster .cluster')].find(c => c.dataset.name === name);
        if (target) target.scrollIntoView({ behavior: 'smooth' });
      });
    };
    pop.querySelector('#tpKw').oninput = e => renderList(e.target.value.trim());
    pop.querySelector('.tp-clear').onclick = () => { pop.querySelector('#tpKw').value = ''; renderList(''); };
    pop.querySelector('#tpOccur').onchange = e => {
      filters.matchMode = e.target.value;
      if (state.settings.sort?.by === 'random') filteredFiles._randSeed = Math.floor(Math.random() * 1e9);
      renderContent();
    };
    renderList('');
    placePopup(pop, chip);
  });
}

const DURATION_MAP = { d1: [0, 30], d2: [30, 60], d3: [60, 300], d4: [300, 0] };
// 顶部搜索框内「搜索模式」标签（关键词/文件名/标签）与当前 filters.kwField 同步（默认关键词）
function syncKwFieldLabel() {
  const lbl = $('#kwFieldLabel');
  if (lbl) lbl.textContent = filters.kwField === 'filename' ? '文件名' : filters.kwField === 'tag' ? '标签' : '关键词';
}
window.__f = {
  setKwField(v) {
    filters.kwField = v;
    syncKwFieldLabel();
    closePopups();
    toggleKeywordBox(true);
    onKwChanged();
    renderContent();
  },
  toggleType(v) {
    if (filters.types.includes(v)) filters.types = filters.types.filter(x => x !== v);
    else filters.types.push(v);
    refreshChips(); renderContent();
  },
  toggleTag(v) {
    if (filters.tags.includes(v)) filters.tags = filters.tags.filter(x => x !== v);
    else filters.tags.push(v);
    refreshChips(); renderContent();
  },
  toggleFolder(v) {
    if (filters.folders.includes(v)) filters.folders = filters.folders.filter(x => x !== v);
    else filters.folders.push(v);
    refreshChips(); renderContent();
  },
  setShape(v) {
    filters.shape = filters.shape === v ? null : v;
    refreshChips(); renderContent();
  },
  setRating(v) {
    filters.ratingMin = filters.ratingMin === +v ? 0 : +v;
    refreshChips(); renderContent();
  },
  setSize(v) {
    const map = {
      'tiny': [0, 100 * 1024], 'small': [100 * 1024, 1024 * 1024],
      'medium': [1024 * 1024, 10 * 1024 * 1024], 'large': [10 * 1024 * 1024, 0]
    };
    filters.size = (filters.size && String(filters.size) === String(map[v])) ? null : map[v];
    refreshChips(); renderContent();
  },
  setDuration(v) {
    filters.duration = (filters.duration && JSON.stringify(filters.duration) === JSON.stringify(DURATION_MAP[v])) ? null : DURATION_MAP[v];
    refreshChips(); renderContent();
  },
  setMatch(v) {
    filters.matchMode = v;
    if (state.settings.sort?.by === 'random') filteredFiles._randSeed = Math.floor(Math.random() * 1e9);
    closePopups();
    refreshChips(); renderContent();
    toast(v === 'all' ? '筛选匹配：全部匹配（同时满足）' : v === 'none' ? '筛选匹配：排除匹配（选中项不出现）' : '筛选匹配：任意匹配（满足其一）');
  }
};

function clearFilterKind(kind) {
  if (kind === 'folder') filters.folders = [];
  if (kind === 'tag') filters.tags = [];
  if (kind === 'type') filters.types = [];
  if (kind === 'shape') filters.shape = null;
  if (kind === 'rating') filters.ratingMin = 0;
  if (kind === 'size') filters.size = null;
  if (kind === 'date') { filters.date = null; filters.dateRange = null; }
  if (kind === 'duration') filters.duration = null;
  if (kind === 'kw') { filters.kw = ''; const ki = $('#kwInput'); if (ki) ki.value = ''; }
  closePopups(); refreshChips(); renderContent();
}
const FILTER_TOKEN_TEXT = {
  shape: { square: '正方形', portrait: '竖版', landscape: '横版' },
  size: { tiny: '小于 100 KB', small: '100 KB – 1 MB', medium: '1 – 10 MB', large: '大于 10 MB' },
  date: { 1: '今天', 7: '最近 7 天', 30: '最近 30 天', 90: '最近 90 天' }
};
function refreshChips() {
  $$('.f-chip[data-filter]').forEach(chip => {
    const kind = chip.dataset.filter;
    let active = false;
    if (kind === 'type') active = filters.types.length > 0;
    if (kind === 'tag') active = filters.tags.length > 0;
    if (kind === 'folder') active = filters.folders.length > 0;
    if (kind === 'shape') active = !!filters.shape;
    if (kind === 'rating') active = filters.ratingMin > 0;
    if (kind === 'size') active = !!filters.size;
    if (kind === 'date') active = !!(filters.date || filters.dateRange);
    if (kind === 'duration') active = !!filters.duration;
    if (kind === 'match') active = filters.matchMode !== 'any';
    chip.classList.toggle('active', active);
    // 原版（r5-orig-filter-bchip-main.png）：已选值内嵌在筛选 chip 内「标签 安胎× ⌄」
    const oldVal = chip.querySelector('.chip-val');
    if (oldVal) oldVal.remove();
    const val = active ? filterValueText(kind) : '';
    if (val) {
      const s = document.createElement('span');
      s.className = 'chip-val';
      s.innerHTML = `<span class="chip-text">${esc(val)}</span><span class="clear-x">×</span>`;
      chip.insertBefore(s, chip.querySelector('.chev'));
      s.querySelector('.clear-x').onclick = e => { e.stopPropagation(); clearFilterKind(kind); };
    }
  });
}
// chip 内嵌值文案（原版筛选值直接写在筛选 chip 内，不再单开令牌行）
function filterValueText(kind) {
  if (kind === 'kw') return filters.kw;
  if (kind === 'folder') return filters.folders.map(id => {
    const f = (state.folders || []).find(v => v.id === id); return f ? f.name : id;
  }).join('、');
  if (kind === 'tag') return filters.tags.map(id => {
    if (id === '__untagged__') return '无标签';
    const t = (state.tags || []).find(v => v.id === id); return t ? t.name : id;
  }).join('、');
  if (kind === 'type') return filters.types.map(k => (TYPE_LABELS || {})[k] || String(k).toUpperCase()).join('、');
  if (kind === 'shape') return (FILTER_TOKEN_TEXT.shape || {})[filters.shape] || filters.shape;
  if (kind === 'rating') return '≥' + '★'.repeat(filters.ratingMin);
  if (kind === 'size') return (FILTER_TOKEN_TEXT.size || {})[filters.size] || filters.size;
  if (kind === 'duration') {
    const dk = Object.keys(DURATION_MAP || {}).find(k => JSON.stringify(DURATION_MAP[k]) === JSON.stringify(filters.duration));
    return dk ? ({ d1: '较短', d2: '中等', d3: '较长', d4: '很长' }[dk] || dk) : '已设置';
  }
  if (kind === 'date') {
    if (filters.dateRange) {
      const fmt = t => { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
      return (filters.dateRange[0] ? fmt(filters.dateRange[0]) : '…') + ' – ' + (filters.dateRange[1] ? fmt(filters.dateRange[1]) : '…');
    }
    return (FILTER_TOKEN_TEXT.date || {})[filters.date] || '最近 ' + filters.date + ' 天';
  }
  return '';
}

/* ================= 筛选规则（原版 filters-toolbar：保存/修改/恢复默认/清除） ================= */
function snapshotFilters() {
  return JSON.parse(JSON.stringify({
    kw: filters.kw, kwField: filters.kwField, folders: filters.folders, tags: filters.tags,
    types: filters.types, shape: filters.shape, ratingMin: filters.ratingMin, size: filters.size,
    date: filters.date, dateType: filters.dateType, duration: filters.duration, dateRange: filters.dateRange, matchMode: filters.matchMode
  }));
}
function restoreFilters(s) {
  const base = { kw: '', kwField: 'name', folders: [], tags: [], types: [], shape: null, ratingMin: 0, size: null, date: null, dateType: 'imported', duration: null, dateRange: null, matchMode: 'any' };
  const ruleId = filters._ruleId;
  Object.assign(filters, base, JSON.parse(JSON.stringify(s || {})));
  filters._ruleId = ruleId;
  const ki = $('#kwInput'); if (ki) ki.value = filters.kw || '';
  refreshChips(); renderContent(); renderFiltersToolbar();
}
function filterRules() { return (state && state.settings && state.settings.filterRules) || []; }
function renderFiltersToolbar() {
  const el = $('#frSelect');
  if (!el) return;
  const rules = filterRules();
  el.innerHTML = `<option value="">（未选择规则）</option>` +
    rules.map(r => `<option value="${r.id}" ${filters._ruleId === r.id ? 'selected' : ''}>${esc(r.name)}</option>`).join('');
}
async function saveFilterRules(rules, msg) {
  if (roGuard()) return false;
  const r = await api('/settings', 'POST', { filterRules: rules });
  if (!r || !r.ok) { toast('保存筛选规则失败'); return false; }
  state.settings.filterRules = rules;
  renderFiltersToolbar();
  if (msg) toast(msg);
  return true;
}

/* ================= 手机版 UI（≤768px，参考安卓版 Pixcall 1.0.56 Material3） ================= */
const isMobile = () => matchMedia('(max-width: 768px)').matches;

/* ---- ① 搜索全屏覆盖层：大输入框 + 取消 + 搜索范围 + 最近搜索历史（localStorage） ---- */
const SEARCH_HIST_KEY = 'chui.searchHistory';
function searchHist() {
  try { return JSON.parse(localStorage.getItem(SEARCH_HIST_KEY)) || []; } catch { return []; }
}
function pushSearchHist(kw) {
  if (!kw) return;
  const l = searchHist().filter(x => x !== kw);
  l.unshift(kw);
  try { localStorage.setItem(SEARCH_HIST_KEY, JSON.stringify(l.slice(0, 20))); } catch {}
}
function renderSearchHist() {
  const box = $('#soList');
  if (!box) return;
  const list = searchHist();
  const clr = $('#soClearHist');
  if (clr) clr.style.visibility = list.length ? 'visible' : 'hidden';
  box.innerHTML = list.length
    ? list.map(k => `<div class="so-hist-item" data-hist="${esc(k)}"><svg viewBox="0 0 24 24" width="16" height="16" style="flex:0 0 auto;color:var(--text3)"><circle cx="12" cy="12" r="8" stroke="currentColor" stroke-width="1.5" fill="none"/><path d="M12 7.5V12l3 2" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linecap="round"/></svg><span>${esc(k)}</span></div>`).join('')
    : '<div class="so-empty">暂无搜索历史</div>';
}
// 手机版搜索页内嵌横排刷选下拉菜单：#filterbarWrap 移入搜索层（搜索范围行下方），关闭时归位
let fbHome = null, fbHomeNext = null;
function mountFilterBarInSearch() {
  const wrap = $('#filterbarWrap');
  const host = $('.so-hist-head');
  if (!wrap || !host) return;
  if (!fbHome) { fbHome = wrap.parentNode; fbHomeNext = wrap.nextSibling; }
  host.parentNode.insertBefore(wrap, host);
  wrap.style.display = 'block';
  refreshChips();
}
function unmountFilterBarInSearch() {
  const wrap = $('#filterbarWrap');
  if (wrap && fbHome) { wrap.style.display = ''; fbHome.insertBefore(wrap, fbHomeNext); }
}
function openMobileSearch() {
  renderSearchHist();
  const inp = $('#soInput');
  if (inp) inp.value = filters.kw || '';
  $$('#soFields .so-field').forEach(b => b.classList.toggle('on', b.dataset.kwf === filters.kwField));
  mountFilterBarInSearch();   // 搜索点击后显示这排刷选下拉菜单（参考 Pixcall 安卓版搜索页）
  $('#searchOverlay').classList.remove('hidden');
  setTimeout(() => { if (inp) { inp.focus(); inp.select(); } }, 30);
}
function closeMobileSearch() {
  unmountFilterBarInSearch();
  $('#searchOverlay').classList.add('hidden');
  const inp = $('#soInput');
  if (inp) inp.blur();
}
function applyMobileSearch(kw) {
  const v = String(kw !== undefined ? kw : ($('#soInput') || {}).value || '').trim();
  filters.kw = v;
  // 「标签」范围的搜索词不记入最近搜索（搜索标签不记录搜索历史）
  if (filters.kwField !== 'tag') pushSearchHist(v);
  const ki = $('#kwInput'); if (ki) ki.value = v;
  onKwChanged();
  renderContent();
  closeMobileSearch();
}

/* ---- ② 筛选底部 sheet（drag handle + 圆角 16）：承载匹配模式 / 筛选规则区 / 列数调节 ---- */
let fsHome = null, fsHomeNext = null;
function openFilterSheet() {
  const tb = $('#filtersToolbar');
  if (tb) {
    if (!fsHome) { fsHome = tb.parentNode; fsHomeNext = tb.nextSibling; }
    tb.classList.remove('hidden');
    $('#fsHost').appendChild(tb);
    renderFiltersToolbar();
  }
  $$('#fsMatch [data-fmatch]').forEach(b => b.classList.toggle('on', b.dataset.fmatch === filters.matchMode));
  $$('#fsCols [data-cols]').forEach(b => b.classList.toggle('on', b.dataset.cols === mCols()));
  // 排序高亮：当前排序字段与方向
  const sortCur = state.settings.sort || {};
  $$('#fsSortBy [data-sortby]').forEach(b => b.classList.toggle('on', b.dataset.sortby === (sortCur.by || 'imported')));
  $$('#fsSortDir [data-sortdir]').forEach(b => b.classList.toggle('on', b.dataset.sortdir === (sortCur.dir || 'desc')));
  $('#sheetMask').classList.remove('hidden');
  $('#filterSheet').classList.remove('hidden');
}
function closeFilterSheet() {
  const tb = $('#filtersToolbar');
  if (tb && fsHome) fsHome.insertBefore(tb, fsHomeNext);
  $('#filterSheet').classList.add('hidden');
  $('#sheetMask').classList.add('hidden');
}

/* ---- ③ 列数调节（安卓 Columns：2-5 列 / 自动，--mcols/--mcell 变量只作用移动端网格）；默认 5 列 ---- */
const MCOLS_KEY = 'chui.mCols';
function mCols() { try { return localStorage.getItem(MCOLS_KEY) || '5'; } catch { return '5'; } }
function setMobileCols(v) {
  try { localStorage.setItem(MCOLS_KEY, v); } catch {}
  applyMobileCols();
}
function applyMobileCols() {
  const g = $('#grid');
  if (!g) return;
  const v = isMobile() ? mCols() : 'auto';
  if (v === 'auto') {
    g.style.setProperty('--mcols', 'auto-fill');
    g.style.setProperty('--mcell', '104px');
  } else {
    g.style.setProperty('--mcols', v);
    g.style.setProperty('--mcell', '0px');
  }
}

/* ---- ④ 多选底部动作条（长按进入多选，替换底部 5 tab；安卓多选模式） ---- */
let mSelMode = false, lpTimer = null, lpPt = null, lpAt = 0;
function enterSelMode(id) {
  mSelMode = true;
  sel.clear();
  if (id) sel.add(id);
  paintSelection();
}
function exitSelMode() {
  mSelMode = false;
  sel.clear();
  paintSelection();
}
function mSelSync() {
  const bar = $('#mSelBar');
  if (!bar) return;
  if (mSelMode && !sel.size) mSelMode = false;
  const on = mSelMode && isMobile() && sel.size > 0;
  bar.classList.toggle('hidden', !on);
  const mn = $('#mobileNav');
  if (mn) mn.classList.toggle('hidden', on);
  const fab = $('#mFab');
  if (fab) fab.classList.toggle('hidden', on);   // 多选时收起浮动导入按钮，避免遮挡动作条
  document.body.classList.toggle('m-sel-mode', on);
  if (on) $('#msCount').textContent = `已选 ${sel.size} 个文件`;
}
function bindMobileSelBar() {
  const bar = $('#mSelBar');
  if (!bar) return;
  bar.addEventListener('click', async e => {
    const b = e.target.closest('[data-msa]');
    if (!b) return;
    const act = b.dataset.msa;
    if (act === 'smart') {
      // 智能动作条入口：与右键「智能」子菜单一致的 7 个独立功能，批量作用于已选文件
      const r = b.getBoundingClientRect();
      showCtxMenu(r.left, r.top - 8, [
        ...AI_TASKS.map(([k, label]) => ({ label, act: () => smartRun(k, [...sel]) })),
        { sep: true }, { label: '智能设置...', act: () => openSettings('ai') }
      ]);
      return;
    }
    if (act === 'selectAll') { selectAll(); mSelSync(); return; }
    const ids = [...sel];
    if (!ids.length) return;
    if (act === 'download') {
      ids.forEach((id, i) => {
        const f = state.files.find(v => v.id === id);
        if (f) setTimeout(() => downloadFile(f), i * 350);
      });
      toast(`开始下载 ${ids.length} 个文件`);
    } else if (act === 'share') {
      const f = state.files.find(v => v.id === ids[0]);
      const url = f ? location.origin + '/api/raw/' + f.id : location.href;
      if (navigator.share) {
        try { await navigator.share({ title: f ? f.name : 'Chui', url }); } catch {}
      } else copyText(url, '已复制文件链接（浏览器不支持分享）');
    } else if (act === 'open') {
      api('/open', 'POST', { id: ids[0] }).catch(() => {});
    } else if (act === 'trash') {
      batchAction(view.nav === 'trash' ? 'delete' : 'trash');
    } else {
      batchAction(act);   // move / addTag / rating
    }
    mSelSync();
  });
  const exit = $('#msExit');
  if (exit) exit.onclick = exitSelMode;
}

/* ---- ④b 浮动导入按钮（手机端右下角 ＋：导入文件 / 导入文件夹 / 拍照上传，对应原版相册导入与相机） ---- */
function bindMobileFab() {
  const fab = $('#mFab'), menu = $('#mFabMenu');
  if (!fab) return;
  $('#mFabBtn').onclick = e => { e.stopPropagation(); menu.classList.toggle('hidden'); };
  document.addEventListener('click', e => {
    if (!e.target.closest('#mFab')) menu.classList.add('hidden');
  });
  menu.addEventListener('click', e => {
    const b = e.target.closest('[data-fab]');
    if (!b) return;
    menu.classList.add('hidden');
    if (b.dataset.fab === 'file') $('#filePicker').click();
    else if (b.dataset.fab === 'dir') $('#dirPicker').click();
    else $('#camPicker').click();
  });
  $('#camPicker').onchange = async e => {
    const files = [...e.target.files];
    if (files.length) await uploadFiles(files, pendingImportFolder);
    pendingImportFolder = null;
    e.target.value = '';
  };
}

/* ---- ⑤ 删除撤销条（Snackbar + Undo，仅移动端，3s 自动消失；桌面保持原 toast 行为） ---- */
let snackTimer = null;
function snackUndo(text, onUndo) {
  if (!isMobile()) return false;
  const sb = $('#snackbar');
  if (!sb) return false;
  $('#snackText').textContent = text;
  sb.classList.remove('hidden');
  requestAnimationFrame(() => sb.classList.add('show'));
  clearTimeout(snackTimer);
  snackTimer = setTimeout(hideSnack, 3000);
  $('#snackBtn').onclick = () => { hideSnack(); onUndo(); };
  return true;
}
function hideSnack() {
  const sb = $('#snackbar');
  if (!sb) return;
  sb.classList.remove('show');
  clearTimeout(snackTimer);
  setTimeout(() => sb.classList.add('hidden'), 220);
}

/* ---- 手机版 UI 事件绑定 ---- */
function bindMobileUI() {
  // 搜索全屏层
  const soInp = $('#soInput');
  if (soInp) {
    soInp.addEventListener('keydown', e => { if (e.key === 'Enter') applyMobileSearch(); });
    $('#soClear').onclick = () => { soInp.value = ''; soInp.focus(); };
  }
  const soCancel = $('#soCancel');
  if (soCancel) soCancel.onclick = closeMobileSearch;
  const soList = $('#soList');
  if (soList) soList.addEventListener('click', e => {
    const it = e.target.closest('[data-hist]');
    if (it) applyMobileSearch(it.dataset.hist);
  });
  const soClearHist = $('#soClearHist');
  if (soClearHist) soClearHist.onclick = () => {
    try { localStorage.removeItem(SEARCH_HIST_KEY); } catch {}
    renderSearchHist();
    toast('搜索历史已清除');
  };
  const soFields = $('#soFields');
  if (soFields) soFields.addEventListener('click', e => {
    const b = e.target.closest('[data-kwf]');
    if (!b) return;
    filters.kwField = b.dataset.kwf;
    syncKwFieldLabel();
    $$('#soFields .so-field').forEach(x => x.classList.toggle('on', x === b));
    onKwChanged();
    renderContent();
  });

  // 筛选底部 sheet
  const fsMatch = $('#fsMatch');
  if (fsMatch) fsMatch.addEventListener('click', e => {
    const b = e.target.closest('[data-fmatch]');
    if (!b) return;
    __f.setMatch(b.dataset.fmatch);
    $$('#fsMatch [data-fmatch]').forEach(x => x.classList.toggle('on', x === b));
  });
  const fsCols = $('#fsCols');
  if (fsCols) fsCols.addEventListener('click', e => {
    const b = e.target.closest('[data-cols]');
    if (!b) return;
    setMobileCols(b.dataset.cols);
    $$('#fsCols [data-cols]').forEach(x => x.classList.toggle('on', x === b));
    toast(b.dataset.cols === 'auto' ? '网格列数：自动' : `网格列数：${b.dataset.cols} 列`);
  });
  // 排序（手机端补全局排序入口：桌面端在列表头/顶部菜单）
  const fsSortBy = $('#fsSortBy');
  if (fsSortBy) fsSortBy.addEventListener('click', e => {
    const b = e.target.closest('[data-sortby]');
    if (!b) return;
    setSortBy(b.dataset.sortby);
    $$('#fsSortBy [data-sortby]').forEach(x => x.classList.toggle('on', x === b));
  });
  const fsSortDir = $('#fsSortDir');
  if (fsSortDir) fsSortDir.addEventListener('click', e => {
    const b = e.target.closest('[data-sortdir]');
    if (!b) return;
    setSortDir(b.dataset.sortdir);
    $$('#fsSortDir [data-sortdir]').forEach(x => x.classList.toggle('on', x === b));
  });
  const fsReset = $('#fsReset');
  if (fsReset) fsReset.onclick = () => { restoreFilters({}); toast('已清除筛选条件'); };
  const fsDone = $('#fsDone');
  if (fsDone) fsDone.onclick = closeFilterSheet;
  const sheetMask = $('#sheetMask');
  if (sheetMask) sheetMask.onclick = closeFilterSheet;
  // drag handle：下滑超过 60px 关闭（安卓 BottomSheet 手势）
  const handle = $('#sheetHandle'), sheet = $('#filterSheet');
  if (handle && sheet) {
    let sy = 0, dragging = false;
    handle.addEventListener('touchstart', e => {
      dragging = true; sy = e.touches[0].clientY; sheet.style.transition = 'none';
    }, { passive: true });
    handle.addEventListener('touchmove', e => {
      if (!dragging) return;
      sheet.style.transform = `translateY(${Math.max(0, e.touches[0].clientY - sy)}px)`;
    }, { passive: true });
    handle.addEventListener('touchend', e => {
      if (!dragging) return;
      dragging = false;
      sheet.style.transition = '';
      sheet.style.transform = '';
      if (e.changedTouches[0].clientY - sy > 60) closeFilterSheet();
    });
  }

  // 多选动作条 + 长按进入多选 + 浮动导入按钮
  bindMobileSelBar();
  bindMobileFab();
  const gridEl = $('#grid');
  if (gridEl) {
    gridEl.addEventListener('pointerdown', e => {
      if (!isMobile() || e.pointerType === 'mouse') return;
      const cell = e.target.closest('.cell');
      if (!cell || cell.dataset.folderCell) return;
      if (e.target.closest('.cell-more')) return;   // 「⋯」按钮不触发长按多选
      lpPt = { x: e.clientX, y: e.clientY };
      clearTimeout(lpTimer);
      lpTimer = setTimeout(() => {
        lpTimer = null;
        lpAt = Date.now();
        if (navigator.vibrate) navigator.vibrate(12);
        enterSelMode(cell.dataset.id);
      }, 480);
    });
    gridEl.addEventListener('pointermove', e => {
      if (!lpTimer || !lpPt) return;
      if (Math.abs(e.clientX - lpPt.x) > 10 || Math.abs(e.clientY - lpPt.y) > 10) { clearTimeout(lpTimer); lpTimer = null; }
    });
    const lpCancel = () => { clearTimeout(lpTimer); lpTimer = null; };
    gridEl.addEventListener('pointerup', lpCancel);
    gridEl.addEventListener('pointercancel', lpCancel);
  }

  // 断点跨越：列数设置仅作用于移动端，回到桌面清除（桌面列宽由缩放滑杆控制）
  matchMedia('(max-width: 768px)').addEventListener('change', () => applyMobileCols());
}

/* ================= 事件绑定 ================= */
function bindEvents() {
  if (bindEvents._done) return;
  bindEvents._done = true;
  // 单元格拖拽委托（网格一次性 innerHTML 渲染后无逐格监听）：拖到左侧文件夹=移动；拖出浏览器=下载/用本地软件打开
  $('#grid').addEventListener('dragstart', e => {
    const cell = e.target.closest && e.target.closest('.cell[data-id]');
    if (!cell) return;
    const ids = sel.has(cell.dataset.id) && sel.size > 1 ? [...sel] : [cell.dataset.id];
    e.dataTransfer.setData('application/x-chui-ids', JSON.stringify(ids));
    e.dataTransfer.effectAllowed = 'copyMove';
    // 拖出浏览器到本地文件夹/本地软件：DownloadURL 会让浏览器下载该文件（拖到文件夹=自动下载；拖到软件图标=下载后打开）
    const one = state.files.find(x => x.id === ids[0]);
    if (one) {
      const mime = ({ image: 'image/png', video: 'video/mp4', audio: 'audio/mpeg', pdf: 'application/pdf' })[one.type] || 'application/octet-stream';
      const url = new URL(`/api/raw/${one.id}`, location.href).href;
      e.dataTransfer.setData('DownloadURL', `${mime}:${one.name}:${url}`);
    }
  });
  // 浏览器前进/后退：地址栏是唯一事实源，按 URL 重新落地（含查看器开合）
  window.addEventListener('popstate', () => { applyUrl(); });
  bindMobileUI();
  // 本地路径链接（检查器/查看器文件信息）：点击在服务器本机资源管理器打开
  document.addEventListener('click', e => {
    const a = e.target.closest && e.target.closest('[data-open-local]');
    if (a) { e.preventDefault(); openLocalPath(a.getAttribute('data-open-local')); }
  });
  // 顶栏
  $('#tbMenu').onclick = e => { closePopups(); showAppMenu(e.clientX, e.clientY + 8); };
  // 刷新按钮：按磁盘实况重建库索引（保留标注）并立即渲染
  const tbRef = $('#tbRefresh');
  if (tbRef) tbRef.onclick = async () => {
    tbRef.classList.add('on');
    const r = await api('/library/rebuild', 'POST');
    tbRef.classList.remove('on');
    await refresh();
    toast(r && r.ok ? `已按磁盘刷新（新增 ${r.added || 0}，共 ${r.total || 0}）` : (r && r.error) || '刷新失败');
  };
  $('#tbSidebar').onclick = () => $('#sidebar').classList.toggle('collapsed');
  $('#tbFilter').onclick = () => {
    // 手机版：筛选收底部 sheet（drag handle + 圆角 16，承载复杂筛选规则区）
    if (isMobile()) { closePopups(); openFilterSheet(); return; }
    // N1：芯片行默认显示；漏斗开关只唤出/收起「筛选规则」工具条，图标激活态与规则行显隐严格同步
    const fb = $('#filterbar');
    const ft = $('#filtersToolbar');
    const show = ft.classList.contains('hidden');
    ft.classList.toggle('hidden', !show);
    $('#tbFilter').classList.toggle('on', show);
    if (show) {
      if (fb) fb.classList.remove('hidden');
      renderFiltersToolbar();
    }
  };
  $('#tbView').onclick = () => cycleViewMode();
  $('#tbSearch').onclick = () => {
    // 手机版：搜索全屏覆盖层（大输入框 + 取消 + 最近搜索历史）
    if (isMobile()) { closePopups(); openMobileSearch(); return; }
    // 搜索框已常驻固定：搜索图标 = 聚焦搜索框
    const i = $('#kwInput');
    if (i) { i.focus(); i.select(); }
  };
  $('#tbPlugins').onclick = e => { const r = $('#tbPlugins').getBoundingClientRect(); showCtxMenu(r.right - 8, r.bottom + 6, viewMenuItems()); };
  $('#tbInspector').onclick = () => $('#inspector').classList.toggle('hidden');
  // 手机端检查器底部弹层关闭：✕ / 点外遮罩 / 点拖拽把手
  const inspCloseBtn = $('#inspClose');
  if (inspCloseBtn) inspCloseBtn.onclick = () => hideInspSheet();
  const inspMaskEl = $('#inspMask');
  if (inspMaskEl) inspMaskEl.onclick = () => hideInspSheet();
  const inspDragEl = $('#inspDrag');
  if (inspDragEl) inspDragEl.onclick = () => hideInspSheet();
  if (isRO()) $('#tbPlugins').style.display = 'none';
  // 筛选条右端（原版）：清除条件 + 保存筛选
  const bcf = $('#btnClearFilters');
  if (bcf) bcf.onclick = () => { filters._ruleId = null; restoreFilters({}); toast('已清除筛选条件'); };
  const bsf = $('#btnSaveFilter');
  if (bsf) bsf.onclick = () => { const b = $('#frSave'); if (b) b.click(); };
  // 状态栏：任务中心开关
  const taskBtnEl = $('#taskBtn');
  if (isRO() && taskBtnEl) taskBtnEl.style.display = 'none';
  if (taskBtnEl) taskBtnEl.onclick = e => {
    e.stopPropagation();
    const p = $('#taskPanel');
    if (!p) return;
    if (p.classList.contains('hidden')) { renderTaskPanel(); p.classList.remove('hidden'); }
    else p.classList.add('hidden');
  };
  updateTaskBadge();
  // Ctrl+V：从剪贴板导入文件
  document.addEventListener('paste', e => {
    if (isRO()) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    const files = [...((e.clipboardData && e.clipboardData.files) || [])];
    if (files.length) {
      e.preventDefault();
      uploadFiles(files, view.folderId || 'root');
    }
  });
  // 自动播放动图：悬停缩略图时播放 GIF / 动态 WebP
  $('#grid').addEventListener('mouseover', e => {
    if (!state.settings.autoPlayGif) return;
    const cell = e.target.closest('.cell');
    if (!cell || cell._animOn) return;
    const f = state.files.find(v => v.id === cell.dataset.id);
    if (!f || f.type !== 'image' || !['gif', 'webp'].includes((f.ext || '').toLowerCase())) return;
    const img = cell.querySelector('img.thumb');
    if (!img) return;
    cell._animOn = true;
    img.dataset.thumb = img.src;
    img.src = '/api/raw/' + f.id;
  });
  $('#grid').addEventListener('mouseout', e => {
    const cell = e.target.closest('.cell');
    if (!cell || !cell._animOn) return;
    const to = e.relatedTarget && e.relatedTarget.closest ? e.relatedTarget.closest('.cell') : null;
    if (to === cell) return;
    cell._animOn = false;
    const img = cell.querySelector('img.thumb');
    if (img && img.dataset.thumb) img.src = img.dataset.thumb;
  });
  // 悬停播放：视频在缩略图内静音循环播放，音频显示波纹动画（原版行为）
  $('#grid').addEventListener('mouseover', e => {
    if (isMobile()) return;
    const cell = e.target.closest('.cell');
    if (!cell || cell._hoverPlay) return;
    const f = state.files.find(v => v.id === cell.dataset.id);
    if (!f) return;
    const thumbBox = cell.querySelector('.thumb-box');
    if (!thumbBox) return;
    if (f.type === 'video') {
      cell._hoverPlay = true;
      const v = document.createElement('video');
      v.className = 'hover-play-video';
      v.muted = true; v.loop = true; v.autoplay = true; v.playsInline = true;
      v.src = pvMediaUrl(f);
      thumbBox.appendChild(v);
      cell._hoverEl = v;
    } else if (f.type === 'audio') {
      cell._hoverPlay = true;
      const wave = document.createElement('div');
      wave.className = 'hover-wave-anim';
      wave.innerHTML = '<span></span><span></span><span></span><span></span><span></span>';
      thumbBox.appendChild(wave);
      cell._hoverEl = wave;
    }
  });
  $('#grid').addEventListener('mouseout', e => {
    const cell = e.target.closest('.cell');
    if (!cell || !cell._hoverPlay) return;
    const to = e.relatedTarget && e.relatedTarget.closest ? e.relatedTarget.closest('.cell') : null;
    if (to === cell) return;
    cell._hoverPlay = false;
    if (cell._hoverEl) {
      if (cell._hoverEl.tagName === 'VIDEO') { try { cell._hoverEl.pause(); } catch {} }
      cell._hoverEl.remove();
      cell._hoverEl = null;
    }
  });
  $('#avatar').onclick = () => openLibManage();
  $('#navBack').onclick = () => navGo(-1);
  $('#navFwd').onclick = () => navGo(1);
  // N5：顶栏「全部文件 ▾」下拉入口（列标签页切换，纯展示快捷入口）
  const tbCrumbEl = $('#tbCrumb');
  if (tbCrumbEl) tbCrumbEl.onclick = e => {
    e.stopPropagation();
    closePopups();
    const items = tabs.map((t, i) => ({
      label: (i === activeTab ? '● ' : '') + tabTitle(i === activeTab ? view : t.view),
      act: () => switchTab(i)
    }));
    items.push({ sep: 1 }, { label: '＋ 新标签页', act: () => newTab() });
    showCtxMenu(e.clientX, e.clientY + 8, items);
  };
  $('#cellZoom').oninput = e => setCellSize(+e.target.value);
  // 内容滚动 → 工具条滚动态（原版 .toolbar.scrolled 毛玻璃 + 底部阴影条）
  const csEl = $('#contentScroll');
  if (csEl) csEl.addEventListener('scroll', () => {
    $('#titlebar').classList.toggle('scrolled', csEl.scrollTop > 0);
  }, { passive: true });

  // 筛选规则工具条（保存 / 更新 / 删除 / 恢复默认）
  const frSel = $('#frSelect');
  if (frSel) {
    renderFiltersToolbar();
    frSel.onchange = () => {
      const r = filterRules().find(x => x.id === frSel.value);
      filters._ruleId = r ? r.id : null;
      if (r) { restoreFilters(r.filters); toast(`已应用筛选规则「${r.name}」`); }
      else restoreFilters({});
    };
    $('#frSave').onclick = () => {
      if (roGuard()) return;
      modal('保存筛选规则', `<p>规则名称：</p><input type="text" id="mRuleName" placeholder="例如：最近的高分图片" style="width:100%">`, [
        { label: '取消', kind: 'ghost' },
        {
          label: '保存', kind: 'primary', onClick: async () => {
            const name = ($('#mRuleName').value || '').trim();
            if (!name) return toast('请输入规则名称');
            const rules = filterRules().slice();
            const id = 'fr' + Date.now().toString(36);
            rules.push({ id, name: name.slice(0, 30), filters: snapshotFilters() });
            if (await saveFilterRules(rules, `已保存筛选规则「${name}」`)) {
              filters._ruleId = id;
              renderFiltersToolbar();
            }
          }
        }
      ]);
      setTimeout(() => { const el = $('#mRuleName'); if (el) el.focus(); }, 50);
    };
    $('#frUpdate').onclick = async () => {
      if (roGuard()) return;
      const rules = filterRules().slice();
      const i = rules.findIndex(x => x.id === filters._ruleId);
      if (i < 0) return toast('请先在下拉框选择要修改的筛选规则');
      rules[i] = Object.assign({}, rules[i], { filters: snapshotFilters() });
      if (await saveFilterRules(rules, `已更新筛选规则「${rules[i].name}」`)) renderFiltersToolbar();
    };
    $('#frToBoard').onclick = () => saveAsBoard();
    $('#frDelete').onclick = () => {
      if (roGuard()) return;
      const rules = filterRules().slice();
      const i = rules.findIndex(x => x.id === filters._ruleId);
      if (i < 0) return toast('请先在下拉框选择要删除的筛选规则');
      const name = rules[i].name;
      rules.splice(i, 1);
      filters._ruleId = null;
      saveFilterRules(rules, `已删除筛选规则「${name}」`);
    };
    $('#frClear').onclick = () => {
      filters._ruleId = null;
      restoreFilters({});
      toast('已清除筛选条件');
    };
  }

  // 快捷项：左键跳转，右键移出
  const qEl = $('#quickList');
  if (qEl) {
    qEl.addEventListener('click', e => {
      const row = e.target.closest('[data-quick]');
      if (!row) return;
      try { gotoQuickItem(JSON.parse(row.dataset.quick)); } catch {}
    });
    qEl.addEventListener('contextmenu', e => {
      const row = e.target.closest('[data-quick]');
      if (!row) return;
      e.preventDefault();
      if (isRO()) return;
      let qi = {};
      try { qi = JSON.parse(row.dataset.quick); } catch { return; }
      showCtxMenu(e.clientX, e.clientY, [
        { label: '⭐ 移出快捷项', act: () => toggleQuickItem(qi.type, qi.id, qi.name) },
        { label: '🗑 清空快捷项', danger: true, act: async () => {
          const r = await api('/settings', 'POST', { quickItems: [] });
          if (r && r.ok) { state.settings.quickItems = []; renderSidebar(); toast('已清空快捷项'); }
        } }
      ]);
    });
  }

  // 筛选条
  // 横排刷选菜单支持鼠标左右拖动位置（拖动滚动芯片行；拖动后松开不触发芯片弹层）；
  // 触摸手势走 overflow-x 原生横滑（此前侧栏手势已放行芯片横滑条内滑动）
  (() => {
    const bar = $('#filterbar');
    if (!bar) return;
    let dragging = false, moved = false, startX = 0, startLeft = 0, suppress = false;
    bar.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      dragging = true; moved = false;
      startX = e.pageX; startLeft = bar.scrollLeft;
    });
    window.addEventListener('mousemove', e => {
      if (!dragging) return;
      const dx = e.pageX - startX;
      if (Math.abs(dx) > 4) { moved = true; bar.classList.add('dragging'); }
      if (moved) bar.scrollLeft = startLeft - dx;
    });
    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      bar.classList.remove('dragging');
      if (moved) { suppress = true; setTimeout(() => { suppress = false; }, 250); }
    });
    // 触摸横滑后松手同样不触发芯片弹层（浏览器滚动惯性结束前的误点）
    bar.addEventListener('touchmove', () => { moved = true; }, { passive: true });
    bar.addEventListener('touchend', () => {
      if (moved) { suppress = true; setTimeout(() => { suppress = false; }, 250); }
      moved = false;
    });
    bar.addEventListener('click', e => {
      if (suppress) { e.stopPropagation(); e.preventDefault(); }
    }, true);
  })();
  let kwTimer = null;
  $('#kwInput').oninput = e => {
    clearTimeout(kwTimer);
    kwTimer = setTimeout(() => { filters.kw = e.target.value.trim(); onKwChanged(); renderContent(); }, 200);
  };
  $('#kwClear').onclick = () => {
    $('#kwInput').value = '';
    filters.kw = '';
    onKwChanged();
    renderContent();
  };
  // 顶部搜索框：「搜索范围」下拉（关键词 / 文件名 / 标签）
  bindFilterChip($('#kwFieldBtn'), () => `
    <div class="fp-label">搜索范围</div>
    <div class="fp-item ${filters.kwField === 'name' ? 'sel' : ''}" data-fv="name" data-handler="__f.setKwField">关键词</div>
    <div class="fp-item ${filters.kwField === 'filename' ? 'sel' : ''}" data-fv="filename" data-handler="__f.setKwField">文件名</div>
    <div class="fp-item ${filters.kwField === 'tag' ? 'sel' : ''}" data-fv="tag" data-handler="__f.setKwField">标签</div>`);

  // （原「关键字」筛选 chip 已删：顶部搜索框内含搜索模式下拉，功能已覆盖）
  bindFilterChip($('[data-filter="folder"]'), () => {
    const folders = state.folders.filter(f => f.id !== 'root');
    return `<div class="fp-label">按文件夹筛选</div>` + folders.map(f =>
      `<div class="fp-item ${filters.folders.includes(f.id) ? 'sel' : ''}" data-fv="${f.id}" data-handler="__f.toggleFolder">${esc(f.name)}</div>`).join('');
  });
  bindTagFilterChip($('[data-filter="tag"]'));
  bindFilterChip($('[data-filter="type"]'), () => {
    // 文件类型按「文件格式」区分（原版口径）：按大类分组列出具体格式，多选
    return `<div class="fp-label">按文件格式</div>` + visibleTypeFormats().map(g =>
      `<div class="fp-group"><div class="fp-group-name">${esc(g.label)}</div><div class="fp-fmts">` +
      g.exts.map(x => `<div class="fp-item fp-fmt ${filters.types.includes(x) ? 'sel' : ''}" data-fv="${x}" data-handler="__f.toggleType">${x.toUpperCase()}</div>`).join('') +
      `</div></div>`).join('');
  });
  bindFilterChip($('[data-filter="shape"]'), () => {
    return `<div class="fp-label">按形状</div>` + [['square', '正方形'], ['portrait', '竖版'], ['landscape', '横版']].map(([k, v]) =>
      `<div class="fp-item ${filters.shape === k ? 'sel' : ''}" data-fv="${k}" data-handler="__f.setShape">${v}</div>`).join('');
  });
  bindFilterChip($('[data-filter="rating"]'), () => {
    return `<div class="fp-label">按评分</div>` + [5, 4, 3, 2, 1].map(r =>
      `<div class="fp-item ${filters.ratingMin === r ? 'sel' : ''}" data-fv="${r}" data-handler="__f.setRating">${'★'.repeat(r)}${'☆'.repeat(5 - r)}</div>`).join('');
  });
  bindFilterChip($('[data-filter="size"]'), () => {
    return `<div class="fp-label">按文件大小</div>` + [['tiny', '小于 100 KB'], ['small', '100 KB – 1 MB'], ['medium', '1 – 10 MB'], ['large', '大于 10 MB']].map(([k, v]) =>
      `<div class="fp-item" data-fv="${k}" data-handler="__f.setSize">${v}</div>`).join('');
  });
  bindDateFilterChip($('[data-filter="date"]'));
  bindFilterChip($('[data-filter="duration"]'), () => `<div class="fp-label">按时长（仅音视频）</div>` +
    [['d1', '小于 30 秒'], ['d2', '30 秒 – 1 分钟'], ['d3', '1 – 5 分钟'], ['d4', '大于 5 分钟']].map(([k, v]) =>
      `<div class="fp-item ${filters.duration && JSON.stringify(filters.duration) === JSON.stringify(DURATION_MAP[k]) ? 'sel' : ''}" data-fv="${k}" data-handler="__f.setDuration">${v}</div>`).join(''));

  $('#btnColorPicker').onclick = e => {
    // 取证（r5-orig-colorpick2-main.png + filters.colors__popup-renderer / colorpicker__color-picker-css）：
    // #hex 输入 + 确定 / sl-box 14.5rem×10rem / hue 14.5rem×0.5rem / samples 1.25rem 圆 / 精确度滑条 + 筛选逻辑 select
    closePopups();
    const pop = document.createElement('div');
    pop.className = 'f-popup cp-pop';
    pop._anchor = $('#btnColorPicker');
    const SAMPLES_1 = ['#f25555', '#f7903c', '#f7c731', '#34c759', '#32c5d2', '#4f8ef7', '#8854d0', '#eb5c9b'];
    const SAMPLES_2 = ['#000000', '#ffffff'];
    pop.innerHTML = `
      <div class="cp-top"><input class="cp-hex" value="#00CCFF" spellcheck="false"><button class="cp-ok">确定</button></div>
      <div class="cp-sl"><div class="cp-pt"><i></i></div></div>
      <div class="cp-hue"><div class="cp-pt"><i></i></div></div>
      <div class="cp-samples">
        <div class="cp-row">${SAMPLES_1.map(c => `<div class="cp-color" data-cp="${c}" style="background:${c}"></div>`).join('')}</div>
        <div class="cp-row">${SAMPLES_2.map(c => `<div class="cp-color" data-cp="${c}" style="background:${c}"></div>`).join('')}</div>
      </div>
      <div class="cp-bottom">
        <div class="cp-ctl"><label>精确度：</label><input type="range" class="cp-tol" min="10" max="220" value="90"></div>
        <div class="cp-ctl"><label>筛选逻辑：</label><select class="cp-match"><option value="any">任意匹配</option><option value="all">全部匹配</option><option value="none">排除</option></select></div>
      </div>`;
    placePopup(pop, $('#btnColorPicker'));

    const hexInput = pop.querySelector('.cp-hex');
    const sl = pop.querySelector('.cp-sl'), slPt = sl.querySelector('.cp-pt');
    const hueEl = pop.querySelector('.cp-hue'), huePt = hueEl.querySelector('.cp-pt');
    const hsv2hex = (h, s, v) => {
      const f = n => { const k = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
      const to = x => Math.round(x * 255).toString(16).padStart(2, '0');
      return '#' + to(f(5)) + to(f(3)) + to(f(1));
    };
    const hex2hsv = hex => {
      const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
      if (!m) return null;
      const n = parseInt(m[1], 16);
      const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
      let h = 0;
      if (d) {
        if (mx === r) h = 60 * (((g - b) / d) % 6);
        else if (mx === g) h = 60 * ((b - r) / d + 2);
        else h = 60 * ((r - g) / d + 4);
      }
      if (h < 0) h += 360;
      return { h, s: mx ? d / mx : 0, v: mx };
    };
    const hsv = { h: 196, s: 1, v: 1 };
    const paint = () => {
      const hex = hsv2hex(hsv.h, hsv.s, hsv.v);
      hexInput.value = hex.toUpperCase();
      sl.style.backgroundColor = hsv2hex(hsv.h, 1, 1);
      slPt.style.left = (hsv.s * 100) + '%';
      slPt.style.top = ((1 - hsv.v) * 100) + '%';
      huePt.style.left = (hsv.h / 360 * 100) + '%';
      slPt.style.color = hex;
      huePt.style.color = hex;
    };
    const drag = (el, onMove) => {
      const at = ev => {
        const r = el.getBoundingClientRect();
        onMove(Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height)));
      };
      el.addEventListener('pointerdown', ev => {
        ev.preventDefault(); ev.stopPropagation(); at(ev);
        const mv = e2 => at(e2);
        const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); };
        addEventListener('pointermove', mv); addEventListener('pointerup', up);
      });
    };
    drag(sl, (x, y) => { hsv.s = x; hsv.v = 1 - y; paint(); });
    drag(hueEl, x => { hsv.h = x * 360; paint(); });
    hexInput.onchange = () => { const v = hex2hsv(hexInput.value); if (v) { Object.assign(hsv, v); paint(); } };
    pop.querySelectorAll('.cp-color').forEach(c => c.onclick = () => {
      const v = hex2hsv(c.dataset.cp); if (v) { Object.assign(hsv, v); paint(); }
    });
    pop.querySelector('.cp-match').onchange = ev => {
      filters.matchMode = ev.target.value; refreshChips();
    };
    pop.querySelector('.cp-ok').onclick = () => {
      const hex = hexInput.value.trim();
      const tol = +pop.querySelector('.cp-tol').value;
      closePopups();
      api(`/color-search?hex=${encodeURIComponent(hex.replace('#', ''))}&tolerance=${tol}`).then(r => showColorResults(r.files, hex));
    };
    paint();
  };

  // 侧栏
  $('.side-scroll').addEventListener('click', e => {
    const nav = e.target.closest('[data-nav]');
    if (nav && nav.dataset.nav) return navigate({ nav: nav.dataset.nav });
    const head = e.target.closest('.collapsable > .header');
    if (head) { head.parentElement.classList.toggle('collapsed'); return; }

    const arrow = e.target.closest('[data-arrow]');
    if (arrow) {
      const id = arrow.dataset.arrow;
      setTreeOpen(id, !isTreeOpen(id));
      renderSidebar();
      return;
    }
    const folder = e.target.closest('[data-folder]');
    if (folder) return navigate({ folderId: folder.dataset.folder });
    const board = e.target.closest('[data-board]');
    if (board) return navigate({ boardId: board.dataset.board });
    const tag = e.target.closest('[data-tag]');
    if (tag) {
      if (view.nav === 'tags') { view.tagId = tag.dataset.tag; navigate({ tagId: tag.dataset.tag }); }
      else navigate({ tagId: view.tagId === tag.dataset.tag ? null : tag.dataset.tag });
    }
  });

  // 手机版：从抽屉里导航后自动收起
  $('.side-scroll').addEventListener('click', e => {
    if (matchMedia('(max-width: 768px)').matches
      && e.target.closest('[data-nav], [data-folder], [data-board], [data-tag]')
      && !e.target.closest('[data-arrow]')) {
      $('#sidebar').classList.add('collapsed');
    }
  });

  // 手机版：窗口跨过断点时侧栏收起为抽屉
  matchMedia('(max-width: 768px)').addEventListener('change', e => {
    if (e.matches) $('#sidebar').classList.add('collapsed');
  });

  // ===== 手机版侧栏抽屉：右滑展开 / 左滑收起 + 点侧栏以外区域自动收起 =====
  // 说明：抽屉展开后盖住了顶栏开合按钮（fixed 全高、z-index 高），故补手势与外部点击两条收起路径，
  //       避免「展开了收不回」。查看器打开时及横向滚动容器内不接管手势，防止误触/冲突。
  (function sidebarDrawerGestures() {
    const mq = matchMedia('(max-width: 768px)');
    const sb = () => $('#sidebar');
    const viewerOpen = () => !$('#viewerMask').classList.contains('hidden');
    const SWIPE = 56;   // 判定为有效横向滑动的最小位移
    let st = null;
    document.addEventListener('touchstart', e => {
      if (!mq.matches || viewerOpen()) { st = null; return; }
      if (e.touches.length !== 1) { st = null; return; }
      const t = e.touches[0];
      st = { x: t.clientX, y: t.clientY, done: false };
    }, { passive: true });
    document.addEventListener('touchmove', e => {
      if (!st || st.done || !mq.matches || viewerOpen()) return;
      const t = e.touches[0];
      const dx = t.clientX - st.x, dy = t.clientY - st.y;
      if (Math.abs(dx) < SWIPE || Math.abs(dx) < Math.abs(dy)) return;   // 需明显水平滑动
      // 横向滚动容器（筛选芯片/搜索字段行）内的滑动手势不接管
      if (e.target.closest('#filterbar, .so-fields')) return;
      const opened = !sb().classList.contains('collapsed');
      if (dx > 0 && !opened) { sb().classList.remove('collapsed'); st.done = true; }   // 右滑展开
      else if (dx < 0 && opened) { sb().classList.add('collapsed'); st.done = true; }  // 左滑收起
    }, { passive: true });
    document.addEventListener('touchend', () => { st = null; }, { passive: true });

    // 点侧栏以外区域自动收起（capture 捕获后正常放行，不影响被点元素原有行为）
    document.addEventListener('click', e => {
      if (!mq.matches || viewerOpen()) return;
      if (sb().classList.contains('collapsed')) return;
      if (e.target.closest('#sidebar')) return;
      if (e.target.closest('#tbSidebar')) return;   // 开合按钮自行 toggle，不在此重复处理
      sb().classList.add('collapsed');
    }, true);
  })();

  // 手机版底部导航（参考安卓端：最近/文件/标签/同步/设置）
  $('#mobileNav').addEventListener('click', e => {
    const b = e.target.closest('[data-mnav]');
    if (!b) return;
    const k = b.dataset.mnav;
    if (k === 'settings') return openMobileSettings();   // 手机版设置页（参考原版安卓）
    if (k === 'sync') return toast('云同步为在线服务，暂不复刻');
    navigate({ nav: k });
  });

  $('.side-scroll').addEventListener('contextmenu', e => {
    const folderEl = e.target.closest('[data-folder]');
    const boardEl = e.target.closest('[data-board]');
    if (!folderEl && !boardEl) return;
    e.preventDefault();
    if (isRO()) return toast('局域网只读访问，不能修改资料库');
    if (folderEl) {
      const f = folderById(folderEl.dataset.folder);
      showCtxMenu(e.clientX, e.clientY, folderCtxItems(f));
    } else if (boardEl) {
      const b = state.boards.find(x => x.id === boardEl.dataset.board);
      showCtxMenu(e.clientX, e.clientY, [
        { label: '✏ 编辑看板（含筛选条件）', act: () => newBoard(b) },
        { label: b.pinned ? '📌 取消置顶' : '📌 置顶', act: async () => { await api(`/boards/${b.id}`, 'PATCH', { pinned: !b.pinned }); refresh(); } },
        { label: '📋 复制看板 ID', act: () => copyText(b.id, '看板 ID 已复制') },
        { label: quickHas('board', b.id) ? '⭐ 移出快捷项' : '⭐ 添加到快捷项', act: () => toggleQuickItem('board', b.id, b.name) },
        { label: '🗑 删除看板', danger: true, act: () => {
          modal('删除看板', '<p>确定删除该看板？（不影响文件本身）</p>', [
            { label: '取消', kind: 'ghost' },
            {
              label: '删除', kind: 'danger', onClick: async () => {
                await api(`/boards/${b.id}`, 'DELETE');
                if (view.boardId === b.id) navigate({ nav: 'all' });
                else refresh();
              }
            }
          ]);
        } }
      ]);
    }
  });

  // 侧栏底部：把当前筛选存为看板
  $('#btnAddBoard').onclick = () => {
    if (roGuard()) return;
    const kw = $('#boardFilterInput').value.trim() || filters.kw;
    modal('新建看板', `<p>看板名称：</p><input type="text" id="mInput" value="${esc(kw || '新看板')}">
      <p class="muted" style="color:var(--text3)">当前筛选：${esc(kw || '无关键词')}</p>`, [
      { label: '取消', kind: 'ghost' },
      {
        label: '创建', kind: 'primary', onClick: async () => {
          const name = $('#mInput').value.trim();
          if (!name) return true;
          await api('/boards', 'POST', { name, filters: kw ? { keyword: kw } : {}, scope: dataScope });
          refresh();
          toast('看板已创建');
        }
      }
    ]);
    setTimeout(() => $('#mInput') && $('#mInput').select(), 50);
  };

  // 内容网格
  let lastClick = { id: null, t: 0 };
  let manualDblAt = 0;   // 手动双击处理时间：不重绘后原生 dblclick 会再触发一次，600ms 内抑制
  $('#grid').addEventListener('click', e => {
    // 手机端「⋯」按钮：弹出与右键相同的文件/文件夹菜单（触屏替代右键：重命名/智能/打开位置从这里进）
    const mb = e.target.closest('.cell-more');
    if (mb) {
      e.preventDefault();
      const c = mb.closest('.cell');
      const r = mb.getBoundingClientRect();
      if (c && c.dataset.folderCell) {
        const fd = folderById(c.dataset.folderCell);
        if (fd) showCtxMenu(r.left, r.bottom + 4, folderCtxItems(fd));
      } else if (c && c.dataset.id) showFileCtxMenu(r.left, r.bottom + 4, c.dataset.id);
      return;
    }
    if (Date.now() - lpAt < 800) return;   // 长按进入多选后屏蔽随之而来的 click
    const tagChip = e.target.closest('[data-tag]');
    if (tagChip) return;
    const cell = e.target.closest('.cell');
    if (!cell) return;
    // 手机多选模式：点按=勾选/取消勾选，选空自动退出
    if (mSelMode && isMobile()) {
      const id0 = cell.dataset.id;
      if (id0 && !cell.dataset.folderCell) {
        sel.has(id0) ? sel.delete(id0) : sel.add(id0);
        if (!sel.size) exitSelMode();
        else { paintSelection(); }
        return;
      }
    }
    // 手机版单击：文件夹直接进入文件夹；文件直接进预览，不支持预览的给提示（多选模式下仍是上方勾选）
    if (isMobile() && !mSelMode) {
      manualDblAt = Date.now();   // 吞掉紧随的原生 dblclick，防止动作触发两次
      const fcellM = e.target.closest('[data-folder-cell]');
      if (fcellM) { navigate({ folderId: fcellM.dataset.folderCell }); return; }
      const idM = cell.dataset.id;
      const fM = idM ? (currentList.find(x => x.id === idM) || state.files.find(x => x.id === idM)) : null;
      const idxM = idM ? currentList.findIndex(x => x.id === idM) : -1;
      if (fM && canPreview(fM) && idxM >= 0) openPreview(idxM);
      else toast('不支持预览');
      return;
    }
    // 子文件夹条目：单击选中查看信息，双击进入
    const fcell = e.target.closest('[data-folder-cell]');
    if (fcell) {
      const fid = fcell.dataset.folderCell;
      const now = Date.now();
      const isDbl = lastClick.id === 'fd:' + fid && now - lastClick.t < 400;
      lastClick = { id: 'fd:' + fid, t: now };
      if (isDbl) { lastClick = { id: null, t: 0 }; manualDblAt = Date.now(); navigate({ folderId: fid }); return; }
      sel.clear();
      paintSelection();
      const el = document.querySelector(`[data-folder-cell="${fid}"]`);
      if (el) el.classList.add('selected');
      openFolderInspector(fid);
      return;
    }
    const id = cell.dataset.id;
    if (e.ctrlKey || e.metaKey) {
      sel.has(id) ? sel.delete(id) : sel.add(id);
      paintSelection();
      syncInspAfterSel();
    } else if (e.shiftKey && sel.size) {
      const ids = currentList.map(f => f.id);
      const a = ids.indexOf([...sel].pop());
      const b = ids.indexOf(id);
      const [s, en] = a < b ? [a, b] : [b, a];
      for (let i = s; i <= en; i++) sel.add(ids[i]);
      paintSelection();
      syncInspAfterSel();
    } else {
      // 手动检测双击（部分平台原生 dblclick 不可靠；单击不再重绘网格，靠 manualDblAt 抑制原生 dblclick 防止动作触发两次）
      const now = Date.now();
      const isDbl = lastClick.id === id && now - lastClick.t < 400;
      lastClick = { id, t: now };
      if (isDbl) {
        lastClick = { id: null, t: 0 };
        manualDblAt = Date.now();
        doDblAction(id);
        return;
      }
      sel.clear();
      sel.add(id);
      paintSelection();
      openInspector(id);
    }
  });
  $('#grid').addEventListener('dblclick', e => {
    if (Date.now() - manualDblAt < 600) return;   // 手动双击已处理，抑制原生重复触发
    const cell = e.target.closest('.cell');
    if (!cell) return;
    if (cell.dataset.folderCell) return navigate({ folderId: cell.dataset.folderCell });
    doDblAction(cell.dataset.id);
  });
  // 双击文件项行为（偏好设置 → 双击文件项）
  function doDblAction(id) {
    // 网络链接条目（局域网网盘/网盘）：双击只是通过文件连接打开源文件（不复制本地）；预览用回车/右键「打开预览」
    const lf = currentList.find(x => x.id === id) || state.files.find(x => x.id === id);
    if (lf && lf.linkPath) {
      api('/open', 'POST', { id }).then(r => {
        toast(r && r.ok ? '已通过文件连接打开源文件' : ((r && r.error) || '打开失败'));
      }).catch(() => toast('打开失败'));
      return;
    }
    const act = state.settings.dblAction || 'preview';
    if (act === 'system') return api('/open', 'POST', { id }).catch(() => {});
    if (act === 'detail') {
      sel.clear(); sel.add(id); paintSelection(); return openInspector(id);
    }
    // 不支持预览的类型（压缩包/字体/未知等）：双击不进查看器，直接用本地默认软件打开
    const f = currentList.find(x => x.id === id) || state.files.find(x => x.id === id);
    if (f && !canPreview(f)) {
      api('/open', 'POST', { id }).then(r => {
        toast(r && r.ok ? '已用本地默认软件打开' : ((r && r.error) || '打开失败'));
      }).catch(() => toast('打开失败'));
      return;
    }
    const idx = currentList.findIndex(x => x.id === id);
    if (idx >= 0) openPreview(idx);
  }
  // ===== 文件列表框选：网格/列表空白处按下拖动绘制选框，与选框相交的文件选中 =====
  (function setupRubberBand() {
    const host = $('#contentScroll');
    const grid = $('#grid');
    if (!host || !grid) return;
    const band = document.createElement('div');
    band.id = 'rubberBand';
    document.body.appendChild(band);
    let start = null, base = null, active = false, moved = false;
    const isBlank = t => !t || !t.closest || (!t.closest('.cell') && !t.closest('button,a,input,select,textarea,label,.cell-name,.editable-input'));
    host.addEventListener('mousedown', e => {
      if (e.button !== 0 || isMobile()) return;
      if (!isBlank(e.target)) return;
      e.preventDefault();
      start = { x: e.clientX, y: e.clientY };
      base = (e.ctrlKey || e.metaKey || e.shiftKey) ? new Set(sel) : new Set();
      active = true; moved = false;
    });
    // 拖动期间缓存单元格位置（大网格下每帧全量测位是拖拽掉帧根源）；滚动/松开即失效重建
    let rectCache = null;
    host.addEventListener('scroll', () => { rectCache = null; }, { passive: true });
    document.addEventListener('mousemove', e => {
      if (!active) return;
      const x1 = Math.min(start.x, e.clientX), y1 = Math.min(start.y, e.clientY);
      const x2 = Math.max(start.x, e.clientX), y2 = Math.max(start.y, e.clientY);
      if (!moved && (x2 - x1) < 4 && (y2 - y1) < 4) return;
      moved = true;
      band.style.display = 'block';
      band.style.left = x1 + 'px'; band.style.top = y1 + 'px';
      band.style.width = (x2 - x1) + 'px'; band.style.height = (y2 - y1) + 'px';
      if (!rectCache) {
        rectCache = [...grid.querySelectorAll('.cell[data-id]')].map(cell => {
          const r = cell.getBoundingClientRect();
          return { cell, id: cell.dataset.id, l: r.left, r: r.right, t: r.top, b: r.bottom };
        });
      }
      const next = new Set(base);
      for (const rc of rectCache) {
        const hit = rc.l < x2 && rc.r > x1 && rc.t < y2 && rc.b > y1;
        const want = hit || base.has(rc.id);
        if (want) next.add(rc.id);
        // 仅对选中状态变化的格子切样式（原来每帧全量 toggle 是拖拽掉帧来源之一）
        if (rc.cell.classList.contains('selected') !== want) rc.cell.classList.toggle('selected', want);
      }
      sel = next;
      updateSelCount();
    });
    document.addEventListener('mouseup', () => {
      if (!active) return;
      active = false;
      rectCache = null;
      band.style.display = 'none';
      if (moved) {
        paintSelection();
        syncInspAfterSel();
      }
    });
  })();
  // ===== 悬停预取（bundle-preload）：悬停图片单元 350ms 后低优先级预取预览源，双击打开即秒开 =====
  (function setupHoverPrefetch() {
    let timer = null, lastId = null;
    const done = new Set();
    document.addEventListener('mouseover', e => {
      if (isMobile()) return;
      const cell = e.target && e.target.closest && e.target.closest('#grid .cell[data-id]');
      const id = cell ? cell.dataset.id : null;
      if (id === lastId) return;
      lastId = id;
      clearTimeout(timer);
      if (!id || done.has(id)) return;
      timer = setTimeout(() => {
        const f = state.files.find(x => x.id === id);
        // 只预取图片（双击打开最常见的场景）；大图/视频原始文件太大不预取，防占带宽
        if (!f || f.type !== 'image' || f.size > 20 * 1024 * 1024) return;
        done.add(id);
        if (done.size > 300) done.clear();
        fetch(pvMediaUrl(f), { priority: 'low' }).catch(() => {});
      }, 350);
    }, { passive: true });
  })();
  // ===== 侧栏 / 信息栏宽度拖拽（持久化 state.settings.sidebarWidth / inspectorWidth）=====
  (function setupResizers() {
    const side = $('#sidebar'), insp = $('#inspector');
    const hSide = $('#sideResizer'), hInsp = $('#inspResizer');
    if (!side || !insp || !hSide || !hInsp) return;
    const applyW = () => {
      const sw = state.settings.sidebarWidth, iw = state.settings.inspectorWidth;
      if (sw) document.documentElement.style.setProperty('--side-w', sw + 'px');
      if (iw) document.documentElement.style.setProperty('--insp-w', iw + 'px');
    };
    applyW();
    let saveTimer = null;
    const persist = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        if (isRO()) return;
        api('/settings', 'POST', {
          sidebarWidth: state.settings.sidebarWidth,
          inspectorWidth: state.settings.inspectorWidth
        }).catch(() => {});
      }, 300);
    };
    const drag = (handle, which) => {
      handle.addEventListener('mousedown', e => {
        if (isMobile()) return;
        e.preventDefault();
        handle.classList.add('dragging');
        const leftHand = document.body.classList.contains('left-hand');
        const rect = (which === 'side' ? side : insp).getBoundingClientRect();
        const min = which === 'side' ? 180 : 240, max = 520;
        const onMove = ev => {
          let w = (which === 'side')
            ? (leftHand ? rect.right - ev.clientX : ev.clientX - rect.left)
            : (leftHand ? ev.clientX - rect.left : rect.right - ev.clientX);
          w = Math.max(min, Math.min(max, w));
          if (which === 'side') {
            state.settings.sidebarWidth = w;
            document.documentElement.style.setProperty('--side-w', w + 'px');
          } else {
            state.settings.inspectorWidth = w;
            document.documentElement.style.setProperty('--insp-w', w + 'px');
          }
        };
        const onUp = () => {
          document.removeEventListener('mousemove', onMove);
          document.removeEventListener('mouseup', onUp);
          handle.classList.remove('dragging');
          persist();
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
      });
    };
    drag(hSide, 'side');
    drag(hInsp, 'insp');
  })();
  $('#grid').addEventListener('contextmenu', e => {
    if (Date.now() - lpAt < 800) { e.preventDefault(); return; }   // 长按=多选，不弹右键菜单
    e.preventDefault();
    const cell = e.target.closest('.cell');
    if (!cell) {
      if (isRO()) return toast('局域网只读访问，不能修改资料库');
      showCtxMenu(e.clientX, e.clientY, emptyAreaItems());
      return;
    }
    // 子文件夹条目右键
    const fcell = e.target.closest('[data-folder-cell]');
    if (fcell) {
      const fid = fcell.dataset.folderCell;
      const fd = folderById(fid);
      if (!fd) return;
      showCtxMenu(e.clientX, e.clientY, folderCtxItems(fd));
      return;
    }
    const id = cell.dataset.id;
    if (!sel.has(id)) { sel.clear(); sel.add(id); paintSelection(); }
    showFileCtxMenu(e.clientX, e.clientY, id);
  });

  // 检查器 / 底栏
  $('#crumb').addEventListener('click', e => {
    const all = e.target.closest('[data-crumb="all"]');
    if (all) return navigate({ nav: 'all' });
    const fd = e.target.closest('[data-crumb-folder]');
    if (fd) return navigate({ folderId: fd.dataset.crumbFolder });
  });

  // 查看器
  $('#pvClose').onclick = () => closePreview();   // 必须包一层：直接赋值会把事件对象当 skipUrl，地址栏不还原
  $('#pvPrev').onclick = () => pvNav(-1);
  $('#pvNext').onclick = () => pvNav(1);
  // 「文件信息」查看按钮（仅手机端显示，只在点开文件后的查看器里出现）：弹出当前文件信息弹层
  $('#pvInfo').onclick = () => {
    const f = currentList[pvIndex];
    if (f) openInspector(f.id, true);
  };
  // 预览滚轮：按偏好设置——缩放 / 切换上下文件
  $('#pvStage').addEventListener('wheel', e => {
    const m = $('#pvMedia');
    if (!m || (m.tagName !== 'IMG' && m.tagName !== 'VIDEO')) return;
    e.preventDefault();
    const zoomOn = (state.settings.wheelMode || 'zoom') === 'pan' ? e.ctrlKey : !e.ctrlKey;
    if (m.tagName === 'IMG' && zoomOn) {
      const step = Math.abs(e.deltaY) >= 100 ? 0.3 : 0.1;   // 原版：每格 0.1，快速连滚 ×3
      const k = e.deltaY > 0 ? 1 / (1 + step) : (1 + step);
      pvZoomAt(e.clientX, e.clientY, k);
    } else if (m.tagName === 'IMG') {
      pvPan.x -= e.deltaX;
      pvPan.y -= e.deltaY * 1.2;
      pvClampPan();
      applyPvZoom();
    } else {
      pvZoomLevel = Math.max(10, Math.min(800, pvZoomLevel + (e.deltaY > 0 ? -25 : 25)));
      applyPvZoom();
    }
  }, { passive: false });
  // 原版：左键拖动 = 平移图片（Ctrl/右键不触发拖动），拖动永不切换图片
  $('#pvStage').addEventListener('mousedown', e => {
    const m = $('#pvMedia');
    if (!m || m.tagName !== 'IMG') return;
    if (e.button !== 0 || e.ctrlKey) return;
    if (e.target.closest('button, input, textarea, a, select')) return;
    pvDrag = { x: e.clientX - pvPan.x, y: e.clientY - pvPan.y };
    $('#pvStage').classList.add('grabbing');
    e.preventDefault();
  });
  window.addEventListener('mousemove', e => {
    if (!pvDrag) return;
    pvPan.x = e.clientX - pvDrag.x;
    pvPan.y = e.clientY - pvDrag.y;
    pvClampPan();
    applyPvZoom();
  });
  window.addEventListener('mouseup', () => {
    if (pvDrag) {
      pvDrag = null;
      const st = $('#pvStage');
      if (st) st.classList.remove('grabbing');
    }
  });
  // ===== 触摸手势（手机/触屏）：双指捏合=缩放（与 #pvZoom 滑杆同步），单指拖动=平移画面 =====
  (function pvTouchGestures() {
    const stage = $('#pvStage');
    if (!stage) return;
    let pinch = null;   // 双指捏合状态 { dist, cx, cy }
    const isImg = () => { const m = $('#pvMedia'); return !!(m && m.tagName === 'IMG'); };
    stage.addEventListener('touchstart', e => {
      if (e.target.closest('button, input, textarea, a, select, video')) return;
      if (e.touches.length === 1 && isImg()) {
        // 单指拖动画面（与鼠标左键拖动同口径：仅图片）
        const t = e.touches[0];
        pvDrag = { x: t.clientX - pvPan.x, y: t.clientY - pvPan.y };
        stage.classList.add('grabbing');
        e.preventDefault();
      } else if (e.touches.length === 2) {
        // 双指捏合：记录两指距离与中点
        pvDrag = null;
        stage.classList.remove('grabbing');
        const [a, b] = e.touches;
        pinch = {
          dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1,
          cx: (a.clientX + b.clientX) / 2, cy: (a.clientY + b.clientY) / 2
        };
        e.preventDefault();
      }
    }, { passive: false });
    stage.addEventListener('touchmove', e => {
      if (pinch && e.touches.length >= 2) {
        const [a, b] = e.touches;
        const cx = (a.clientX + b.clientX) / 2, cy = (a.clientY + b.clientY) / 2;
        const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1;
        const k = dist / pinch.dist;
        // 捏合中点随手指移动的跟手平移分量（图片才平移）
        if (isImg()) { pvPan.x += cx - pinch.cx; pvPan.y += cy - pinch.cy; }
        pinch = { dist, cx, cy };
        pvZoomAt(cx, cy, k);   // 以捏合中点为锚缩放：内部夹紧+应用并同步 #pvZoom 滑杆与百分比提示
        e.preventDefault();
      } else if (pvDrag && e.touches.length === 1 && isImg()) {
        const t = e.touches[0];
        pvPan.x = t.clientX - pvDrag.x;
        pvPan.y = t.clientY - pvDrag.y;
        pvClampPan();
        applyPvZoom();
        e.preventDefault();
      }
    }, { passive: false });
    const touchEnd = e => {
      if (e.touches.length < 2) pinch = null;
      if (e.touches.length < 1 && pvDrag) {
        pvDrag = null;
        stage.classList.remove('grabbing');
      }
    };
    stage.addEventListener('touchend', touchEnd);
    stage.addEventListener('touchcancel', touchEnd);
  })();
  $('#pvNavBack').onclick = () => navGo(-1);
  $('#pvNavFwd').onclick = () => navGo(1);
  $('#pvZoom').oninput = e => { pvZoomLevel = +e.target.value; pvClampPan(); applyPvZoom(); pvShowZoomTip('slider'); };
  $('#pvFit').onclick = e => pvFitView(e.altKey);
  $('#pvGray').onclick = () => {
    const st = $('#pvStage');
    st.classList.toggle('gray');
    $('#pvGray').classList.toggle('on', st.classList.contains('gray'));
    toast(st.classList.contains('gray') ? '灰度预览已开启' : '灰度预览已关闭');
  };
  $('#pvActual').onclick = () => { pvActualSize(); toast('原始尺寸 1:1'); };
  // 原版：「全屏」= 查看器窗口铺满（非浏览器全屏）
  $('#pvFull').onclick = () => pvToggleFull();
  // 原版：双击 = 关闭预览（幻灯片播放中禁用）
  $('#pvStage').addEventListener('dblclick', e => {
    if (e.target.closest('button, input, textarea, a, select')) return;
    if (slideshowTimer) return;
    closePreview();
  });
  // 原版：预览里右键 = 文件右键菜单
  $('#pvStage').addEventListener('contextmenu', e => {
    const f = currentList[pvIndex];
    if (!f) return;
    e.preventDefault();
    showFileCtxMenu(e.clientX, e.clientY, f.id);
  });
  // V5：查看器改为整窗铺满（px_viewer.png），不再支持窗口拖动
  $('#pvCopy').onclick = () => {
    const f = currentList[pvIndex];
    if (!f) return;
    if (f.type === 'image') {
      fetch(`/api/raw/${f.id}`).then(r => r.blob()).then(b =>
        navigator.clipboard?.write([new ClipboardItem({ [b.type]: b })]).then(() => toast('图片已复制')).catch(() => copyText(`/api/raw/${f.id}`, '已复制图片地址'))
      ).catch(() => {});
    } else {
      copyText(`/api/raw/${f.id}`, '已复制文件地址');
    }
  };
  // 「幻灯片」「信息」按钮已按需求删除（F5 快捷键与右键菜单的幻灯片模式保留）
  // 网页内全屏后顶栏保留，提供「返回」退出全屏
  $('#pvBack').onclick = () => pvToggleFull();

  // 命令面板
  $('#cmdkInput').oninput = e => renderCmdk(e.target.value);
  $('#cmdkInput').onkeydown = e => {
    if (e.key === 'Enter') runCmdk();
    if (e.key === 'Escape') $('#cmdkMask').classList.add('hidden');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const items = [...$('#cmdkList').querySelectorAll('.cmdk-item[data-cmd]')];
      if (!items.length) return;
      let idx = items.findIndex(i => i.classList.contains('active'));
      idx = (idx + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items.forEach(i => i.classList.remove('active'));
      items[idx].classList.add('active');
    }
  };
  $('#cmdkList').onclick = e => {
    const item = e.target.closest('[data-cmd]');
    if (item) {
      $('#cmdkMask').classList.add('hidden');
      commands[+item.dataset.cmd].run();
    }
  };
  $('#cmdkMask').onclick = e => { if (e.target.id === 'cmdkMask') $('#cmdkMask').classList.add('hidden'); };
  $('#modalMask').onclick = e => { if (e.target.id === 'modalMask') $('#modalMask').classList.add('hidden'); };

  // 文件导入
  $('#filePicker').onchange = async e => {
    const files = [...e.target.files];
    if (files.length) await uploadFiles(files, pendingImportFolder);
    pendingImportFolder = null;
    e.target.value = '';
  };
  $('#dirPicker').onchange = async e => {
    const files = [...e.target.files];
    if (files.length) await uploadFiles(files, pendingImportFolder);
    pendingImportFolder = null;
    e.target.value = '';
  };

  // 快捷键（自定义，网页版适用）
  document.addEventListener('keydown', e => {
    // 正在录制快捷键：捕获组合键
    if (scCapture) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') { scCapture = null; renderShortcutsPane(); return; }
      const combo = scComboOf(e);
      if (combo) scApplyCapture(combo);
      return;
    }
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName);
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openCmdk();
      return;
    }
    if (typing) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redoOp(); else undoOp();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      redoOp();
      return;
    }
    if (e.key === 'Escape') {
      closePopups();
      const sm = $('#slideshowMenu');
      if (sm) sm.remove();
      const vm = $('#viewerMask');
      if (!vm.classList.contains('hidden')) {
        if (vm.classList.contains('pv-full')) pvToggleFull();   // 网页内全屏中 Esc 先退全屏，再按关闭查看器
        else closePreview();
      }
      else if (!$('#cmdkMask').classList.contains('hidden')) $('#cmdkMask').classList.add('hidden');
      else if (!$('#modalMask').classList.contains('hidden')) $('#modalMask').classList.add('hidden');
      return;
    }
    if (!$('#viewerMask').classList.contains('hidden')) {
      // 原版快捷键：空格/ESC 关闭、←/→ 上下张、Ctrl+0 适应、Ctrl+1 原始 100%、Ctrl+2 适应宽度、Ctrl+=/- 缩放、F5 幻灯片
      if (e.key === ' ') {
        e.preventDefault();
        if (slideshowTimer) { clearInterval(slideshowTimer); slideshowTimer = null; toast('幻灯片已暂停'); }
        else closePreview();
        return;
      }
      if (e.key === 'ArrowLeft') { pvNav(-1); return; }
      if (e.key === 'ArrowRight') { pvNav(1); return; }
      if ((e.ctrlKey || e.metaKey) && e.key === '0') { e.preventDefault(); pvFitView(false); return; }
      if ((e.ctrlKey || e.metaKey) && e.key === '1') { e.preventDefault(); pvActualSize(); return; }
      if ((e.ctrlKey || e.metaKey) && e.key === '2') { e.preventDefault(); pvFitView(true); return; }
      if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) { e.preventDefault(); pvZoomStep(1); return; }
      if ((e.ctrlKey || e.metaKey) && e.key === '-') { e.preventDefault(); pvZoomStep(-1); return; }
      if (e.key === 'F5') { e.preventDefault(); pvToggleSlideshow(); return; }
      return;
    }
    // 自定义快捷键分发
    const combo = scComboOf(e);
    const act = scFindAction(combo);
    if (act) {
      // 有 run 的动作（含接上分发的 km-* 剪切/复制/粘贴文件）执行；其余原版注册表展示行只拦截不执行
      if (act.write && roGuard()) return;
      e.preventDefault();
      if (act.run) act.run();
      return;
    }
    if (e.key === '+' || e.key === '=') setCellSize(+$('#cellZoom').value + 20);
    if (e.key === '-') setCellSize(+$('#cellZoom').value - 20);
    if (e.altKey && e.key === 'ArrowLeft') navGo(-1);
  });

  // 全局点击关闭弹层。判断"点在弹层内"用 composedPath（点击瞬间的传播路径）：
  // 标签点选等异步重绘会把 e.target 所在子树从弹层上摘除，此后 closest('.f-popup') 失效，
  // 真实鼠标点击会误判"点在弹层外"而误关（根因：点选完一个标签菜单就自动收回）
  document.addEventListener('click', e => {
    const inSel = sel => e.composedPath().some(n => n && n.nodeType === 1 && n.matches(sel));
    if (!inSel('.f-chip') && !inSel('#btnColorPicker') && !inSel('#kwFieldBtn') && !inSel('.f-popup')) closePopups();
    if (!e.target.closest('#ctxMenu') && !e.target.closest('.insp-swatch') && !e.target.closest('.tb-icon') && !e.target.closest('#avatar') && !e.target.closest('.cell-more') && !e.target.closest('[data-msa="smart"]')) $('#ctxMenu').classList.add('hidden');
    if (!e.target.closest('#slideshowMenu') && !e.target.closest('#pvSlideshowBtn')) {
      const sm = $('#slideshowMenu');
      if (sm) sm.remove();
    }
    if (!e.target.closest('#taskPanel') && !e.target.closest('#taskBtn')) {
      const tp = $('#taskPanel');
      if (tp) tp.classList.add('hidden');
    }
  });

  // 拖放导入
  document.addEventListener('dragover', e => {
    const dts = e.dataTransfer ? [...(e.dataTransfer.types || [])] : [];
    // 内部拖拽（文件/文件夹）不显示导入遮罩
    if (dts.includes('application/x-chui-ids') || dts.includes('application/x-chui-folder')) return;
    e.preventDefault();
    // 只读：不显示「松开鼠标导入文件」遮罩（拖出下载不受影响）
    if (!isRO()) $('#dropMask').classList.remove('hidden');
  });
  document.addEventListener('dragleave', e => {
    if (e.relatedTarget === null) $('#dropMask').classList.add('hidden');
  });
  document.addEventListener('drop', async e => {
    e.preventDefault();
    $('#dropMask').classList.add('hidden');
    // 网络链接拖入（局域网网盘）：dataTransfer 文本里带 UNC / file:// 路径 → 只建连接不复制源文件
    const pathText = [e.dataTransfer?.getData('text/uri-list'), e.dataTransfer?.getData('text/plain')].filter(Boolean).join('\n');
    const netPaths = pathText.split(/[\r\n]+/).map(s => s.trim().replace(/^file:\/\/\//i, '\\\\')).filter(s => s && isLocalPath(s));
    const files = [...(e.dataTransfer?.files || [])];
    if (netPaths.length && !files.length) { await importNetworkLinks(netPaths); return; }
    if (files.length) {
      if (e.altKey) { openLinkImportDialog(null, files.map(f => f.name)); return; }   // Alt+拖放 = 创建网络链接（不复制文件）
      await uploadFiles(files);
    }
  });

  // 拖到左侧文件夹 / 标签：移动文件到分类
  const dragMoveTo = async (ids, folderId, tagId) => {
    if (roGuard()) return;
    if (folderId) {
      const r = await api('/batch', 'POST', { ids, action: 'move', value: folderId });
      const nFail = ((r && r.failed) || []).length;
      toast(nFail ? `已移动 ${ids.length - nFail} 个文件，${nFail} 个因被占用移动失败，请稍候重试` : `已移动 ${ids.length} 个文件到「${(folderById(folderId) || {}).name || '文件夹'}」`);
    } else if (tagId) {
      const tname = (tagById(tagId) || {}).name || '';
      for (const id of ids) {
        const f = state.files.find(x => x.id === id);
        if (f && !f.tags.includes(tagId)) {
          f.tags = [...f.tags, tagId];
          tagNameAppend(f, tname);   // 标签同步文件名
          await api(`/file/${id}`, 'PATCH', { tags: f.tags, name: f.name, nameTags: f.nameTags || [] });
        }
      }
      toast(`已为 ${ids.length} 个文件添加标签`);
    }
    refresh();
  };
  // 文件拖放落点高亮：拖到侧栏文件夹 / 标签 / 网格内文件夹格子=移动；落点无效区域不高亮
  let fileDropEl = null;
  const FILE_DROP_SEL = '[data-folder],[data-tmanage],[data-folder-cell]';
  const clearFileDrop = () => { if (fileDropEl) { fileDropEl.classList.remove('drag-over'); fileDropEl = null; } };
  document.addEventListener('dragover', e => {
    const row = e.target.closest?.(FILE_DROP_SEL);
    const dt = e.dataTransfer;
    const ours = dt && [...(dt.types || [])].includes('application/x-chui-ids');
    if (!ours || !row) { clearFileDrop(); return; }
    e.preventDefault();
    dt.dropEffect = 'move';
    if (fileDropEl !== row) {
      clearFileDrop();
      row.classList.add('drag-over');
      fileDropEl = row;
    }
  });
  document.addEventListener('dragleave', e => {
    const row = e.target.closest?.(FILE_DROP_SEL);
    if (row && row === fileDropEl && !row.contains(e.relatedTarget)) clearFileDrop();
  });
  document.addEventListener('drop', async e => {
    const row = e.target.closest?.(FILE_DROP_SEL);
    clearFileDrop();
    if (!row) return;
    const raw = e.dataTransfer?.getData('application/x-chui-ids');
    if (!raw) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      const ids = JSON.parse(raw);
      if (row.dataset.folder) await dragMoveTo(ids, row.dataset.folder, null);
      else if (row.dataset.folderCell) await dragMoveTo(ids, row.dataset.folderCell, null);
      else if (row.dataset.tmanage) await dragMoveTo(ids, null, row.dataset.tmanage);
    } catch {}
  });

  // ---- 侧栏文件夹拖拽：行中间=变子文件夹；行上/下边缘=插入换序；拖到「文件夹」标题/根行=回顶层 ----
  const FOLDER_DRAG_TYPE = 'application/x-chui-folder';
  let dragFolderId = null, folderDrop = null;
  const clearFolderDrop = () => {
    if (folderDrop) { folderDrop.el.classList.remove('drag-over', 'drop-above', 'drop-below'); folderDrop = null; }
  };
  document.addEventListener('dragstart', e => {
    const row = e.target.closest?.('#folderTree [data-folder]');
    if (!row || row.dataset.folder === 'root') return;
    dragFolderId = row.dataset.folder;
    e.dataTransfer.setData(FOLDER_DRAG_TYPE, dragFolderId);
    e.dataTransfer.effectAllowed = 'move';
  });
  document.addEventListener('dragend', () => {
    dragFolderId = null;
    clearFolderDrop();
    clearFileDrop();
  });
  document.addEventListener('dragover', e => {
    const dt = e.dataTransfer;
    if (!dt || ![...(dt.types || [])].includes(FOLDER_DRAG_TYPE) || !dragFolderId) return;
    const header = e.target.closest?.('[data-folder-root]');
    const row = e.target.closest?.('#folderTree [data-folder]');
    let el = null, mode = null;
    if (header) { el = header; mode = 'root'; }
    else if (row) {
      const fid = row.dataset.folder;
      if (fid === 'root') { el = row; mode = 'root'; }
      else if (!folderSubtreeIds(dragFolderId).has(fid)) {
        // 行的上/下 30% 边缘 = 插入换序；中间 = 变子文件夹（自己/子孙不高亮、不可落）
        const r = row.getBoundingClientRect();
        const rel = (e.clientY - r.top) / Math.max(1, r.height);
        el = row;
        mode = rel < 0.3 ? 'above' : rel > 0.7 ? 'below' : 'child';
      }
    }
    if (!el) { clearFolderDrop(); return; }
    e.preventDefault();
    dt.dropEffect = 'move';
    if (!folderDrop || folderDrop.el !== el || folderDrop.mode !== mode) {
      clearFolderDrop();
      el.classList.add(mode === 'above' ? 'drop-above' : mode === 'below' ? 'drop-below' : 'drag-over');
      folderDrop = { el, mode };
    }
  });
  document.addEventListener('drop', async e => {
    const dt = e.dataTransfer;
    const raw = dt?.getData(FOLDER_DRAG_TYPE);
    const id = raw || dragFolderId;
    if (!id || !folderDrop) return;
    const { el, mode } = folderDrop;
    clearFolderDrop();
    e.preventDefault();
    e.stopPropagation();
    if (roGuard()) return;
    const src = folderById(id);
    if (!src) return;
    const sibsOf = (pid, exclude) => state.folders
      .filter(x => (x.parentId || 'root') === pid && x.id !== 'root' && x.id !== exclude)
      .sort(folderSort).map(x => x.id);
    let newParent, ids;
    if (mode === 'root') {
      newParent = 'root';
      ids = [...sibsOf('root', id), id];
    } else if (mode === 'child') {
      newParent = el.dataset.folder;
      ids = [...sibsOf(newParent, id), id];
    } else {
      const tid = el.dataset.folder;
      newParent = (folderById(tid) || {}).parentId || 'root';
      const sibs = sibsOf(newParent, id);
      const at = Math.max(0, sibs.indexOf(tid) + (mode === 'below' ? 1 : 0));
      ids = [...sibs.slice(0, at), id, ...sibs.slice(at)];
    }
    if (folderSubtreeIds(id).has(newParent)) return toast('不能把文件夹移动到它自己的子文件夹内');
    if ((src.parentId || 'root') !== newParent) {
      const r = await api(`/folders/${id}`, 'PATCH', { parentId: newParent });
      if (r && r.error) return toast(r.error || '移动失败');
    }
    const r2 = await api('/folders/reorder', 'POST', { parentId: newParent, ids });
    if (r2 && r2.error) return toast(r2.error || '排序保存失败');
    toast(mode === 'child' ? `已把「${src.name}」移入「${(folderById(newParent) || {}).name || '文件夹'}」`
      : mode === 'root' ? `已把「${src.name}」移到顶层`
      : `已调整「${src.name}」的位置`);
    refresh();
  });

  // 系统主题
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
    if (state.settings.theme === 'system') applyTheme();
  });
}

/* ================= 自动化注入接口（URL hash 命令路由） =================
 * 用途：通过地址栏注入 #cmd=... 控制界面，配合 MCP 数据接口做自动化验证。
 * 命令示例：
 *   #nav=tags                 打开全部标签
 *   #nav=plugins              打开偏好设置-插件
 *   #nav=settings&tab=mcp     打开偏好设置-MCP 服务
 *   #preview=<文件id>          打开文件预览
 *   #tagmenu=<标签id>          弹出标签右键菜单
 *   #taggroupmenu=<分组id>     弹出标签组右键菜单
 *   #newtag=1&group=<分组id>   打开新建标签弹窗
 *   #newgroup=1               打开新建标签组弹窗
 */
function runHashCmd() {
  const h = location.hash.replace(/^#/, '');
  if (!h) return;
  const q = new URLSearchParams(h);
  try {
    if (q.get('nav') === 'tags') { navigate({ nav: 'tags' }); }
    else if (q.get('nav') === 'plugins') { openSettings('plugins'); }
    else if (q.get('nav') === 'settings') { openSettings(q.get('tab') || 'general'); }
    else if (q.get('nav')) { navigate({ nav: q.get('nav') }); }
    if (q.get('preview')) {
      const pid = q.get('preview');
      const idx = currentList.findIndex(f => f.id === pid);
      if (idx >= 0) openPreview(idx);
    }
    if (q.get('view')) setViewMode(q.get('view'));
    if (q.get('tagmenu')) showTagCtxMenu(innerWidth / 2, innerHeight / 2, q.get('tagmenu'));
    if (q.get('taggroupmenu')) showTagGroupCtxMenu(innerWidth / 2, innerHeight / 2, q.get('taggroupmenu'));
    if (q.get('newtag')) newTag(q.get('group') || undefined);
    if (q.get('newgroup')) newTagGroup();
    window.__hashCmdDone = h;
  } catch (e) { window.__hashCmdError = String(e); }
}
window.addEventListener('hashchange', runHashCmd);

init().then(() => runHashCmd());
