/* Chui - Pixcall 网页复刻版 · 后端服务 v2（多资料库 + 插件 + 颜色搜索） */
'use strict';
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const zlib = require('zlib');
const os = require('os');
const { exec, spawn, execFileSync } = require('child_process');
const store = require('./store');              // SQLite 持久层（同原版：.pixcall/database/main.db）
const TantivyIndex = require('./search');      // tantivy 式倒排索引（.pixcall/index/）

const ROOT = path.dirname(__dirname);
const APPDATA = path.join(ROOT, 'appdata');
const LIBS_DIR = path.join(APPDATA, 'libs');
const CONFIG_FILE = path.join(APPDATA, 'config.json');
const WEB_DIR = path.join(ROOT, 'web');
const PORT = 25678;

fs.mkdirSync(LIBS_DIR, { recursive: true });

// ---------- 多资料库 ----------
let config;
try { config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { config = null; }

function migrateLegacy() {
  // 旧版单库结构 → 多库结构
  const legacy = path.join(APPDATA, 'library.json');
  if (fs.existsSync(legacy)) {
    const id = 'lib-default';
    const dir = path.join(LIBS_DIR, id);
    fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'thumbs'), { recursive: true });
    for (const d of ['files', 'thumbs']) {
      const src = path.join(APPDATA, d);
      if (fs.existsSync(src)) {
        for (const f of fs.readdirSync(src)) {
          try { fs.renameSync(path.join(src, f), path.join(dir, d, f)); } catch {}
        }
        try { fs.rmdirSync(src); } catch {}
      }
    }
    try { fs.renameSync(legacy, path.join(dir, 'library.json')); } catch {}
  }
}
migrateLegacy();

if (!config) {
  config = { current: null, libs: [] };
  for (const d of fs.existsSync(LIBS_DIR) ? fs.readdirSync(LIBS_DIR) : []) {
    if (fs.existsSync(path.join(LIBS_DIR, d, 'library.json'))) {
      config.libs.push({ id: d, name: d === 'lib-default' ? '我的素材库' : d, createdAt: Date.now() });
    }
  }
  if (!config.libs.length) config.libs.push({ id: 'lib-default', name: '我的素材库', createdAt: Date.now() });
  config.current = config.libs[0].id;
}
function saveConfig() { fsp.writeFile(CONFIG_FILE, JSON.stringify(config, null, 1)).catch(() => {}); }

// MCP 服务的 API Key（与 HTTP API 共用）
if (!config.apiKey) { config.apiKey = crypto.randomBytes(24).toString('hex'); saveConfig(); }
if (config.mcpEnabled === undefined) { config.mcpEnabled = true; saveConfig(); }
// 局域网访问开关（API 与 MCP 均支持局域网读写）—— 默认开启
if (config.lanEnabled === undefined) { config.lanEnabled = true; saveConfig(); }
// HTTP API 服务开关（开发者设置，与 MCP 共用 API Key）
if (config.apiEnabled === undefined) { config.apiEnabled = true; saveConfig(); }
// 网盘连接（阿里云盘/蓝奏云盘/百度云盘，参考 CloudDrive）+ 局域网同步配置（同步接口留口）
if (!Array.isArray(config.cloudDrives)) { config.cloudDrives = []; saveConfig(); }
if (!config.cloudSync || typeof config.cloudSync !== 'object') { config.cloudSync = { enabled: true, intervalMin: 30 }; saveConfig(); }
if (!Array.isArray(config.lanRoots)) { config.lanRoots = []; saveConfig(); }
if (!config.lanSync || typeof config.lanSync !== 'object') { config.lanSync = { enabled: true, intervalMin: 10 }; saveConfig(); }

// 局域网相关工具
function lanIPs() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const ni of ifs[name] || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}
function isLocalReq(req) {
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}
// 局域网地址优选：真局域网网段（192.168/10/172.16-31）优先，其次 Tailscale 等虚拟网段（100.64-127）
function bestLanIP() {
  const score = ip => {
    if (/^192\.168\./.test(ip)) return 0;
    if (/^10\./.test(ip)) return 1;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;
    if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return 3;
    return 4;
  };
  return lanIPs().slice().sort((a, b) => score(a) - score(b))[0] || '127.0.0.1';
}
// 密钥脱敏显示：首4 + **** + 末4（过短的整段打码）；含 **** 的提交值视为「未改动」保留原密钥
function maskKey(k) {
  const s = String(k || '');
  if (!s) return '';
  return s.length <= 8 ? '****' : s.slice(0, 4) + '****' + s.slice(-4);
}

// ===== 网络链接条目（局域网网盘 / 网盘）=====
// 从局域网网盘拖入资源时【不复制源文件】，只在本地库创建一个连接：条目记录原始网络路径（UNC \\server\share 或映射盘 Z:\），
// 双击/预览/下载都按原始路径读取源文件；链接条目的目录、标签等数据以 scope 命名空间（'lan'/'cloud'）与本机（'local'）隔离。
function absPathOf(f) {
  if (!f) return FILES_DIR;
  if (f.linkPath) return f.linkPath;
  return path.join(FILES_DIR, f.path || '');
}
function isLinkEntry(f) { return !!(f && f.linkPath); }
function scopeOf(x) { return (x && x.scope) || 'local'; }
// 网络/绝对路径判定与归一化（UNC \\server\share\... 或盘符 E:\...；兼容 file:// URI）
function normFsPath(v) {
  let s = String(v || '').trim().replace(/^file:\/\//i, '');
  try { s = decodeURIComponent(s); } catch {}
  if (/^\/[a-z]:[\\/]/i.test(s)) s = s.slice(1);          // file:///E:/x → E:/x
  s = s.replace(/\//g, '\\');
  return s;
}
function isNetPath(v) {
  const s = String(v || '').trim();
  return /^[\\/]{2}[^\\/]+[\\/][^\\/]/.test(s) || /^[a-z]:[\\/]/i.test(s);
}
// 链接/局域网同步源只收「真网络路径」：UNC 恒放行；盘符路径仅网络映射盘放行（DriveType=4）。
// 本机固定盘（C: 等）一律拒绝——否则会在局域网范围生成「C:」「C:/Users」目录链（用户并未共享这些文件夹）。
const _driveTypeCache = new Map();   // 盘符大写 → { v: DriveType, t: 查询时间 }
function queryDriveTypes() {
  return new Promise(resolve => {
    exec('powershell -NoProfile -Command "Get-CimInstance Win32_LogicalDisk | ForEach-Object { $_.DeviceID + \'=\' + $_.DriveType }"', { windowsHide: true, timeout: 8000 }, (err, out) => {
      const map = new Map();
      if (!err && out) {
        for (const line of String(out).split(/\r?\n/)) {
          const m = /^([A-Za-z]):\s*=\s*(\d+)/.exec(line.trim());
          if (m) map.set(m[1].toUpperCase(), +m[2]);
        }
      }
      resolve(map);
    });
  });
}
async function isNetworkLinkPath(abs) {
  const s = String(abs || '');
  if (/^[\\/]{2}[^\\/]+[\\/][^\\/]/.test(s)) return true;            // UNC \\server\share
  const m = /^([a-z]):[\\/]/i.exec(s);
  if (!m) return false;
  const key = m[1].toUpperCase();
  const hit = _driveTypeCache.get(key);
  if (!hit || Date.now() - hit.t > 10 * 60 * 1000) {
    const map = await queryDriveTypes();
    for (const [k, v] of map) _driveTypeCache.set(k, { v, t: Date.now() });
  }
  const cur = _driveTypeCache.get(key);
  return !!cur && cur.v === 4;                                      // 4 = 网络映射盘
}

// 共享：主机对单个文件/文件夹点击共享（文件夹含子树）；局域网用户对共享项可编辑保存（文本内容），删除始终禁止
function fileLanEditable(f) {
  if (!f) return false;
  if (f.shared) return true;
  let fid = f.folderId, n = 0;
  while (fid && n++ < 100) {
    const fd = state.folders.find(x => x.id === fid);
    if (!fd) break;
    if (fd.shared) return true;
    if (fid === 'root') break;
    fid = fd.parentId;
  }
  return false;
}

// 本地删除同步：外部（资源管理器）删掉的文件/文件夹，在拉取 /api/state 时核对存在性并从库移除（3 秒节流）。
// 关键：缺失必须持续超过宽限期（SWEEP_GRACE_MS）才移除——「移动文件」时旧路径会短暂消失，
// 若立即移除条目并清缩略图，等 fs.watch 去抖对账（2s）做移动配对时已无旧条目可配，
// 只能按新文件重建（新 id）→ 缩略图消失、标签/评分等标注丢失（缩略图丢失的根因）。
const SWEEP_GRACE_MS = 8000;
const _missingSince = new Map();   // 'f:<id>' / 'd:<id>' → 首次发现缺失的时间戳（仅内存）
let _lastSweep = 0;
let _lastMirrorSync = 0;           // 低频后台镜像对账（兜底 watcher 漏事件）
function sweepMissingFiles() {
  const now = Date.now();
  if (now - _lastSweep < 3000) return;
  _lastSweep = now;
  let changed = false;
  // 文件：物理文件不存在且缺失持续超过宽限期 → 移除条目（回收站条目不动）
  const alive = [];
  for (const f of state.files) {
    if (f.trashed) { alive.push(f); continue; }
    // 链接条目（局域网/网盘）：网络可能临时离线，绝不能按「文件缺失」清掉连接
    if (isLinkEntry(f)) { alive.push(f); continue; }
    let ok = true;
    try { ok = fs.existsSync(absPathOf(f)); } catch {}
    if (!ok && hitPendingRename(absPathOf(f))) { _missingSince.delete('f:' + f.id); alive.push(f); continue; }   // 后台改名分叉期不算缺失
    const key = 'f:' + f.id;
    if (ok) { _missingSince.delete(key); alive.push(f); continue; }
    const t0 = _missingSince.get(key);
    if (t0 === undefined) { _missingSince.set(key, now); alive.push(f); continue; }   // 首次发现缺失：只记时间，等移动对账
    if (now - t0 < SWEEP_GRACE_MS) { alive.push(f); continue; }                       // 宽限期内保留条目（含缩略图）
    _missingSince.delete(key);
    changed = true;
    try { fs.unlinkSync(path.join(THUMBS_DIR, f.id + '.webp')); } catch {}
  }
  if (changed) state.files = alive;
  if (changed) { pruneAutoFolders(); saveState(); }
  // 文件夹的增删改【不再由这里清】：磁盘目录树以 syncStandardLib 的镜像对账为准。
  // 过去这里按「名字链路径」判存活、缺失 8 秒就删文件夹条目并连坐删子孙与归属文件——
  // 而 fs.watch 对深层目录的移动/改名经常漏事件，对账没跑就把索引误删（"拖动/改名后文件夹消失"的根因）。
  // 兜底：低频后台静默镜像对账，保证磁盘为准最终一致，不依赖 watcher 不漏。
  if (LIB_MODE === 'standard' && now - _lastMirrorSync > 60000) {
    _lastMirrorSync = now;
    syncStandardLib(true).catch(() => {});
  }
}

// ---------- 状态 ----------
const DEFAULT_STATE = {
  settings: {
    theme: 'dark', grayscale: false, showSubFolderEntries: false,
    foldersAlwaysOnTop: true, maxCellHeight: 220, thumbMaxHeight: 800, thumbGap: 20,
    cellInfo: { name: true, size: true, dimensions: true, rating: true, tags: true },
    sort: { by: 'imported', order: 'desc' }, sound: true, locale: 'zh-CN',
    // 智能 AI 设置（原版：Ollama / LM Studio / OpenAI 兼容 / 云端四类模型服务）
    ai: {
      enabled: false, service: 'openai', apiBase: '', apiKey: '', model: '',
      // 分渠道密钥 / 接口地址（service 'zhipu' 为智谱 OpenAI 兼容接口，旧值 'cloud' 视同 'zhipu'）
      serviceKeys: { zhipu: '', ollama: '', lmstudio: '', openai: '' },
      serviceBases: { zhipu: 'https://open.bigmodel.cn/api/paas/v4', ollama: 'http://localhost:11434/v1', lmstudio: 'http://localhost:1234/v1', openai: '' },
      ollama: { running: false, models: [], pull: '' }, lmstudio: { running: false, models: [], model: '' },
      cloud: { loggedIn: false }, language: 'zh-CN',
      tasks: { tag: { model: '' }, describe: { model: '' }, name: { model: '' }, rename: { model: '' }, analyze: { model: '' }, text: { model: '' } },
      prompts: { tag: '', rename: '', describe: '', vision: '' }, autoNew: true, autoHistory: false
    },
    plugins: { image: true, video: true, pdf: true, text: true, eagle: true, model3d: true, audio: true, docx: true, palette: true, archiveview: true },
    pluginStore: [
      { id: 'model3d', name: '3D模型预览', version: '0.2.2', icon: '🧊', group: '预览插件', desc: '在预览窗口中旋转查看 OBJ、STL、PLY 等 3D 模型文件', installed: true, enabled: true, official: true },
      { id: 'audio', name: '音频播放器', version: '0.2.7', icon: '🎵', group: '预览插件', desc: '预览 MP3、WAV、FLAC 等音频文件，支持播放 / 暂停 / 进度拖动', installed: true, enabled: true, official: true },
      { id: 'docx', name: 'DOCX预览', version: '0.1.3', icon: '📄', group: '预览插件', desc: '无需安装 Word 即可预览 .docx 文档的文字内容', installed: true, enabled: true, official: true },
      { id: 'palette', name: '色彩面板', version: '0.1.2', icon: '🎨', group: '检查器插件', desc: '在检查器里显示图片主色和色板，点击色块可按主色搜索相似素材', installed: true, enabled: true, official: true },
      { id: 'eagle', name: 'Eagle库导入', version: '0.1.0', icon: '🦅', group: '其它插件', desc: '把 Eagle 素材库整体导入资料库（保留名称和标签）', installed: true, enabled: true, official: true },
      { id: 'image', name: '图片查看', version: '0.2.0', icon: '🖼', group: '软件内置', desc: '预览 JPG、PNG、GIF、WebP 等图片文件', installed: true, enabled: true, official: true },
      { id: 'archiveview', name: '压缩包查看', version: '0.1.0', icon: '🗜', group: '预览插件', desc: '网页内直接浏览 ZIP、7Z、RAR、TAR、GZ 等压缩包的目录与文件，支持子文件预览/下载和解压到指定路径（全程不落盘解压）', installed: true, enabled: true, official: true },
      { id: 'video', name: '视频播放', version: '0.2.0', icon: '🎬', group: '软件内置', desc: '播放 MP4、MOV、MKV、WebM 等视频文件', installed: true, enabled: true, official: true },
      { id: 'pdf', name: 'PDF查看', version: '0.2.0', icon: '📕', group: '软件内置', desc: '预览 PDF 文档', installed: true, enabled: true, official: true },
      { id: 'text', name: '文本查看', version: '0.2.0', icon: '📝', group: '软件内置', desc: '预览 TXT、MD、代码等文本文件', installed: true, enabled: true, official: true },
      { id: 'epub', name: 'EPUB 电子书预览', version: '0.1.4', icon: '📚', group: '预览插件', desc: '在文件详情页可直接查看EPUB 电子书文件', installed: true, enabled: true, official: true },
      { id: 'fontview', name: '字体预览', version: '0.1.4', icon: '🔤', group: '预览插件', desc: '在文件详情页可直接预览、安装或卸载TTF、OTF、TTC、OTC等常见的字体文件。', installed: true, enabled: true, official: true },
      { id: 'gifplayer', name: 'GIF播放器', version: '0.1.4', icon: '🎞', group: '预览插件', desc: '在文件详情页可播放GIF', installed: true, enabled: true, official: true },
      { id: 'hdri', name: 'HDRI预览', version: '0.1.3', icon: '🌅', group: '预览插件', desc: '在文件详情页可直接查看HDR、EXR与Radiance环境贴图。', installed: true, enabled: true, official: true },
      { id: 'mdeditor', name: 'Markdown 编辑器', version: '0.1.4', icon: '📑', group: '预览插件', desc: '在文件详情页可直接编辑、预览 Markdown格式文件', installed: true, enabled: true, official: true },
      { id: 'mhtml', name: 'MHTML 预览', version: '0.1.4', icon: '🗄', group: '预览插件', desc: '在文件详情页可直接查看 MHTML文档', installed: true, enabled: true, official: true },
      { id: 'pptxview', name: 'PPTX预览', version: '0.1.4', icon: '📊', group: '预览插件', desc: '在文件详情页可直接查看 PowerPoint(OOXML)文件', installed: true, enabled: true, official: true },
      { id: 'texteditor', name: '文本编辑器', version: '0.2.4', icon: '✏️', group: '预览插件', desc: '在文件详情页可直接编辑纯文本、源代码文件，支持多种编码格式如UTF-8、GBK等', installed: true, enabled: true, official: true },
      { id: 'videoplayer', name: '视频播放器', version: '0.2.9', icon: '▶️', group: '预览插件', desc: '在文件详情页可直接播放 MP4、WebM、0GG、MOV、M4V和3GPP视频文件', installed: true, enabled: true, official: true },
      { id: 'xlsxview', name: 'XLSX预览', version: '0.1.2', icon: '🧾', group: '预览插件', desc: '在文件详情页可直接查看Excel、CSV和TSV 格式表格', installed: true, enabled: true, official: true },
      { id: 'histogram', name: '直方图检查器', version: '0.1.8', icon: '📈', group: '检查器插件', desc: '在检查器中查看所选图片的色调与色彩分布，支持RGB通道叠加、亮度直方图及统计数据。', installed: true, enabled: true, official: true },
      { id: 'geo', name: '位置检查器', version: '0.1.0', icon: '📍', group: '检查器插件', desc: '在检查器中查看照片的拍摄位置地图', installed: true, enabled: true, official: true },
      { id: 'converter', name: '格式转换', version: '0.1.4', icon: '🔁', group: '其它插件', desc: '帮助您批量转换文件格式和尺寸', installed: true, enabled: true, official: true },
      { id: 'dedupe', name: '文件去重', version: '1.0.10', icon: '🧬', group: '其它插件', desc: '帮助您合并重复文件', installed: true, enabled: true, official: true },
      { id: 'imgcompress', name: '图片压缩', version: '0.1.1', icon: '🗜️', group: '其它插件', desc: '帮助您批量压缩所选图片', installed: true, enabled: true, official: true },
      { id: 'smartmeta', name: '智能管理', version: '1.0.5', icon: '🤖', group: '其它插件', desc: '应用智能生成的元信息', installed: true, enabled: true, official: true },
      { id: 'batchrename', name: '重命名', version: '0.1.5', icon: '🔤', group: '其它插件', desc: '帮助您批量重命名文件和文件夹', installed: true, enabled: true, official: true }
    ]
  },
  folders: [{ id: 'root', name: '全部文件', parentId: null, coverFileId: null, pinned: false, createdAt: Date.now() }],
  boards: [],
  // 标签：完全由用户自定义；「未分类」是兜底组（删除分组时组内标签移到这里），不能删除
  tagGroups: [
    { id: 'tg-none', name: '未分类', color: '#888888', order: 0 }
  ],
  tags: [],
  files: []
};

// ---------- 多资源库运行时（会话级「当前库」） ----------
// 每个资源库一份独立运行时上下文（state / 各目录 / 全文索引 / SQLite 路径）；同一库被多个
// 会话打开时共用同一份内存态。当前库按客户端会话（cookie chui_sid）各自解析：服务器本机与
// 局域网客户端可以同时各看各的库，互不影响。
// 实现：state / FILES_DIR / ... 这些「当前库全局量」改为 globalThis 访问器，按 AsyncLocalStorage
// 里的当前上下文取值——请求处理与后台任务跨 await 也各归各库，既有几百处引用无需改动；
// 无会话上下文（MCP / 外部 API / 启动期任务）回落到 config.current 的库。
const ALS = new AsyncLocalStorage();
const CTX_KEYS = ['state', 'FILES_DIR', 'THUMBS_DIR', 'PREVIEWS_DIR', 'STATE_FILE', 'LIB_DIR', 'LIB_MODE', 'TRASH_DIR', 'IDX'];
function newCtx(id) {
  return {
    id, state: null,
    FILES_DIR: '', THUMBS_DIR: '', PREVIEWS_DIR: '', STATE_FILE: '',
    LIB_DIR: '', LIB_MODE: 'legacy', TRASH_DIR: '', IDX: null,
    dbPath: '', saveTimer: null
  };
}
const libCtxById = new Map();               // libId -> 运行时上下文
let defaultCtx = newCtx('');                // 无会话上下文时使用的库（config.current）
function ctxNow() { return ALS.getStore() || defaultCtx; }
for (const k of CTX_KEYS) {
  Object.defineProperty(globalThis, k, {
    configurable: true,
    get() { return ctxNow()[k]; },
    set(v) { ctxNow()[k] = v; }
  });
}
function saveState(now) {
  const ctx = ctxNow();
  const flush = () => {
    ctx.saveTimer = null;
    try { if (ctx.dbPath) store.open(ctx.dbPath); store.saveFull(ctx.state); } catch (e) { console.error('[store] SQLite 写入失败:', e.message); }
    try { if (ctx.IDX) { ctx.IDX.sync(ctx.state); ctx.IDX.flush(); } } catch {}
  };
  clearTimeout(ctx.saveTimer);
  // now=true 立即落盘（大批量导入的增量落盘用；防抖计时器在连续批次下会被不断顺延）
  if (now) { flush(); return; }
  ctx.saveTimer = setTimeout(flush, 300);
}

// ---------- 后台批量任务（导入 / 建库扫描） ----------
// 分批异步处理：每批之间 setImmediate 让出事件循环 + 增量落盘，任何时刻 UI 与服务都不卡死；
// 进度进任务中心（前端轮询 /api/jobs）。
const bgJobs = new Map();               // jobId -> { id, libId, name, total, done, status, error, startedAt, finishedAt }
function jobStart(name, total, libId) {
  const job = { id: 'job' + uid(), libId: libId || ctxNow().id, name, total: total || 0, done: 0, status: 'running', error: '', startedAt: Date.now(), finishedAt: 0 };
  bgJobs.set(job.id, job);
  if (bgJobs.size > 40) {              // 只留最近若干条（先清已完成），避免无限增长
    const olds = [...bgJobs.values()].filter(j => j.status !== 'running').sort((a, b) => a.finishedAt - b.finishedAt);
    for (const j of olds.slice(0, bgJobs.size - 40)) bgJobs.delete(j.id);
  }
  return job;
}
function jobEnd(job, status, error) {
  job.status = status || 'done';
  job.error = error || '';
  job.finishedAt = Date.now();
}
function jobsOf(libId) {
  return [...bgJobs.values()].filter(j => j.libId === libId).sort((a, b) => b.startedAt - a.startedAt).slice(0, 20);
}
// 分批执行器：handler 逐个处理，批间让出事件循环；约每 2 秒强制增量落盘 + 增量索引
async function runBatches(items, job, handler, batchSize) {
  const size = batchSize || 24;
  let lastFlush = 0;
  try {
    for (let i = 0; i < items.length; i += size) {
      for (const it of items.slice(i, i + size)) {
        try { await handler(it); } catch (e) { console.error('[job] 处理失败:', e.message); }
        job.done++;
      }
      if (Date.now() - lastFlush > 2000) { saveState(true); lastFlush = Date.now(); }
      await new Promise(r => setImmediate(r));
    }
    saveState(true);
  } catch (e) {
    jobEnd(job, 'failed', e.message);
    saveState(true);
    throw e;
  }
}
// 提取 Windows 系统默认文件类型图标（外壳图标）→ PNG（白底、无黑边）
// 优先 IShellItemImageFactory 取 256px 大图标（网页「大图标」展示需要高分辨率），失败回退 ExtractAssociatedIcon。
// 关键：GDI+ Image.FromHbitmap 会丢掉 HBITMAP 的 alpha 通道（透明区变不透明黑）→ 图标一圈黑框/黑底，
// 必须走 GetDIBits 取预乘 BGRA 位图，手工把透明区合成到白底（out = c + (255-a)）再存 PNG。
function extractShellIcon(srcPath, outPath) {
  return new Promise(resolve => {
    try {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const q = s => String(s).replace(/'/g, "''");
      const script = [
        'Add-Type -AssemblyName System.Drawing',
        'Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"',
        'using System; using System.Runtime.InteropServices;',
        'public class IcSh {',
        '  [StructLayout(LayoutKind.Sequential)] public struct SIZE { public int cx; public int cy; }',
        '  delegate int GD(IntPtr t, SIZE s, uint f, out IntPtr h);',
        '  [DllImport("shell32.dll", CharSet=CharSet.Unicode, PreserveSig=false)] static extern void SHCreateItemFromParsingName(string p, IntPtr b, [In] ref Guid r, out IntPtr o);',
        '  [DllImport("ole32.dll")] public static extern int CoInitializeEx(IntPtr p, uint c);',
        '  [StructLayout(LayoutKind.Sequential)] struct BITMAP { public int bmType; public int bmWidth; public int bmHeight; public int bmWidthBytes; public short bmPlanes; public short bmBitsPixel; public IntPtr bmBits; }',
        '  [StructLayout(LayoutKind.Sequential)] struct BIH { public uint biSize; public int biWidth; public int biHeight; public ushort biPlanes; public ushort biBitsPixel; public uint biCompression; public uint biSizeImage; public int biXPels; public int biYPels; public uint biClrUsed; public uint biClrImportant; }',
        '  [StructLayout(LayoutKind.Sequential)] struct ICONINFO { public bool fIcon; public uint xHotspot; public uint yHotspot; public IntPtr hbmMask; public IntPtr hbmColor; }',
        '  [DllImport("gdi32.dll")] static extern int GetObject(IntPtr h, int n, out BITMAP b);',
        '  [DllImport("gdi32.dll")] static extern int GetDIBits(IntPtr hdc, IntPtr hbmp, uint uStartScan, uint cScanLines, byte[] lpvBits, ref BIH bmi, uint uUsage);',
        '  [DllImport("gdi32.dll")] static extern int DeleteObject(IntPtr h);',
        '  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);',
        '  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr h, IntPtr dc);',
        '  [DllImport("user32.dll")] static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO ii);',
        '  public static IntPtr Get(string p, int w, int h, uint f) {',
        '    CoInitializeEx(IntPtr.Zero, 2);',
        '    Guid i1 = new Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"); IntPtr it;',
        '    SHCreateItemFromParsingName(p, IntPtr.Zero, ref i1, out it);',
        '    Guid i2 = new Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"); IntPtr fa;',
        '    int hr = Marshal.QueryInterface(it, ref i2, out fa); if (hr < 0) return IntPtr.Zero;',
        '    IntPtr vt = Marshal.ReadIntPtr(fa); IntPtr fp = Marshal.ReadIntPtr(vt, 3 * IntPtr.Size);',
        '    var d = (GD)Marshal.GetDelegateForFunctionPointer(fp, typeof(GD)); IntPtr hb;',
        '    hr = d(fa, new SIZE { cx = w, cy = h }, f, out hb); Marshal.Release(fa); Marshal.Release(it);',
        '    return hr < 0 ? IntPtr.Zero : hb;',
        '  }',
        // HBITMAP（预乘 BGRA）→ 合成白底 → 存 PNG：GetDIBits 取位（正高度=自下而上，复制时逐行翻转），
        // out = 预乘分量 + (255-a) 直接落到白底，输出不透明（原版图标不透明无黑边）
        '  static bool SaveFlatFromBmp(IntPtr hbmp, string outPath) {',
        '    BITMAP bm; if (GetObject(hbmp, Marshal.SizeOf(typeof(BITMAP)), out bm) == 0) return false;',
        '    int W = bm.bmWidth, H = Math.Abs(bm.bmHeight);',
        '    if (W <= 0 || H <= 0) return false;',
        '    var raw = new byte[W * H * 4];',
        '    var bi = new BIH { biSize = 40, biWidth = W, biHeight = H, biPlanes = 1, biBitsPixel = 32 };',
        '    IntPtr dc = GetDC(IntPtr.Zero);',
        '    int got = GetDIBits(dc, hbmp, 0, (uint)H, raw, ref bi, 0);',
        '    ReleaseDC(IntPtr.Zero, dc);',
        '    if (got == 0) return false;',
        '    var flat = new byte[W * H * 4];',
        '    int stride = W * 4;',
        '    for (int y = 0; y < H; y++) {',
        '      int src = (H - 1 - y) * stride, dst = y * stride;',
        '      for (int x = 0; x < W; x++) {',
        '        int si = src + x * 4, di = dst + x * 4;',
        '        int a = raw[si + 3], add = 255 - a;',
        '        int b = raw[si] + add, g = raw[si + 1] + add, r = raw[si + 2] + add;',
        '        flat[di] = (byte)(b > 255 ? 255 : b);',
        '        flat[di + 1] = (byte)(g > 255 ? 255 : g);',
        '        flat[di + 2] = (byte)(r > 255 ? 255 : r);',
        '        flat[di + 3] = 255;',
        '      }',
        '    }',
        '    using (var bmp = new System.Drawing.Bitmap(W, H, System.Drawing.Imaging.PixelFormat.Format32bppArgb)) {',
        '      var rc = new System.Drawing.Rectangle(0, 0, W, H);',
        '      var data = bmp.LockBits(rc, System.Drawing.Imaging.ImageLockMode.WriteOnly, System.Drawing.Imaging.PixelFormat.Format32bppArgb);',
        '      try { Marshal.Copy(flat, 0, data.Scan0, flat.Length); } finally { bmp.UnlockBits(data); }',
        '      bmp.Save(outPath, System.Drawing.Imaging.ImageFormat.Png);',
        '    }',
        '    return true;',
        '  }',
        '  public static bool SaveFlat(IntPtr hbmp, string outPath) {',
        '    try { return SaveFlatFromBmp(hbmp, outPath); } finally { DeleteObject(hbmp); }',
        '  }',
        '  public static bool SaveFlatIcon(IntPtr hIcon, string outPath) {',
        '    ICONINFO ii; if (!GetIconInfo(hIcon, out ii)) return false;',
        '    try { return ii.hbmColor != IntPtr.Zero && SaveFlatFromBmp(ii.hbmColor, outPath); }',
        '    finally { if (ii.hbmColor != IntPtr.Zero) DeleteObject(ii.hbmColor); if (ii.hbmMask != IntPtr.Zero) DeleteObject(ii.hbmMask); }',
        '  } }',
        '"@',
        `$h = [IcSh]::Get('${q(srcPath)}', 256, 256, 0)`,   // 0 = 默认（取最佳图标/缩略图，最大 256px）
        'if ($h -ne [IntPtr]::Zero) { if ([IcSh]::SaveFlat($h, \'' + q(outPath) + '\')) { Write-Output \'OK\'; exit 0 } }',
        `  $i = [System.Drawing.Icon]::ExtractAssociatedIcon('${q(srcPath)}')`,
        '  if (-not $i) { exit 1 }',
        `  if ([IcSh]::SaveFlatIcon($i.Handle, '${q(outPath)}')) { Write-Output 'OK' }`
      ].join('\n');
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
      let out = '';
      child.stdout.on('data', d => { out += d; });
      const done = ok => { try { if (!ok) fs.rmSync(outPath, { force: true }); } catch {} resolve(ok); };
      child.on('error', () => done(false));
      child.on('close', () => done(out.includes('OK') && fs.existsSync(outPath)));
    } catch { resolve(false); }
  });
}

// ---------- .max（3ds Max）内嵌预览提取 ----------
// .max 是 OLE 复合文档，保存时把视口预览图（BMP/DIB）写进 SummaryInformation 流的 PIDSI_THUMBNAIL(0x11)
// 属性（VT_CF 剪贴画格式，前面带一小段头）。这里直接从文件里抠出预览图，不依赖 3ds Max 是否安装。
function readCfbStream(filePath, streamName) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const hdr = Buffer.alloc(512);
    fs.readSync(fd, hdr, 0, 512, 0);
    if (hdr.readUInt32LE(0) !== 0xE011CFD0) return null;   // 不是 OLE 复合文档
    const sectorSize = 1 << hdr.readUInt16LE(30);
    const miniSize = 1 << hdr.readUInt16LE(32);
    const firstDirSec = hdr.readUInt32LE(48);
    const miniCutoff = hdr.readUInt32LE(56);
    const firstMiniFatSec = hdr.readUInt32LE(60);
    const fatSecs = [];
    for (let i = 0; i < 109; i++) {
      const v = hdr.readUInt32LE(76 + i * 4);
      if (v === 0xFFFFFFFF || v === 0xFFFFFFFE) break;
      fatSecs.push(v);
    }
    const secBuf = (s) => { const b = Buffer.alloc(sectorSize); fs.readSync(fd, b, 0, sectorSize, (s + 1) * sectorSize); return b; };
    const fat = [];
    for (const s of fatSecs) { const b = secBuf(s); for (let i = 0; i < sectorSize; i += 4) fat.push(b.readUInt32LE(i)); }
    const chain = (start) => {
      const parts = [];
      let s = start;
      while (s < 0xFFFFFFFA && parts.length < 200000) { parts.push(secBuf(s)); s = fat[s]; }
      return Buffer.concat(parts);
    };
    const dir = chain(firstDirSec);
    const entries = [];
    for (let off = 0; off + 128 <= dir.length; off += 128) {
      const type = dir.readUInt8(off + 66);
      if (type === 0) continue;
      const nameLen = dir.readUInt16LE(off + 64);
      if (nameLen < 2) continue;
      entries.push({
        name: dir.subarray(off, off + nameLen - 2).toString('utf16le'), type,
        start: dir.readUInt32LE(off + 116), size: Number(dir.readBigUInt64LE(off + 120))
      });
    }
    // 属性集流名按 CFB 规范带 0x05 前缀
    const target = entries.find(e => (e.name === streamName || e.name === '\u0005' + streamName) && e.type === 2);
    if (!target || !target.size) return null;
    if (target.size >= miniCutoff) return chain(target.start).subarray(0, target.size);
    const root = entries.find(e => e.type === 5);
    if (!root) return null;
    const miniFat = [];
    let ms = firstMiniFatSec;
    while (ms < 0xFFFFFFFA) { const b = secBuf(ms); for (let i = 0; i < sectorSize; i += 4) miniFat.push(b.readUInt32LE(i)); ms = fat[ms]; }
    const miniStream = chain(root.start);
    const parts = [];
    let s = target.start;
    while (s < 0xFFFFFFFA && parts.length < 200000) { parts.push(miniStream.subarray(s * miniSize, (s + 1) * miniSize)); s = miniFat[s]; }
    return Buffer.concat(parts).subarray(0, target.size);
  } finally { fs.closeSync(fd); }
}
// 从属性集里找 VT_CF(0x47) 预览数据，再按签名抠出 PNG / JPEG / BMP / DIB
function extractMaxPreviewImage(srcPath, outBase) {
  const sum = readCfbStream(srcPath, 'SummaryInformation');
  if (!sum || sum.length < 28 || sum.readUInt16LE(0) !== 0xFFFE) return null;
  const cSections = sum.readUInt32LE(24);
  for (let si = 0; si < cSections; si++) {
    const secOff = sum.readUInt32LE(28 + si * 20 + 16);
    const cProps = sum.readUInt32LE(secOff + 4);
    for (let pi = 0; pi < cProps; pi++) {
      const off = sum.readUInt32LE(secOff + 8 + pi * 8 + 4);
      const p = secOff + off;
      if (p + 12 > sum.length || sum.readUInt16LE(p) !== 0x0047) continue;   // VT_CF
      // VT_CF 布局：type(4) + cbData(4) + clipformat(4) + 载荷(cbData-4)
      const cbData = sum.readUInt32LE(p + 4);
      const data = sum.subarray(p + 12, Math.min(sum.length, p + 8 + cbData));
      for (let i = 0; i < data.length - 40; i++) {
        if (data[i] === 0x89 && data[i + 1] === 0x50 && data[i + 2] === 0x4E && data[i + 3] === 0x47) {
          fs.writeFileSync(outBase + '.png', data.subarray(i));
          return outBase + '.png';
        }
        if (data[i] === 0xFF && data[i + 1] === 0xD8 && data[i + 2] === 0xFF) {
          let end = data.length;
          for (let j = i + 3; j < data.length - 1; j++) if (data[j] === 0xFF && data[j + 1] === 0xD9) { end = j + 2; break; }
          fs.writeFileSync(outBase + '.jpg', data.subarray(i, end));
          return outBase + '.jpg';
        }
        if (data[i] === 0x42 && data[i + 1] === 0x4D) {
          const bfSize = data.readUInt32LE(i + 2), offBits = data.readUInt32LE(i + 10), biSize = data.readUInt32LE(i + 14);
          if (bfSize > 100 && bfSize <= data.length - i && offBits >= 26 && offBits < 2000 && biSize >= 40) {
            fs.writeFileSync(outBase + '.bmp', data.subarray(i, i + bfSize));
            return outBase + '.bmp';
          }
        }
        if (data.readUInt32LE(i) === 40 && data.readUInt16LE(i + 12) === 1 && [4, 8, 16, 24, 32].includes(data.readUInt16LE(i + 14))
          && data.readUInt32LE(i + 4) > 4 && data.readUInt32LE(i + 4) < 8192
          && data.readInt32LE(i + 8) !== 0 && Math.abs(data.readInt32LE(i + 8)) < 8192) {
          // 裸 DIB（BITMAPINFOHEADER）：包一层 BMP 文件头另存
          const bitCount = data.readUInt16LE(i + 14);
          const colors = data.readUInt32LE(i + 32) || (bitCount <= 8 ? 1 << bitCount : 0);
          const offBits = 14 + 40 + colors * 4;
          const rest = data.subarray(i);
          const bmp = Buffer.alloc(14 + rest.length);
          bmp.write('BM', 0, 'latin1');
          bmp.writeUInt32LE(bmp.length, 2);
          bmp.writeUInt32LE(offBits, 10);
          rest.copy(bmp, 14);
          fs.writeFileSync(outBase + '.bmp', bmp);
          return outBase + '.bmp';
        }
      }
    }
  }
  return null;
}
// sharp 不解 BMP：手动解 BI_RGB 24/32bpp（含顶向下负高度）为 RGB 原始像素
function bmpToRawRgb(buf) {
  if (buf.length < 54 || buf.toString('latin1', 0, 2) !== 'BM') return null;
  const o = 14 + buf.readUInt32LE(14) - 40;   // 跳过扩展头（biSize>40 时）
  const width = buf.readInt32LE(18), hRaw = buf.readInt32LE(22);
  const planes = buf.readUInt16LE(26), bitCount = buf.readUInt16LE(28), compression = buf.readUInt32LE(30);
  const offBits = buf.readUInt32LE(10);
  const height = Math.abs(hRaw);
  if (planes !== 1 || compression !== 0 || ![24, 32].includes(bitCount) || !width || !height || width * height > 64e6) return null;
  const bpp = bitCount / 8;
  const rowSize = Math.floor((bitCount * width + 31) / 32) * 4;
  if (offBits + rowSize * height > buf.length + 3) return null;
  const out = Buffer.alloc(width * height * 3);
  const topDown = hRaw < 0;
  for (let y = 0; y < height; y++) {
    const srcRow = offBits + (topDown ? y : height - 1 - y) * rowSize;
    const dstRow = y * width * 3;
    for (let x = 0; x < width; x++) {
      const s = srcRow + x * bpp, d = dstRow + x * 3;
      out[d] = buf[s + 2]; out[d + 1] = buf[s + 1]; out[d + 2] = buf[s];   // BGR → RGB
    }
  }
  return { data: out, width, height };
}
function libDirOf(lib) {
  // 资源库目录：支持自定义位置（lib.dir），默认在 appdata/libs/<id>
  return (lib && lib.dir) ? lib.dir : path.join(LIBS_DIR, lib.id);
}

// 原版 Pixcall 标准资源库骨架：隐藏 .pixcall（元数据）+ .pixcall.cache（缓存）
function ensurePixcallSkel(dir) {
  const px = path.join(dir, '.pixcall');
  try {
    fs.mkdirSync(px, { recursive: true });
    fs.mkdirSync(path.join(px, 'database'), { recursive: true });
    fs.mkdirSync(path.join(px, 'index'), { recursive: true });
    fs.mkdirSync(path.join(px, 'trash'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.pixcall.cache', 'thumbs'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.pixcall.cache', 'previews'), { recursive: true });
    const cfg = path.join(px, 'config.json');
    if (!fs.existsSync(cfg)) {
      fs.writeFileSync(cfg, JSON.stringify({
        preferences: {
          cache_path: null, default_layout_mode: null,
          default_sort_by: null, default_sort_order: null,
          max_cache_size: 5368709120
        }
      }, null, 2));
    }
    // 库 ID 标记文件（原版：<uuid>.id）与密钥文件（keystore / keystore.backup）
    if (!fs.readdirSync(px).some(n => /^[0-9a-f-]{36}\.id$/i.test(n))) {
      fs.writeFileSync(path.join(px, crypto.randomUUID() + '.id'), '');
    }
    const ks = path.join(px, 'keystore');
    if (!fs.existsSync(ks)) {
      const key = crypto.randomBytes(64);
      fs.writeFileSync(ks, key);
      fs.writeFileSync(path.join(px, 'keystore.backup'), key);
    }
    // Windows 下把 .pixcall / .pixcall.cache 设为隐藏目录
    if (process.platform === 'win32') {
      for (const d of ['.pixcall', '.pixcall.cache']) {
        try { spawn('attrib', ['+h', path.join(dir, d)], { windowsHide: true }).on('error', () => {}); } catch {}
      }
    }
  } catch {}
}

// 文件夹链 → 磁盘相对路径（标准库：素材按文件夹树存成真实目录；旧版布局返回 '' 即扁平 files/）
// 文件夹排序用稀疏 ranking 步长（对齐原版大数间隔，便于中间插序）
const ORDER_STEP = 1000000;

// 文件夹链 → 磁盘相对路径（纯函数版，迁移用任意 folders 数组）
function folderRelOf(foldersArr, folderId) {
  const parts = [];
  let cur = folderId ? foldersArr.find(f => f.id === folderId) : null;
  let guard = 0;
  while (cur && cur.id !== 'root' && guard++ < 64) {
    parts.unshift(String(cur.name || '未命名').replace(/[\\/:*?"<>|]/g, '_'));
    cur = foldersArr.find(f => f.id === cur.parentId);
  }
  return parts.join(path.sep);
}
function folderRelPath(folderId) {
  if (LIB_MODE !== 'standard') return '';
  return folderRelOf(state.folders, folderId);
}
// 路径穿越防护：rel 必须落在 root 内
function safeInside(root, rel) {
  const base = path.normalize(root);
  const p = path.normalize(path.join(root, rel));
  return p === base || p.startsWith(base + path.sep) ? p : null;
}
// 同目录重名消歧（导入惯例：`(n) ` 前缀）
function uniqName(dir, name) {
  let out = name, n = 1;
  while (fs.existsSync(path.join(dir, out))) out = `(${n++}) ` + name;
  return out;
}
// 同级文件夹重名消歧（1:1 目录树要求磁盘同级唯一）
function siblingFolderName(parentId, name, excludeId) {
  let out = name, n = 1;
  while (state.folders.some(x => (x.parentId || 'root') === (parentId || 'root')
    && x.id !== excludeId && !x.trashed && x.name === out)) {
    out = `(${n++}) ` + name;
  }
  return out;
}
// 磁盘改名带重试：Windows 上瞬时占用（缩略图生成/杀毒扫描/索引服务）会让 rename 报 EPERM/EBUSY，稍候重试即可过。
// 重试前先 freeTreeHandles 释放本进程句柄（缩略图 sharp/ffmpeg 读源文件是「Node.js 占用」主因），并放大重试窗口
async function renameWithRetry(src, dest, tries = 8) {
  await freeTreeHandles(src);
  let last;
  for (let i = 0; i < tries; i++) {
    try { fs.renameSync(src, dest); return; } catch (e) {
      last = e;
      if (e.code !== 'EPERM' && e.code !== 'EBUSY') throw e;
      await new Promise(r => setTimeout(r, 200 * (i + 1)));   // 200/400/600ms 退避
    }
  }
  throw last;
}
// ===== 后台改名队列 =====
// 磁盘 rename 被瞬时占用（杀毒/索引/预览缩略图）卡住时不再报错打断用户：索引立即提交新名字，
// 磁盘改名进后台队列持续重试到成功（持久化到 state，重启后继续），从根本上消灭「移动/改名失败：被占用」报错
const pendingRenames = [];
let _renameWorkerBusy = false;
function enqueueRename(src, dest) {
  if (pendingRenames.some(x => x.dest === dest)) return;
  pendingRenames.push({ src, dest });
  if (state) state.pendingRenames = pendingRenames;
  saveState();
}
// 后台改名进行中的磁盘路径（源/目标及其子树）：磁盘对账/缺失清扫一律跳过——
// 索引已提交新名字、磁盘还在旧名字的短暂分叉期不能被误判为「文件消失」清掉
function hitPendingRename(abs) {
  const k = path.normalize(String(abs || '')).toLowerCase();
  if (!k) return false;
  return pendingRenames.some(it => {
    const s = path.normalize(it.src).toLowerCase(), d = path.normalize(it.dest).toLowerCase();
    return k === s || k === d || k.startsWith(s + path.sep) || k.startsWith(d + path.sep);
  });
}
setInterval(async () => {
  if (_renameWorkerBusy || !pendingRenames.length) return;
  _renameWorkerBusy = true;
  try {
    for (const it of [...pendingRenames]) {
      const done = () => { const i = pendingRenames.indexOf(it); if (i >= 0) pendingRenames.splice(i, 1); };
      if (fs.existsSync(it.dest)) { done(); continue; }        // 目标已到位（外部已完成）
      if (!fs.existsSync(it.src)) { done(); continue; }        // 源已不在（外部已处理），不再纠缠
      await freeTreeHandles(it.src);
      try { fs.renameSync(it.src, it.dest); done(); } catch {}
    }
    if (state) state.pendingRenames = pendingRenames;
    saveState();
  } finally { _renameWorkerBusy = false; }
}, 3000);

// ====== 文件占用检测与解除 ======
// 快速检查文件是否被占用（能否以读写方式打开）
function isFileLocked(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r+');
    fs.closeSync(fd);
    return false;
  } catch { return true; }
}
// Windows Restart Manager API（PowerShell 内联 C# P/Invoke）：查出占用指定文件的进程列表
// 返回 [{pid, name}] / []（未被占用） / null（查询失败）
const RM_LOCK_SCRIPT = `Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class RmLock {
    [StructLayout(LayoutKind.Sequential)]
    public struct UP { public int id; public System.Runtime.InteropServices.ComTypes.FILETIME t; }
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    public struct PI {
        public UP p;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string app;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string svc;
        public int type; public uint status; public uint sess;
        [MarshalAs(UnmanagedType.Bool)] public bool restart;
    }
    [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)]
    static extern int RmRegisterResources(uint h, uint nf, string[] ff, uint na, UP[] aa, uint ns, string[] ss);
    [DllImport("rstrtmgr.dll", CharSet=CharSet.Auto)]
    static extern int RmStartSession(out uint h, int f, string k);
    [DllImport("rstrtmgr.dll")]
    static extern int RmEndSession(uint h);
    [DllImport("rstrtmgr.dll")]
    static extern int RmGetList(uint h, out uint n, ref uint c, PI[] i, ref uint r);
    public static string Go(string path) {
        uint h;
        if (RmStartSession(out h, 0, Guid.NewGuid().ToString()) != 0) return "ERR:start";
        try {
            if (RmRegisterResources(h, 1, new[]{path}, 0, null, 0, null) != 0) return "ERR:reg";
            uint n = 0, c = 0, r = 0;
            int res = RmGetList(h, out n, ref c, null, ref r);
            if (res == 0) return "NONE";
            if (res != 234) return "ERR:" + res;
            var i = new PI[n]; c = n;
            RmGetList(h, out n, ref c, i, ref r);
            var o = new List<string>();
            for (int j = 0; j < c; j++) o.Add(i[j].p.id + "|" + i[j].app);
            return string.Join("\\n", o.ToArray());
        } finally { RmEndSession(h); }
    }
}
'@
[RmLock]::Go('__PATH__')`;
function getLockingProcesses(filePath) {
  return new Promise(resolve => {
    const escaped = String(filePath).replace(/'/g, "''");
    const script = RM_LOCK_SCRIPT.replace('__PATH__', escaped);
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    let out = '';
    let done = false;
    child.stdout.on('data', d => out += d);
    child.on('error', () => { if (!done) { done = true; resolve(null); } });
    child.on('close', () => {
      if (done) return;
      done = true;
      const lines = out.trim().split(/[\r\n]+/).filter(l => l.trim());
      if (!lines.length) return resolve(null);
      if (lines[0] === 'NONE') return resolve([]);
      if (lines[0].startsWith('ERR')) return resolve(null);
      const procs = lines.map(l => {
        const idx = l.indexOf('|');
        return { pid: parseInt(l.slice(0, idx)), name: (l.slice(idx + 1) || '未知进程').trim() };
      }).filter(x => !isNaN(x.pid));
      resolve(procs);
    });
    setTimeout(() => { if (!done) { done = true; try { child.kill(); } catch {} resolve(null); } }, 15000);
  });
}
// 强制结束进程（Windows taskkill，兜底 Node process.kill）
function killProcess(pid) {
  return new Promise(resolve => {
    exec(`taskkill /PID ${pid} /F`, { windowsHide: true }, () => resolve());
  });
}

// ---------- 旧版扁平布局 → 原版标准库一次性安全迁移 ----------
// files/ 扁平散放的素材按数据库文件夹树落成真实目录树（软件树 = 磁盘树 1:1，空文件夹也建真实目录）；
// 剥离 `<13位时间戳>-` 上传前缀恢复原名，同名冲突加 `(n) ` 前缀；
// 废纸篓条目移入 .pixcall/trash（保留原目录树 + 原名）；thumbs/previews 迁入 .pixcall.cache；
// 安全性：先备份 library.json + main.db，全部物理移动记账，校验（文件数一致 + 全部落位 + 原名）失败整体回滚。
function migrateLegacyLibToStandard(dir) {
  const rootJson = path.join(dir, 'library.json');
  const legacyDb = path.join(dir, 'database', 'main.db');
  if (fs.existsSync(path.join(dir, '.pixcall'))) return false;      // 已是标准库
  if (!fs.existsSync(rootJson) && !fs.existsSync(legacyDb)) return false;

  // 备份放在库根之外（appdata/backups/）：库根保持与软件树 1:1，且不会被标准库磁盘同步当成素材导入
  const backupDir = path.join(APPDATA, 'backups', path.basename(dir) + '-pre-standard-' + Date.now());
  fs.mkdirSync(backupDir, { recursive: true });
  // ① 备份元数据（library.json + main.db + WAL 残留）
  for (const n of ['library.json', 'library.json.imported.bak']) {
    const p = path.join(dir, n);
    if (fs.existsSync(p)) fs.copyFileSync(p, path.join(backupDir, n));
  }
  for (const n of ['main.db', 'main.db-wal', 'main.db-shm']) {
    const p = path.join(dir, 'database', n);
    if (fs.existsSync(p)) fs.copyFileSync(p, path.join(backupDir, n));
  }

  const journal = [];                                               // [src, dst] 物理移动记账（回滚倒序还原）
  const move = (src, dst) => {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    try { fs.renameSync(src, dst); }
    catch {
      fs.copyFileSync(src, dst);
      try { fs.unlinkSync(src); } catch {}
    }
    journal.push([src, dst]);
  };
  const createdPixcall = !fs.existsSync(path.join(dir, '.pixcall'));
  const createdCache = !fs.existsSync(path.join(dir, '.pixcall.cache'));
  try {
    // ② 读旧状态（SQLite 为准，library.json 兜底）
    let st = null;
    try { st = JSON.parse(fs.readFileSync(rootJson, 'utf8')); } catch {}
    st = st && typeof st === 'object' ? st : {};
    if (!Array.isArray(st.folders)) st.folders = [];
    if (!Array.isArray(st.files)) st.files = [];
    if (fs.existsSync(legacyDb)) {
      store.open(legacyDb);
      try {
        const loaded = store.hydrate(st, rootJson);
        if (loaded) st = loaded;
      } finally { store.close(); }
    }
    if (!st.folders.some(f => f && f.id === 'root')) {
      st.folders.unshift({ id: 'root', name: '全部文件', parentId: null, coverFileId: null, pinned: false, createdAt: Date.now() });
    }
    const expected = st.files.length;

    // ③ 同级文件夹重名消歧（磁盘同级目录唯一 → 树 1:1；Windows 大小写不敏感）
    const used = new Map();
    for (const fd of st.folders) {
      if (!fd || fd.id === 'root') continue;
      const key = fd.parentId || 'root';
      if (!used.has(key)) used.set(key, new Set());
      const set = used.get(key);
      const base = String(fd.name || '未命名').replace(/[\\/:*?"<>|]/g, '_');
      let out = base, n = 1;
      while (set.has(out.toLowerCase())) out = `(${n++}) ` + base;
      set.add(out.toLowerCase());
      fd.name = out;
    }

    // ④ 建齐文件夹真实目录（含空文件夹；被删树建在废纸篓里，保原树原名）
    const TRASH = path.join(dir, '.pixcall', 'trash');
    const topTrashedOf = (folderId) => {
      let cur = st.folders.find(x => x.id === folderId), top = null, guard = 0;
      while (cur && cur.id !== 'root' && guard++ < 64) {
        if (cur.trashed) top = cur;
        cur = st.folders.find(x => x.id === cur.parentId);
      }
      return top;
    };
    for (const fd of st.folders) {
      if (!fd || fd.id === 'root') continue;
      const rel = folderRelOf(st.folders, fd.id);
      if (fd.trashed) {
        const dest = safeInside(TRASH, rel);
        if (!dest) throw new Error('非法废纸篓路径: ' + rel);
        fs.mkdirSync(dest, { recursive: true });
        fd.trashPath = topTrashedOf(fd.parentId) ? null : path.relative(dir, dest);
      } else {
        const dest = safeInside(dir, rel);
        if (!dest) throw new Error('非法目标路径: ' + rel);
        fs.mkdirSync(dest, { recursive: true });
        fd.trashPath = null;
      }
    }

    // ⑤ 逐文件落位（剥时间戳前缀恢复原名，重名 `(n) ` 消歧）
    const stripTs = (s) => {
      const m = String(s || '').match(/^\d{13}-(.+)$/);
      return (m ? m[1] : String(s || '')).replace(/[\\/:*?"<>|]/g, '_');
    };
    let moved = 0;
    const missing = [];
    for (const f of st.files) {
      const src = path.join(dir, 'files', path.basename(String(f.path || f.name || '')));
      const relDir = folderRelOf(st.folders, f.folderId || 'root');
      const top = topTrashedOf(f.folderId);
      const toTrash = !!(f.trashed || top);
      const destDir = toTrash ? safeInside(TRASH, relDir) : safeInside(dir, relDir);
      if (!destDir) throw new Error('非法目标路径: ' + relDir);
      const want = stripTs(f.name || path.basename(String(f.path || '')));
      f.trashed = toTrash;
      f.trashPath = null;
      if (!fs.existsSync(src)) {                                   // 磁盘缺失：仅对齐元数据
        missing.push(String(f.name));
        f.name = want;
        f.path = path.join(relDir, want);
        continue;
      }
      fs.mkdirSync(destDir, { recursive: true });
      const name = uniqName(destDir, want);
      const dest = path.join(destDir, name);
      move(src, dest);
      f.name = name;
      f.ext = (path.extname(name).slice(1) || '').toLowerCase();
      f.type = typeOf(f.ext);
      f.path = path.join(relDir, name);
      if (toTrash && !top) f.trashPath = path.relative(dir, dest); // 单独进废纸篓的文件；树内随整树走 = null
      moved++;
    }

    // ⑥ files/ 残留（不在数据库的临时/锁文件）→ 备份目录，库树保持 1:1
    const filesDir = path.join(dir, 'files');
    if (fs.existsSync(filesDir)) {
      for (const n of fs.readdirSync(filesDir)) move(path.join(filesDir, n), path.join(backupDir, 'files-leftover', n));
      try { fs.rmdirSync(filesDir); } catch {}
    }

    // ⑦ 元数据与缓存目录：database → .pixcall/database；thumbs/previews → .pixcall.cache/*；
    //    根目录 library.json 等移入备份（留根会被当成素材导入）
    if (fs.existsSync(path.join(dir, 'database'))) move(path.join(dir, 'database'), path.join(dir, '.pixcall', 'database'));
    ensurePixcallSkel(dir);
    for (const a of ['thumbs', 'previews']) {
      const srcDir = path.join(dir, a);
      if (!fs.existsSync(srcDir)) continue;
      for (const n of fs.readdirSync(srcDir)) move(path.join(srcDir, n), path.join(dir, '.pixcall.cache', a, n));
      try { fs.rmdirSync(srcDir); } catch {}
    }
    for (const n of ['library.json', 'library.json.imported.bak']) {
      const p = path.join(dir, n);
      if (fs.existsSync(p)) move(p, path.join(backupDir, n));
    }

    // ⑧ 校验：文件数一致 + 全部落位 + 原名无时间戳前缀
    const problems = [];
    if (st.files.length !== expected) problems.push(`文件数不一致 ${st.files.length} != ${expected}`);
    let onDisk = 0;
    for (const f of st.files) {
      const p = f.trashPath ? path.join(dir, f.trashPath) : path.join(f.trashed ? TRASH : dir, String(f.path || ''));
      if (fs.existsSync(p)) onDisk++;
      else problems.push('缺失: ' + f.path);
    }
    if (onDisk !== expected) problems.push(`落盘数 ${onDisk} != ${expected}`);
    for (const f of st.files) {
      if (/^\d{13}-/.test(String(f.name))) { problems.push('仍带时间戳前缀: ' + f.name); break; }
    }
    if (problems.length) throw new Error(problems.slice(0, 5).join('; '));

    // ⑨ 持久化：重写 SQLite + library.json（以迁移后状态为准）
    fs.writeFileSync(path.join(dir, '.pixcall', 'library.json'), JSON.stringify(st));
    store.open(path.join(dir, '.pixcall', 'database', 'main.db'));
    try { store.saveFull(st); } finally { store.close(); }
    fs.writeFileSync(path.join(backupDir, 'move-manifest.json'),
      JSON.stringify(journal.map(([s, d]) => [path.relative(dir, s), path.relative(dir, d)]), null, 1));
    console.log(`[migrate] ${dir}: 落位 ${moved} / ${expected} 个文件（缺失 ${missing.length}），废纸篓 ${st.files.filter(f => f.trashed).length} 个 → 标准库布局完成`);
    return true;
  } catch (e) {
    // 回滚：倒序还原全部物理移动 + 恢复备份数据库/元数据 + 撤掉新建骨架
    for (let i = journal.length - 1; i >= 0; i--) {
      const [src, dst] = journal[i];
      try {
        fs.mkdirSync(path.dirname(src), { recursive: true });
        if (fs.existsSync(dst)) fs.renameSync(dst, src);
      } catch {}
    }
    for (const n of ['main.db', 'main.db-wal', 'main.db-shm']) {
      const b = path.join(backupDir, n);
      if (fs.existsSync(b)) {
        try { fs.mkdirSync(path.join(dir, 'database'), { recursive: true }); fs.copyFileSync(b, path.join(dir, 'database', n)); } catch {}
      }
    }
    for (const n of ['library.json', 'library.json.imported.bak']) {
      const b = path.join(backupDir, n);
      if (fs.existsSync(b)) { try { fs.copyFileSync(b, path.join(dir, n)); } catch {} }
    }
    if (createdPixcall) { try { fs.rmSync(path.join(dir, '.pixcall'), { recursive: true, force: true }); } catch {} }
    if (createdCache) { try { fs.rmSync(path.join(dir, '.pixcall.cache'), { recursive: true, force: true }); } catch {} }
    console.error('[migrate] 失败已回滚:', dir, e.message);
    return false;
  }
}

function loadLibrary(id, dirOverride) {
  // 该库的所有全局量（state / 目录 / 索引）都写进独立运行时上下文，多库并存互不串扰
  const ctx = newCtx(id);
  ALS.run(ctx, () => loadLibraryBody(id, dirOverride));
  libCtxById.set(id, ctx);
  return ctx;
}
// 按需加载（会话切换时）：已加载的库复用同一份内存态，避免重复读盘/双写
function ensureRuntime(id) {
  const exist = libCtxById.get(id);
  if (exist && config.libs.some(l => l.id === id)) return exist;
  return loadLibrary(id);
}
function loadLibraryBody(id, dirOverride) {
  const lib = config.libs.find(x => x.id === id);
  const dir = dirOverride || libDirOf(lib);
  LIB_DIR = dir;
  fs.mkdirSync(dir, { recursive: true });
  // 旧版扁平布局 → 原版标准库（一次性安全迁移；失败自动回滚并保持 legacy，不受影响）
  try { migrateLegacyLibToStandard(dir); } catch (e) { console.error('[migrate]', dir, e.message); }
  // 布局判定：带 .pixcall 或两者皆无（新库）→ standard；旧版 Chui 库（library.json 标记或已建 database/main.db）→ legacy
  // 注意：迁移后 library.json 仍保留在原位作为标记，保证布局判定跨重启稳定
  const hasPixcall = fs.existsSync(path.join(dir, '.pixcall'));
  const legacy = !hasPixcall && (fs.existsSync(path.join(dir, 'library.json')) || fs.existsSync(path.join(dir, 'database', 'main.db')));
  if (legacy) {
    LIB_MODE = 'legacy';
    fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'thumbs'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'previews'), { recursive: true });
    FILES_DIR = path.join(dir, 'files');
    THUMBS_DIR = path.join(dir, 'thumbs');
    PREVIEWS_DIR = path.join(dir, 'previews');
    STATE_FILE = path.join(dir, 'library.json');
    TRASH_DIR = '';
  } else {
    LIB_MODE = 'standard';
    ensurePixcallSkel(dir);
    FILES_DIR = dir;                                              // 素材 = 库根下的真实文件树
    THUMBS_DIR = path.join(dir, '.pixcall.cache', 'thumbs');
    PREVIEWS_DIR = path.join(dir, '.pixcall.cache', 'previews');
    STATE_FILE = path.join(dir, '.pixcall', 'library.json');
    TRASH_DIR = path.join(dir, '.pixcall', 'trash');
    // 兼容：老库根目录的 library.json（无 .pixcall）已由 legacy 分支处理；此处仅在标准库缺省时用默认值
    if (!fs.existsSync(STATE_FILE) && fs.existsSync(path.join(dir, 'library.json'))) {
      try { fs.renameSync(path.join(dir, 'library.json'), STATE_FILE); } catch {}
    }
  }
  try { state = Object.assign({}, JSON.parse(JSON.stringify(DEFAULT_STATE)), JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))); }
  catch { state = JSON.parse(JSON.stringify(DEFAULT_STATE)); }
  // SQLite 持久层（同原版）：打开 .pixcall/database/main.db（旧版布局建 database/main.db）
  // 库有数据 → 以 SQLite 为准覆盖 state；空库且存在旧 library.json → 自动迁移进 SQLite（原文件改名备份）
  const dbPath = path.join(LIB_DIR, LIB_MODE === 'standard' ? '.pixcall/database/main.db' : 'database/main.db');
  ctxNow().dbPath = dbPath;
  store.open(dbPath);
  {
    const fallback = state;
    const loaded = store.hydrate(fallback, STATE_FILE);
    if (loaded) state = loaded;
  }
  if (!state.settings.plugins) state.settings.plugins = { image: true, video: true, pdf: true, text: true, eagle: true, model3d: true, audio: true, docx: true, palette: true };
  // ④ 文件夹视图默认只显示直属文件（不穿透聚合）：新默认 false；旧库存量 true 一次性迁到新默认，
  // 用户之后仍可在「偏好设置 → 浏览时包含子文件夹」或文件夹右键里手动开启（设置保留原语义）
  if (!state.settings._subEntriesMigrated) { state.settings.showSubFolderEntries = false; state.settings._subEntriesMigrated = true; }
  // ⑤ 默认忽略规则扩清单（开发/工程伴随文件）：已保存值仍是旧默认 6 条（用户从未自定义）→ 一次性迁到新默认；
  // 用户自定义过的（与旧默认不一致）保留原样。未设置（null）也直接给新默认。
  if (!state.settings._ignoreMigrated) {
    const OLD_DEFAULT = ['node_modules', '~$*', '*.bak', '*.swp', '*.tmp', '*.temp'];
    const cur = Array.isArray(state.settings.ignoreRules) ? state.settings.ignoreRules : null;
    const sameAsOld = cur && cur.length === OLD_DEFAULT.length && OLD_DEFAULT.every(r => cur.includes(r));
    if (!cur || sameAsOld) state.settings.ignoreRules = [...DEFAULT_IGNORE_RULES];
    state.settings._ignoreMigrated = true;
  }
  for (const k of ['model3d', 'audio', 'docx', 'palette', 'archiveview']) if (!(k in state.settings.plugins)) state.settings.plugins[k] = true;
  if (!Array.isArray(state.settings.pluginStore) || !state.settings.pluginStore.length) state.settings.pluginStore = JSON.parse(JSON.stringify(DEFAULT_STATE.settings.pluginStore));
  else {
    // 合并新内置插件（保留用户已有的启用/安装状态）
    for (const p of DEFAULT_STATE.settings.pluginStore) {
      const old = state.settings.pluginStore.find(x => x.id === p.id);
      if (!old) state.settings.pluginStore.push(JSON.parse(JSON.stringify(p)));
      else { old.icon = p.icon; old.group = p.group; old.desc = p.desc; old.official = p.official; if (!old.version) old.version = p.version; }
    }
    // 同步 plugins 开关与 pluginStore
    for (const p of state.settings.pluginStore) state.settings.plugins[p.id] = p.installed ? p.enabled !== false : false;
  }
  if (!state.settings.cellInfo || typeof state.settings.cellInfo !== 'object') state.settings.cellInfo = { name: true, size: true, dimensions: true, rating: true, tags: true };
  // 默认设置：缩略图最大高度 800px、文件列表缩略图间距 20px（老库补齐默认值）
  if (state.settings.thumbMaxHeight === undefined || state.settings.thumbMaxHeight === null) state.settings.thumbMaxHeight = 800;
  if (state.settings.thumbGap === undefined || state.settings.thumbGap === null) state.settings.thumbGap = 20;
  // 智能 AI 设置补齐默认值（老库兼容）：分渠道 Key/Base 与提示词字段
  {
    const ai = state.settings.ai = state.settings.ai || JSON.parse(JSON.stringify(DEFAULT_STATE.settings.ai));
    if (typeof ai.service !== 'string' || !ai.service) ai.service = 'openai';
    ai.serviceKeys = Object.assign({ zhipu: '', ollama: '', lmstudio: '', openai: '' }, ai.serviceKeys || {});
    ai.serviceBases = Object.assign({ zhipu: 'https://open.bigmodel.cn/api/paas/v4', ollama: 'http://localhost:11434/v1', lmstudio: 'http://localhost:1234/v1', openai: '' }, ai.serviceBases || {});
    ai.prompts = Object.assign({ tag: '', rename: '', describe: '', vision: '' }, ai.prompts || {});
  }
  // 标签迁移：清掉旧版内置的三个固定标签/分组（用户定制无效），保留用户自定义内容
  {
    const oldTagIds = new Set(['tag-1', 'tag-2', 'tag-3']);
    const oldTgIds = new Set(['tg-default', 'tg-work', 'tg-life']);
    state.tags = (state.tags || []).filter(t => !oldTagIds.has(t.id));
    for (const f of state.files || []) f.tags = (f.tags || []).filter(t => !oldTagIds.has(t));
    state.tagGroups = (state.tagGroups || []).filter(g => !oldTgIds.has(g.id));
    for (const t of state.tags) if (oldTgIds.has(t.groupId) || !state.tagGroups.some(g => g.id === t.groupId)) t.groupId = 'tg-none';
  }
  if (!state.tagGroups.some(g => g.id === 'tg-none')) state.tagGroups.unshift({ id: 'tg-none', name: '未分类', color: '#888888', order: -1 });
  // 启动自愈：回收空壳自动目录链（历史中断残留的「C:」等盘符目录链空壳在此兜底清掉）
  try { if (pruneAutoFolders()) saveState(true); } catch (e) { console.error('[prune]', e.message); }
  // 恢复后台改名队列：上次被占用卡住的磁盘改名，重启后继续重试到落位
  try {
    if (Array.isArray(state.pendingRenames)) {
      pendingRenames.length = 0;
      for (const it of state.pendingRenames) if (it && it.src && it.dest) pendingRenames.push({ src: it.src, dest: it.dest });
    }
  } catch (e) { console.error('[rename-queue]', e.message); }
  // 标准库：与磁盘真实文件树保持同步（补索引新文件、清理消失文件、建齐文件夹链）
  if (LIB_MODE === 'standard') { syncStandardLib().catch(e => console.error('[sync]', e.message)); }
  // 文件夹排序字段：旧数据无 order 时按创建序补齐（同级 order=0..n，拖动换序后持久化）
  {
    const groups = new Map();
    for (const f of state.folders) {
      if (!f || f.id === 'root') continue;
      const k = f.parentId || 'root';
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(f);
    }
    for (const list of groups.values()) {
      list.sort((a, b) => (a.order ?? 1e15) - (b.order ?? 1e15) || (a.createdAt || 0) - (b.createdAt || 0) || String(a.name).localeCompare(String(b.name)));
      // 原版式稀疏 ranking：只补缺失，保留既有值，避免每次启动重排
      let next = list.reduce((m, x) => typeof x.order === 'number' ? Math.max(m, x.order) : m, 0);
      for (const x of list) if (typeof x.order !== 'number') x.order = (next += ORDER_STEP);
    }
  }
  // tantivy 式全文索引：加载 .pixcall/index/（旧版布局 database/index/），与文件集不符时自动重建
  IDX = new TantivyIndex(LIB_MODE === 'standard' ? path.join(LIB_DIR, '.pixcall', 'index') : path.join(LIB_DIR, 'database', 'index'));
  IDX.load(state);
  IDX.flushNow();
}

// ---------- 标准库磁盘同步（原版素材保存逻辑：素材是库文件夹里的真实文件，元数据存 .pixcall） ----------
// _ 前缀只忽略单下划线（_cache/_temp 等），双下划线（__tmp_ 测试夹具等）不忽略
const IGNORE_RE = /(^|[\\/])(\.[^\\/]*|_(?!_)[^\\/]*|node_modules)([\\/]|$)|^~\$|(\.backup|\.bak|\.swp|\.temp|\.tmp|\.undo)$/i;
// 默认忽略规则（对应原版「恢复默认规则」）：原有默认 + 用户指定的开发/工程伴随文件
// （*.pdb 在用户清单里重复出现已去重；*.bak 与原默认重复已合并）
const DEFAULT_IGNORE_RULES = [
  'node_modules', '~$*', '*.bak', '*.swp', '*.tmp', '*.temp',
  '*.dwl', '*.dwl2', '*.json', '*.db', '*.py', '*.ps1', '*.dll', '*.mermaid', '*.pdb',
  '*.strings', '*.js', '*.pyd', '*.css', '*.baml', '*.cs', '*.editorconfig',
  '*.cache', '*.resources', '*.log', '*.pyc', '*.isl', '*.ts', '*.yml', '*.proto', '*.tsx', '*.iss'
];

// 用户自定义忽略规则（偏好设置 → 本地文件忽略规则；一行一条，支持 * ? 通配，对应原版「忽略规则」）
// 未设置（从未保存过）时按默认清单生效；用户保存过（含清空为 []）则尊重用户值
function userIgnoreFn() {
  const rules = Array.isArray(state.settings && state.settings.ignoreRules)
    ? state.settings.ignoreRules : DEFAULT_IGNORE_RULES;
  const res = rules.map(r => {
    const s = String(r).trim();
    if (!s) return null;
    return new RegExp('^' + s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
  }).filter(Boolean);
  return name => res.some(re => re.test(name));
}

// 标准库磁盘同步（原版素材保存逻辑：素材是库文件夹里的真实文件，元数据存 .pixcall）：
// 目录树异步遍历 + 新文件分批登记（批间让出事件循环、增量落盘/索引、进度进任务中心），
// 缩略图走限并发队列——建库收录几千个文件也不卡死，导入过程中界面可浏览已导入部分。
// 返回 Promise<{added, removed, total}>；loadLibrary 里后台跑不阻塞，重建接口 await 完成。
let syncRev = 0;   // 库内容同步代数：磁盘对账/手动刷新后递增，前端据此自动刷新
let _syncBusy = false;
function syncStandardLib(silent) {
  if (LIB_MODE !== 'standard') return Promise.resolve({ added: 0, removed: 0, total: 0 });
  if (_syncBusy) return Promise.resolve({ added: 0, moved: 0, removed: 0, foldersRemoved: 0, total: state.files.length });
  _syncBusy = true;
  return (async () => {
    try {
    const userIgnore = userIgnoreFn();
    const known = new Map();                       // rel(path.sep) → file 条目
    for (const f of state.files) if (!f.trashed && !isLinkEntry(f)) known.set(path.normalize(f.path), f);   // 链接条目不参与磁盘对账（网络可能离线）
    const seen = new Set();
    // 文件夹链 → folderId（缺则补建，参考原版：磁盘文件夹树即库文件夹树）
    const chainMemo = new Map();
    const seenFolderIds = new Set(['root']);
    let folderAdded = 0;
    const folderIdOfChain = (chain) => {
      const key = chain.join(' ');
      if (chainMemo.has(key)) return chainMemo.get(key);
      let parentId = 'root', cur = null;
      for (const name of chain) {
        cur = state.folders.find(x => x.parentId === parentId && x.name === name && !x.trashed);
        if (!cur) {
          // 认领：资源管理器里移动过的同名文件夹（名同、父不同）复用原条目——保住 id/图标/排序/封面与子文件归属
          // 只在本机（local）命名空间内认领：局域网/网盘文件夹与本机目录树完全隔离
          cur = state.folders.find(x => x.name === name && !x.trashed && !seenFolderIds.has(x.id) && scopeOf(x) === 'local');
          if (cur) cur.parentId = parentId;
        }
        if (!cur) {
          cur = { id: 'f' + uid(), name, parentId, coverFileId: null, pinned: false, icon: '', iconColor: '', showSubEntries: null, createdAt: Date.now() };
          state.folders.push(cur);
          folderAdded++;
        }
        seenFolderIds.add(cur.id);
        parentId = cur.id;
      }
      const id = cur ? cur.id : 'root';
      chainMemo.set(key, id);
      return id;
    };
    const job = silent ? { id: '', libId: '', name: '', total: 0, done: 0, status: 'running', error: '', startedAt: 0, finishedAt: 0 } : jobStart('扫描导入素材', 0);
    const pending = [];
    // 异步遍历目录树（每 32 个目录让出一次事件循环）；空子文件夹也镜像（磁盘子文件夹与软件内目录 1:1）
    const stack = [[FILES_DIR, []]];
    let dirs = 0;
    while (stack.length) {
      const [abs, chain] = stack.pop();
      let entries = [];
      try { entries = await fsp.readdir(abs, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (IGNORE_RE.test(e.name) || userIgnore(e.name)) continue;
        const abs2 = path.join(abs, e.name);
        if (hitPendingRename(abs2)) continue;   // 后台改名队列进行中的旧/新路径：等落位后再对账，避免重复登记/误删
        if (e.isDirectory()) { folderIdOfChain(chain.concat(e.name)); stack.push([abs2, chain.concat(e.name)]); continue; }
        if (!e.isFile()) continue;
        const rel = path.join(...chain, e.name);
        seen.add(path.normalize(rel));
        if (known.has(path.normalize(rel))) continue;
        pending.push({ abs2, rel, chain });
      }
      if ((++dirs & 31) === 0) await new Promise(r => setImmediate(r));
    }
    job.total = pending.length;
    // 磁盘上已消失的文件先做「身份保留」配对：同 size+mtime 视为同一文件（资源管理器里移动/改名不丢标注，
    // 只换路径/所属文件夹）；配不上的才视为真删除
    const vanished = [];
    for (const [rel, f] of known) if (!seen.has(rel)) vanished.push(f);
    const vanishIdx = new Map();
    for (const f of vanished) {
      const k = `${f.size}:${f.mtime}`;
      if (!vanishIdx.has(k)) vanishIdx.set(k, []);
      vanishIdx.get(k).push(f);
    }
    const movedSet = new Set();
    // 新文件分批登记（缩略图入限并发队列，不再一口气全部压上）；命中移动配对的原条目直接迁址
    await runBatches(pending, job, async (it) => {
      let st = null;
      try { st = await fsp.stat(it.abs2); } catch { return; }
      const k = `${st.size}:${st.mtimeMs}`;
      const cand = vanishIdx.get(k);
      if (cand && cand.length) {
        const f = cand.shift();
        f.path = it.rel;
        f.name = path.basename(it.rel);
        f.mtime = st.mtimeMs;
        f.folderId = folderIdOfChain(it.chain);
        movedSet.add(f);
        return;
      }
      const ext = (path.extname(it.rel).slice(1) || '').toLowerCase();
      const f = {
        id: uid() + uid(), name: path.basename(it.rel), path: it.rel, ext, type: typeOf(ext), size: st.size,
        width: null, height: null, duration: null, mtime: st.mtimeMs, dominant: null, palette: null,
        importedAt: st.mtimeMs || Date.now(), rating: 0, color: null, tags: [],
        favorite: false, folderId: folderIdOfChain(it.chain), note: '',
        trashed: false, trashedAt: null, viewedAt: null, hidden: false, customThumb: false
      };
      state.files.push(f);
      makeThumb(f);
    }, 24);
    // 配对后仍无去处的：磁盘真删了，移出索引
    let removed = 0;
    for (const f of vanished) {
      if (movedSet.has(f)) continue;
      if (hitPendingRename(absPathOf(f))) continue;   // 后台改名分叉期：磁盘还在旧路径，不是真删除
      state.files = state.files.filter(x => x.id !== f.id);
      removed++;
      try { fs.rmSync(path.join(THUMBS_DIR, f.id + '.webp'), { force: true }); } catch {}
    }
    // 文件夹对账：本轮磁盘遍历没见过的条目才移除；移除前按名字链再核对一次磁盘——
    // 扫描中途被改名会产生「幽灵条目」抢占 seen 名额，这里保住真条目，避免误删刚移动/改名的文件夹
    const staleFolders = state.folders.filter(x => {
      if (x.id === 'root' || x.trashed || seenFolderIds.has(x.id)) return false;
      if (scopeOf(x) !== 'local') return false;   // 局域网/网盘文件夹（scope 隔离）不受本机磁盘对账管辖
      if (hitPendingRename(path.join(FILES_DIR, folderRelPath(x.id)))) return false;   // 后台改名分叉期不删
      // 被忽略规则命中的文件夹（如 _ 前缀）：即使磁盘存在也移除——否则留幽灵空文件夹
      if (IGNORE_RE.test(x.name) || userIgnore(x.name)) return true;
      try { if (fs.existsSync(path.join(FILES_DIR, folderRelPath(x.id)))) return false; } catch {}
      return true;
    });
    if (staleFolders.length) {
      const staleIds = new Set(staleFolders.map(x => x.id));
      state.folders = state.folders.filter(x => !staleIds.has(x.id));
    }
    if (!job.total) job.total = job.done;
    if (!silent) jobEnd(job, 'done');
    const changed = (pending.length - movedSet.size) || movedSet.size || removed || staleFolders.length || folderAdded;
    if (changed) syncRev++;
    saveState(true);
    return { added: pending.length - movedSet.size, moved: movedSet.size, removed, foldersRemoved: staleFolders.length, total: state.files.length };
    } finally { _syncBusy = false; }
  })();
}

// ---------- 磁盘监控：资源管理器内增删/移动文件与文件夹 → 自动对账（静默），前端按代数自动刷新 ----------
const libWatchers = new Map();   // libId → FSWatcher
const syncTimers = new Map();    // libId → debounce timer
function startLibWatchers() {
  for (const lib of config.libs) {
    if (libWatchers.has(lib.id)) continue;
    const dir = libDirOf(lib);
    if (!dir || !fs.existsSync(dir)) continue;
    try {
      const w = fs.watch(dir, { recursive: true }, (ev, fn) => {
        // 库内部缓存/状态（.pixcall*）的写入不触发（缩略图/落盘会自我触发，防循环）
        if (fn && /(^|[\\/])\./.test(fn)) return;
        clearTimeout(syncTimers.get(lib.id));
        syncTimers.set(lib.id, setTimeout(() => {
          syncTimers.delete(lib.id);
          (async () => {
            try {
              const ctx = ensureRuntime(lib.id);
              await ALS.run(ctx, async () => { await syncStandardLib(true); });
            } catch (e) { console.error('[watch-sync]', lib.id, e.message); }
          })();
        }, 2000));
      });
      w.on('error', () => { try { w.close(); } catch {} libWatchers.delete(lib.id); });
      libWatchers.set(lib.id, w);
    } catch {}
  }
}

// ---------- 资源库管理（HTTP API 与 MCP 共用逻辑） ----------
// 建库允许收录已存在的普通文件夹（非资源库）：standard 布局 + syncStandardLib 自动镜像整个磁盘文件树；
// 删除库只移出列表，绝不删除磁盘源文件（appdata 内部库同样不删盘）。
const isLibDir = (d) => fs.existsSync(path.join(d, 'library.json')) || fs.existsSync(path.join(d, '.pixcall')) || fs.existsSync(path.join(d, 'database', 'main.db'));
function listLibrariesInfo() {
  const libs = config.libs.map(l => {
    const dir = libDirOf(l);
    let count = null, size = 0;
    try {
      const stPath = fs.existsSync(path.join(dir, 'library.json')) && !fs.existsSync(path.join(dir, '.pixcall'))
        ? path.join(dir, 'library.json')
        : path.join(dir, '.pixcall', 'library.json');
      const st = JSON.parse(fs.readFileSync(stPath, 'utf8'));
      count = (st.files || []).length;
      for (const f of (st.files || [])) size += f.size || 0;
    } catch {}
    return Object.assign({}, l, { count, size, dir });
  });
  return { ok: true, current: config.current, libs };
}
function createLibraryByName(rawName, location) {
  // 参考原版「创建本地资源库」表单校验：名称 / 位置 / 完整路径
  const name = String(rawName || '').trim().slice(0, 40);
  if (!name) return { error: '请输入资源库名' };
  if (/[\\/:*?"<>|]/.test(name)) return { error: '路径中包含非法字符' };
  const folderName = name.replace(/\s+/g, '-');
  // 所在位置（父目录）：不传则默认 appdata/libs
  let fullDir;
  if (location) {
    try { fullDir = path.resolve(String(location)); }
    catch { return { error: 'The path contains illegal characters' }; }
    if (!path.isAbsolute(fullDir)) return { error: 'The path contains illegal characters' };
    fullDir = path.join(fullDir, folderName);
    // 归一化真实路径（避免 8.3 短路径等）
    try { fullDir = fs.realpathSync(fullDir); } catch { try { fullDir = path.join(fs.realpathSync(path.dirname(fullDir)), path.basename(fullDir)); } catch {} }
    // 原版校验：不能建在程序安装目录里
    const relExec = path.relative(ROOT, fullDir);
    if (relExec && !relExec.startsWith('..') && !path.isAbsolute(relExec)) {
      return { error: '不能将资源库保存在程序安装目录里，请选择其它位置' };
    }
    // 原版校验：不能在资源库里创建子资源库
    for (const l of config.libs) {
      const d = libDirOf(l);
      const rel = path.relative(d, fullDir);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        return { error: '不能在资源库里创建子资源库，请选择其它位置' };
      }
    }
  } else {
    fullDir = path.join(LIBS_DIR, folderName);
  }
  const id = folderName;
  if (config.libs.some(l => l.id === id || l.name === name)) return { error: '资源库已存在' };
  if (isLibDir(fullDir)) return { error: '该位置已经存在资源库，如需使用该库，请选择打开资源库' };
  // 目录已存在且非空但不是资源库：允许建库并自动收录整个磁盘文件树（syncStandardLib 自然镜像子文件夹和文件）
  loadLibrary(id, fullDir);
  config.libs.push({ id, name, createdAt: Date.now(), dir: fullDir });
  config.current = id;
  defaultCtx = libCtxById.get(id) || defaultCtx;
  saveConfig(); saveState();
  return { ok: true, current: id, libs: config.libs };
}
function openLibraryAt(rawLocation) {
  // 打开一个已经在本地磁盘上的资源库（支持：Chui 旧版库 / 原版 Pixcall 标准库 / 普通文件夹按标准收录）
  let dir;
  try { dir = path.resolve(String(rawLocation || '')); }
  catch { return { error: 'The path contains illegal characters' }; }
  try { dir = fs.realpathSync(dir); } catch {}
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return { error: '该文件夹不是正确的资源库文件夹' };
  const relExec = path.relative(ROOT, dir);
  if (!relExec.startsWith('..') && !path.isAbsolute(relExec)) return { error: '不能将资源库保存在程序安装目录里，请选择其它位置' };
  const exist = config.libs.find(l => path.resolve(libDirOf(l)) === dir);
  if (exist) {
    config.current = exist.id;
    defaultCtx = ensureRuntime(exist.id);
    saveConfig();
    return { ok: true, current: exist.id, libs: config.libs };
  }
  const base = path.basename(dir) || '资源库';
  let id = base.replace(/\s+/g, '-'), n = 2;
  while (config.libs.some(l => l.id === id)) id = base.replace(/\s+/g, '-') + '-' + (n++);
  config.libs.push({ id, name: base.slice(0, 40), createdAt: Date.now(), dir });
  config.current = id;
  loadLibrary(id, dir);
  defaultCtx = libCtxById.get(id) || defaultCtx;
  saveConfig();
  return { ok: true, current: id, libs: config.libs };
}
function switchLibraryTo(id) {
  if (!config.libs.find(x => x.id === id)) return { error: 'not found' };
  config.current = id;
  defaultCtx = ensureRuntime(id);
  saveConfig();
  return { ok: true, current: id };
}
function removeLibrary(id) {
  if (!config.libs.find(x => x.id === id)) return { error: 'not found' };
  if (config.libs.length <= 1) return { error: '至少保留一个资料库' };
  config.libs = config.libs.filter(x => x.id !== id);
  const goneCtx = libCtxById.get(id);
  if (goneCtx && goneCtx.dbPath) { try { store.closePath(goneCtx.dbPath); } catch {} }
  libCtxById.delete(id);
  for (const [sid, lid] of sessionLib) if (lid === id) sessionLib.delete(sid);
  if (config.current === id) config.current = config.libs[0].id;
  defaultCtx = ensureRuntime(config.current);
  saveConfig();
  return { ok: true, current: config.current };
}

// ---------- 客户端会话（cookie chui_sid）→ 会话级「当前资源库」 ----------
// 每个浏览器上下文一个会话，各自记录 currentLibraryId：服务器本机与局域网客户端、
// 不同浏览器可以同时各看各的资源库；切换库只影响本会话，创建库仍只允许本机（局域网只读）。
const sessionLib = new Map();   // sid -> libId
function sessionSid(req, res) {
  const m = String(req.headers.cookie || '').match(/(?:^|;\s*)chui_sid=([A-Za-z0-9_-]{6,64})/);
  if (m) return m[1];
  const sid = crypto.randomBytes(12).toString('hex');
  try { res.setHeader('Set-Cookie', `chui_sid=${sid}; Path=/; SameSite=Lax`); } catch {}
  return sid;
}
function libIdForSession(sid) {
  let id = sessionLib.get(sid);
  // 首次出现即钉住当时的库；库被移除后自动回落到 config.current
  if (!id || !config.libs.some(l => l.id === id) || !libCtxById.has(id)) {
    id = config.current;
    sessionLib.set(sid, id);
  }
  return id;
}
// 废纸篓磁盘操作（标准库：.pixcall/trash 保留原目录树 + 原名，对齐原版；重名加 `(n) ` 前缀）
function topTrashedAncestor(folderId) {
  let cur = state.folders.find(x => x.id === folderId), top = null, guard = 0;
  while (cur && cur.id !== 'root' && guard++ < 64) {
    if (cur.trashed) top = cur;
    cur = state.folders.find(x => x.id === cur.parentId);
  }
  return top;
}
// 单文件 → 废纸篓（按原相对路径落位，保留原名）
async function trashFileOnDisk(f) {
  if (LIB_MODE !== 'standard' || !TRASH_DIR) return;
  if (isLinkEntry(f)) return;   // 链接条目只做索引层回收，源文件在网盘/局域网上原地不动
  try {
    let dest = safeInside(TRASH_DIR, f.path);
    if (!dest) return;
    if (fs.existsSync(dest)) dest = path.join(path.dirname(dest), uniqName(path.dirname(dest), path.basename(f.path)));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const src = absPathOf(f);
    try { await fsp.rename(src, dest); }
    catch { await fsp.copyFile(src, dest).catch(() => {}); await fsp.unlink(src).catch(() => {}); }
    f.trashPath = path.relative(LIB_DIR, dest);
  } catch {}
}
// 文件夹整树 → 废纸篓（保留原目录树 + 原名，子文件一并进废纸篓）
async function trashFolderOnDisk(f) {
  const ids = folderTreeIds(f.id);
  const rel = folderRelPath(f.id);
  const now = Date.now();
  if (LIB_MODE === 'standard' && TRASH_DIR && rel && scopeOf(f) === 'local') {   // 网络命名空间文件夹：只做索引层回收，不动磁盘
    try {
      let dest = safeInside(TRASH_DIR, rel);
      const src = path.join(FILES_DIR, rel);
      if (dest && fs.existsSync(src)) {
        if (fs.existsSync(dest)) dest = path.join(path.dirname(dest), uniqName(path.dirname(dest), path.basename(rel)));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        try { await fsp.rename(src, dest); }
        catch { await fsp.cp(src, dest, { recursive: true }); await fsp.rm(src, { recursive: true, force: true }); }
        f.trashPath = path.relative(LIB_DIR, dest);
      }
    } catch {}
  }
  for (const id of ids) {
    const fd = state.folders.find(x => x.id === id);
    if (!fd || (fd.trashed && fd.trashPath)) continue;   // 先前单独进废纸篓的子树：位置不动
    fd.trashed = true; fd.trashedAt = now;
    if (id !== f.id) fd.trashPath = null;                // 树内文件夹随整树走
  }
  for (const x of state.files) {
    if (!ids.has(x.folderId) || (x.trashed && x.trashPath)) continue;
    x.trashed = true; x.trashedAt = now;
    x.trashPath = null;                                  // 树内文件随整树走
  }
}
// 单文件恢复（不含整树语义）
async function restoreFileOnDiskSingle(f) {
  if (LIB_MODE !== 'standard' || !f.trashPath || isLinkEntry(f)) return;
  try {
    const src = safeInside(LIB_DIR, f.trashPath);
    const relDir = folderRelPath(f.folderId);
    let name = path.basename(f.path);
    let dest = safeInside(FILES_DIR, path.join(relDir, name));
    if (!src || !dest || !fs.existsSync(src)) return;
    if (fs.existsSync(dest)) {
      name = uniqName(path.dirname(dest), name);
      dest = path.join(path.dirname(dest), name);
      f.name = name;
      f.ext = (path.extname(name).slice(1) || '').toLowerCase();
      f.type = typeOf(f.ext);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try { await fsp.rename(src, dest); }
    catch { await fsp.copyFile(src, dest).catch(() => {}); await fsp.unlink(src).catch(() => {}); }
    f.path = path.relative(FILES_DIR, dest);
    f.trashPath = null;
  } catch {}
}
// 文件夹整树恢复（原路径原位置；若外层祖先也在废纸篓则恢复最外层整树）
async function restoreFolderOnDisk(f) {
  const top = topTrashedAncestor(f.parentId) || f;
  const ids = folderTreeIds(top.id);
  const oldRel = folderRelPath(top.id);
  if (LIB_MODE === 'standard' && top.trashPath && scopeOf(top) === 'local') {
    try {
      const src = safeInside(LIB_DIR, top.trashPath);
      let dest = safeInside(FILES_DIR, oldRel);
      if (src && dest && fs.existsSync(src)) {
        if (fs.existsSync(dest)) {                       // 原位被同名新文件夹占用：顶层加 `(n) `
          const leaf = uniqName(path.dirname(dest), path.basename(oldRel));
          top.name = leaf;
          const newRel = folderRelPath(top.id);
          for (const x of state.files) {
            if (ids.has(x.folderId) && !x.trashPath) x.path = path.join(newRel, path.relative(oldRel, x.path));
          }
          dest = safeInside(FILES_DIR, newRel);
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        try { await fsp.rename(src, dest); }
        catch { await fsp.cp(src, dest, { recursive: true }); await fsp.rm(src, { recursive: true, force: true }); }
      }
    } catch {}
  }
  top.trashed = false; top.trashedAt = null; top.trashPath = null;
  for (const id of ids) {
    if (id === top.id) continue;
    const fd = state.folders.find(x => x.id === id);
    if (!fd) continue;
    if (fd.trashed && fd.trashPath) { await restoreFolderOnDisk(fd); continue; }  // 先前单独进废纸篓的子树
    fd.trashed = false; fd.trashedAt = null; fd.trashPath = null;
  }
  for (const x of state.files) {
    if (!ids.has(x.folderId)) continue;
    if (x.trashed && x.trashPath) { await restoreFileOnDiskSingle(x); continue; } // 先前单独进废纸篓的文件
    x.trashed = false; x.trashedAt = null; x.trashPath = null;
  }
}
async function restoreFileOnDisk(f) {
  const anc = topTrashedAncestor(f.folderId);
  if (anc) { await restoreFolderOnDisk(anc); return; }   // 属于被删文件夹整树 → 整树恢复
  await restoreFileOnDiskSingle(f);
}
async function purgeFileOnDisk(f) {
  let p = null;
  if (isLinkEntry(f)) {
    // 链接条目：只清本地缩略图缓存，绝不动网盘/局域网上的源文件
    await fsp.unlink(path.join(THUMBS_DIR, f.id + '.webp')).catch(() => {});
    await fsp.unlink(path.join(PREVIEWS_DIR, f.id + '.webp')).catch(() => {});
    return;
  }
  if (LIB_MODE === 'standard') {
    if (f.trashPath) p = safeInside(LIB_DIR, f.trashPath);
    else if (f.trashed) {
      const top = topTrashedAncestor(f.folderId);        // 树内文件：从废纸篓整树中物理删除
      if (top && top.trashPath) p = safeInside(path.join(LIB_DIR, top.trashPath), path.relative(folderRelPath(top.id), f.path));
    } else p = safeInside(FILES_DIR, f.path);
  } else {
    p = absPathOf(f);
  }
  if (p) await fsp.rm(p, { recursive: true, force: true }).catch(() => {});
  await fsp.unlink(path.join(THUMBS_DIR, f.id + '.webp')).catch(() => {});
  await fsp.unlink(path.join(PREVIEWS_DIR, f.id + '.webp')).catch(() => {});
}
// 文件夹整树物理清除（清空废纸篓用）
function purgeFolderOnDisk(f) {
  if (LIB_MODE !== 'standard' || !f.trashPath) return;
  const p = safeInside(LIB_DIR, f.trashPath);
  if (p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch {} }
}
// 移动文件到目标文件夹（标准库：真实文件随文件夹树移动；重名加 `(n) `）
async function moveFileToFolder(f, folderId) {
  // 链接条目：移动只改分类归属（索引层），源文件在网盘/局域网上原地不动
  if (LIB_MODE !== 'standard' || isLinkEntry(f)) { f.folderId = folderId || 'root'; return true; }
  try {
    const relDir = folderRelPath(folderId);
    let name = path.basename(f.path);
    let dest = safeInside(FILES_DIR, path.join(relDir, name));
    const src = absPathOf(f);
    if (dest && path.normalize(dest) !== path.normalize(src)) {
      if (fs.existsSync(dest)) {
        name = uniqName(path.dirname(dest), name);
        dest = path.join(path.dirname(dest), name);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      try { await renameWithRetry(src, dest); }
      catch {
        // rename 被占用：复制+删除兜底；删除带重试，删不掉也算失败
        try {
          await fsp.copyFile(src, dest);
          for (let i = 0; i < 4; i++) {
            try { await fsp.unlink(src); break; } catch (e) {
              if (i === 3) throw e;
              await new Promise(r => setTimeout(r, 200 * (i + 1)));
            }
          }
        } catch {}
      }
      // 旧文件还在原处 = 移动整体失败：清掉半途回到"什么都没发生"，索引不动——绝不留双份/分叉
      if (fs.existsSync(src)) {
        await fsp.unlink(dest).catch(() => {});
        return false;
      }
      // 磁盘已就位：此刻才提交名字/路径（消歧名也此刻落索引）
      f.name = path.basename(dest);
      f.ext = (path.extname(f.name).slice(1) || '').toLowerCase();
      f.type = typeOf(f.ext);
      f.path = path.relative(FILES_DIR, dest);
    }
  } catch {}
  f.folderId = folderId || 'root';
  return true;
}

function uid() { return crypto.randomBytes(6).toString('hex'); }

// 磁盘改名（限定库内；重名加 (n) 前缀；非法字符替换）——AI 命名 / 标签后缀联动共用
async function renameEntryOnDisk(f, newName, resetNameTags) {
  if (isLinkEntry(f)) {
    // 链接条目：只改本地连接的显示名（源文件名以网盘/局域网上的为准，不动源文件）
    f.name = String(newName).replace(/[\\/:*?"<>|]/g, '_');
    f.ext = (path.extname(f.name).slice(1) || '').toLowerCase();
    f.type = typeOf(f.ext);
    if (resetNameTags) f.nameTags = [];
    return true;
  }
  const relDir = path.dirname(f.path) === '.' ? '' : path.dirname(f.path);
  let name = String(newName).replace(/[\\/:*?"<>|]/g, '_');
  let dest = safeInside(FILES_DIR, path.join(relDir, name));
  if (!dest) return false;
  if (fs.existsSync(dest)) { name = uniqName(path.dirname(dest), name); dest = path.join(path.dirname(dest), name); }
  try {
    await renameWithRetry(absPathOf(f), dest);
    f.path = path.relative(FILES_DIR, dest);
    f.name = name;
    f.ext = (path.extname(name).slice(1) || '').toLowerCase();
    f.type = typeOf(f.ext);
    if (resetNameTags) f.nameTags = [];
    return true;
  } catch { return false; }
}
// 标签↔文件名联动（与前端同一口径）：已包含不加、追加段记入 nameTags、多个用 _ 分隔
async function nameTagAppendOnDisk(f, tname) {
  if (isLinkEntry(f)) return false;   // 链接条目不改源文件名（标签↔文件名同步仅限本机文件）
  const nt = Array.isArray(f.nameTags) ? f.nameTags.slice() : [];
  if (nt.some(x => x.toLowerCase() === tname.toLowerCase())) return false;
  if (f.name.toLowerCase().includes(tname.toLowerCase())) return false;
  const dot = f.name.lastIndexOf('.');
  const base = dot > 0 ? f.name.slice(0, dot) : f.name;
  const ext = dot > 0 ? f.name.slice(dot) : '';
  nt.push(tname);
  const ok = await renameEntryOnDisk(f, base + '_' + tname + ext, false);
  if (ok) f.nameTags = nt;
  return ok;
}

// ---------- 文件分类 ----------
const TYPES = {
  image: ['jpg','jpeg','png','gif','webp','bmp','svg','avif','ico','tif','tiff','heic','heif','raw','cr2','nef','arw','dng','psd','ai','eps','sketch','fig','hdr','exr','radiance'],
  video: ['mp4','mov','mkv','webm','avi','m4v','wmv','flv','ts','ogg','ogv','3gp','3g2','3gpp'],
  audio: ['mp3','wav','flac','m4a','aac','ogg','wma'],
  pdf: ['pdf'],
  doc: ['txt','md','doc','docx','xls','xlsx','ppt','pptx','csv','tsv','json','xml','html','htm','css','js','ts','py','java','c','cpp','log','rtf','wps','et','dps','xmind','epub','mhtml','mht'],
  archive: ['zip','rar','7z','tar','gz','iso'],
  font: ['ttf','otf','woff','woff2','eot','ttc','otc']
};
function typeOf(ext) {
  ext = (ext || '').toLowerCase();
  for (const [t, list] of Object.entries(TYPES)) if (list.includes(ext)) return t;
  return 'other';
}

// ---------- 缩略图 + 主色 ----------
let sharp = null, ffmpegPath = null;
try { sharp = require('sharp'); } catch {}
try { ffmpegPath = require('ffmpeg-static'); } catch {}
// ImageMagick（Photoshop 自带）兜底，用于 sharp/ffmpeg 都解不动的格式（如 psd）
const IM_CONVERT = 'D:\\Program Files\\Photoshop\\convert.exe';
// caohuiView 同款解码内核（ghde.dll）：psd/tif/heic/jxl/avif 等冷门格式的专业解码器
const GHDE_HELPER = path.join(__dirname, '..', 'runtime', 'decoder', 'caohui-thumb-helper.exe');

function runBin(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true });
    let err = '', out = '';
    p.stderr.on('data', d => err += d);
    p.stdout.on('data', d => out += d);   // 出错信息有些工具只打 stdout（如 ezdxf draw）
    p.on('close', c => c === 0 ? resolve() : reject(new Error((err || out).slice(-300))));
    p.on('error', reject);
  });
}

// caohuiView 层3 同款：helper 进程里用 ghde.dll 解码 → 写 PNG（崩溃不影响主进程）
async function decodeViaGhde(src, outPng, maxDim) {
  if (!fs.existsSync(GHDE_HELPER)) return false;
  try {
    await runBin(GHDE_HELPER, [src, outPng, String(maxDim || 400)]);
    return fs.existsSync(outPng) && fs.statSync(outPng).size > 0;
  } catch (e) { console.error('ghde fail', src, e.message); return false; }
}

// ---------- 外部工具层：pdfcraft-cli / solidcraft-cli / cadtools（路径可配置，探测 available/version） ----------
// config.externalTools = { pdfcraft:{path,available,version}, solidcraft:{...}, cadtools:{dir,available,tools:{...}} }
// 路径可在 appdata/config.json 的 externalTools.<name>.path（cadtools 为 .dir）自定义；探测结果持久化，version 尽力而为。
const EXT_TOOL_DEFS = {
  pdfcraft: {
    path: 'E:\\Soft\\pdfcraft-0.20.0-windows-x64-portable\\pdfcraft-cli.exe',
    desc: 'PDF 渲染/文本/OCR/拆合/质检（pdfcraft-cli）'
  },
  solidcraft: {
    path: 'E:\\Soft\\solidcraft-windows-x64-portable\\solidcraft-0.30.1-windows-x64-portable\\solidcraft-cli.exe',
    desc: '参数化 3D CAD 无头 CLI：STEP/IGES/3MF/STL/OBJ 导入，导出 STL/OBJ/STEP/3MF/URDF（CLI 0.30.1 实测不支持 glTF 导出，glTF 仅导入）'
  },
  cadtools: {
    dir: 'D:\\GitHub\\CADMcp\\McpStudio\\runtime\\cadtools',
    dirAlt: 'D:\\GitHub\\CADMcp\\McpStudio\\mcp_servers\\dwg-offline\\runtime\\cadtools',
    desc: 'DWG 离线工具（makedwg.exe / dwg_audit.exe，仅登记存在性，暂未接线）'
  },
  minicad: {
    path: 'D:\\GitHub\\CADMcp\\MiniCAD\\out\\debug\\tests\\MiniCADDwgInspect.exe',
    desc: 'MiniCAD 内核无头转换（MiniCADDwgInspect --convert）：DWG/DXF 按输出扩展名互转，支撑 DWG 在线出图'
  },
  apexdesk: {
    path: 'D:\\Program Files\\apexdesk-1.2.0-windows-x86_64\\ApexDesk.exe',
    desc: 'ApexDesk 开源办公套件无头 CLI（apexdesk convert --to pdf）：docx/odt/ods/odp/rtf/wps 等文档真渲染出图'
  }
};
function getExternalTool(name) {
  const def = EXT_TOOL_DEFS[name];
  if (!def) return null;
  config.externalTools = config.externalTools || {};
  const t = config.externalTools[name] || {};
  if (name === 'cadtools') {
    const dir = t.dir && fs.existsSync(t.dir) ? t.dir : (fs.existsSync(def.dir) ? def.dir : def.dirAlt);
    t.dir = dir;
    const mk = path.join(dir, 'makedwg.exe'), au = path.join(dir, 'dwg_audit.exe');
    t.tools = { makedwg: { path: mk, available: fs.existsSync(mk) }, dwg_audit: { path: au, available: fs.existsSync(au) } };
    t.available = !!(t.tools.makedwg.available || t.tools.dwg_audit.available);
    t.probed = true;
  } else {
    const p = t.path || def.path;
    t.path = p;
    t.available = fs.existsSync(p);   // 存在性探测很便宜，每次自愈重查
    t.probed = true;
    if (t.available && !t.version) {
      // 版本探测异步补上（尽力而为）
      runExt(p, ['--version'], 15000).then(r => {
        const line = String(r.out || r.err || '').split(/\r?\n/).map(s => s.trim()).find(Boolean);
        if (line) { config.externalTools[name] = t; t.version = line.slice(0, 60); saveConfig(); }
      }).catch(() => {});
    }
  }
  t.desc = t.desc || def.desc;
  config.externalTools[name] = t;
  return t;
}
function saveExternalTools() { try { saveConfig(); } catch {} }
// 外部进程并发闸（避免同时拉起大量 exe）：最多 2 个并发
let extActive = 0; const extWaiters = [];
async function extSlot(fn) {
  if (extActive >= 2) await new Promise(r => extWaiters.push(r));
  extActive++;
  try { return await fn(); } finally {
    extActive--;
    const w = extWaiters.shift();
    if (w) w();
  }
}
// 带超时的外部命令执行，返回 { code, out, err }
function runExt(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    try {
      const p = spawn(cmd, args, { windowsHide: true });
      let out = '', err = '', done = false;
      const timer = setTimeout(() => { try { p.kill(); } catch {} }, timeoutMs || 120000);
      p.stdout?.on('data', d => out += d);
      p.stderr?.on('data', d => err += d);
      p.on('error', e => { if (!done) { done = true; clearTimeout(timer); reject(e); } });
      p.on('close', code => { if (!done) { done = true; clearTimeout(timer); resolve({ code, out, err }); } });
    } catch (e) { reject(e); }
  });
}

// 启动后后台预热外部工具探测（不阻塞启动，结果持久化到 config.externalTools）
setTimeout(() => { try { for (const n of Object.keys(EXT_TOOL_DEFS)) getExternalTool(n); saveConfig(); } catch {} }, 2000);

// ---------- CAD 预览预热（DWG/DXF 矢量预览生成昂贵：MiniCAD 转换 + ezdxf 出图可达分钟级） ----------
// 启动后后台把缺失的矢量预览（.cad.svg）补齐，浏览时直接命中缓存秒开；按各库 ALS 上下文执行。
// DWG 另预转持久 DXF 缓存（.cad.dxf）：浏览器交互查看器直接吃这份产物，打开原始图纸不用等转换
function warmCadPreviews() {
  const ctxs = new Map();
  for (const [id, ctx] of libCtxById) ctxs.set(id, ctx);
  if (defaultCtx && defaultCtx.state && ![...ctxs.values()].includes(defaultCtx)) ctxs.set(defaultCtx.id || '__default', defaultCtx);
  for (const ctx of ctxs.values()) {
    if (!ctx.state || !ctx.PREVIEWS_DIR) continue;
    const files = ctx.state.files.filter(f => !f.trashed && ['dxf', 'dwg'].includes((f.ext || '').toLowerCase()));
    if (!files.length) continue;
    (async () => {
      let made = 0;
      for (const f of files) {
        try {
          if ((f.ext || '').toLowerCase() === 'dwg') {
            const dxfP = await new Promise(r => ALS.run(ctx, () => { void ensureCadDxf(f).then(r, () => r(null)); }));
            if (dxfP) await ensureDxfGzip(dxfP);
          }
          const svg = path.join(ctx.PREVIEWS_DIR, f.id + '.cad.svg');
          if (fs.existsSync(svg) && fs.statSync(svg).size > 0) continue;
          await new Promise(r => ALS.run(ctx, () => { void makePreview(f).then(() => r(), () => r()); }));
          made++;
        } catch {}
      }
      console.log('[cad-warm]', ctx.id || 'default', '预览预热完成：补齐', made, '/', files.length);
    })();
  }
}
setTimeout(warmCadPreviews, 12000);

// ---------- pdfcraft-cli PDF 增强：按页渲染 PNG / 提取阅读顺序文本 ----------
async function pdfRenderPage(src, page, dpi, outPng) {
  const t = getExternalTool('pdfcraft');
  if (!t || !t.available) return false;
  return extSlot(async () => {
    try {
      const r = await runExt(t.path, ['render', src, '--page', String(page || 1), '--dpi', String(dpi || 96), '--out', outPng], 120000);
      return r.code === 0 && fs.existsSync(outPng) && fs.statSync(outPng).size > 0;
    } catch { return false; }
  });
}
async function pdfExtractText(src, page) {
  // page 不传 = 全文（页与页之间以 \f 分隔）；失败返回 null
  const t = getExternalTool('pdfcraft');
  if (!t || !t.available) return null;
  return extSlot(async () => {
    try {
      const args = ['text', src];
      if (page) args.push('--page', String(page));
      const r = await runExt(t.path, args, 120000);
      return r.code === 0 ? r.out : null;
    } catch { return null; }
  });
}
// ---------- ApexDesk 文档转 PDF + 按页出图（docx/odt/ods/odp/rtf/wps 等 Office 文档真渲染） ----------
// ApexDesk（开源办公套件）自带无头 CLI：apexdesk convert FILE --to pdf；转 PDF 后借 pdfcraft 逐页出图，
// 版式/图片/表格像素级还原（实测 docx 中文完美；pptx 中文缺字，故 pptx/ppt 仍走 PowerPoint COM 主链）
const DOC_PAGE_EXTS = new Set(['docx', 'doc', 'dotx', 'dotm', 'odt', 'fodt', 'rtf', 'wps', 'et', 'ods', 'odp']);
async function apexConvertPdf(src, outPdf) {
  const t = getExternalTool('apexdesk');
  if (!t || !t.available) return false;
  return extSlot(async () => {
    try {
      const r = await runExt(t.path, ['convert', src, '--to', 'pdf', '-o', outPdf, '-f'], 300000);
      return r.code === 0 && fs.existsSync(outPdf) && fs.statSync(outPdf).size > 0;
    } catch { return false; }
  });
}
async function pdfPageCount(pdf) {
  const t = getExternalTool('pdfcraft');
  if (!t || !t.available) return 0;
  try {
    const r = await runExt(t.path, ['info', pdf], 60000);
    if (r.code !== 0) return 0;
    return JSON.parse(r.out).pages || 0;
  } catch { return 0; }
}
const docPdfJobs = new Map();   // 同文件并发请求合流到同一次转换
async function ensureDocPdf(file) {
  // PDF 源文件直接逐页出图（不经 ApexDesk 转换）：手机端不能内嵌 PDF（iframe 会变下载）时走同一条页图管线
  if ((file.ext || '').toLowerCase() === 'pdf') return absPathOf(file);
  // 转 PDF 结果按源 mtime 缓存：PREVIEWS_DIR/<id>.doc.pdf
  const pdf = path.join(PREVIEWS_DIR, file.id + '.doc.pdf');
  const stamp = pdf + '.stamp';
  const src = absPathOf(file);
  const mtime = String((await fsp.stat(src)).mtimeMs);
  if (fs.existsSync(pdf) && fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === mtime && fs.statSync(pdf).size > 0) return pdf;
  if (docPdfJobs.has(file.id)) return docPdfJobs.get(file.id);
  const job = (async () => {
    const tmp = pdf + '.tmp.pdf';
    forceUnlink(tmp);
    const ok = await apexConvertPdf(src, tmp);
    if (!ok) throw new Error('文档转 PDF 失败');
    forceUnlink(pdf);
    await fsp.rename(tmp, pdf);
    await fsp.writeFile(stamp, mtime);
    return pdf;
  })();
  docPdfJobs.set(file.id, job);
  try { return await job; } finally { docPdfJobs.delete(file.id); }
}
async function ensureDocPagePng(file, pageNo) {
  // 单页 PNG 按需出图并缓存：PREVIEWS_DIR/<id>.docpages/p<nnn>.png
  const dir = path.join(PREVIEWS_DIR, file.id + '.docpages');
  const out = path.join(dir, 'p' + String(pageNo).padStart(3, '0') + '.png');
  if (fs.existsSync(out) && fs.statSync(out).size > 0) return out;
  const pdf = await ensureDocPdf(file);
  await fsp.mkdir(dir, { recursive: true });
  if (await pdfRenderPage(pdf, pageNo, 110, out)) return out;
  return null;
}
// 页码范围解析：'1-3,5' / 2 / [1,3] → [1,2,3,5]（空则 null = 全部）
function parsePageSpec(spec, pageCount) {
  if (spec === undefined || spec === null || spec === '') return null;
  let nums = [];
  if (Array.isArray(spec)) nums = spec.map(Number);
  else if (typeof spec === 'number') nums = [spec];
  else {
    for (const part of String(spec).split(',')) {
      const m = part.trim().match(/^(\d+)\s*-\s*(\d+)$/);
      if (m) { for (let i = +m[1]; i <= +m[2]; i++) nums.push(i); }
      else if (/^\d+$/.test(part.trim())) nums.push(+part.trim());
    }
  }
  nums = [...new Set(nums.filter(n => Number.isInteger(n) && n >= 1 && (!pageCount || n <= pageCount)))].sort((x, y) => x - y);
  return nums.length ? nums : null;
}

// ---------- solidcraft-cli 3D 转换：STEP/IGES/3MF → glTF（CLI 不支持 glTF 导出时降级 STL 网格） ----------
const MODEL3D_CONV_EXTS = new Set(['step', 'stp', 'iges', 'igs', '3mf', 'fcstd', '3dm']);
let gltfExportSupported = undefined;   // 每进程探测一次 glTF 导出能力，避免反复空跑
async function runSolidcraftConvert(src, outBase) {
  // 依次尝试 glTF / STL；返回 { path, format } 或 null
  const t = getExternalTool('solidcraft');
  if (!t || !t.available) return null;
  return extSlot(async () => {
    try {
      if (gltfExportSupported !== false) {
        const gltfOut = outBase + '.gltf';
        const r = await runExt(t.path, ['run', src, '--out', gltfOut, '--quiet'], 600000);
        if (r.code === 0 && fs.existsSync(gltfOut) && fs.statSync(gltfOut).size > 0) { gltfExportSupported = true; return { path: gltfOut, format: 'gltf' }; }
        if (/unsupported format/i.test(r.err + r.out)) gltfExportSupported = false;
      }
      const stlOut = outBase + '.stl';
      const r2 = await runExt(t.path, ['run', src, '--out', stlOut, '--quiet'], 600000);
      if (r2.code === 0 && fs.existsSync(stlOut) && fs.statSync(stlOut).size > 0) return { path: stlOut, format: 'stl' };
      return null;
    } catch { return null; }
  });
}
async function convertEntryModel3d(f) {
  // 条目 → 缓存于 PREVIEWS_DIR/{id}.gltf|.stl；源文件更新（mtime/size）后重新生成
  const src = absPathOf(f);
  if (!fs.existsSync(src)) throw new Error('源文件不存在');
  if (!MODEL3D_CONV_EXTS.has((f.ext || '').toLowerCase())) throw new Error('不支持的 3D 源格式（支持 step/stp/iges/igs/3mf/fcstd/3dm）');
  const srcStat = fs.statSync(src);
  for (const fmt of ['gltf', 'stl']) {
    const out = path.join(PREVIEWS_DIR, f.id + '.' + fmt);
    if (fs.existsSync(out) && fs.statSync(out).size > 0 && fs.statSync(out).mtimeMs >= srcStat.mtimeMs) {
      return { format: fmt, path: out, cached: true };
    }
  }
  try { fs.unlinkSync(path.join(PREVIEWS_DIR, f.id + '.gltf')); } catch {}
  try { fs.unlinkSync(path.join(PREVIEWS_DIR, f.id + '.stl')); } catch {}
  const r = await runSolidcraftConvert(src, path.join(PREVIEWS_DIR, f.id));
  if (!r) throw new Error('solidcraft 转换失败（工具不可用或转换出错）');
  return { format: r.format, path: r.path, cached: false };
}
async function convertPathModel3d(src) {
  // 外部路径 → 转换到 appdata/tmp，返回产物绝对路径
  if (!fs.existsSync(src)) throw new Error('文件不存在: ' + src);
  const outDir = path.join(APPDATA, 'tmp');
  fs.mkdirSync(outDir, { recursive: true });
  const base = path.basename(src).replace(/\.[^.]+$/, '');
  const outBase = path.join(outDir, base + '-' + Date.now());
  const r = await runSolidcraftConvert(src, outBase);
  if (!r) throw new Error('solidcraft 转换失败（工具不可用或转换出错）');
  return { format: r.format, path: r.path };
}

// ---------- SolidWorks 转 STEP（SLDPRT/SLDASM → STEP，供内嵌 3d-viewer/occt-import-js 前端解析） ----------
// 通道实测结论（勿改道）：PowerShell 直连 COM 所有方法报 TYPE_E_ELEMENTNOTFOUND、VBScript 迟绑定 OpenDoc6 报 err=13，
// 唯一可行通道是强类型 C#（Add-Type 引用 api\redist 互操作程序集，调用前先 LoadFrom 预载，否则运行时找不到程序集）。
// 本机 SOLIDWORKS 2020 实测仅 STEP 导出可用（glTF=扩展名无效、STL/x_t/3mf=通用保存错误）。
const SW_EXTS = new Set(['sldprt', 'sldasm']);
const SW_PS_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$redist = 'C:\Program Files\SOLIDWORKS Corp\SOLIDWORKS\api\redist'
[void][System.Reflection.Assembly]::LoadFrom((Join-Path $redist 'SolidWorks.Interop.sldworks.dll'))
[void][System.Reflection.Assembly]::LoadFrom((Join-Path $redist 'SolidWorks.Interop.swconst.dll'))
Add-Type -ReferencedAssemblies (Join-Path $redist 'SolidWorks.Interop.sldworks.dll'), (Join-Path $redist 'SolidWorks.Interop.swconst.dll') -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using SolidWorks.Interop.sldworks;
using SolidWorks.Interop.swconst;

public class SwStep {
  public static void Run(string src, string outPath, int docType, string resultPath) {
    ISldWorks sw = null;
    try { sw = (ISldWorks)Marshal.GetActiveObject("SldWorks.Application"); } catch { }
    if (sw == null) {
      try { sw = (ISldWorks)Activator.CreateInstance(Type.GetTypeFromProgID("SldWorks.Application")); }
      catch (Exception e) { W(resultPath, "{\"ok\":false,\"stage\":\"create\",\"msg\":\"" + Esc(e.Message) + "\"}"); return; }
    }
    string rev = "";
    for (int i = 0; i < 90; i++) {
      try { rev = sw.RevisionNumber(); if (!string.IsNullOrEmpty(rev)) break; } catch { }
      System.Threading.Thread.Sleep(2000);
    }
    if (string.IsNullOrEmpty(rev)) { W(resultPath, "{\"ok\":false,\"stage\":\"ready\",\"msg\":\"SolidWorks \u542f\u52a8\u8d85\u65f6\"}"); return; }
    int e1 = 0, w1 = 0;
    IModelDoc2 doc = null;
    try { doc = sw.OpenDoc6(src, docType, (int)swOpenDocOptions_e.swOpenDocOptions_Silent, "", ref e1, ref w1); }
    catch (Exception ex) { W(resultPath, "{\"ok\":false,\"stage\":\"open\",\"rev\":\"" + Esc(rev) + "\",\"e1\":" + e1 + ",\"msg\":\"" + Esc(ex.Message) + "\"}"); return; }
    if (doc == null) { W(resultPath, "{\"ok\":false,\"stage\":\"open\",\"rev\":\"" + Esc(rev) + "\",\"e1\":" + e1 + ",\"w1\":" + w1 + "}"); return; }
    int e2 = 0, w2 = 0;
    bool ok = false;
    try { ok = doc.Extension.SaveAs(outPath, 0, (int)swSaveAsOptions_e.swSaveAsOptions_Silent, null, ref e2, ref w2); }
    catch (Exception ex) {
      W(resultPath, "{\"ok\":false,\"stage\":\"save\",\"rev\":\"" + Esc(rev) + "\",\"e2\":" + e2 + ",\"msg\":\"" + Esc(ex.Message) + "\"}");
      try { sw.CloseDoc(doc.GetTitle()); } catch { }
      return;
    }
    if (!ok || !System.IO.File.Exists(outPath)) {
      W(resultPath, "{\"ok\":false,\"stage\":\"save\",\"rev\":\"" + Esc(rev) + "\",\"e2\":" + e2 + ",\"w2\":" + w2 + "}");
    } else {
      W(resultPath, "{\"ok\":true,\"rev\":\"" + Esc(rev) + "\",\"e2\":" + e2 + ",\"w2\":" + w2 + "}");
    }
    // CloseDoc 放最后：大装配关闭可能长时间挂起（实测 643MB 装配体），结果已落盘不再受影响
    try { sw.CloseDoc(doc.GetTitle()); } catch { }  }
  static void W(string p, string s) {
    try { System.IO.File.WriteAllText(p, s, new System.Text.UTF8Encoding(false)); } catch { }
  }
  static string Esc(string s) {
    return (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"");
  }
}
'@
[SwStep]::Run($env:SW_SRC, $env:SW_OUT, [int]$env:SW_DOCTYPE, $env:SW_RESULT)`;
// SW COM 自动化必须串行（同一 SW 实例并发 OpenDoc6 会互相干扰），独立于 extSlot 的 2 并发闸
let swChain = Promise.resolve();
function swSlot(fn) {
  const run = swChain.then(fn, fn);
  swChain = run.then(() => {}, () => {});
  return run;
}
// 跑一次 SW 转换：powershell -EncodedCommand（UTF-16LE base64，中文路径安全）+ env 传参，结果经 SW_RESULT JSON 文件回传
function runSwConvert(src, outStep, docType) {
  return new Promise(resolve => {
    const resultFile = outStep + '.result.json';
    try { fs.unlinkSync(resultFile); } catch {}
    let done = false, timer;
    const finish = v => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    let p;
    try {
      p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SW_PS_SCRIPT, 'utf16le').toString('base64')], {
        windowsHide: true,
        env: { ...process.env, SW_SRC: src, SW_OUT: outStep, SW_DOCTYPE: String(docType), SW_RESULT: resultFile }
      });
    } catch (e) { return finish({ ok: false, stage: 'spawn', msg: e.message }); }
    let out = '', err = '';
    p.stdout?.on('data', d => out += d);
    p.stderr?.on('data', d => err += d);
    timer = setTimeout(() => {
      // 超时前先收割已落盘的结果（结果回写在 CloseDoc 之前，大装配关文档挂起时结果可能已写好）
      try {
        const j = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
        if (j && j.ok) return finish(j);
      } catch {}
      try { p.kill(); } catch {}
      finish({ ok: false, stage: 'timeout', msg: 'SolidWorks 转换超时（30 分钟）' });
    }, 1800000);
    p.on('error', e => finish({ ok: false, stage: 'spawn', msg: e.message }));
    p.on('close', () => {
      try { finish(JSON.parse(fs.readFileSync(resultFile, 'utf8'))); }
      catch { finish({ ok: false, stage: 'script', msg: (err || out || '转换脚本无输出').trim().slice(0, 300) }); }
    });
  });
}
// SW 打开失败错误码 → 人话（swFileLoadError_e 位标志）
function swLoadErrText(e1) {
  const n = +e1 || 0;
  if (n & 8192) return '本机 SolidWorks 版本过旧，无法打开该文件（文件由更高版本保存）';
  if (n & 2) return 'SolidWorks 找不到该文件';
  return 'SolidWorks 打开失败（错误码 ' + n + '）';
}
const sldJobs = new Map();   // 同文件并发请求合流到同一次转换
// STEP 几何标记扫描（流式分块）：大装配 STEP 可达数百 MB，整读进字符串会超 V8 字符串上限
async function stepHasGeometry(p) {
  const fd = await fsp.open(p, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    let tail = '';
    for (;;) {
      const { bytesRead } = await fd.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      const s = tail + buf.toString('latin1', 0, bytesRead);
      if (/ADVANCED_FACE|MANIFOLD_SOLID_BREP|SHELL_BASED_SURFACE_MODEL/.test(s)) return true;
      tail = s.slice(-32);   // 跨块重叠，避免标记被块边界切断
    }
    return false;
  } finally { await fd.close(); }
}
async function convertEntrySld(f) {
  // 条目 → 缓存于 PREVIEWS_DIR/{id}.step；源文件更新（mtime）后重新生成
  const ext = (f.ext || '').toLowerCase();
  if (!SW_EXTS.has(ext)) throw new Error('不支持的 SolidWorks 格式（支持 sldprt/sldasm）');
  const src = absPathOf(f);
  if (!fs.existsSync(src)) throw new Error('源文件不存在');
  const srcStat = fs.statSync(src);
  const out = path.join(PREVIEWS_DIR, f.id + '.step');
  if (fs.existsSync(out) && fs.statSync(out).size > 0 && fs.statSync(out).mtimeMs >= srcStat.mtimeMs) {
    return { format: 'step', path: out, cached: true };
  }
  if (sldJobs.has(f.id)) return sldJobs.get(f.id);
  const job = (async () => {
    const tmp = out + '.tmp.step';
    forceUnlink(tmp);
    const docType = ext === 'sldasm' ? 2 : 1;   // swDocASSEMBLY=2 / swDocPART=1
    const r = await swSlot(() => runSwConvert(src, tmp, docType));
    if (!r.ok) {
      forceUnlink(tmp);
      if (r.stage === 'open' && r.e1) throw new Error(swLoadErrText(r.e1));
      if (r.stage === 'save') throw new Error('SolidWorks 保存 STEP 失败（错误码 ' + (r.e2 || 0) + '）' + (r.msg ? '：' + r.msg : ''));
      throw new Error('SolidWorks 转换失败' + (r.msg ? '：' + r.msg : '（错误码 ' + (r.e1 || r.e2 || 0) + '）'));
    }
    // STEP 无几何实体检测：能打开但导出空零件（实测部分模型只有空几何）→ 报「无可显示」而不是黑屏
    if (!(await stepHasGeometry(tmp))) {
      forceUnlink(tmp);
      throw new Error('无可显示实体几何（模型为空或仅含参考几何）');
    }
    forceUnlink(out);
    try { await fsp.rename(tmp, out); } catch { fs.copyFileSync(tmp, out); forceUnlink(tmp); }
    return { format: 'step', path: out, cached: false };
  })();
  sldJobs.set(f.id, job);
  try { return await job; } finally { sldJobs.delete(f.id); }
}

// 读 EXIF 拍摄参数（相机/快门/光圈/ISO/镜头/GPS 等）：用 ImageMagick 提取
async function extractExif(src) {
  if (!fs.existsSync(IM_CONVERT)) return {};
  return new Promise(resolve => {
    let out = '';
    const p = spawn(IM_CONVERT, [src, '-format', '%[EXIF:*]', 'info:'], { windowsHide: true });
    p.stdout.on('data', d => out += d);
    p.on('close', () => {
      const exif = {};
      for (const line of out.split(/\r?\n/)) {
        const m = line.match(/^\s*exif:([^=]+)=(.*)$/i);
        if (m) exif[m[1].trim()] = m[2].trim();
      }
      resolve(exif);
    });
    p.on('error', () => resolve({}));
    setTimeout(() => { try { p.kill(); } catch {} resolve(exifSafe(out)); }, 15000);
  });
}
function exifSafe(out) {
  const exif = {};
  for (const line of String(out).split(/\r?\n/)) {
    const m = line.match(/^\s*exif:([^=]+)=(.*)$/i);
    if (m) exif[m[1].trim()] = m[2].trim();
  }
  return exif;
}

// 跑 ffmpeg -i 探测媒体信息（不产出文件，退出码非 0 也照常解析 stderr）
function ffmpegProbe(src) {
  return new Promise(resolve => {
    if (!ffmpegPath || !fs.existsSync(src)) return resolve('');
    let out = '';
    const p = spawn(ffmpegPath, ['-i', src], { windowsHide: true });
    p.stderr.on('data', d => out += d);
    p.on('close', () => resolve(out));
    p.on('error', () => resolve(''));
    setTimeout(() => { try { p.kill(); } catch {} resolve(out); }, 15000);
  });
}
// 解析 ffmpeg stderr 里的时长：Duration: HH:MM:SS.xx → 秒（浮点）
function parseDuration(info) {
  const m = String(info).match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  return m ? (parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3])) : null;
}
// 提取音/视频时长（秒，浮点；解析不到为 null）
async function extractDuration(src) {
  return parseDuration(await ffmpegProbe(src));
}
// 提取媒体信息（ffmpeg -i 解析 stderr）：时长/总码率(kb/s)/容器/音视频流参数，解析不到的字段给 null
async function extractMediaInfo(src) {
  const info = await ffmpegProbe(src);
  const out = { duration: null, bitrate: null, format: null, streams: [] };
  if (!info) return out;
  out.duration = parseDuration(info);
  const bm = info.match(/bitrate:\s*([\d.]+)\s*kb\/s/i);
  if (bm) out.bitrate = parseFloat(bm[1]);
  const fm = info.match(/Input #0,\s*(.+?),\s*from\s/);
  if (fm) out.format = fm[1].trim();
  for (const line of String(info).split(/\r?\n/)) {
    if (!/Stream #/.test(line)) continue;
    const kb = line.match(/([\d.]+)\s*kb\/s/i);
    const bitrate = kb ? parseFloat(kb[1]) : null;
    const vm = line.match(/Video:\s*([^,\s(]+)/i);
    if (vm) {
      const dim = line.match(/\b(\d{2,5})x(\d{2,5})\b/);
      const fps = line.match(/([\d.]+)\s*fps/i);
      // 像素格式 / 位深 / 色度采样 / 色彩空间 / 色彩范围（ffmpeg stderr: "yuv420p(tv, bt709/bt709/bt709)"）
      const parts = line.split(',').map(s => s.trim());
      const pfPart = parts.find(s => /^(yuv|rgb|gbr|nv|gray|bayer|pal|uyvy|yuyv|vuya|ya)\w*/i.test(s)) || '';
      const pfM = pfPart.match(/^([\w]+)(?:\(([^)]*)\))?/);
      const pixFmt = pfM ? pfM[1] : null;
      const colorInfo = (pfM && pfM[2]) || '';
      let bitDepth = null, chroma = null;
      if (pixFmt) {
        const bd = pixFmt.match(/(\d{2})le|(\d{2})be/);
        bitDepth = bd ? parseInt(bd[1] || bd[2], 10) : 8;
        if (/420/.test(pixFmt)) chroma = '4:2:0';
        else if (/422/.test(pixFmt)) chroma = '4:2:2';
        else if (/444/.test(pixFmt)) chroma = '4:4:4';
        else if (/^yuv|gray/.test(pixFmt)) chroma = '4:0:0（无色度）';
        else chroma = 'RGB';
      }
      let colorRange = null, colorSpace = null;
      if (colorInfo) {
        const cs = colorInfo.split(',').map(s => s.trim());
        if (cs[0] === 'tv' || cs[0] === 'pc') colorRange = cs[0] === 'tv' ? '有限（Limited）' : '完全（Full）';
        const sp = (cs[1] || '').split('/');
        const mapName = v => ({ bt709: 'BT.709', bt2020nc: 'BT.2020', smpte170m: 'BT.601 (SMPTE 170M)', bt470bg: 'BT.470BG', smpte240m: 'SMPTE 240M', gbr: 'GBR' }[v] || (v ? v.toUpperCase() : null));
        colorSpace = mapName(sp[0] || (cs[1] || ''));
      }
      out.streams.push({
        type: 'video', codec: vm[1].trim(),
        width: dim ? parseInt(dim[1], 10) : null,
        height: dim ? parseInt(dim[2], 10) : null,
        fps: fps ? parseFloat(fps[1]) : null, bitrate,
        pixFmt, bitDepth, chroma, colorSpace, colorRange
      });
      continue;
    }
    const am = line.match(/Audio:\s*([^,\s(]+)/i);
    if (am) {
      const sr = line.match(/(\d+)\s*Hz/i);
      const ch = line.match(/\d+\s*Hz,\s*([^,]+)/i);
      out.streams.push({
        type: 'audio', codec: am[1].trim(),
        sampleRate: sr ? parseInt(sr[1], 10) : null,
        channels: ch ? ch[1].trim() : null, bitrate
      });
    }
  }
  return out;
}

// ---------- DXF 图纸出图（ezdxf SVG 后端，本机 Python；只在缺缓存时跑） ----------
// ezdxf 自带的 draw CLI 依赖 matplotlib（本机未装且装不了），改用其纯 Python 的 SVG 后端出图，
// 再由 sharp 光栅化成 webp。页面按图纸长宽比定到最长边 2400px，sharp 按默认 72dpi 光栅化约 1800px。
const DXF_SVG_PY = `
import sys, re, ezdxf
from ezdxf import bbox
from ezdxf.addons.drawing import RenderContext, Frontend
from ezdxf.addons.drawing.svg import SVGBackend
from ezdxf.addons.drawing.layout import Page, Units
from ezdxf.addons.drawing.config import Configuration, ColorPolicy, BackgroundPolicy

doc = ezdxf.readfile(sys.argv[1])
# MiniCAD DWG→DXF 可能丢 Model 布局表项（实体仍在 *Model_Space 块里）：
# 优先有实体的 Model 布局 → 其次 *Model_Space 块 → 否则取实体最多的布局；
# modelspace() 对无 Model 的文件会抛 KeyError，RenderContext 内部也调它，需一并打补丁
def _cnt(lay):
    try: return len(list(lay))
    except Exception: return -1
msp, is_model = None, False
try:
    _m = doc.modelspace()
    if _cnt(_m) > 0:
        msp, is_model = _m, True
except Exception:
    pass
if msp is None:
    try:
        _b = doc.blocks.get('*Model_Space')
        if _b is not None and _cnt(_b) > 0:
            msp, is_model = _b, True
    except Exception:
        pass
if msp is None:
    _best, _n = None, -1
    for _name in doc.layout_names():
        if _name.lower() == 'model':
            continue
        _c = _cnt(doc.layout(_name))
        if _c > _n:
            _best, _n = _name, _c
    if _best is not None:
        msp = doc.layout(_best)
if msp is None:
    raise SystemExit('no layout to render')
# BlockLayout 补 Layout 接口（get_plot_style_filename/units），modelspace 打补丁指向所选渲染源
try:
    if not hasattr(msp, 'get_plot_style_filename'):
        msp.get_plot_style_filename = lambda: ''
    if not hasattr(msp, 'units'):
        msp.units = 0
    doc.modelspace = lambda: msp
    doc.layouts.modelspace = lambda: msp
except Exception:
    pass
# DXF 文本里的 \\U+XXXX 转义是字面量（SVG 后端把文字烘成轮廓，事后字符串替换无效），绘图前先还原成字符
_esc = re.compile(r'\\\\U\\+([0-9A-Fa-f]{4})')
def _dec(s):
    return _esc.sub(lambda m: chr(int(m.group(1), 16)), s)
for e in doc.entitydb.values():
    try:
        t = e.dxftype()
        if t in ('TEXT', 'ATTRIB', 'ATTDEF'):
            e.dxf.text = _dec(e.dxf.text)
        elif t == 'MTEXT':
            e.text = _dec(e.text)
    except Exception:
        pass
# 配色对齐 CAD 软件显示：模型空间深底、7 号色黑→白（COLOR_SWAP_BW），图纸空间白底黑线
if is_model:
    _cfg = Configuration(color_policy=ColorPolicy.COLOR_SWAP_BW, background_policy=BackgroundPolicy.MODELSPACE, circle_approximation_count=48)
else:
    _cfg = Configuration(color_policy=ColorPolicy.COLOR, background_policy=BackgroundPolicy.PAPERSPACE, circle_approximation_count=48)
backend = SVGBackend()
Frontend(RenderContext(doc), backend, config=_cfg).draw_layout(msp)
try:
    ext = bbox.extents(msp)
    w, h = (ext.size.x, ext.size.y) if ext.has_data else (0.0, 0.0)
except Exception:
    w, h = 0.0, 0.0
if w <= 0 or h <= 0:
    page = Page(2400, 1600, units=Units.px)
elif w >= h:
    page = Page(2400, max(1, round(2400 * h / w)), units=Units.px)
else:
    page = Page(max(1, round(2400 * w / h)), 2400, units=Units.px)
_svg = backend.get_string(page)
if is_model:
    # 模型空间深底：纯黑实体翻白（同 AutoCAD 模型空间黑→白显示）。COLOR_SWAP_BW 只翻 ACI7，
    # 真彩色黑（true color 000000）不翻，深底上会隐形，这里统一兜底
    _svg = re.sub(r'#0{6}', '#ffffff', _svg, flags=re.I)
open(sys.argv[2], 'w', encoding='utf-8').write(_svg)
`;
async function renderDxfSvg(src, outSvg) {
  try {
    await runBin('python', ['-c', DXF_SVG_PY, src, outSvg]);
    return fs.existsSync(outSvg) && fs.statSync(outSvg).size > 0;
  } catch (e) {
    console.error('ezdxf render fail', src, e.message);
    return false;
  }
}

// ---------- DWG → DXF 离线转换（MiniCAD 内核，无 AutoCAD）：接上 ezdxf 出图链实现 DWG 在线浏览 ----------
async function dwgToDxf(src, outDxf) {
  const t = getExternalTool('minicad');
  if (!t || !t.available) return false;
  try {
    await extSlot(() => runExt(t.path, ['--convert', src, outDxf], 180000));
    return fs.existsSync(outDxf) && fs.statSync(outDxf).size > 0;
  } catch (e) {
    console.error('dwg->dxf convert fail', src, e.message);
    return false;
  }
}
// CAD 图纸数据源（浏览器交互查看器与静态出图共用）：dxf 直接用源文件；
// dwg 经 MiniCAD 内核离线转 DXF 并【持久缓存】到 PREVIEWS_DIR/<id>.cad.dxf——
// 查看器打开、缩略图、矢量预览共用一份转换产物，源文件更新（mtime）后自动重转
async function ensureCadDxf(file) {
  const ext = (file.ext || '').toLowerCase();
  const src = absPathOf(file);
  if (ext === 'dxf') return fs.existsSync(src) ? src : null;
  if (ext !== 'dwg') return null;
  const out = path.join(PREVIEWS_DIR, file.id + '.cad.dxf');
  try {
    const st = fs.statSync(src);
    if (fs.existsSync(out) && fs.statSync(out).size > 0 && fs.statSync(out).mtimeMs >= st.mtimeMs) return out;
  } catch { return null; }
  try { fs.unlinkSync(out); } catch {}
  return (await dwgToDxf(src, out)) ? out : null;
}

// DXF 文本编码嗅探（查看器按编码解码文本实体）：MiniCAD 转出的 DXF 是 ANSI_936/GBK，
// 原生 DXF R2007+ 多为 UTF-8、老文件按 $DWGCODEPAGE；样本严格 UTF-8 解码失败按 GBK 兜底
const _cadEncCache = new Map();   // dxf 绝对路径 → 编码标签
// DXF 的 gzip 传输缓存落盘（<dxf>.gz）：按需压缩一次写盘，之后直接流式秒传；
// 源 mtime 更新后自动重压。内存不做缓存——几十 MB 级文本占内存，磁盘缓存零压力
async function ensureDxfGzip(dxfPath) {
  const gzPath = dxfPath + '.gz';
  try {
    const st = fs.statSync(dxfPath);
    if (fs.existsSync(gzPath) && fs.statSync(gzPath).size > 0 && fs.statSync(gzPath).mtimeMs >= st.mtimeMs) return gzPath;
    const gz = await new Promise((resolve, reject) =>
      zlib.gzip(fs.readFileSync(dxfPath), { level: 3 }, (e, b) => e ? reject(e) : resolve(b)));
    await fsp.writeFile(gzPath, gz);
    return gzPath;
  } catch { return null; }
}
function sniffDxfEncoding(dxfPath) {
  const hit = _cadEncCache.get(dxfPath);
  if (hit) return hit;
  let enc = 'utf-8';
  try {
    const fd = fs.openSync(dxfPath, 'r');
    const buf = Buffer.alloc(Math.min(1 << 20, fs.fstatSync(fd).size));
    fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const ascii = buf.toString('latin1');
    // $DWGCODEPAGE 声明的代码页优先（ANSI_936/950/932/949/1252 → 对应 TextDecoder 标签）
    const cp = /\$DWGCODEPAGE\s*\r?\n\s*3\s*\r?\n\s*(\S+)/.exec(ascii);
    const codepages = {
      ANSI_936: 'gbk', GBK: 'gbk', CP936: 'gbk', ANSI_950: 'big5', ANSI_932: 'shift_jis',
      ANSI_949: 'euc-kr', ANSI_1252: 'windows-1252', ANSI_1251: 'windows-1251'
    };
    if (cp && codepages[cp[1]]) {
      enc = codepages[cp[1]];
    } else if ([...buf].some(b => b > 127)) {
      // 有非 ASCII 字节：严格 UTF-8 解码（截掉尾部最多 3 字节避免劈开多字节字符），失败按 GBK
      const cut = buf.slice(0, Math.max(0, buf.length - 3));
      try { new (require('util').TextDecoder)('utf-8', { fatal: true }).decode(cut); }
      catch { enc = 'gbk'; }
    }
  } catch {}
  _cadEncCache.set(dxfPath, enc);
  return enc;
}

// 浏览器 CAD 查看器文字渲染字体：用本机 Windows 中文字体（不把字体文件入库），
// 首选黑体（中文全覆盖），次选拉丁/符号字体兜底 ²/³ 等上标（黑体缺这些字符）
const CAD_FONT_CANDIDATES = [
  ['C:\\Windows\\Fonts\\simhei.ttf', 'C:\\Windows\\Fonts\\simkai.ttf', 'C:\\Windows\\Fonts\\deng.ttf'],
  ['C:\\Windows\\Fonts\\arial.ttf', 'C:\\Windows\\Fonts\\times.ttf', 'C:\\Windows\\Fonts\\segoeui.ttf']
];
const _cadFontPaths = [];
function cadFontPath(slot) {
  const i = Math.max(0, Math.min(CAD_FONT_CANDIDATES.length - 1, slot | 0));
  if (_cadFontPaths[i] !== undefined) return _cadFontPaths[i];
  _cadFontPaths[i] = CAD_FONT_CANDIDATES[i].find(p => {
    try { return fs.existsSync(p) && fs.statSync(p).size > 262144; } catch { return false; }
  }) || null;
  return _cadFontPaths[i];
}

// 缩略图生成队列：限并发（sharp/ffmpeg/ImageMagick 大批量同时开工会把机器打死）。
// 入队即返回 Promise；后台执行脱离请求 ALS，入队时捕获资源库上下文显式带入。
const thumbQueue = [];
let thumbActive = 0;
const THUMB_CONC = 3;
// 改名/移动前释放句柄（freeTreeHandles）：thumbPause>0 暂停派发缩略图任务；thumbInFlight 登记在途任务的源文件路径
let thumbPause = 0;
const thumbInFlight = new Map();
function makeThumb(file) {
  // 主色/色板回填挪到缩略图落盘之后（见 pumpThumbQueue）：不在入队时回源解整图，
  // NAS/网盘链接批量索引时 node 进程长时间开着源文件句柄 → 资源管理器删文件夹报「文件已在 Node.js 中打开」
  return new Promise(resolve => {
    thumbQueue.push({ file, resolve, ctx: ctxNow() });
    pumpThumbQueue();
  });
}
function pumpThumbQueue() {
  if (thumbPause || thumbActive >= THUMB_CONC || !thumbQueue.length) return;
  const t = thumbQueue.shift();
  thumbActive++;
  if (t.file) thumbInFlight.set(t, path.normalize(absPathOf(t.file)).toLowerCase());
  ALS.run(t.ctx, () => makeThumbNow(t.file))
    .then(() => {}, () => {})
    .then(() => {
      thumbActive--;
      // 缩略图已落盘 → 主色/色板从【本地缩略图】回填（ensurePalette 优先用缩略图，不再占网盘源文件句柄）
      ALS.run(t.ctx, () => ensurePalette(t.file)).then(() => {}, () => {})
        .then(() => {
          thumbInFlight.delete(t);   // 色板回填完才放行改名（回填兜底可能读源文件）
          t.resolve();
          setImmediate(pumpThumbQueue);
        });
    });
}
async function makeThumbNow(file) {
  const thumbPath = path.join(THUMBS_DIR, file.id + '.webp');
  // 缓存校验：之前失败留下的空/坏文件不能当缓存用（否则会一直"显示失败"）
  if (fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 0) return true;
  forceUnlink(thumbPath);
  const src = absPathOf(file);
  if (!fs.existsSync(src)) return false;
  // CAD 图纸（DXF 直接出图；DWG 先经 MiniCAD 内核离线转 DXF 并持久缓存）→ 400px webp + 矢量预览缓存
  if (['dxf', 'dwg'].includes((file.ext || '').toLowerCase())) {
    const dxfPath = await ensureCadDxf(file);
    if (dxfPath) {
      const tmp = thumbPath + '.ezdxf.svg';
      const ok = await renderDxfSvg(dxfPath, tmp);
      if (ok) {
        // 同一份 SVG 产物存为矢量预览缓存（浏览器任意放大都清晰），缩略图再从它光栅化
        try {
          const cadSvg = path.join(PREVIEWS_DIR, file.id + '.cad.svg');
          if (!(fs.existsSync(cadSvg) && fs.statSync(cadSvg).size > 0)) fs.copyFileSync(tmp, cadSvg);
        } catch {}
        try {
          await sharp(tmp).rotate().resize(400, 400, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 78 }).toFile(thumbPath);
          fsp.unlink(tmp).catch(() => {});
          return true;
        } catch {}
        try { fs.renameSync(tmp, thumbPath); return true; } catch {}
      }
    }
  }
  // 3ds Max 场景文件：OLE SummaryInformation 内嵌预览图 → 缩略图（不依赖 3ds Max 安装）
  if ((file.ext || '').toLowerCase() === 'max') {
    const tmpBase = thumbPath + '.maxprev';
    const img = extractMaxPreviewImage(src, tmpBase);
    if (img) {
      try {
        if (img.endsWith('.bmp')) {
          const raw = bmpToRawRgb(fs.readFileSync(img));
          if (!raw) return false;
          await sharp(raw.data, { raw: { width: raw.width, height: raw.height, channels: 3 } })
            .resize(400, 400, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 78 }).toFile(thumbPath);
        } else {
          await sharp(img).rotate().resize(400, 400, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 78 }).toFile(thumbPath);
        }
        fsp.unlink(img).catch(() => {});
        return true;
      } catch (e) { console.error('thumb max fail', file.name, e.message); }
      fsp.unlink(img).catch(() => {});
    }
    // 文件里没存预览图：用 3ds Max 外壳大图标当缩略图（与「大图标」风格一致，不留 MAX 文字占位）
    const icoTmp = thumbPath + '.icotmp.png';
    if (await extractShellIcon(src, icoTmp)) {
      try {
        await sharp(icoTmp).resize(400, 400, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toFile(thumbPath);
        fsp.unlink(icoTmp).catch(() => {});
        return true;
      } catch {}
      try { fs.renameSync(icoTmp, thumbPath); return true; } catch {}
    }
  }
  // SolidWorks 模型/图纸（SLDPRT/SLDASM/SLDDRW）：外壳缩略图就是 SolidWorks 渲染的真实模型预览图 → webp
  if (['sldprt', 'sldasm', 'slddrw'].includes((file.ext || '').toLowerCase())) {
    const icoTmp = thumbPath + '.icotmp.png';
    if (await extractShellIcon(src, icoTmp)) {
      try {
        await sharp(icoTmp).resize(400, 400, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toFile(thumbPath);
        fsp.unlink(icoTmp).catch(() => {});
        return true;
      } catch {}
      try { fs.renameSync(icoTmp, thumbPath); return true; } catch {}
    }
    return false;
  }
  const rawExts = ['psd','ai','eps','sketch','fig','heic','heif','raw','cr2','nef','arw','dng','tif','tiff','svg','ico'];
  if (file.type === 'image' && !rawExts.includes(file.ext.toLowerCase())) {
    try {
      await sharp(src).rotate().resize(400, 400, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 78 }).toFile(thumbPath);
      return true;
    } catch (e) { console.error('thumb sharp fail', file.name, e.message); }
  }
  if (ffmpegPath && file.type === 'video') {
    try {
      await runBin(ffmpegPath, ['-y', '-ss', '00:00:01', '-i', src, '-frames:v', '1',
        '-vf', 'scale=400:-2:force_original_aspect_ratio=decrease', thumbPath]);
      return true;
    } catch (e) { console.error('thumb ffmpeg fail', file.name, e.message); }
  }
  if (file.type === 'image') {
    // 兜底1：sharp 以 96dpi 解（tif/svg/ico 等）
    try {
      await sharp(src, { density: 96 }).resize(400, 400, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 78 }).toFile(thumbPath);
      return true;
    } catch {}
    // 兜底2：ImageMagick 全尺寸合成（psd/ai/eps，比 ghde 的内嵌小图清晰）
    if (fs.existsSync(IM_CONVERT)) {
      try {
        await runBin(IM_CONVERT, [src + '[0]', '-thumbnail', '400x400>', thumbPath]);
        if (fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 0) return true;
      } catch (e) { console.error('thumb IM fail', file.name, e.message); }
    }
    // 兜底3：caohuiView 同款 ghde 解码内核（psd/tif/heic/jxl 等，部分格式只有内嵌小图）
    {
      const tmp = thumbPath + '.ghde.png';
      if (await decodeViaGhde(src, tmp, 400)) {
        try {
          await sharp(tmp).resize(400, 400, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 78 }).toFile(thumbPath);
          fsp.unlink(tmp).catch(() => {});
          return true;
        } catch {}
        // sharp 转不动就直接把 PNG 挪成结果（浏览器能显示 PNG 字节）
        try { fs.renameSync(tmp, thumbPath); return true; } catch {}
      }
    }
    // 兜底4：ffmpeg
    if (ffmpegPath) {
      try {
        await runBin(ffmpegPath, ['-y', '-i', src, '-frames:v', '1', '-vf', 'scale=400:-2:force_original_aspect_ratio=decrease', thumbPath]);
        if (fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 0) return true;
      } catch (e) { console.error('thumb ffmpeg fail', file.name, e.message); }
    }
  }
  // PDF 兜底：sharp/ffmpeg/ImageMagick 均解不动 PDF，用 pdfcraft-cli render 第 1 页出图
  if (file.type === 'pdf') {
    const tmp = thumbPath + '.pdfcraft.png';
    if (await pdfRenderPage(src, 1, 96, tmp)) {
      try {
        await sharp(tmp).resize(400, 400, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 78 }).toFile(thumbPath);
        fsp.unlink(tmp).catch(() => {});
        return true;
      } catch {}
      // sharp 转不动就直接把 PNG 挪成结果（浏览器能显示 PNG 字节）
      try { fs.renameSync(tmp, thumbPath); return true; } catch {}
    }
  }
  return false;
}

// ---------- 浏览器兼容预览转换（浏览器解不动的格式转成 webp/mp3/mp4） ----------
const NEED_IMG_CONV = ['tif', 'tiff', 'psd', 'heic', 'heif', 'raw', 'cr2', 'nef', 'arw', 'dng', 'ai', 'eps', 'sketch', 'fig'];
// 本进程内已重解过高清预览的文件（旧版 ghde 缓存是内嵌小图，重解一次后不再重复解）
const PREVIEW_REGEN = new Set();
const NEED_AUD_CONV = ['wma', 'mid', 'midi', 'amr', 'ape', 'wv', 'aiff', 'aif', 'au', 'voc'];
const NEED_VID_CONV = ['ts', 'm2ts', 'mts', 'mpeg', 'mpg', 'rm', 'rmvb', 'vob', '3gp', '3g2', 'm2v'];

async function makePreview(file, forceVideo) {
  const ext = (file.ext || '').toLowerCase();
  let out = null;
  // CAD 图纸（DXF 直接出图；DWG 先经 MiniCAD 内核离线转 DXF 并持久缓存）→ 矢量 SVG 预览
  // 矢量输出任意放大都清晰（旧版 webp 光栅 4096px 放大即糊）；超大 SVG（文字烘轮廓可达几十 MB）回退 webp 防浏览器卡死
  if (ext === 'dxf' || ext === 'dwg') {
    const cadSvg = path.join(PREVIEWS_DIR, file.id + '.cad.svg');
    if (fs.existsSync(cadSvg) && fs.statSync(cadSvg).size > 0) return cadSvg;
    out = path.join(PREVIEWS_DIR, file.id + '.webp');
    const dxfPath = await ensureCadDxf(file);
    if (dxfPath) {
      const tmp = out + '.ezdxf.svg';
      const ok = await renderDxfSvg(dxfPath, tmp);
      if (ok) {
        try {
          if (fs.statSync(tmp).size <= 30 * 1048576) {
            fs.renameSync(tmp, cadSvg);
            return cadSvg;
          }
          await sharp(tmp).rotate().resize(4096, 4096, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 88 }).toFile(out);
          fsp.unlink(tmp).catch(() => {});
          return out;
        } catch {}
        try { fs.renameSync(tmp, out); return out; } catch {}
      }
    }
    return null;
  }
  if (file.type === 'image' && NEED_IMG_CONV.includes(ext)) {
    out = path.join(PREVIEWS_DIR, file.id + '.webp');
    const gen = path.join(PREVIEWS_DIR, file.id + '.gen.webp');
    // 高清产物落位：旧缓存被残留句柄锁死时换不掉，产物留在 .gen 供直接使用
    const promote = () => {
      try { forceUnlink(out); fs.renameSync(gen, out); } catch {}
      return fs.existsSync(gen) ? gen : out;
    };
    // 缓存校验：空/坏的缓存文件重新生成（否则失败过一次就永远失败）；
    // 旧版 ghde 内核只解出 PSD 内嵌小图（≤200px，看上去像缩略图）→ 高清链重解一次
    if (fs.existsSync(out) && fs.statSync(out).size > 0) {
      if (PREVIEW_REGEN.has(file.id)) {
        // 本进程已重解过：有高清产物就用它（哪怕旧缓存仍被锁着换不掉）
        return fs.existsSync(gen) && fs.statSync(gen).size > 0 ? promote() : out;
      }
      let stale = false;
      if (sharp) {
        try {
          const m = await sharp(out).metadata();
          stale = Math.max(m.width || 0, m.height || 0) <= 200;
        } catch {}
      }
      if (!stale) return out;
    }
    PREVIEW_REGEN.add(file.id);
    if (fs.existsSync(gen) && fs.statSync(gen).size > 0) return promote();
    const src = absPathOf(file);
    forceUnlink(gen);
    try { await sharp(src, { density: 96 }).rotate().webp({ quality: 88 }).toFile(gen); return promote(); } catch {}
    // 高清优先：ImageMagick 全尺寸合成（psd/ai/eps 实测能出原图大小）
    if (fs.existsSync(IM_CONVERT)) {
      try {
        await runBin(IM_CONVERT, [src + '[0]', gen]);
        if (fs.existsSync(gen) && fs.statSync(gen).size > 0) return promote();
      } catch (e) { console.error('preview IM fail', file.name, e.message); }
    }
    // caohuiView 同款 ghde 内核：psd/tif/heic/jxl 等专业解码（部分格式只有内嵌小图，聊胜于无）
    {
      const tmp = gen + '.ghde.png';
      if (await decodeViaGhde(src, tmp, 4096)) {
        try { await sharp(tmp).rotate().webp({ quality: 88 }).toFile(gen); fsp.unlink(tmp).catch(() => {}); return promote(); } catch {}
        try { fs.renameSync(tmp, gen); return promote(); } catch {}
      }
    }
    if (ffmpegPath) {
      try {
        await runBin(ffmpegPath, ['-y', '-i', src, '-frames:v', '1', gen]);
        if (fs.existsSync(gen) && fs.statSync(gen).size > 0) return promote();
      } catch (e) { console.error('preview ffmpeg fail', file.name, e.message); }
    }
    return null;
  }
  if (file.type === 'audio' && NEED_AUD_CONV.includes(ext)) {
    out = path.join(PREVIEWS_DIR, file.id + '.mp3');
    if (fs.existsSync(out) && fs.statSync(out).size > 0) return out;
    try { fs.unlinkSync(out); } catch {}
    if (!ffmpegPath) return null;
    try {
      await runBin(ffmpegPath, ['-y', '-i', absPathOf(file), '-vn', '-c:a', 'libmp3lame', '-q:a', '4', out]);
      return fs.existsSync(out) && fs.statSync(out).size > 0 ? out : null;
    } catch (e) { console.error('preview audio fail', file.name, e.message); return null; }
  }
  if (file.type === 'video') {
    out = path.join(PREVIEWS_DIR, file.id + '.mp4');
    // 已有转码/强制重编码产物直接用（浏览器解码失败后 ?re=1 的产物在此复用）
    if (fs.existsSync(out) && fs.statSync(out).size > 0) return out;
    let need = NEED_VID_CONV.includes(ext);
    if (!need && forceVideo) need = true;   // ?re=1：源码流损坏（浏览器解码器拒收视频包）时强制重编码
    if (!need && ffmpegPath) {
      // 浏览器解不动的编码（HEVC/MPEG-4 Part 2/AC3 等）会「有声无画」或整段报错，主动转成 H.264+AAC
      try {
        const mi = await extractMediaInfo(absPathOf(file));
        const vs = mi.streams.find(s => s.type === 'video');
        const as = mi.streams.find(s => s.type === 'audio');
        const vOK = !vs || /^(h264|avc|vp[89]|av1|av01)/i.test(vs.codec || '');
        const aOK = !as || /^(aac|mp3|mp4a|opus|vorbis|flac|pcm_)/i.test(as.codec || '');
        if (!vOK || !aOK) need = true;
      } catch {}
    }
    if (!need) return null;
    try { fs.unlinkSync(out); } catch {}
    if (!ffmpegPath) return null;
    try {
      await runBin(ffmpegPath, ['-y', '-i', absPathOf(file),
        // -pix_fmt yuv420p 强制 8bit 4:2:0：qtrle/RGB/10bit 源默认会转成 yuv444p，
        // 手机/平板硬解码器不支持 4:4:4，会「黑屏有声」；yuv420p 全平台硬解兼容
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', out]);
      return fs.existsSync(out) && fs.statSync(out).size > 0 ? out : null;
    } catch (e) { console.error('preview video fail', file.name, e.message); return null; }
  }
  // PDF 预览产物：现有管线对 PDF 直接回原文件（iframe/下载用 /api/raw 不受影响），这里用 pdfcraft-cli render 兜底出图
  if (file.type === 'pdf') {
    out = path.join(PREVIEWS_DIR, file.id + '.webp');
    if (fs.existsSync(out) && fs.statSync(out).size > 0) return out;
    try { fs.unlinkSync(out); } catch {}
    const tmp = out + '.pdfcraft.png';
    if (await pdfRenderPage(absPathOf(file), 1, 150, tmp)) {
      try {
        await sharp(tmp).webp({ quality: 88 }).toFile(out);
        fsp.unlink(tmp).catch(() => {});
        return out;
      } catch {}
      try { fs.renameSync(tmp, out); return out; } catch {}
    }
    return null;
  }
  return null;
}

function hexOf({ r, g, b }) {
  return '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('');
}

// 主色/色板提取（色盘相似搜索的底数）：优先用已生成的缩略图（快、与肉眼观感一致），没有则解原图；
// 图片/视频皆可。standard 库扫描建档不提色，靠这里回填；已填即跳过（幂等）。
async function ensurePalette(f) {
  if (!sharp || !f || f.dominant) return false;
  if (f.type !== 'image' && f.type !== 'video') return false;
  const thumb = path.join(THUMBS_DIR, f.id + '.webp');
  const src = fs.existsSync(thumb) && fs.statSync(thumb).size > 0 ? thumb : absPathOf(f);
  try {
    const st = await sharp(src).stats();
    if (st && st.dominant) f.dominant = hexOf(st.dominant);
    const raw = await sharp(src).resize(8, 1, { fit: 'fill' }).removeAlpha().raw().toBuffer();
    const pal = [];
    for (let i = 0; i < raw.length; i += 3) pal.push('#' + [raw[i], raw[i + 1], raw[i + 2]].map(v => v.toString(16).padStart(2, '0')).join(''));
    f.palette = pal.slice(0, 8);
    return !!f.dominant;
  } catch { return false; }
}

// ---------- 导入 ----------
async function importOne(absPath, folderId, meta) {
  const stat = await fsp.stat(absPath);
  if (!stat.isFile()) return null;
  const base = (meta && meta.name) || path.basename(absPath);
  const ext = (path.extname(base).slice(1) || '').toLowerCase();
  const id = uid() + uid();
  // 标准库：素材存到所在文件夹对应的真实子目录；旧版布局：扁平 files/
  const subRel = folderRelPath(folderId || 'root');
  const destDir = path.join(FILES_DIR, subRel);
  try { fs.mkdirSync(destDir, { recursive: true }); } catch {}
  let rel = path.join(subRel, base), n = 1;
  while (fs.existsSync(path.join(FILES_DIR, rel))) rel = path.join(subRel, `(${n++}) ` + base);
  await fsp.copyFile(absPath, path.join(FILES_DIR, rel));
  let type = typeOf(ext);
  // .ts 有歧义（MPEG-TS 视频 / TypeScript 源码）：按内容嗅探
  if (ext === 'ts') {
    try {
      const fd = await fsp.open(path.join(FILES_DIR, rel), 'r');
      const buf = Buffer.alloc(400);
      await fd.read(buf, 0, 400, 0);
      await fd.close();
      const isVideo = buf[0] === 0x47 && buf[188] === 0x47;
      if (!isVideo) type = 'doc';
    } catch {}
  }
  const file = {
    id, name: path.basename(rel), path: rel, ext, type, size: stat.size,
    width: null, height: null, duration: null, mtime: stat.mtimeMs, dominant: null, palette: null,
    importedAt: Date.now(), rating: 0, color: null, tags: (meta && meta.tags) || [],
    favorite: false, folderId: folderId || 'root', note: '',
    trashed: false, trashedAt: null, viewedAt: null, hidden: false, customThumb: false
  };
  if (sharp && file.type === 'image') {
    try {
      const m = await sharp(path.join(FILES_DIR, rel)).metadata();
      file.width = m.width; file.height = m.height;
    } catch {}
    try {
      const st = await sharp(path.join(FILES_DIR, rel)).stats();
      if (st && st.dominant) file.dominant = hexOf(st.dominant);
    } catch {}
    try {
      const raw = await sharp(path.join(FILES_DIR, rel))
        .resize(8, 1, { fit: 'fill' }).removeAlpha().raw().toBuffer();
      const pal = [];
      for (let i = 0; i < raw.length; i += 3) {
        pal.push('#' + [raw[i], raw[i + 1], raw[i + 2]].map(v => v.toString(16).padStart(2, '0')).join(''));
      }
      file.palette = pal.slice(0, 8);
    } catch {}
  }
  // 音/视频入库时提取时长（秒，浮点；解析不到为 null）
  if (file.type === 'video' || file.type === 'audio') file.duration = await extractDuration(path.join(FILES_DIR, rel));
  state.files.push(file);
  makeThumb(file);
  return file;
}

async function importPath(absPath, folderId) {
  const stat = await fsp.stat(absPath).catch(() => null);
  if (!stat) return [];
  const out = [];
  if (stat.isFile()) { const f = await importOne(absPath, folderId); if (f) out.push(f); }
  else if (stat.isDirectory()) {
    const entries = await fsp.readdir(absPath, { withFileTypes: true });
    let subId = null;
    if (folderId && folderId !== 'root') {
      subId = 'f' + uid();
      state.folders.push({ id: subId, name: path.basename(absPath), parentId: folderId, coverFileId: null, pinned: false, icon: '', iconColor: '', showSubEntries: null, createdAt: Date.now() });
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const sub = await importPath(path.join(absPath, e.name), subId || folderId);
      out.push(...sub);
    }
    if (subId && out.filter(f => f.folderId === subId).length === 0) {
      state.folders = state.folders.filter(f => f.id !== subId);
    }
  }
  return out;
}

// ===== 网络链接导入（局域网网盘拖入资源）=====
// 【不复制源文件】：把网络路径登记为链接条目（scope='lan'/'cloud'），双击/预览/下载按原始路径读取源文件。
// 同一路径重复登记复用原条目（幂等，局域网同步可反复调用）。
async function importLink(abs, folderId, scope) {
  const st = await fsp.stat(abs).catch(() => null);
  if (!st || !st.isFile()) return null;
  const key = path.normalize(abs).toLowerCase();
  const exist = state.files.find(x => x.linkPath && path.normalize(x.linkPath).toLowerCase() === key && !x.trashed);
  if (exist) return exist;
  const base = path.basename(abs);
  const ext = (path.extname(base).slice(1) || '').toLowerCase();
  const file = {
    id: uid() + uid(), name: base, path: abs, linkPath: abs, scope: scope || 'lan',
    ext, type: typeOf(ext), size: st.size,
    width: null, height: null, duration: null, mtime: st.mtimeMs, dominant: null, palette: null,
    importedAt: Date.now(), rating: 0, color: null, tags: [], favorite: false,
    folderId: folderId || 'root', note: '', trashed: false, trashedAt: null, viewedAt: null, hidden: false, customThumb: false
  };
  if (sharp && file.type === 'image') {
    // 只读文件头取宽高（轻量、短句柄）；主色/色板由缩略图落盘后 ensurePalette 回填。
    // 不在同步扫描里解整图：NAS 上几百个文件连环全量解码既慢又长时间占句柄（删文件夹报「文件已打开」）
    try { const m = await sharp(abs).metadata(); file.width = m.width; file.height = m.height; } catch {}
  }
  if (file.type === 'video' || file.type === 'audio') {
    try { file.duration = await extractDuration(abs); } catch { file.duration = null; }
  }
  state.files.push(file);
  makeThumb(file);
  return file;
}
// 局域网目录链 → scope 命名空间文件夹（同级同名复用，缺则补建；同步/导入幂等共用）
function ensureLanFolder(parentId, name, scope, auto) {
  const s = scope || 'lan';
  let cur = state.folders.find(x => (x.parentId || 'root') === (parentId || 'root') && x.name === name && !x.trashed && scopeOf(x) === s);
  if (!cur) {
    cur = { id: 'f' + uid(), name, parentId: parentId || 'root', coverFileId: null, pinned: false, icon: '', iconColor: '', showSubEntries: null, createdAt: Date.now(), scope: s };
    if (auto) cur.auto = 1;   // 自动目录链标记：链空了可回收（手动建的文件夹绝不动）
    state.folders.push(cur);
  }
  return cur;
}
// 网络文件路径 → 自动目录链（UNC \\server\share\a\b\f → 顶层「share (server)」下 a/b；盘符 Z:\a\b\f → 顶层「Z:」下 a/b）
function chainFolderFor(abs, scope) {
  const s = String(abs || '');
  let topName = '网络资源', rest = '';
  const m = /^[\\/]{2}([^\\/]+)[\\/]([^\\/]+)(.*)$/.exec(s);
  const d = /^([a-z]:)[\\/](.*)$/i.exec(s);
  if (m) { topName = `${m[2]} (${m[1]})`; rest = m[3] || ''; }
  else if (d) { topName = d[1].toUpperCase(); rest = d[2] || ''; }   // d[1] 已含冒号（如 "C:"），不再补
  const segs = rest.split(/[\\/]/).filter(Boolean);
  segs.pop();   // 末段是文件名
  let top = state.folders.find(x => (x.parentId || 'root') === 'root' && x.name === topName && !x.trashed && scopeOf(x) === scope);
  if (!top) {
    top = { id: 'f' + uid(), name: topName, parentId: 'root', coverFileId: null, pinned: false, icon: '', iconColor: '', showSubEntries: null, createdAt: Date.now(), scope: scope || 'lan', auto: 1 };
    state.folders.push(top);
  }
  let fid = top.id;
  for (const seg of segs) fid = ensureLanFolder(fid, seg, scope, 1).id;
  return fid;
}

// 自动目录链空壳回收：auto 标记的文件夹，链上没有任何文件、也没有手动建的子文件夹时整体删掉
// （链接导入/测试残留的 C:\… 路径链最容易留下空壳；手动建的文件夹不带 auto 标记，绝不会被删）
function pruneAutoFolders() {
  let removed = 0, again = true;
  while (again) {
    again = false;
    for (const f of [...state.folders]) {
      if (!f.auto || f.trashed) continue;
      const ids = folderTreeIds(f.id);
      let keep = false;
      for (const x of state.files) if (ids.has(x.folderId)) { keep = true; break; }
      if (!keep) for (const g of state.folders) if (g.id !== f.id && ids.has(g.id) && !g.auto) { keep = true; break; }
      if (keep) continue;
      state.folders = state.folders.filter(x => !ids.has(x.id));
      removed++; again = true;
    }
  }
  return removed;
}

// Eagle 库导入（插件）
async function eagleImport(libPath) {
  const imagesDir = fs.existsSync(path.join(libPath, 'images')) ? path.join(libPath, 'images') : libPath;
  let count = 0;
  const entries = await fsp.readdir(imagesDir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(imagesDir, e.name);
    let meta = null;
    try { meta = JSON.parse(await fsp.readFile(path.join(dir, 'info.json'), 'utf8')); } catch {}
    const files = await fsp.readdir(dir).catch(() => []);
    for (const fn of files) {
      if (fn === 'info.json' || fn.startsWith('.')) continue;
      const t = typeOf(path.extname(fn).slice(1));
      if (t !== 'image' && t !== 'video') continue;
      const tagIds = [];
      if (meta && Array.isArray(meta.tags)) {
        for (const tn of meta.tags.slice(0, 12)) {
          let tag = state.tags.find(t => t.name === tn);
          if (!tag) { tag = { id: 'tag' + uid(), name: String(tn).slice(0, 30), groupId: 'tg-default', color: '#4f8ef7' }; state.tags.push(tag); }
          tagIds.push(tag.id);
        }
      }
      const f = await importOne(path.join(dir, fn), 'root', {
        name: (meta && meta.name ? String(meta.name).slice(0, 80) + path.extname(fn) : fn),
        tags: tagIds
      });
      if (f) count++;
    }
  }
  return count;
}

// ===== 网盘 / 局域网同步 =====
// 网盘适配器接口【留口】（参考 CloudDrive 多网盘聚合思路）：每个适配器实现 auth(conn)/listFiles(conn)/syncIndex(conn)，
// 把网盘文件索引同步进 scope='cloud' 命名空间；具体同步逻辑待开发，配置与调度已就位。
const CLOUD_TYPES = {
  aliyun: { name: '阿里云盘', desc: '阿里云盘开放平台 OAuth 授权连接（参考 CloudDrive 聚合挂载）' },
  lanzou: { name: '蓝奏云盘', desc: '蓝奏云盘账号 Cookie / 分享口令连接' },
  baidu: { name: '百度云盘', desc: '百度网盘开放平台 OAuth 授权连接' }
};
const cloudAdapters = {};
for (const type of Object.keys(CLOUD_TYPES)) {
  cloudAdapters[type] = {
    type, name: CLOUD_TYPES[type].name,
    async auth() { throw new Error(`${CLOUD_TYPES[type].name}同步接口尚未开发（已预留接口）`); },
    async listFiles() { throw new Error(`${CLOUD_TYPES[type].name}同步接口尚未开发（已预留接口）`); },
    async syncIndex() { throw new Error(`${CLOUD_TYPES[type].name}同步接口尚未开发（已预留接口）`); }
  };
}
// 网盘同步调度：遍历已启用连接走适配器 syncIndex（当前适配器为接口桩，返回「尚未开发」）
async function syncCloudDrives() {
  const results = [];
  for (const d of (config.cloudDrives || [])) {
    if (!d.enabled) { results.push({ id: d.id, name: d.name, ok: false, skipped: true, error: '未启用' }); continue; }
    try {
      await cloudAdapters[d.type].syncIndex(d);
      d.lastSync = Date.now();
      results.push({ id: d.id, name: d.name, ok: true });
    } catch (e) {
      results.push({ id: d.id, name: d.name, ok: false, error: e.message });
    }
  }
  saveConfig();
  return results;
}
// 局域网同步：自动同步局域网内文件夹的「索引数据」（链接条目，不复制文件）
// 源端消失的条目先记时间，持续缺失超过宽限期（LAN_MISSING_GRACE，30 分钟）才移除连接；手动 force 立即对齐。
// 扫描不完整（任一子目录读失败：NAS 休眠/网络抖动/权限）时本轮不删任何连接，防误删。
const LAN_MISSING_GRACE = 30 * 60 * 1000;
const _lanMissing = new Map();   // linkPath(小写) → 首次发现消失的时间戳
async function syncLanRoot(root, force) {
  const base = normFsPath(root.path);
  const st = await fsp.stat(base).catch(() => null);
  if (!st || !st.isDirectory()) return { id: root.id, name: root.name, ok: false, error: '网络路径不可达：' + base };
  // 顶层只显示同步根本身（如「浏览器 (192.168.0.66)」），不再显示 \\server\share\… 的上级目录链；
  // 树上直接是同步根的下级目录（旧「共享资源/5. 软件/浏览器」链下次同步自动迁到新链，空壳由 pruneAutoFolders 回收）
  let topName;
  const um = /^[\\/]{2}([^\\/]+)[\\/](.+)$/.exec(base);
  if (um) {
    const segs = um[2].split(/[\\/]+/).filter(Boolean);
    topName = `${segs[segs.length - 1] || um[2]} (${um[1]})`;
  } else {
    topName = path.basename(base) || base;
  }
  const top = ensureLanFolder(null, topName, 'lan', true).id;
  const seen = new Set();
  let added = 0, scanComplete = true;
  const stack = [[base, top]];
  while (stack.length) {
    const [abs, fid] = stack.pop();
    let entries = [];
    try { entries = await fsp.readdir(abs, { withFileTypes: true }); } catch { scanComplete = false; continue; }
    for (const e of entries) {
      if (e.name.startsWith('.') || IGNORE_RE.test(e.name)) continue;
      const abs2 = path.join(abs, e.name);
      if (e.isDirectory()) { stack.push([abs2, ensureLanFolder(fid, e.name, 'lan', 1).id]); continue; }
      if (!e.isFile()) continue;
      const key = path.normalize(abs2).toLowerCase();
      seen.add(key);
      const before = state.files.length;
      const f = await importLink(abs2, fid, 'lan');
      if (f && state.files.length > before) added++;
      if (f && f.folderId !== fid) f.folderId = fid;   // 源端移动过：分类跟随目录结构
    }
  }
  let removed = 0;
  const now = Date.now();
  // 尾部分隔符先剥掉再补一个：path.normalize 会给 UNC 共享根（\\server\share）补尾斜杠，直接拼会得到双斜杠导致 startsWith 永远失配
  const baseKey = path.normalize(base).toLowerCase().replace(/[\\/]+$/, '') + path.sep;
  for (const f of [...state.files]) {
    if (!isLinkEntry(f) || f.trashed) continue;
    const key = path.normalize(f.linkPath).toLowerCase();
    if (!key.startsWith(baseKey)) continue;             // 只管本同步源下的连接
    if (seen.has(key)) { _lanMissing.delete(key); continue; }
    const t0 = _lanMissing.get(key);
    if (!scanComplete || !force) {                      // 扫描不完整/自动同步：先记时间，宽限期后才清
      if (t0 === undefined) { _lanMissing.set(key, now); continue; }
      if (!scanComplete || now - t0 < LAN_MISSING_GRACE) continue;
    }
    _lanMissing.delete(key);
    state.files = state.files.filter(x => x.id !== f.id);
    try { fs.rmSync(path.join(THUMBS_DIR, f.id + '.webp'), { force: true }); } catch {}
    removed++;
  }
  root.lastSync = Date.now();
  return { id: root.id, name: root.name, ok: true, added, removed, total: seen.size, scanComplete };
}
async function syncLanRoots(force, onlyId) {
  const out = [];
  for (const r of (config.lanRoots || [])) {
    if (onlyId && r.id !== onlyId) continue;
    if (!onlyId && !r.enabled) continue;
    out.push(await syncLanRoot(r, force).catch(e => ({ id: r.id, name: r.name, ok: false, error: e.message })));
  }
  saveConfig();
  // 有链接增删才回收自动目录链空壳（空的镜像目录平时保留，避免每次扫描都删了又建）
  if (out.some(r => r && (r.removed > 0 || r.added > 0)) && pruneAutoFolders()) saveState();
  return out;
}
// 自动同步（后台定时，60 秒一跳按各自间隔与开关动态调度）：局域网文件夹索引 + 网盘（接口留口）
const _lastAuto = { lan: 0, cloud: 0 };
setInterval(() => {
  const now = Date.now();
  try {
    if (config.lanSync && config.lanSync.enabled && (config.lanRoots || []).length
      && now - _lastAuto.lan >= Math.max(1, +config.lanSync.intervalMin || 10) * 60000) {
      _lastAuto.lan = now;
      syncLanRoots(false).then(r => { if (r.some(x => x.ok && (x.added || x.removed))) saveState(true); }).catch(() => {});
    }
    if (config.cloudSync && config.cloudSync.enabled && (config.cloudDrives || []).length
      && now - _lastAuto.cloud >= Math.max(1, +config.cloudSync.intervalMin || 30) * 60000) {
      _lastAuto.cloud = now;
      syncCloudDrives().catch(() => {});
    }
  } catch {}
}, 60000).unref();

// ---------- 画板筛选 ----------
function matchBoard(file, board) {
  if (file.trashed) return false;
  if (Array.isArray(board.manualIds) && board.manualIds.includes(file.id)) return true;
  const f = board.filters || {};
  const hasFilter = (f.types && f.types.length) || (f.colors && f.colors.length) || (f.tags && f.tags.length) || f.ratingMin || f.favorite || f.keyword;
  if (!hasFilter) return false;
  if (f.types && f.types.length && !f.types.includes(file.type)) return false;
  if (f.colors && f.colors.length && !f.colors.includes(file.color)) return false;
  if (typeof f.ratingMin === 'number' && f.ratingMin > 0 && (file.rating || 0) < f.ratingMin) return false;
  if (f.favorite && !file.favorite) return false;
  if (f.tags && f.tags.length) {
    const has = f.tags.every(t => file.tags.includes(t));
    if (f.tagLogic === 'or' ? !f.tags.some(t => f.tags && file.tags.includes(t)) : !has) return false;
  }
  if (f.keyword) {
    const k = f.keyword.toLowerCase();
    const tagNames = file.tags.map(tid => (state.tags.find(t => t.id === tid) || {}).name || '').join(' ');
    if (!(file.name.toLowerCase().includes(k) || tagNames.toLowerCase().includes(k) || (file.note || '').toLowerCase().includes(k))) return false;
  }
  return true;
}

// ---------- HTTP ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.m4v': 'video/x-m4v',
  '.flv': 'video/x-flv', '.wmv': 'video/x-ms-wmv', '.m4a': 'audio/mp4', '.flac': 'audio/flac',
  '.aac': 'audio/aac', '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8'
};

function json(res, data, code = 200) {
  const body = JSON.stringify(data);
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' };
  // 大 JSON 响应压缩（加载速度关键）：/api/state 数 MB，局域网/手机端传输时间占比最大
  const ae = String((res.req && res.req.headers['accept-encoding']) || '');
  const len = Buffer.byteLength(body);
  if (len > 16 * 1024 && (/\bbr\b/.test(ae) || /\bgzip\b/.test(ae))) {
    const useBrotli = /\bbr\b/.test(ae) && zlib.brotliCompress;
    const cb = (e, z) => {
      if (e || !z || z.length >= len) {
        headers['Content-Length'] = len;
        res.writeHead(code, headers);
        return res.end(body);
      }
      headers['Content-Encoding'] = useBrotli ? 'br' : 'gzip';
      headers['Content-Length'] = z.length;
      headers['Vary'] = 'Accept-Encoding';
      res.writeHead(code, headers);
      res.end(z);
    };
    if (useBrotli) zlib.brotliCompress(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }, cb);
    else zlib.gzip(body, cb);
    return;
  }
  headers['Content-Length'] = len;
  res.writeHead(code, headers);
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', c => { buf += c; if (buf.length > 50 * 1024 * 1024) { req.destroy(); reject(new Error('too large')); } });
    req.on('end', () => { try { resolve(buf ? JSON.parse(buf) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function readRawBody(req, limit = 300 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let len = 0;
    req.on('data', c => { len += c.length; if (len > limit) { req.destroy(); reject(new Error('too large')); } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function serveFile(res, filePath, mime, req) {
  fs.stat(filePath, (err, st) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    // 缓存策略（加载速度关键）：
    // - 带版本号 ?v= 的静态资源（app.js/style.css 等随版本号更新）→ 强缓存一年，二次打开零请求
    // - 其余（入口页/缩略图/原文件/预览）→ 协商缓存：ETag/Last-Modified 命中即 304（零字节，不再全量重下）
    const versioned = /[?&]v=/.test((req && req.url) || '');
    const headers = {
      'Content-Type': mime || 'application/octet-stream',
      'Cache-Control': versioned ? 'public, max-age=31536000, immutable' : 'no-cache',
      'Accept-Ranges': 'bytes'
    };
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    headers['ETag'] = etag;
    headers['Last-Modified'] = st.mtime.toUTCString();
    if (req && (req.method === 'GET' || req.method === 'HEAD')) {
      const inm = req.headers['if-none-match'];
      const ims = req.headers['if-modified-since'];
      const etagHit = !!(inm && inm.split(',').some(t => {
        t = t.trim();
        return t === etag || t === 'W/' + etag;
      }));
      const timeHit = !inm && !!ims && Math.floor(st.mtimeMs / 1000) * 1000 <= Date.parse(ims);
      if (etagHit || timeHit) {
        res.writeHead(304, { 'ETag': etag, 'Last-Modified': headers['Last-Modified'], 'Cache-Control': headers['Cache-Control'] });
        return res.end();
      }
    }
    // Range/206：媒体拖进度、非 faststart mp4 的尾部 moov 都依赖分段请求
    const range = req && req.headers.range;
    // If-Range 不匹配（文件已更新）时忽略 Range 回全量，避免新旧内容拼接
    const ifRange = req && req.headers['if-range'];
    const rangeOk = !(ifRange && ifRange.trim() !== etag && ifRange.trim() !== headers['Last-Modified']);
    const m = range && rangeOk && String(range).match(/bytes=(\d*)-(\d*)/);
    if (m && (m[1] !== '' || m[2] !== '')) {
      let start, end;
      if (m[1] === '') { start = Math.max(0, st.size - Number(m[2])); end = st.size - 1; }
      else { start = parseInt(m[1], 10); end = m[2] !== '' ? parseInt(m[2], 10) : st.size - 1; }
      if (isNaN(start) || isNaN(end) || start > end || start >= st.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        return res.end();
      }
      end = Math.min(end, st.size - 1);
      headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
      headers['Content-Length'] = end - start + 1;
      res.writeHead(206, headers);
      if (req.method === 'HEAD') return res.end();
      return pipeFile(res, filePath, { start, end });
    }
    headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    if (req && req.method === 'HEAD') return res.end();
    pipeFile(res, filePath);
  });
}
// 流式输出：客户端中断（图片 src 被重渲染/取消）时必须销毁读流，否则 fd 泄漏
// 会把缓存文件锁死（Windows 下 unlink/覆盖全失败 → 预览只能退回原文件）
// 正在输出的读流登记表：改名/移动文件夹前中断释放句柄（否则 Windows 报「正被其他程序占用」）
const activeStreams = new Set();   // { rs, base } base=规范化小写绝对路径
function pipeFile(res, filePath, opts) {
  const rs = fs.createReadStream(filePath, opts);
  const rec = { rs, base: path.normalize(filePath).toLowerCase() };
  activeStreams.add(rec);
  const drop = () => { activeStreams.delete(rec); };
  rs.on('error', () => { drop(); try { res.destroy(); } catch {} });
  res.on('close', () => { drop(); try { rs.destroy(); } catch {} });
  rs.pipe(res);
}
function releaseStreamsUnder(targetAbs, isFile) {
  const t = path.normalize(targetAbs).toLowerCase();
  for (const rec of [...activeStreams]) {
    if (isFile ? rec.base === t : (rec.base === t || rec.base.startsWith(t + path.sep))) {
      activeStreams.delete(rec);
      try { rec.rs.destroy(); } catch {}
    }
  }
}
// 改名/移动前释放本进程对目标（文件或目录树）的句柄：
// ① 取消排队中的缩略图任务（目标树内的本次生成放弃，后续按需重建）② 中断在途读流 ③ 等在途缩略图任务跑完
async function freeTreeHandles(targetAbs) {
  let isFile = true;
  try { isFile = fs.statSync(targetAbs).isFile(); } catch {}
  thumbPause++;
  try {
    const t = path.normalize(targetAbs).toLowerCase();
    const under = (p) => isFile ? p === t : (p === t || p.startsWith(t + path.sep));
    for (let i = thumbQueue.length - 1; i >= 0; i--) {
      const j = thumbQueue[i];
      if (j.file && under(path.normalize(absPathOf(j.file)).toLowerCase())) { thumbQueue.splice(i, 1); j.resolve(); }
    }
    releaseStreamsUnder(targetAbs, isFile);
    // 在途任务（sharp 解码 / ffmpeg 子进程）：等它们结束即放句柄，上限 10 秒
    const t0 = Date.now();
    while (Date.now() - t0 < 10000) {
      let busy = false;
      for (const [, p] of thumbInFlight) if (under(p)) { busy = true; break; }
      if (!busy) break;
      await new Promise(r => setTimeout(r, 150));
    }
  } finally { thumbPause--; if (!thumbPause) setImmediate(pumpThumbQueue); }
}
// 强制删除：只读属性挡路时先放开权限再删
function forceUnlink(p) {
  try { fs.unlinkSync(p); } catch (e) {
    try { fs.chmodSync(p, 0o666); fs.unlinkSync(p); } catch {}
  }
}

function folderTreeIds(rootId) {
  const ids = new Set([rootId]);
  let ch = true;
  while (ch) {
    ch = false;
    for (const f of state.folders) if (ids.has(f.parentId) && !ids.has(f.id)) { ids.add(f.id); ch = true; }
  }
  return ids;
}

// ---------- DOCX 文本提取（零依赖 ZIP 读取） ----------
function readZipEntry(buf, entryName) {
  // 找 EOCD（End of Central Directory）
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    if (name === entryName) {
      const lNameLen = buf.readUInt16LE(localOff + 26);
      const lExtraLen = buf.readUInt16LE(localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const data = buf.slice(dataStart, dataStart + compSize);
      return method === 8 ? zlib.inflateRawSync(data) : data;
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}
// 旧版 .doc（OLE 复合文档）不是 zip：借本机 Word/WPS COM 直接提取文字（按源文件 mtime 缓存文本）
const DOC_CACHE_DIR = path.join(APPDATA, 'doc-cache');
async function extractDocTextViaWord(filePath) {
  const st = await fsp.stat(filePath);
  const key = crypto.createHash('md5').update(filePath + ':' + st.mtimeMs).digest('hex');
  await fsp.mkdir(DOC_CACHE_DIR, { recursive: true });
  const dst = path.join(DOC_CACHE_DIR, key + '.txt');
  if (fs.existsSync(dst)) return (await fsp.readFile(dst, 'utf8')).replace(/^\uFEFF/, '');
  const ps = `$ErrorActionPreference='Stop';` +
    `try { $wd=New-Object -ComObject Word.Application } catch { $wd=New-Object -ComObject KWPS.Application };` +
    `$wd.Visible=$false;$wd.DisplayAlerts=0;` +
    `try { $doc=$wd.Documents.Open('${filePath.replace(/'/g, "''")}',$false,$true);` +
    `$t=$doc.Content.Text;$doc.Close($false) }` +
    `finally { $wd.Quit(); [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($wd) }` +
    `[System.IO.File]::WriteAllText('${dst.replace(/'/g, "''")}', $t, (New-Object System.Text.UTF8Encoding($false)))`;
  await runPowerShell(ps, 60000);
  return (await fsp.readFile(dst, 'utf8')).replace(/^\uFEFF/, '');
}
async function extractDocxText(filePath) {
  if (/\.doc$/i.test(filePath)) {
    try {
      const t = await extractDocTextViaWord(filePath);
      // Word 文本：段落 \r、手动换行 \v、表格单元格 \a → 换行/制表
      return t.replace(/\r/g, '\n').replace(/\v/g, '\n').replace(/\a/g, '\t').replace(/\n{3,}/g, '\n\n').trim();
    } catch (e) { throw new Error('解析 .doc 失败（需要本机安装 Word 或 WPS）：' + e.message); }
  }
  const buf = await fsp.readFile(filePath);
  const doc = readZipEntry(buf, 'word/document.xml');
  if (!doc) throw new Error('不是有效的 DOCX 文档');
  const xml = doc.toString('utf8');
  // 段落 → 换行，制表符 → Tab，去掉全部标签
  const text = xml
    .replace(/<w:tab[^>]*\/>/g, '\t')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
  return text.trim();
}

// ---------- ZIP 条目列表（EPUB/PPTX/XLSX 解析共用） ----------
function listZipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return [];
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const names = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    names.push(buf.toString('utf8', off + 46, off + 46 + nameLen));
    off += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}
const zipUnescape = s => s
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d));

// ---------- 压缩包查看（archive-viewer 插件：网页内浏览 zip/7z/rar/tar/gz…，全程不落盘） ----------
// 内核：本机开源 7-Zip（LGPL）7z.exe —— 列目录 `l -slt`、读单文件 `e -so`（流式出 stdout，不写临时文件）；
// 解压到指定路径用 `x -o<路径>`（用户显式动作，直接写目标目录，同样不经临时目录）。
// 双层包（.tar.gz/.tgz…）：外层解出的 tar 流经管道喂给内层 7z（-si -ttar），两层都不落盘。
const Z7_PATH = (() => {
  const cands = [
    'C:\\Program Files\\7-Zip\\7z.exe',
    'C:\\Program Files (x86)\\7-Zip\\7z.exe',
    'D:\\Program Files\\7-Zip\\7z.exe',
    'E:\\Program Files\\7-Zip\\7z.exe'
  ];
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch {} }
  try {
    const out = execFileSync('where', ['7z'], { windowsHide: true, encoding: 'utf8', timeout: 5000 }).trim().split(/\r?\n/)[0];
    if (out && fs.existsSync(out)) return out;
  } catch {}
  return '';
})();
const isTarBundle = name => /\.(tar\.(gz|bz2|xz|zst)|tgz|taz|tbz2|txz)$/i.test(String(name || ''));
function z7Missing() { return Z7_PATH ? '' : '未检测到 7-Zip（7z.exe），无法在线查看压缩包'; }

// 运行 7z 子进程收集输出（纯内存/管道，不落盘）
function run7z(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(Z7_PATH, args, { windowsHide: true });
    const out = [], err = [];
    child.on('error', reject);
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => err.push(d));
    child.on('close', code => resolve({ code, out: Buffer.concat(out), err: Buffer.concat(err).toString('utf8') }));
    child.stdin.end();
  });
}
// 双层包管道：外层 x -so 的 tar 流直接喂内层子进程（不落盘）
function run7zPipe(outerArgs, innerArgs) {
  return new Promise((resolve, reject) => {
    const outer = spawn(Z7_PATH, outerArgs, { windowsHide: true });
    const inner = spawn(Z7_PATH, innerArgs, { windowsHide: true });
    const out = [], err = [];
    outer.on('error', reject);
    inner.on('error', reject);
    outer.stdout.pipe(inner.stdin);
    outer.stderr.on('data', () => {});
    inner.stdout.on('data', d => out.push(d));
    inner.stderr.on('data', d => err.push(d));
    inner.on('close', code => resolve({ code, out: Buffer.concat(out), err: Buffer.concat(err).toString('utf8') }));
    outer.on('close', () => {});
  });
}
// 解析 `7z l -slt` 机器可读输出 → 条目数组
function parse7zSlt(text) {
  const entries = [];
  let cur = null;
  const flush = () => { if (cur) { entries.push(cur); cur = null; } };
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    const i = line.indexOf(' = ');
    if (i < 0) continue;
    const k = line.slice(0, i), v = line.slice(i + 3);
    if (k === 'Path') {
      flush();
      cur = { name: v.replace(/\\/g, '/'), size: 0, mtime: '', isDir: false, encrypted: false };
    } else if (cur) {
      if (k === 'Size') cur.size = parseInt(v, 10) || 0;
      else if (k === 'Modified') cur.mtime = v;
      else if (k === 'Attributes') { if (v.startsWith('D')) cur.isDir = true; }
      else if (k === 'Encrypted') cur.encrypted = v.trim() === '+';
    }
  }
  flush();
  for (const e of entries) if (/\/$/.test(e.name)) e.isDir = true;
  return entries;
}
// 列压缩包条目（不落盘）；双层包自动穿透内层 tar
async function archiveList(fileName, abs) {
  const r = await run7z(['l', '-slt', '-ba', '-sccUTF-8', '--', abs]);
  if (r.code !== 0 && !r.out.length) throw new Error(r.err.trim() || '无法读取压缩包');
  const entries = parse7zSlt(r.out.toString('utf8'));
  // 双层包（.tar.gz/.tgz…）：外层只有内层 tar 一个条目 → 穿透列 tar 内容；穿透失败回退外层
  if (isTarBundle(fileName)) {
    const pr = await run7zPipe(['x', '-so', '-p', '-y', '--', abs], ['l', '-slt', '-ba', '-sccUTF-8', '-si', '-ttar']);
    if (pr.code === 0) {
      const inner = parse7zSlt(pr.out.toString('utf8'));
      if (inner.length) return { entries: inner, tarBundle: true };
    }
  }
  return { entries, tarBundle: false };
}
// 流式取压缩包内单个文件（e -so → stdout 管道给 HTTP 响应，全程不落盘）
function archiveEntryStream(fileName, abs, entryName, res, mime, dlName) {
  const args = ['e', '-so', '-p', '-y', '-spd'];
  let proc, outerProc = null;
  if (isTarBundle(fileName)) {
    // 双层：外层 tar 流 → 内层 e -so -si -ttar <entry>（开关必须在 -- 之前，-- 后只跟条目名）
    outerProc = spawn(Z7_PATH, ['x', '-so', '-p', '-y', '--', abs], { windowsHide: true });
    const inner = spawn(Z7_PATH, [...args, '-si', '-ttar', '--', entryName], { windowsHide: true });
    outerProc.stdout.pipe(inner.stdin);
    outerProc.stderr.on('data', () => {});
    outerProc.on('close', () => {});
    proc = inner;
  } else {
    proc = spawn(Z7_PATH, [...args, '--', abs, entryName], { windowsHide: true });
  }
  const headers = {
    'Content-Type': mime || 'application/octet-stream',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  };
  if (dlName) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(dlName)}`;
  let sent = false, errBuf = '';
  proc.stdout.on('data', d => {
    if (!sent) { sent = true; res.writeHead(200, headers); }
    res.write(d);
  });
  proc.stderr.on('data', d => { if (!sent) errBuf += d; });
  proc.on('close', code => {
    if (!sent) {
      // 空文件（0 字节）没有 data 事件但成功：回 200 空响应；其余才是错误
      if (code === 0 && !errBuf.trim()) {
        res.writeHead(200, headers);
        return res.end();
      }
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: (errBuf.trim() || '读取条目失败').split(/\r?\n/)[0] }));
      return;
    }
    res.end();
  });
  proc.on('error', () => {
    if (!sent) { res.writeHead(500); res.end(); }
  });
  res.on('close', () => { try { proc.kill(); } catch {} try { if (outerProc) outerProc.kill(); } catch {} });
}
// 解压到指定路径（用户显式动作；直接写目标目录，不经临时目录）
async function archiveExtractTo(fileName, abs, dest, entries) {
  fs.mkdirSync(dest, { recursive: true });
  const list = Array.isArray(entries) ? entries.filter(x => typeof x === 'string' && x) : [];
  if (isTarBundle(fileName)) {
    const inner = ['x', '-si', '-ttar', '-y', '-p', '-spd', '-o' + dest, ...(list.length ? ['--', ...list] : [])];
    const r = await run7zPipe(['x', '-so', '-p', '-y', '--', abs], inner);
    if (r.code !== 0) throw new Error(r.err.trim().split(/\r?\n/)[0] || '解压失败');
    return;
  }
  const r = await run7z(['x', '-y', '-p', '-spd', '-o' + dest, '--', abs, ...list]);
  if (r.code !== 0) throw new Error(r.err.trim().split(/\r?\n/)[0] || '解压失败');
}

// ---------- EPUB 电子书解析（EPUB 预览插件） ----------
async function extractEpub(filePath) {
  const buf = await fsp.readFile(filePath);
  const names = listZipEntries(buf);
  if (!names.length) throw new Error('不是有效的 EPUB 文件');
  const container = readZipEntry(buf, 'META-INF/container.xml');
  let opfPath = 'OEBPS/content.opf';
  if (container) {
    const m = container.toString('utf8').match(/full-path="([^"]+)"/);
    if (m) opfPath = m[1];
  }
  const opf = readZipEntry(buf, opfPath);
  if (!opf) throw new Error('EPUB 缺少 OPF 描述文件');
  const opfXml = opf.toString('utf8');
  const baseDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const meta = {};
  const mt = opfXml.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/); if (mt) meta.title = zipUnescape(mt[1].trim());
  const ma = opfXml.match(/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/); if (ma) meta.author = zipUnescape(ma[1].trim());
  // manifest: id -> href
  const manifest = {};
  for (const m of opfXml.matchAll(/<item\b[^>]*>/g)) {
    const tag = m[0];
    const id = (tag.match(/\bid="([^"]+)"/) || [])[1];
    const href = (tag.match(/\bhref="([^"]+)"/) || [])[1];
    if (id && href) manifest[id] = href;
  }
  // spine 顺序
  const chapters = [];
  for (const m of opfXml.matchAll(/<itemref\b[^>]*idref="([^"]+)"/g)) {
    const href = manifest[m[1]];
    if (!href) continue;
    let name = baseDir + decodeURIComponent(href);
    // 大小写不敏感兜底
    if (!names.includes(name)) name = names.find(n => n.toLowerCase() === name.toLowerCase()) || name;
    const x = readZipEntry(buf, name);
    if (!x) continue;
    let html = x.toString('utf8');
    html = html.replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<head[\s\S]*?<\/head>/gi, '')
      .replace(/<link\b[^>]*>/gi, '')
      .replace(/<svg[\s\S]*?<\/svg>/gi, '')
      .replace(/<img\b[^>]*>/gi, '')
      .replace(/<!--[\s\S]*?-->/g, '');
    const bodyM = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    let body = bodyM ? bodyM[1] : html;
    body = body.replace(/<\/(p|div|h1|h2|h3|h4|li|tr|blockquote)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
    body = zipUnescape(body).replace(/\n{3,}/g, '\n\n').trim();
    if (body) chapters.push({ title: `第 ${chapters.length + 1} 章`, text: body.slice(0, 100000) });
  }
  if (!chapters.length) throw new Error('EPUB 中没有可显示的章节');
  return { meta, chapters };
}

// ---------- PPTX 文本提取（PPTX 预览插件） ----------
async function extractPptx(filePath) {
  const buf = await fsp.readFile(filePath);
  const names = listZipEntries(buf).filter(n => /^ppt\/slides\/slide\d+\.xml$/i.test(n));
  if (!names.length) throw new Error('不是有效的 PPTX 文件');
  names.sort((a, b) => (+a.match(/\d+/)[0]) - (+b.match(/\d+/)[0]));
  return names.map((n, i) => {
    const xml = (readZipEntry(buf, n) || Buffer.alloc(0)).toString('utf8');
    const texts = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map(x => zipUnescape(x[1]));
    return { index: i + 1, texts };
  });
}

// ---------- PPT/PPTX 幻灯片图片导出（PowerPoint COM 真渲染） ----------
// 旧版纯文本抽取排版错乱（文本框 z 序 ≠ 阅读序）；改用本机 PowerPoint 把每页导出成 PNG（像素级还原）
// 按源文件 mtime 缓存到 PREVIEWS_DIR/<id>.pptslides/；同文件并发请求合流到同一次导出
const pptExportJobs = new Map();
async function ensurePptSlides(file) {
  const dir = path.join(PREVIEWS_DIR, file.id + '.pptslides');
  const stamp = path.join(dir, '.stamp');
  const src = absPathOf(file);
  const mtime = String((await fsp.stat(src)).mtimeMs);
  const list = () => fs.readdirSync(dir).filter(n => /^slide_\d+\.png$/.test(n)).sort();
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === mtime && fs.existsSync(dir)) return list();
  if (pptExportJobs.has(file.id)) return pptExportJobs.get(file.id);
  const job = (async () => {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    await fsp.mkdir(dir, { recursive: true });
    const q = s => String(s).replace(/'/g, "''");
    const ps = `$ErrorActionPreference='Stop';` +
      `$pp=New-Object -ComObject PowerPoint.Application;` +
      `try { $pr=$pp.Presentations.Open('${q(src)}',$true,$false,$false);` +
      `try { $w=1280; $h=[int](1280*$pr.PageSetup.SlideHeight/$pr.PageSetup.SlideWidth);` +
      `for($i=1;$i -le $pr.Slides.Count;$i++){ $o='${q(dir)}'+'\\slide_'+('{0:d3}' -f $i)+'.png'; $pr.Slides.Item($i).Export($o,'PNG',$w,$h) }` +
      `Write-Output ('OK '+$pr.Slides.Count) }` +
      `finally { $pr.Close() } } finally { $pp.Quit() }`;
    await runPowerShell(ps, 600000);
    await fsp.writeFile(stamp, mtime);
    return list();
  })();
  pptExportJobs.set(file.id, job);
  try { return await job; } finally { pptExportJobs.delete(file.id); }
}

// ---------- XLSX 表格提取（XLSX 预览插件） ----------
// 旧版 .xls（BIFF/OLE 复合文档）不是 zip，需借本机 Excel COM 转成 .xlsx 再解析（按源文件 mtime 缓存）
const XLS_CACHE_DIR = path.join(APPDATA, 'xls-cache');
function runPowerShell(script, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    let out = '', err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error('PowerShell 超时（' + (timeoutMs / 1000) + 's）')); }, timeoutMs);
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => err += d);
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => { clearTimeout(timer); code === 0 ? resolve(out) : reject(new Error(err || out || 'PowerShell 退出码 ' + code)); });
  });
}
async function convertXlsToXlsx(filePath) {
  const st = await fsp.stat(filePath);
  const key = crypto.createHash('md5').update(filePath + ':' + st.mtimeMs).digest('hex');
  await fsp.mkdir(XLS_CACHE_DIR, { recursive: true });
  const dst = path.join(XLS_CACHE_DIR, key + '.xlsx');
  if (fs.existsSync(dst)) return dst;
  const ps = `$ErrorActionPreference='Stop';` +
    `$ex=New-Object -ComObject Excel.Application;` +
    `$ex.Visible=$false;$ex.DisplayAlerts=$false;` +
    `try { $wb=$ex.Workbooks.Open('${filePath.replace(/'/g, "''")}');` +
    `$wb.SaveAs('${dst.replace(/'/g, "''")}',51);$wb.Close($false) }` +
    `finally { $ex.Quit(); [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($ex) }`;
  await runPowerShell(ps);
  return dst;
}
async function extractXlsx(filePath) {
  let src = filePath;
  if (/\.xls$/i.test(filePath)) {
    try { src = await convertXlsToXlsx(filePath); }
    catch (e) { throw new Error('解析 .xls 失败（需要本机安装 Excel）：' + e.message); }
  }
  const buf = await fsp.readFile(src);
  const names = listZipEntries(buf);
  if (!names.includes('xl/workbook.xml')) throw new Error('不是有效的 XLSX 文件');
  const ssXml = (readZipEntry(buf, 'xl/sharedStrings.xml') || Buffer.alloc(0)).toString('utf8');
  const shared = [...ssXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map(x =>
    zipUnescape([...x[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(t => t[1]).join('')));
  // 解析 xl/workbook.xml 取真实工作表名称（<sheet name="..." r:id="..."/>）+ 顺序
  const wbXml = (readZipEntry(buf, 'xl/workbook.xml') || Buffer.alloc(0)).toString('utf8');
  const sheetDefs = [];
  for (const sm of wbXml.matchAll(/<sheet\b([^>]*?)\/?>/g)) {
    const nameM = sm[1].match(/\bname="([^"]*)"/);
    const ridM = sm[1].match(/\br:id="([^"]*)"/);
    if (nameM && ridM) sheetDefs.push({ name: zipUnescape(nameM[1]), rid: ridM[1] });
  }
  // 解析 xl/_rels/workbook.xml.rels 映射 r:id → worksheet 文件名
  const relsXml = (readZipEntry(buf, 'xl/_rels/workbook.xml.rels') || Buffer.alloc(0)).toString('utf8');
  const ridToTarget = {};
  for (const rm of relsXml.matchAll(/<Relationship\b([^>]*?)\/?>/g)) {
    const idM = rm[1].match(/\bId="([^"]*)"/);
    const targetM = rm[1].match(/\bTarget="([^"]*)"/);
    if (idM && targetM) {
      let t = targetM[1].replace(/^\//, '');
      if (!t.startsWith('xl/')) t = 'xl/' + t;
      ridToTarget[idM[1]] = t;
    }
  }
  // 按 workbook.xml 顺序排列（真实顺序 + 真实名称）；兜底：解析失败按文件名序号
  let sheetList = sheetDefs
    .map(sd => ({ name: sd.name, file: ridToTarget[sd.rid] }))
    .filter(s => s.file && names.includes(s.file));
  if (!sheetList.length) {
    sheetList = names.filter(n => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n))
      .sort((a, b) => (+a.match(/\d+/)[0]) - (+b.match(/\d+/)[0]))
      .map((n, i) => ({ name: `Sheet ${i + 1}`, file: n }));
  }
  return sheetList.map(({ name: sName, file: n }) => {
    const xml = (readZipEntry(buf, n) || Buffer.alloc(0)).toString('utf8');
    const rows = [];
    for (const rm of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const cm of rm[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cm[1], inner = cm[2];
        const t = (attrs.match(/\bt="([^"]+)"/) || [])[1] || 'n';
        const vM = inner.match(/<v>([\s\S]*?)<\/v>/);
        const inlineM = inner.match(/<t[^>]*>([\s\S]*?)<\/t>/);
        let val = '';
        if (t === 's' && vM) val = shared[+vM[1]] ?? '';
        else if (inlineM) val = zipUnescape(inlineM[1]);
        else if (vM) val = zipUnescape(vM[1]);
        cells.push(val);
      }
      rows.push(cells);
    }
    return { name: sName, rows: rows.slice(0, 500) };
  });
}

// ---------- 文本内容读写（文本编辑器 / Markdown 编辑器，支持 UTF-8 / GBK 等） ----------
function decodeText(buf, encoding) {
  const enc = (encoding || 'utf-8').toLowerCase();
  if (enc === 'gbk' || enc === 'gb2312' || enc === 'gb18030') {
    try { return new TextDecoder('gbk').decode(buf); } catch {}
  }
  if (enc === 'utf-16' || enc === 'utf-16le') {
    try { return new TextDecoder('utf-16le').decode(buf); } catch {}
  }
  return buf.toString('utf8');
}
// 判定解码结果是否是可读文本（PDF 等二进制解出的会含大量 NUL/控制字符）
function isSaneText(text) {
  if (!text || !text.trim()) return false;
  const sample = text.slice(0, 4000);
  let bad = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if (c === 0 || (c < 9) || (c > 13 && c < 32)) bad++;
  }
  return bad / sample.length < 0.05;
}
async function writeTextFile(absPath, text, encoding) {
  const enc = (encoding || 'utf-8').toLowerCase();
  if (enc === 'utf-8' || enc === 'utf8') return fsp.writeFile(absPath, text, 'utf8');
  // GBK 等编码写入：借 PowerShell 的 .NET 编码器（Node 原生只支持 UTF-8 写入）
  const ps = `Add-Type -AssemblyName System.Text;` +
    `$enc=[System.Text.Encoding]::GetEncoding('${enc === 'gb2312' ? 'gb2312' : enc === 'gb18030' ? 'gb18030' : enc === 'utf-16' || enc === 'utf-16le' ? 'unicode' : 'gbk'}');` +
    `$b=[System.Convert]::FromBase64String('${Buffer.from(text, 'utf8').toString('base64')}');` +
    `$s=$enc.GetString($b); [System.IO.File]::WriteAllText('${absPath.replace(/'/g, "''")}', $s, $enc)`;
  await runBin('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]);
}

// ---------- MCP 服务（Streamable HTTP） ----------
const MCP_SKILL_MD = `---
name: chui
description: Use Chui MCP tools to search, inspect, organize, and update data in a running Chui desktop application.
---

# Chui

Use Chui MCP tools when the user asks about content in their Chui library. Do not search the local filesystem for Chui data when the Chui MCP server is available.

## Tool selection

Use resource-specific tools for entries, folders, tags, and boards. Use service-level tools for application and library information.

## Available tools

- Entries: \`list_entries\`, \`search_entries\`, \`count_entries\`, \`search_by_color\`, \`get_entry\`, \`get_entry_path\`, \`get_entry_url\`, \`download_file\`, \`read_file_base64\`, \`update_entry\`, \`move_entries\`, \`trash_entry\`, \`restore_entry\`, \`delete_entry\`, \`add_entry_tags\`, \`remove_entry_tag\`, \`create_file\`, \`import_files\`.
- Folders: \`list_folders\`, \`create_folder\`, \`rename_folder\`, \`move_folder\`, \`set_folder_pin\`.
- Tags / boards: \`list_tags\`, \`create_tag\`, \`update_tag\`, \`delete_tag\`, \`merge_tags\`, \`create_tag_group\`, \`update_tag_group\`, \`delete_tag_group\`, \`list_boards\`, \`create_board\`, \`update_board\`, \`delete_board\`.
- Libraries: \`list_libraries\`, \`create_library\`, \`open_library\`, \`switch_library\`, \`delete_library\`, \`sync_library\`, \`rebuild_library\`. \`delete_library\` only removes the library from the list; it never deletes source files on disk.
- Duplicates / thumbnails: \`find_duplicates\`, \`ignore_duplicates\`, \`merge_duplicates\`, \`set_custom_thumbnail\`, \`remove_custom_thumbnail\`, \`rebuild_thumbnails\`, \`set_audio_cover_thumbnail\`.
- Preview plugins: \`read_text_file\`, \`write_text_file\`, \`parse_docx\`, \`parse_epub\`, \`parse_pptx\`, \`parse_xlsx\`, \`get_entry_exif\`, \`get_media_info\`.
- External tools (pdfcraft-cli / solidcraft-cli / cadtools / minicad): \`list_external_tools\`, \`pdf_text\`, \`pdf_render\`, \`convert_to_gltf\`. PDF text/page rendering uses pdfcraft-cli (also backs up thumbnail/preview/text extraction); STEP/IGES/3MF conversion uses solidcraft-cli (glTF when the CLI supports it, otherwise STL mesh fallback); DWG viewing is wired through minicad (MiniCADDwgInspect --convert): DWG is converted to DXF offline and rendered by the ezdxf pipeline (thumbnails + preview), so \`dwg\` entries are viewable online like \`dxf\`. makedwg/dwg_audit cadtools remain registered but not wired.
- Plugin tools: \`install_font\`, \`uninstall_font\`, \`list_user_fonts\`, \`convert_images\`, \`compress_images\`, \`batch_rename\`, \`transform_image\`, \`smart_apply_metadata\`.
- Plugins / settings / app: \`list_plugins\`, \`toggle_plugin\`, \`update_settings\`, \`get_ai_settings\`, \`update_ai_settings\`, \`backup_database\`, \`get_app_info\`.

- Library maintenance (idempotent bulk backfills, safe to re-run): \`apply_tag_filename_suffix\` (mirrors tag names into filenames per the library naming convention; dry-run by default, pass \`dry: false\` to apply), \`fill_color_palette\` (dominant color + palette for color search), \`fill_media_dimensions\` (width/height/duration).

Tool parameter details, filter operators and response fields are defined by the MCP tool schemas and descriptions.

## Usage rules

- Paginate collection tools with \`limit\` and \`cursor\`. When all results are requested, continue until \`next_cursor\` is absent.
- Use count tools when the user only needs a total; do not paginate merely to count.
- Use \`create_file\` for small generated files. For larger local files use \`import_files\` (copies the file into the library, source files are kept) instead of sending them as Base64.
- Use \`trash_entry\` as the default deletion path because it is reversible. Use \`delete_entry\` only when the user explicitly requests permanent deletion and confirms the target.
- Use \`add_entry_tags\` / \`remove_entry_tag\` for incremental tag changes. Do not use \`update_entry\` when it would replace the full tag set.
- Use \`update_entry\` with \`hidden: true\` to move an entry into the privacy window; \`hidden: false\` brings it back.
- \`get_entry\` width/height/duration are pre-filled for the whole library (PSD/PSB included); use \`get_media_info\` / \`get_entry_exif\` only for codec-level or camera details.
- After adding tags in bulk, run \`apply_tag_filename_suffix\` so filenames follow the library convention (tag names appended to the filename, \`_\`-joined, extension untouched; already-present names are skipped and appended segments are tracked in nameTags, so removing a tag also removes its filename segment).
`;

function mcpEntryView(f) {
  return {
    id: f.id, name: f.name, ext: f.ext, type: f.type, size: f.size,
    width: f.width, height: f.height, duration: f.duration != null ? f.duration : null, rating: f.rating, color: f.color,
    favorite: !!f.favorite, hidden: !!f.hidden, folder_id: f.folderId, tags: f.tags, note: f.note || '',
    url: f.url || '', copyright: f.copyright || '',
    trashed: !!f.trashed, imported_at: f.importedAt, viewed_at: f.viewedAt, modified_at: f.mtime
  };
}
function mcpPaginate(list, args) {
  const limit = Math.max(1, Math.min(200, +args.limit || 50));
  const cursor = Math.max(0, +args.cursor || 0);
  const slice = list.slice(cursor, cursor + limit);
  return { total: list.length, entries: slice.map(mcpEntryView), next_cursor: cursor + limit < list.length ? String(cursor + limit) : undefined };
}
function mcpMatchQuery(f, q) {
  if (!q) return true;
  const k = String(q).toLowerCase().trim();
  const tagNames = f.tags.map(tid => (state.tags.find(t => t.id === tid) || {}).name || '').join(' ');
  return f.name.toLowerCase().includes(k) || tagNames.toLowerCase().includes(k) || (f.note || '').toLowerCase().includes(k);
}
// 列表/搜索通用筛选：type / tags（标签 id 全匹配）/ rating_min / favorite / color
function mcpFilterEntries(list, a) {
  if (a.type) list = list.filter(f => f.type === a.type);
  if (Array.isArray(a.tags) && a.tags.length) list = list.filter(f => a.tags.every(t => (f.tags || []).includes(t)));
  if (Number(a.rating_min) > 0) list = list.filter(f => (f.rating || 0) >= Number(a.rating_min));
  if ('favorite' in a) list = list.filter(f => !!f.favorite === !!a.favorite);
  if (a.color) list = list.filter(f => (f.color || '') === a.color);
  return list;
}

const MCP_TOOLS = [
  { name: 'list_entries', description: 'List entries (files) in the library with pagination.', inputSchema: { type: 'object', properties: {
    folder_id: { type: 'string', description: 'Folder id; omit for the whole library' },
    type: { type: 'string', description: 'Filter by type: image / video / audio / pdf / doc / archive / font / other' },
    trashed: { type: 'boolean', description: 'List trashed entries instead of active ones' },
    limit: { type: 'number' }, cursor: { type: 'string' } } } },
  { name: 'search_entries', description: 'Search entries by name, tags and note, with optional filters.', inputSchema: { type: 'object', properties: {
    q: { type: 'string', description: 'Keyword matched against name / tag names / note' },
    folder_id: { type: 'string' }, type: { type: 'string', description: 'Filter by type: image / video / audio / pdf / doc / archive / font / other' },
    tags: { type: 'array', items: { type: 'string' }, description: 'Filter by tag ids (all must match)' },
    rating_min: { type: 'number', description: 'Minimum rating (0-5)' },
    favorite: { type: 'boolean' }, color: { type: 'string', description: 'Filter by color label (exact match on entry color)' },
    limit: { type: 'number' }, cursor: { type: 'string' } } } },
  { name: 'count_entries', description: 'Count entries without returning them. Supports the same filters as search_entries.', inputSchema: { type: 'object', properties: {
    q: { type: 'string' }, folder_id: { type: 'string' }, trashed: { type: 'boolean' },
    type: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } },
    rating_min: { type: 'number' }, favorite: { type: 'boolean' }, color: { type: 'string' } } } },
  { name: 'search_by_color', description: 'Find entries whose dominant color is similar to the given hex color (color similarity search).', inputSchema: { type: 'object', properties: {
    hex: { type: 'string', description: 'Hex color like #8ecf4b or 8ecf4b' },
    tolerance: { type: 'number', description: 'RGB distance tolerance 10-220, default 80' },
    limit: { type: 'number' }, cursor: { type: 'string' } }, required: ['hex'] } },
  { name: 'get_entry', description: 'Get full details of one entry by id.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'get_entry_path', description: 'Get the absolute file path of one entry.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'download_file', description: 'Get direct download / preview URLs for any file in the library. Plain HTTP GET without auth, works from any machine in the same LAN (replace host with the server IP).', inputSchema: { type: 'object', properties: {
    id: { type: 'string' }, host: { type: 'string', description: 'Server host or IP used to build the URL; default 127.0.0.1' } }, required: ['id'] } },
  { name: 'read_file_base64', description: 'Read a file content as Base64 (any binary file: image / pdf / office...). Max 20MB; use download_file for bigger files.', inputSchema: { type: 'object', properties: {
    id: { type: 'string' }, max_bytes: { type: 'number', description: 'Size limit in bytes, default 20MB, hard cap 20MB' } }, required: ['id'] } },
  { name: 'update_entry', description: 'Update entry fields (name / note / rating / color / favorite / hidden / folder_id / tags / url / copyright). hidden=true moves the entry into the privacy window.', inputSchema: { type: 'object', properties: {
    id: { type: 'string' }, name: { type: 'string' }, note: { type: 'string' }, rating: { type: 'number' },
    color: { type: 'string' }, favorite: { type: 'boolean' }, hidden: { type: 'boolean' }, folder_id: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } },
    url: { type: 'string' }, copyright: { type: 'string' } }, required: ['id'] } },
  { name: 'trash_entry', description: 'Move an entry to the trash (reversible).', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'restore_entry', description: 'Restore an entry from the trash.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'delete_entry', description: 'Permanently delete an entry. Irreversible.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'add_entry_tags', description: 'Add tags to an entry without touching existing tags.', inputSchema: { type: 'object', properties: { id: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } }, required: ['id', 'tags'] } },
  { name: 'remove_entry_tag', description: 'Remove one tag from an entry.', inputSchema: { type: 'object', properties: { id: { type: 'string' }, tag: { type: 'string' } }, required: ['id', 'tag'] } },
  { name: 'create_file', description: 'Create a small text file in the library from Base64 or plain text.', inputSchema: { type: 'object', properties: {
    name: { type: 'string' }, content: { type: 'string' }, content_base64: { type: 'string' }, folder_id: { type: 'string' } }, required: ['name'] } },
  { name: 'import_files', description: 'Import files or folders from disk paths into the library (copies into the library, source files are kept).', inputSchema: { type: 'object', properties: {
    paths: { type: 'array', items: { type: 'string' }, description: 'Absolute disk paths of files or folders' },
    folder_id: { type: 'string', description: 'Target folder id; omit or root for the library root' } }, required: ['paths'] } },
  { name: 'list_folders', description: 'List all folders.', inputSchema: { type: 'object', properties: {} } },
  { name: 'create_folder', description: 'Create a folder.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, parent_id: { type: 'string' } }, required: ['name'] } },
  { name: 'rename_folder', description: 'Rename a folder.', inputSchema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } }, required: ['id', 'name'] } },
  { name: 'move_folder', description: 'Move a folder under another parent.', inputSchema: { type: 'object', properties: { id: { type: 'string' }, parent_id: { type: 'string' } }, required: ['id', 'parent_id'] } },
  { name: 'list_tags', description: 'List all tags and tag groups.', inputSchema: { type: 'object', properties: {} } },
  { name: 'create_tag', description: 'Create a tag.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, group_id: { type: 'string' }, color: { type: 'string' } }, required: ['name'] } },
  { name: 'update_tag', description: 'Update a tag (rename / recolor / move to another tag group).', inputSchema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, color: { type: 'string' }, group_id: { type: 'string' } }, required: ['id'] } },
  { name: 'delete_tag', description: 'Delete a tag and remove it from all entries.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'merge_tags', description: 'Merge several tags into one target tag.', inputSchema: { type: 'object', properties: { target_id: { type: 'string' }, source_ids: { type: 'array', items: { type: 'string' } } }, required: ['target_id', 'source_ids'] } },
  { name: 'create_tag_group', description: 'Create a tag group.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, color: { type: 'string' } }, required: ['name'] } },
  { name: 'update_tag_group', description: 'Update a tag group (rename / recolor / reorder).', inputSchema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, color: { type: 'string' }, order: { type: 'number' } }, required: ['id'] } },
  { name: 'delete_tag_group', description: 'Delete a tag group; its tags move to the 未分类 group.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'list_boards', description: 'List boards (smart groups) and their filters.', inputSchema: { type: 'object', properties: {} } },
  { name: 'find_duplicates', description: 'Find duplicate files grouped by identical content (size + MD5).', inputSchema: { type: 'object', properties: {} } },
  { name: 'ignore_duplicates', description: 'Ignore one duplicate group by key, or reset all ignored groups with reset=true.', inputSchema: { type: 'object', properties: { key: { type: 'string' }, reset: { type: 'boolean' } } } },
  { name: 'set_custom_thumbnail', description: 'Set a custom thumbnail for an entry from Base64 image data.', inputSchema: { type: 'object', properties: { id: { type: 'string' }, image_base64: { type: 'string' } }, required: ['id', 'image_base64'] } },
  { name: 'remove_custom_thumbnail', description: 'Remove the custom thumbnail of an entry and regenerate the default one.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'rebuild_thumbnails', description: 'Regenerate thumbnails for all non-trashed entries in the background.', inputSchema: { type: 'object', properties: {} } },
  { name: 'backup_database', description: 'Export the whole library database as JSON (folders / files / tags / boards).', inputSchema: { type: 'object', properties: {} } },
  { name: 'list_plugins', description: 'List all plugins with enabled / installed state.', inputSchema: { type: 'object', properties: {} } },
  { name: 'toggle_plugin', description: 'Enable / disable or install / uninstall a plugin.', inputSchema: { type: 'object', properties: { id: { type: 'string' }, enabled: { type: 'boolean' }, installed: { type: 'boolean' } }, required: ['id'] } },
  { name: 'update_settings', description: 'Update app settings (theme / grayscale / dblAction / thumbMaxHeight / thumbGap / sort / shortcuts ...).', inputSchema: { type: 'object', properties: {
    theme: { type: 'string' }, grayscale: { type: 'boolean' }, dblAction: { type: 'string' },
    thumbMaxHeight: { type: 'number' }, thumbGap: { type: 'number' }, sound: { type: 'boolean' },
    shortcuts: { type: 'object' }, sort: { type: 'object' } } } },
  { name: 'get_entry_exif', description: 'Get EXIF capture parameters of an image (camera / shutter / aperture / ISO / lens / GPS).', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'get_media_info', description: 'Get media info of an audio/video entry (duration / bitrate / codec / resolution).', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'transform_image', description: 'Rotate / flip / crop / adjust brightness of an image (writes back to file and rebuilds thumbnail).', inputSchema: { type: 'object', properties: { id: { type: 'string' }, rotate: { type: 'number' }, flip: { type: 'boolean' }, flop: { type: 'boolean' }, brightness: { type: 'number' }, crop: { type: 'object', properties: { left: { type: 'number' }, top: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } } } }, required: ['id'] } },
  { name: 'set_audio_cover_thumbnail', description: 'Use an audio file embedded cover art as its thumbnail.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'rebuild_library', description: 'Rescan the library files directory and rebuild the library, keeping existing annotations.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_app_info', description: 'Get application and library information.', inputSchema: { type: 'object', properties: {} } },
  { name: 'read_text_file', description: 'Read text content of an entry (txt / md / source code), with encoding support (utf-8 / gbk).', inputSchema: { type: 'object', properties: { id: { type: 'string' }, encoding: { type: 'string', description: 'utf-8 (default) / gbk / utf-16' } }, required: ['id'] } },
  { name: 'write_text_file', description: 'Write text content of an entry (Markdown 编辑器 / 文本编辑器).', inputSchema: { type: 'object', properties: { id: { type: 'string' }, content: { type: 'string' }, encoding: { type: 'string' } }, required: ['id', 'content'] } },
  { name: 'parse_epub', description: 'Parse an EPUB e-book: metadata + chapter texts.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'parse_pptx', description: 'Extract slide texts from a PPTX (PowerPoint OOXML) file.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'parse_xlsx', description: 'Extract sheet rows from an XLSX spreadsheet.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'parse_docx', description: 'Extract text content of a DOCX document.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'install_font', description: 'Install a font file (TTF/OTF/TTC/OTC) for the current Windows user.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'uninstall_font', description: 'Uninstall a previously installed user font.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'list_user_fonts', description: 'List fonts installed for the current Windows user.', inputSchema: { type: 'object', properties: {} } },
  { name: 'convert_images', description: 'Batch convert image files to another format (jpg/png/webp) with optional size limit.', inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } }, format: { type: 'string' }, width: { type: 'number' }, height: { type: 'number' }, quality: { type: 'number' } }, required: ['ids', 'format'] } },
  { name: 'compress_images', description: 'Batch compress image files in place (图片压缩插件).', inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } }, quality: { type: 'number' } }, required: ['ids'] } },
  { name: 'batch_rename', description: 'Batch rename files and folders: find/replace or prefix/suffix + numbering.', inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } }, find: { type: 'string' }, replace: { type: 'string' }, prefix: { type: 'string' }, suffix: { type: 'string' }, numbering: { type: 'boolean' }, start: { type: 'number' }, digits: { type: 'number' } }, required: ['ids'] } },
  { name: 'merge_duplicates', description: 'Merge duplicate files: keep one entry, merge its annotations, delete the rest.', inputSchema: { type: 'object', properties: { keep_id: { type: 'string' }, remove_ids: { type: 'array', items: { type: 'string' } } }, required: ['keep_id', 'remove_ids'] } },
  { name: 'smart_apply_metadata', description: 'Apply smart-generated metadata (tags + description) to entries (智能管理插件).', inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } } }, required: ['ids'] } },
  { name: 'get_ai_settings', description: 'Get the smart-AI settings (model service / API / prompts).', inputSchema: { type: 'object', properties: {} } },
  { name: 'update_ai_settings', description: 'Update smart-AI settings (enabled / service / apiBase / apiKey / model / prompts).', inputSchema: { type: 'object', properties: { enabled: { type: 'boolean' }, service: { type: 'string' }, apiBase: { type: 'string' }, apiKey: { type: 'string' }, model: { type: 'string' }, prompts: { type: 'object' } } } },
  { name: 'create_board', description: 'Create a board (smart group) with optional filters (types / colors / tags / ratingMin / favorite / keyword).', inputSchema: { type: 'object', properties: { name: { type: 'string' }, parent_id: { type: 'string' }, filters: { type: 'object' }, pinned: { type: 'boolean' } }, required: ['name'] } },
  { name: 'update_board', description: 'Update a board (name / filters / pinned / parent_id / manual_ids / sort_order).', inputSchema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, filters: { type: 'object' }, pinned: { type: 'boolean' }, parent_id: { type: 'string' }, manual_ids: { type: 'array', items: { type: 'string' } }, sort_order: { type: 'number' } }, required: ['id'] } },
  { name: 'delete_board', description: 'Delete a board and its child boards.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'list_libraries', description: 'List all resource libraries with the current one and entry counts.', inputSchema: { type: 'object', properties: {} } },
  { name: 'create_library', description: 'Create a resource library. An existing non-library folder at the target is allowed: its whole disk file tree is imported (mirrored 1:1).', inputSchema: { type: 'object', properties: { name: { type: 'string' }, location: { type: 'string', description: 'Parent directory; defaults to the app data libs folder' } }, required: ['name'] } },
  { name: 'open_library', description: 'Open an existing resource library folder on disk and switch to it.', inputSchema: { type: 'object', properties: { location: { type: 'string' } }, required: ['location'] } },
  { name: 'switch_library', description: 'Switch the active resource library by id.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'delete_library', description: 'Remove a library from the list. Never deletes the source files on disk.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'sync_library', description: 'Sync the library with the disk file tree (mirror folders and files 1:1, keep annotations).', inputSchema: { type: 'object', properties: {} } },
  { name: 'set_folder_pin', description: 'Pin or unpin a folder (folders on top).', inputSchema: { type: 'object', properties: { id: { type: 'string' }, pinned: { type: 'boolean' } }, required: ['id'] } },
  { name: 'move_entries', description: 'Batch move entries into a folder (omit folder_id or use root for the library root).', inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } }, folder_id: { type: 'string' } }, required: ['ids'] } },
  { name: 'get_entry_url', description: 'Get downloadable / previewable URLs of one entry (/api/raw, /api/preview, /api/thumb).', inputSchema: { type: 'object', properties: { id: { type: 'string' }, base_url: { type: 'string', description: 'Defaults to http://127.0.0.1:<port>' } }, required: ['id'] } },
  { name: 'pdf_text', description: 'Extract PDF text in reading order via pdfcraft-cli (whole doc: pages separated by form feed).', inputSchema: { type: 'object', properties: { id: { type: 'string' }, pages: { description: "Page spec like '1-3,5' or 2; omitted = whole document" } }, required: ['id'] } },
  { name: 'pdf_render', description: 'Render one PDF page to a cached PNG via pdfcraft-cli and return its URL.', inputSchema: { type: 'object', properties: { id: { type: 'string' }, page: { type: 'number' }, dpi: { type: 'number' } }, required: ['id'] } },
  { name: 'convert_to_gltf', description: 'Convert a STEP/IGES/3MF entry (id) or disk file (path) to glTF via solidcraft-cli; falls back to STL mesh when the CLI refuses glTF export. Returns product path / URL.', inputSchema: { type: 'object', properties: { id: { type: 'string' }, path: { type: 'string' } } } },
  { name: 'list_external_tools', description: 'List detected external tools (pdfcraft-cli / solidcraft-cli / cadtools) with availability, version and capability notes.', inputSchema: { type: 'object', properties: {} } },
  { name: 'apply_tag_filename_suffix', description: 'Append tag names to filenames per the library naming convention (tag names mirrored into the filename, joined with _, extension untouched; skipped when already present; appended segments tracked in nameTags). Idempotent. Dry-run by default.', inputSchema: { type: 'object', properties: {
    dry: { type: 'boolean', description: 'default true = preview only (reports pending renames); set false to actually rename' } } } },
  { name: 'fill_color_palette', description: 'Backfill dominant color + palette for image/video entries that lack them (idempotent, only fills gaps). Enables search_by_color.', inputSchema: { type: 'object', properties: {} } },
  { name: 'fill_media_dimensions', description: 'Backfill width/height (images incl. PSD/PSB, videos) and duration (video/audio) for entries that lack them (idempotent, only fills gaps).', inputSchema: { type: 'object', properties: {
    dry: { type: 'boolean', description: 'default false = apply; true = preview only' } } } }
];

// MCP 工具调用库内批量运维端点：自环 HTTP 复用端点逻辑（本机回环即 local，鉴权口径一致）
function selfApi(apiPath, body) {
  return new Promise((ok, no) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: apiPath, method: 'POST', headers: { 'Content-Type': 'application/json' } }, res => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => { try { ok(JSON.parse(d)); } catch (e) { no(e); } });
    }).on('error', no);
    r.end(JSON.stringify(body || {}));
  });
}

async function mcpCallTool(name, a = {}) {
  const fById = id => state.files.find(x => x.id === id);
  switch (name) {
    case 'list_entries': {
      let list = state.files.filter(f => !!f.trashed === !!a.trashed);
      if (a.folder_id) { const ids = folderTreeIds(a.folder_id); list = list.filter(f => ids.has(f.folderId)); }
      if (a.type) list = list.filter(f => f.type === a.type);
      return mcpPaginate(list, a);
    }
    case 'search_entries': {
      let list = state.files.filter(f => !f.trashed && mcpMatchQuery(f, a.q));
      if (a.folder_id) { const ids = folderTreeIds(a.folder_id); list = list.filter(f => ids.has(f.folderId)); }
      return mcpPaginate(mcpFilterEntries(list, a), a);
    }
    case 'count_entries': {
      let list = state.files.filter(f => !!f.trashed === !!a.trashed && mcpMatchQuery(f, a.q));
      if (a.folder_id) { const ids = folderTreeIds(a.folder_id); list = list.filter(f => ids.has(f.folderId)); }
      return { count: mcpFilterEntries(list, a).length };
    }
    case 'search_by_color': {
      const hex = String(a.hex || '').replace('#', '');
      if (hex.length !== 6) throw new Error('hex 需为 6 位十六进制颜色，如 #8ecf4b');
      const tol = Math.max(10, Math.min(220, +a.tolerance || 80));
      const r = parseInt(hex.slice(0, 2), 16), g = parseInt(hex.slice(2, 4), 16), bl = parseInt(hex.slice(4, 6), 16);
      const scored = [];
      for (const f of state.files) {
        if (f.trashed || !f.dominant) continue;
        const d = f.dominant.replace('#', '');
        const dr = parseInt(d.slice(0, 2), 16), dg = parseInt(d.slice(2, 4), 16), db = parseInt(d.slice(4, 6), 16);
        const dist = Math.sqrt((r - dr) ** 2 + (g - dg) ** 2 + (bl - db) ** 2);
        if (dist <= tol) scored.push({ f, dist });
      }
      scored.sort((x, y) => x.dist - y.dist);
      return Object.assign(mcpPaginate(scored.map(s => s.f), a), { hex: '#' + hex, tolerance: tol });
    }
    case 'get_entry': {
      const f = fById(a.id);
      if (!f) throw new Error('entry not found: ' + a.id);
      return mcpEntryView(f);
    }
    case 'get_entry_path': {
      const f = fById(a.id);
      if (!f) throw new Error('entry not found: ' + a.id);
      return { id: f.id, name: f.name, path: absPathOf(f) };
    }
    case 'download_file': {
      const f = fById(a.id);
      if (!f) throw new Error('entry not found: ' + a.id);
      const host = String(a.host || '127.0.0.1').replace(/[^\w.\-:[\]]/g, '');
      return {
        id: f.id, name: f.name, size: f.size, ext: f.ext,
        url: `http://${host}:${PORT}/api/raw/${f.id}`,
        preview_url: `http://${host}:${PORT}/api/preview/${f.id}`,
        thumb_url: `http://${host}:${PORT}/api/thumb/${f.id}`,
        usage: 'HTTP GET the url to download the original file; no auth header needed (LAN read access).'
      };
    }
    case 'read_file_base64': {
      const f = fById(a.id);
      if (!f) throw new Error('entry not found: ' + a.id);
      const abs = absPathOf(f);
      const max = Math.min(Math.max(1024, +a.max_bytes || 20 * 1024 * 1024), 20 * 1024 * 1024);
      const st = await fsp.stat(abs);
      if (st.size > max) throw new Error(`file too large (${st.size} bytes > ${max}); use download_file instead`);
      const buf = await fsp.readFile(abs);
      return { id: f.id, name: f.name, size: st.size, base64: buf.toString('base64') };
    }
    case 'update_entry': {
      const f = fById(a.id);
      if (!f) throw new Error('entry not found: ' + a.id);
      if (typeof a.name === 'string' && a.name && a.name !== f.name) {
        if (isLinkEntry(f)) { f.name = a.name; f.ext = (path.extname(a.name).slice(1) || '').toLowerCase(); f.type = typeOf(f.ext); }
        else {
        const oldPath = absPathOf(f);
        const newRel = f.path.replace(/[^/\\]*$/, a.name);
        try { await fsp.rename(oldPath, path.join(FILES_DIR, newRel)); f.path = newRel; f.name = a.name; f.ext = (path.extname(a.name).slice(1) || '').toLowerCase(); f.type = typeOf(f.ext); } catch {}
        }
      }
      if (typeof a.note === 'string') f.note = a.note;
      if (typeof a.rating === 'number') f.rating = a.rating;
      if ('color' in a) f.color = a.color || null;
      if ('favorite' in a) f.favorite = !!a.favorite;
      if ('hidden' in a) f.hidden = !!a.hidden;
      if ('folder_id' in a) await moveFileToFolder(f, a.folder_id || 'root');
      if (Array.isArray(a.tags)) f.tags = a.tags;
      if ('url' in a) f.url = a.url || '';
      if ('copyright' in a) f.copyright = a.copyright || '';
      saveState();
      return mcpEntryView(f);
    }
    case 'trash_entry': case 'restore_entry': case 'delete_entry': {
      const f = fById(a.id);
      if (!f) throw new Error('entry not found: ' + a.id);
      if (name === 'trash_entry') { f.trashed = true; f.trashedAt = Date.now(); await trashFileOnDisk(f); }
      else if (name === 'restore_entry') { f.trashed = false; f.trashedAt = null; await restoreFileOnDisk(f); }
      else {
        await purgeFileOnDisk(f);
        state.files = state.files.filter(x => x.id !== f.id);
      }
      saveState();
      return { ok: true, id: a.id };
    }
    case 'add_entry_tags': {
      const f = fById(a.id);
      if (!f) throw new Error('entry not found: ' + a.id);
      for (const t of (a.tags || [])) if (!f.tags.includes(t)) f.tags.push(t);
      saveState();
      return mcpEntryView(f);
    }
    case 'remove_entry_tag': {
      const f = fById(a.id);
      if (!f) throw new Error('entry not found: ' + a.id);
      f.tags = f.tags.filter(t => t !== a.tag);
      saveState();
      return mcpEntryView(f);
    }
    case 'create_file': {
      const base = String(a.name || 'untitled.txt').slice(0, 120);
      const ext = (path.extname(base).slice(1) || '').toLowerCase();
      const subRel = folderRelPath(a.folder_id || 'root');
      let rel = path.join(subRel, base), n = 1;
      while (fs.existsSync(path.join(FILES_DIR, rel))) rel = path.join(subRel, `(${n++}) ` + base);
      const content = Buffer.from(a.content_base64 || '', 'base64').length
        ? Buffer.from(a.content_base64, 'base64')
        : Buffer.from(String(a.content || ''), 'utf8');
      try { fs.mkdirSync(path.dirname(path.join(FILES_DIR, rel)), { recursive: true }); } catch {}
      await fsp.writeFile(path.join(FILES_DIR, rel), content);
      const file = {
        id: uid() + uid(), name: base, path: rel, ext, type: typeOf(ext), size: content.length,
        width: null, height: null, mtime: Date.now(), dominant: null, palette: null,
        importedAt: Date.now(), rating: 0, color: null, tags: [], favorite: false,
        folderId: a.folder_id || 'root', note: '', trashed: false, trashedAt: null, viewedAt: null
      };
      state.files.push(file);
      makeThumb(file);
      saveState();
      return mcpEntryView(file);
    }
    case 'import_files': {
      // 与 POST /api/import 同源：按磁盘路径复制入库（源文件保留）
      const imported = [];
      for (const ap of (Array.isArray(a.paths) ? a.paths : [])) {
        if (typeof ap !== 'string' || !ap.trim()) continue;
        const got = await importPath(ap.trim(), a.folder_id || 'root');
        imported.push(...got);
      }
      saveState();
      return { ok: true, imported: imported.length, files: imported.map(mcpEntryView) };
    }
    case 'list_folders': return { folders: state.folders.map(f => ({ id: f.id, name: f.name, parent_id: f.parentId, pinned: !!f.pinned, icon: f.icon || '', icon_color: f.iconColor || '', show_sub_entries: f.showSubEntries })) };
    case 'create_folder': {
      const f = { id: 'f' + uid(), name: String(a.name || '新建文件夹').slice(0, 80), parentId: a.parent_id || 'root', coverFileId: null, pinned: false, createdAt: Date.now() };
      state.folders.push(f); saveState();
      if (LIB_MODE === 'standard') { try { fs.mkdirSync(path.join(FILES_DIR, folderRelPath(f.id)), { recursive: true }); } catch {} }
      return { id: f.id, name: f.name, parent_id: f.parentId };
    }
    case 'rename_folder': {
      const f = state.folders.find(x => x.id === a.id);
      if (!f) throw new Error('folder not found: ' + a.id);
      const oldRel = folderRelPath(f.id);
      f.name = String(a.name).slice(0, 80); saveState();
      if (LIB_MODE === 'standard' && oldRel && scopeOf(f) === 'local') {
        try { fs.renameSync(path.join(FILES_DIR, oldRel), path.join(FILES_DIR, folderRelPath(f.id))); } catch {}
      }
      return { id: f.id, name: f.name };
    }
    case 'move_folder': {
      const f = state.folders.find(x => x.id === a.id);
      if (!f) throw new Error('folder not found: ' + a.id);
      const oldRel = folderRelPath(f.id);
      f.parentId = a.parent_id || 'root'; saveState();
      if (LIB_MODE === 'standard' && oldRel && scopeOf(f) === 'local') {
        try {
          const dest = path.join(FILES_DIR, folderRelPath(f.id));
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.renameSync(path.join(FILES_DIR, oldRel), dest);
        } catch {}
      }
      return { id: f.id, parent_id: f.parentId };
    }
    case 'list_tags': return { tag_groups: state.tagGroups, tags: state.tags };
    case 'create_tag': {
      const name = String(a.name || '新标签').slice(0, 40).trim();
      if (!name) throw new Error('标签名称不能为空');
      const groupId = a.group_id || 'tg-none';
      if (state.tags.some(t => t.groupId === groupId && t.name === name)) throw new Error('该标签组下存在同名标签');
      const t = { id: 'tag' + uid(), name, groupId, color: a.color || '#4f8ef7' };
      state.tags.push(t); saveState();
      return t;
    }
    case 'update_tag': {
      const t = state.tags.find(x => x.id === a.id);
      if (!t) throw new Error('tag not found: ' + a.id);
      if (typeof a.name === 'string') {
        const name = a.name.slice(0, 40).trim();
        if (!name) throw new Error('标签名称不能为空');
        const groupId = 'group_id' in a ? (a.group_id || 'tg-none') : t.groupId;
        if (state.tags.some(x => x.id !== t.id && x.groupId === groupId && x.name === name)) throw new Error('该标签组下存在同名标签');
        t.name = name;
      }
      if ('group_id' in a) t.groupId = a.group_id || 'tg-none';
      if (typeof a.color === 'string') t.color = a.color;
      saveState();
      return t;
    }
    case 'delete_tag': {
      const t = state.tags.find(x => x.id === a.id);
      if (!t) throw new Error('tag not found: ' + a.id);
      state.tags = state.tags.filter(x => x.id !== a.id);
      for (const f of state.files) f.tags = f.tags.filter(x => x !== a.id);
      saveState();
      return { ok: true, id: a.id };
    }
    case 'merge_tags': {
      const target = state.tags.find(x => x.id === a.target_id);
      if (!target) throw new Error('target tag not found: ' + a.target_id);
      const sources = (a.source_ids || []).filter(id => id !== a.target_id && state.tags.some(t => t.id === id));
      for (const f of state.files) {
        if (!f.tags.some(t => sources.includes(t))) continue;
        const set = new Set(f.tags.filter(t => !sources.includes(t)));
        set.add(target.id);
        f.tags = [...set];
      }
      state.tags = state.tags.filter(t => !sources.includes(t.id));
      saveState();
      return target;
    }
    case 'create_tag_group': {
      const name = String(a.name || '新分组').slice(0, 40).trim();
      if (!name) throw new Error('标签组名不为空');
      if (state.tagGroups.some(g => g.name === name)) throw new Error('存在同名标签组');
      const g = { id: 'tg' + uid(), name, color: a.color || '#888888', order: state.tagGroups.length };
      state.tagGroups.push(g); saveState();
      return g;
    }
    case 'update_tag_group': {
      const g = state.tagGroups.find(x => x.id === a.id);
      if (!g) throw new Error('tag group not found: ' + a.id);
      if (typeof a.name === 'string') {
        const name = a.name.slice(0, 40).trim();
        if (!name) throw new Error('标签组名不为空');
        if (state.tagGroups.some(x => x.id !== g.id && x.name === name)) throw new Error('存在同名标签组');
        g.name = name;
      }
      if (typeof a.color === 'string') g.color = a.color;
      if (typeof a.order === 'number') g.order = a.order;
      saveState();
      return g;
    }
    case 'delete_tag_group': {
      if (a.id === 'tg-none') throw new Error('未分类不能删除');
      const g = state.tagGroups.find(x => x.id === a.id);
      if (!g) throw new Error('tag group not found: ' + a.id);
      state.tagGroups = state.tagGroups.filter(x => x.id !== a.id);
      for (const t of state.tags) if (t.groupId === a.id) t.groupId = 'tg-none';
      saveState();
      return { ok: true, message: '删除标签组后，组内标签将移至未分类标签' };
    }
    case 'find_duplicates': {
      const bySize = {};
      for (const f of state.files) {
        if (f.trashed || f.hidden) continue;
        (bySize[f.size] = bySize[f.size] || []).push(f);
      }
      const ignored = state.settings.ignoredDupKeys || [];
      const groups = [];
      for (const arr of Object.values(bySize)) {
        if (arr.length < 2) continue;
        const byHash = {};
        for (const f of arr) {
          let h;
          try { h = crypto.createHash('md5').update(fs.readFileSync(absPathOf(f))).digest('hex'); }
          catch (e) { continue; }
          (byHash[h] = byHash[h] || []).push(f);
        }
        for (const [h, g] of Object.entries(byHash)) {
          if (g.length > 1 && !ignored.includes(h)) groups.push({ key: h, entries: g.map(mcpEntryView) });
        }
      }
      return { groups, ignored_count: ignored.length };
    }
    case 'ignore_duplicates': {
      const arr = Array.isArray(state.settings.ignoredDupKeys) ? state.settings.ignoredDupKeys : [];
      if (a.reset) state.settings.ignoredDupKeys = [];
      else if (a.key && !arr.includes(a.key)) arr.push(a.key), state.settings.ignoredDupKeys = arr;
      saveState();
      return { ok: true, ignored: (state.settings.ignoredDupKeys || []).length };
    }
    case 'set_custom_thumbnail': {
      const f = fById(a.id);
      if (!f) throw new Error('entry not found: ' + a.id);
      const buf = Buffer.from(String(a.image_base64 || ''), 'base64');
      if (!buf.length) throw new Error('image_base64 is empty');
      const thumbPath = path.join(THUMBS_DIR, f.id + '.webp');
      if (sharp) await sharp(buf).resize(400, 400, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toFile(thumbPath);
      else await fsp.writeFile(thumbPath, buf);
      f.customThumb = true;
      saveState();
      return { ok: true };
    }
    case 'remove_custom_thumbnail': {
      const f = fById(a.id);
      if (!f) throw new Error('entry not found: ' + a.id);
      await fsp.unlink(path.join(THUMBS_DIR, f.id + '.webp')).catch(() => {});
      f.customThumb = false;
      await makeThumb(f);
      saveState();
      return { ok: true };
    }
    case 'rebuild_thumbnails': {
      fs.rmSync(THUMBS_DIR, { recursive: true, force: true });
      fs.mkdirSync(THUMBS_DIR, { recursive: true });
      let done = 0;
      for (const f of state.files) { if (!f.trashed) { await makeThumb(f); done++; } }
      return { ok: true, done };
    }
    case 'backup_database': return { ok: true, data: state };
    case 'get_entry_exif': {
      const f = fById(a.id);
      if (!f) throw new Error('entry not found: ' + a.id);
      return { ok: true, exif: await extractExif(absPathOf(f)) };
    }
    case 'get_media_info': {
      const f = fById(a.id); if (!f) throw new Error('entry not found: ' + a.id);
      const mi = await extractMediaInfo(absPathOf(f));
      return {
        ok: true, id: f.id, name: f.name,
        duration: mi.duration != null ? mi.duration : (f.duration != null ? f.duration : null),
        size: f.size != null ? f.size : null,
        format: mi.format || f.ext || null,
        bitrate: mi.bitrate, streams: mi.streams
      };
    }
    case 'transform_image': {
      const f = fById(a.id);
      if (!f) throw new Error('entry not found: ' + a.id);
      if (!sharp) throw new Error('图片处理组件不可用');
      const src = absPathOf(f);
      let img = sharp(src, { density: 96 });
      const crMcp = a.crop;
      if (crMcp && Number(crMcp.width) > 0 && Number(crMcp.height) > 0) {
        img = img.extract({
          left: Math.max(0, Math.round(Number(crMcp.left) || 0)),
          top: Math.max(0, Math.round(Number(crMcp.top) || 0)),
          width: Math.round(Number(crMcp.width)),
          height: Math.round(Number(crMcp.height))
        });
      }
      if (a.rotate) img = img.rotate(Number(a.rotate) || 0);
      if (a.flip) img = img.flip();
      if (a.flop) img = img.flop();
      if (a.brightness && Number(a.brightness) !== 1) img = img.modulate({ brightness: Number(a.brightness) });
      const tmp = src + '.xfm.tmp';
      const fmt = (f.ext || '').toLowerCase();
      if (fmt === 'jpg' || fmt === 'jpeg') await img.jpeg({ quality: 92 }).toFile(tmp);
      else if (fmt === 'png') await img.png().toFile(tmp);
      else if (fmt === 'webp') await img.webp({ quality: 92 }).toFile(tmp);
      else await img.png().toFile(tmp);
      await fsp.rename(tmp, src);
      const m = await sharp(src).metadata().catch(() => null);
      if (m) { f.width = m.width; f.height = m.height; }
      await fsp.unlink(path.join(THUMBS_DIR, f.id + '.webp')).catch(() => {});
      f.customThumb = false;
      await makeThumb(f);
      await fsp.unlink(path.join(PREVIEWS_DIR, f.id + '.webp')).catch(() => {});
      saveState();
      return { ok: true, width: f.width, height: f.height };
    }
    case 'set_audio_cover_thumbnail': {
      const f = fById(a.id);
      if (!f) throw new Error('entry not found: ' + a.id);
      const src = absPathOf(f);
      const outPng = path.join(APPDATA, 'audio-cover-' + f.id + '.png');
      try {
        if (ffmpegPath) await runBin(ffmpegPath, ['-y', '-i', src, '-map', '0:v', '-frames:v', '1', outPng]);
        if (!fs.existsSync(outPng) || fs.statSync(outPng).size === 0) throw new Error('该音频没有内嵌封面');
        await sharp(outPng).resize(400, 400, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toFile(path.join(THUMBS_DIR, f.id + '.webp'));
        fsp.unlink(outPng).catch(() => {});
        f.customThumb = true;
        saveState();
        return { ok: true };
      } catch (e) { fsp.unlink(outPng).catch(() => {}); throw new Error('该音频没有内嵌封面'); }
    }
    case 'apply_tag_filename_suffix':     // 幂等补齐文件名标签后缀（默认 dry 试跑）
      return await selfApi('/api/library/tag-suffix', { dry: a.dry === undefined ? true : !!a.dry });
    case 'fill_color_palette':            // 主色/色板回填（色盘相似搜索底数）
      return await selfApi('/api/library/palette-fill', {});
    case 'fill_media_dimensions':         // 宽高/时长回填
      return await selfApi('/api/library/media-fill', { dry: !!a.dry });
    case 'rebuild_library': case 'sync_library': {
      if (LIB_MODE === 'standard') { const r = await syncStandardLib(); return { ok: true, total: state.files.length, added: r.added, removed: r.removed }; }
      const names = await fsp.readdir(FILES_DIR).catch(() => []);
      const byPath = new Map(state.files.map(x => [x.path, x]));
      const kept = [];
      let added = 0;
      for (const rel of names) {
        const abs = path.join(FILES_DIR, rel);
        const st = await fsp.stat(abs).catch(() => null);
        if (!st || !st.isFile()) continue;
        const old = byPath.get(rel);
        if (old) { kept.push(old); continue; }
        const ext = (path.extname(rel).slice(1) || '').toLowerCase();
        kept.push({
          id: uid() + uid(), name: rel.replace(/^\(\d+\)\s/, ''), path: rel, ext, type: typeOf(ext),
          size: st.size, width: null, height: null, mtime: st.mtimeMs, dominant: null, palette: null,
          importedAt: Date.now(), rating: 0, color: null, tags: [], favorite: false, folderId: 'root',
          note: '', trashed: false, trashedAt: null, viewedAt: null, hidden: false, customThumb: false
        });
        added++;
      }
      state.files = kept;
      saveState();
      return { ok: true, total: kept.length, added };
    }
    case 'list_plugins': return { plugins: state.settings.pluginStore, flags: state.settings.plugins };
    case 'toggle_plugin': {
      const pl = state.settings.pluginStore.find(x => x.id === a.id);
      if (!pl) throw new Error('plugin not found: ' + a.id);
      if ('enabled' in a) pl.enabled = !!a.enabled;
      if ('installed' in a) {
        pl.installed = !!a.installed;
        if (!pl.installed) pl.enabled = false;
        else if (pl.enabled === undefined) pl.enabled = true;
      }
      state.settings.plugins[pl.id] = pl.installed ? pl.enabled !== false : false;
      saveState();
      return { ok: true, plugin: pl };
    }
    case 'update_settings': {
      for (const k of ['theme', 'grayscale', 'showSubFolderEntries', 'foldersAlwaysOnTop', 'maxCellHeight', 'sort', 'sound', 'locale', 'dblAction', 'thumbMaxHeight', 'thumbGap', 'shortcuts', 'privacyPassword']) {
        if (k in a) state.settings[k] = a[k];
      }
      saveState();
      return { ok: true, settings: state.settings };
    }
    case 'list_boards': return { boards: state.boards };
    case 'create_board': {
      const board = { id: 'b' + uid(), name: String(a.name || '新画板').slice(0, 80), parentId: a.parent_id || null, filters: a.filters || {}, manualIds: [], pinned: !!a.pinned, sortOrder: state.boards.length };
      state.boards.push(board);
      saveState();
      return { ok: true, board };
    }
    case 'update_board': {
      const board = state.boards.find(x => x.id === a.id);
      if (!board) throw new Error('board not found: ' + a.id);
      if ('name' in a) board.name = String(a.name).slice(0, 80);
      if ('filters' in a) board.filters = a.filters || {};
      if ('pinned' in a) board.pinned = !!a.pinned;
      if ('parent_id' in a) board.parentId = a.parent_id || null;
      if ('manual_ids' in a) board.manualIds = Array.isArray(a.manual_ids) ? a.manual_ids : [];
      if ('sort_order' in a) { const n = Number(a.sort_order); if (Number.isFinite(n)) board.sortOrder = n; }
      saveState();
      return { ok: true, board };
    }
    case 'delete_board': {
      if (!state.boards.find(x => x.id === a.id)) throw new Error('board not found: ' + a.id);
      const ids = new Set([a.id]);
      let ch = true;
      while (ch) { ch = false; for (const b of state.boards) if (ids.has(b.parentId) && !ids.has(b.id)) { ids.add(b.id); ch = true; } }
      state.boards = state.boards.filter(b => !ids.has(b.id));
      saveState();
      return { ok: true, deleted: ids.size };
    }
    // ===== 插件功能对应的 MCP 工具（与 HTTP API 同源逻辑） =====
    case 'read_text_file': {
      const f = fById(a.id); if (!f) throw new Error('entry not found: ' + a.id);
      const buf = await fsp.readFile(absPathOf(f));
      const text = decodeText(buf, a.encoding);
      // PDF 二进制按文本解出来是乱码：现有方式优先，解不出可读文本时用 pdfcraft-cli text 兜底（阅读顺序）
      if ((f.type === 'pdf' || (f.ext || '').toLowerCase() === 'pdf') && !isSaneText(text)) {
        const t = await pdfExtractText(absPathOf(f));
        if (t !== null && t.trim()) return { ok: true, id: f.id, name: f.name, content: t, source: 'pdfcraft-cli' };
      }
      return { ok: true, id: f.id, name: f.name, content: text };
    }
    case 'write_text_file': {
      const f = fById(a.id); if (!f) throw new Error('entry not found: ' + a.id);
      const abs = absPathOf(f);
      await writeTextFile(abs, String(a.content ?? ''), a.encoding || 'utf-8');
      const st = await fsp.stat(abs); f.size = st.size; f.mtime = st.mtimeMs; saveState();
      return { ok: true, id: f.id, size: f.size };
    }
    case 'parse_epub': {
      const f = fById(a.id); if (!f) throw new Error('entry not found: ' + a.id);
      return Object.assign({ ok: true }, await extractEpub(absPathOf(f)));
    }
    case 'parse_pptx': {
      const f = fById(a.id); if (!f) throw new Error('entry not found: ' + a.id);
      return { ok: true, slides: await extractPptx(absPathOf(f)) };
    }
    case 'parse_xlsx': {
      const f = fById(a.id); if (!f) throw new Error('entry not found: ' + a.id);
      return { ok: true, sheets: await extractXlsx(absPathOf(f)) };
    }
    case 'parse_docx': {
      const f = fById(a.id); if (!f) throw new Error('entry not found: ' + a.id);
      return { ok: true, text: await extractDocxText(absPathOf(f)) };
    }
    case 'install_font': case 'uninstall_font': {
      const f = fById(a.id); if (!f) throw new Error('entry not found: ' + a.id);
      const src = absPathOf(f);
      const fontDir = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Windows', 'Fonts');
      const dst = path.join(fontDir, f.name);
      const regName = path.basename(f.name, path.extname(f.name)) + ' (TrueType)';
      if (name === 'install_font') {
        fs.mkdirSync(fontDir, { recursive: true });
        await fsp.copyFile(src, dst);
        await runBin('reg', ['add', 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts', '/v', regName, '/t', 'REG_SZ', '/d', dst, '/f']);
        return { ok: true, installed: true, path: dst };
      }
      await runBin('reg', ['delete', 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts', '/v', regName, '/f']).catch(() => {});
      await fsp.unlink(dst).catch(() => {});
      return { ok: true, uninstalled: true };
    }
    case 'list_user_fonts': {
      const fontDir = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Windows', 'Fonts');
      const names = await fsp.readdir(fontDir).catch(() => []);
      return { ok: true, fonts: names.filter(n => /\.(ttf|otf|ttc|otc)$/i.test(n)) };
    }
    case 'convert_images': case 'compress_images': {
      if (!sharp) throw new Error('图片处理组件不可用');
      const done = [], failed = [];
      for (const id of (a.ids || [])) {
        const f = fById(id);
        if (!f || f.type !== 'image') { failed.push(id); continue; }
        try {
          const abs = absPathOf(f);
          if (name === 'compress_images') {
            const quality = Math.max(20, Math.min(100, +a.quality || 75));
            const tmp = abs + '.cmp.tmp';
            const fmt = (f.ext || '').toLowerCase();
            let img = sharp(abs, { density: 96 }).rotate();
            if (fmt === 'png') await img.png({ compressionLevel: 9, palette: true }).toFile(tmp);
            else if (fmt === 'webp') await img.webp({ quality }).toFile(tmp);
            else await img.jpeg({ quality, mozjpeg: true }).toFile(tmp);
            const st = await fsp.stat(tmp);
            if (st.size < f.size) {
              await fsp.rename(tmp, abs);
              f.size = st.size; f.mtime = st.mtimeMs;
              await fsp.unlink(path.join(THUMBS_DIR, f.id + '.webp')).catch(() => {});
              f.customThumb = false;
              await makeThumb(f);
            } else { await fsp.unlink(tmp).catch(() => {}); }
          } else {
            const fmt = String(a.format || 'jpg').toLowerCase();
            let img = sharp(abs, { density: 96 }).rotate();
            if (a.width || a.height) img = img.resize(+a.width || null, +a.height || null, { fit: 'inside', withoutEnlargement: true });
            const base = f.name.replace(/\.[^.]+$/, '');
            const srcDir = path.dirname(f.path);
            let rel = path.join(srcDir, `${base}.${fmt}`), n = 1;
            while (fs.existsSync(path.join(FILES_DIR, rel))) rel = path.join(srcDir, `(${n++}) ${base}.${fmt}`);
            const outAbs = path.join(FILES_DIR, rel);
            try { fs.mkdirSync(path.dirname(outAbs), { recursive: true }); } catch {}
            if (fmt === 'jpg' || fmt === 'jpeg') await img.jpeg({ quality: +(a.quality) || 92 }).toFile(outAbs);
            else if (fmt === 'png') await img.png().toFile(outAbs);
            else if (fmt === 'webp') await img.webp({ quality: +(a.quality) || 90 }).toFile(outAbs);
            else { failed.push(id); continue; }
            const st = await fsp.stat(outAbs);
            const nf = {
              id: uid() + uid(), name: path.basename(rel), path: rel, ext: fmt === 'jpeg' ? 'jpg' : fmt, type: 'image',
              size: st.size, width: null, height: null, mtime: st.mtimeMs, dominant: f.dominant, palette: f.palette,
              importedAt: Date.now(), rating: 0, color: null, tags: (f.tags || []).slice(), favorite: false,
              folderId: f.folderId, note: '', trashed: false, trashedAt: null, viewedAt: null, hidden: false, customThumb: false
            };
            state.files.push(nf);
            makeThumb(nf);
            done.push(nf.id);
            continue;
          }
          done.push(id);
        } catch { failed.push(id); }
      }
      saveState();
      return { ok: true, done: done.length, ids: done, failed };
    }
    case 'batch_rename': {
      const ids = Array.isArray(a.ids) ? a.ids : [];
      const find = String(a.find ?? ''), replace = String(a.replace ?? '');
      const prefix = String(a.prefix ?? ''), suffix = String(a.suffix ?? '');
      let idx = +a.start || 1, renamed = 0;
      const digits = Math.max(1, Math.min(6, +a.digits || 3));
      for (const id of ids) {
        const f = fById(id);
        const folder = f ? null : state.folders.find(x => x.id === id);
        const target = f || folder;
        if (!target) continue;
        let newName = target.name;
        if (find) newName = newName.split(find).join(replace);
        else {
          const ext = f ? '.' + (f.ext || '') : '';
          let stem = f ? newName.slice(0, newName.length - ext.length) : newName;
          stem = prefix + stem + suffix + (a.numbering ? ' ' + String(idx).padStart(digits, '0') : '');
          newName = stem + ext;
        }
        newName = newName.replace(/[\\/:*?"<>|]/g, '_').slice(0, 180) || target.name;
        idx++;
        if (newName === target.name) continue;
        if (f) {
          if (isLinkEntry(f)) { f.name = newName; f.ext = (path.extname(newName).slice(1) || '').toLowerCase(); f.type = typeOf(f.ext); renamed++; continue; }   // 链接条目：只改连接显示名，不动源文件
          const newRel = f.path.replace(/[^/\\]*$/, newName);
          try { await fsp.rename(absPathOf(f), path.join(FILES_DIR, newRel)); f.path = newRel; f.name = newName; f.ext = (path.extname(newName).slice(1) || '').toLowerCase(); f.type = typeOf(f.ext); renamed++; } catch {}
        } else { folder.name = newName; renamed++; }
      }
      saveState();
      return { ok: true, renamed };
    }
    case 'merge_duplicates': {
      const keep = fById(a.keep_id);
      const removes = (a.remove_ids || []).map(fById).filter(Boolean);
      if (!keep || !removes.length) throw new Error('参数不完整');
      for (const r of removes) {
        for (const t of (r.tags || [])) if (!keep.tags.includes(t)) keep.tags.push(t);
        keep.rating = Math.max(keep.rating || 0, r.rating || 0);
        if (r.favorite) keep.favorite = true;
        if (!keep.note && r.note) keep.note = r.note;
        await purgeFileOnDisk(r);
        state.files = state.files.filter(x => x.id !== r.id);
      }
      saveState();
      return { ok: true, kept: keep.id, merged: removes.length };
    }
    case 'smart_apply_metadata': {
      const applied = [];
      if (!state.tagGroups.some(g => g.id === 'tg-smart')) state.tagGroups.push({ id: 'tg-smart', name: '智能生成', color: '#34c759', order: state.tagGroups.length });
      for (const id of (a.ids || [])) {
        const f = fById(id);
        if (!f) continue;
        const tags = [], desc = [];
        const typeNames = { image: '图片', video: '视频', audio: '音频', pdf: 'PDF', doc: '文档', archive: '压缩包', font: '字体', other: '其他' };
        tags.push(typeNames[f.type] || '其他');
        if (f.width && f.height) {
          desc.push(`分辨率 ${f.width}×${f.height}`);
          if (f.width > f.height) tags.push('横图'); else if (f.height > f.width) tags.push('竖图'); else tags.push('方图');
        }
        if (f.dominant) desc.push(`主色 ${f.dominant}`);
        f.note = desc.join('，') || f.note;
        for (const t of tags) {
          let tag = state.tags.find(x => x.name === t && x.groupId === 'tg-smart');
          if (!tag) { tag = { id: 'tag' + uid(), name: t, groupId: 'tg-smart', color: '#34c759' }; state.tags.push(tag); }
          if (!f.tags.includes(tag.id)) f.tags.push(tag.id);
        }
        applied.push(f.id);
      }
      saveState();
      return { ok: true, applied: applied.length, ids: applied };
    }
    case 'get_ai_settings': return { ok: true, ai: state.settings.ai || {} };
    case 'update_ai_settings': {
      state.settings.ai = Object.assign({}, state.settings.ai || {}, a);
      saveState();
      return { ok: true, ai: state.settings.ai };
    }
    case 'get_app_info': return {
      app: 'Chui', version: '1.0.0', platform: process.platform,
      library: config.libs.find(l => l.id === config.current),
      libraries: config.libs, counts: {
        entries: state.files.length, folders: state.folders.length,
        tags: state.tags.length, boards: state.boards.length, trashed: state.files.filter(f => f.trashed).length
      }
    };
    // ===== 资源库 / 文件夹 / 条目批量操作 =====
    case 'list_libraries': return listLibrariesInfo();
    case 'create_library': {
      const r = createLibraryByName(a.name, a.location);
      if (r.error) throw new Error(r.error);
      return r;
    }
    case 'open_library': {
      const r = openLibraryAt(a.location);
      if (r.error) throw new Error(r.error);
      return r;
    }
    case 'switch_library': {
      const r = switchLibraryTo(a.id);
      if (r.error) throw new Error(r.error);
      return Object.assign(r, { counts: { entries: state.files.length, folders: state.folders.length, tags: state.tags.length, boards: state.boards.length } });
    }
    case 'delete_library': {
      // 只移出列表，绝不删除磁盘源文件
      const r = removeLibrary(a.id);
      if (r.error) throw new Error(r.error);
      return Object.assign({ message: '已从列表移除资源库，磁盘源文件未删除' }, r);
    }
    case 'set_folder_pin': {
      const f = state.folders.find(x => x.id === a.id);
      if (!f) throw new Error('folder not found: ' + a.id);
      f.pinned = 'pinned' in a ? !!a.pinned : true;
      saveState();
      return { ok: true, folder: { id: f.id, name: f.name, parent_id: f.parentId, pinned: !!f.pinned } };
    }
    case 'move_entries': {
      const folderId = a.folder_id || 'root';
      if (folderId !== 'root' && !state.folders.find(x => x.id === folderId)) throw new Error('folder not found: ' + folderId);
      const moved = [], failed = [];
      for (const id of (Array.isArray(a.ids) ? a.ids : [])) {
        const f = fById(id);
        if (!f) { failed.push(id); continue; }
        await moveFileToFolder(f, folderId);
        moved.push(f.id);
      }
      saveState();
      return { ok: true, moved: moved.length, ids: moved, failed };
    }
    case 'get_entry_url': {
      const f = fById(a.id);
      if (!f) throw new Error('entry not found: ' + a.id);
      const base = String(a.base_url || '').replace(/\/$/, '') || `http://127.0.0.1:${PORT}`;
      return { ok: true, id: f.id, name: f.name, url: `${base}/api/raw/${f.id}`, preview_url: `${base}/api/preview/${f.id}`, thumb_url: `${base}/api/thumb/${f.id}` };
    }
    // ===== 外部工具（pdfcraft-cli / solidcraft-cli / cadtools） =====
    case 'pdf_text': {
      const f = fById(a.id); if (!f) throw new Error('entry not found: ' + a.id);
      const full = await pdfExtractText(absPathOf(f));
      if (full === null) throw new Error('PDF 文本提取失败（pdfcraft-cli 不可用或解析出错）');
      const allPages = full.split('\f');
      const want = parsePageSpec(a.pages, allPages.length);
      const picked = want ? want.map(n => ({ page: n, text: allPages[n - 1] || '' })) : allPages.map((t, i) => ({ page: i + 1, text: t }));
      return { ok: true, id: f.id, name: f.name, page_count: allPages.length, pages: picked, text: picked.map(x => x.text).join('\f') };
    }
    case 'pdf_render': {
      const f = fById(a.id); if (!f) throw new Error('entry not found: ' + a.id);
      const page = parseInt(a.page, 10) || 1;
      const dpi = Math.max(24, Math.min(300, +a.dpi || 96));
      const outPng = path.join(PREVIEWS_DIR, f.id + '.p' + page + (dpi !== 96 ? '.d' + dpi : '') + '.png');
      if (!(fs.existsSync(outPng) && fs.statSync(outPng).size > 0)) {
        if (!(await pdfRenderPage(absPathOf(f), page, dpi, outPng))) {
          throw new Error('PDF 渲染失败（pdfcraft-cli 不可用或渲染出错）');
        }
      }
      return { ok: true, id: f.id, name: f.name, page, dpi, url: `/api/pdf/page/${f.id}/${page}${dpi !== 96 ? '?dpi=' + dpi : ''}`, path: outPng };
    }
    case 'convert_to_gltf': {
      const note = 'solidcraft-cli 0.30.1 实测不支持 glTF 导出，已降级为 STL 网格（three.js STLLoader 可直接加载）';
      if (a.id) {
        const f = fById(a.id); if (!f) throw new Error('entry not found: ' + a.id);
        const r = await convertEntryModel3d(f);
        return { ok: true, id: f.id, name: f.name, format: r.format, path: r.path, url: `/api/model3d/model/${f.id}`, cached: r.cached, note: r.format === 'gltf' ? undefined : note };
      }
      if (a.path) {
        const r = await convertPathModel3d(String(a.path));
        return { ok: true, format: r.format, path: r.path, note: r.format === 'gltf' ? undefined : note };
      }
      throw new Error('需要 id（库内条目）或 path（磁盘文件）参数');
    }
    case 'list_external_tools': {
      return {
        ok: true,
        tools: { pdfcraft: getExternalTool('pdfcraft'), solidcraft: getExternalTool('solidcraft'), cadtools: getExternalTool('cadtools') },
        capabilities: {
          pdfcraft: ['PDF 按页渲染 PNG（缩略图/预览/pdf_render 兜底，render 子命令）', 'PDF 文本提取（read_text_file 兜底 / pdf_text，text 子命令）', 'OCR / 拆合 / 质检等（info/edit/combine/extract/split/check/audit/batch 子命令，未接线可手动调用）'],
          solidcraft: ['STEP/IGES/3MF → STL/OBJ 网格转换（convert_to_gltf、/api/model3d/convert）', '参数化建模脚本 run script.json（导出 STL/OBJ/STEP/3MF/URDF；glTF 仅支持导入）'],
          cadtools: ['makedwg.exe / dwg_audit.exe DWG 离线工具（仅登记存在性，暂未接线）'],
          minicad: ['MiniCADDwgInspect --convert DWG/DXF 互转（DWG 在线浏览已接线：DWG→DXF→ezdxf 出图）']
        }
      };
    }
    default: throw new Error('unknown tool: ' + name);
  }
}

async function handleMcp(req, res, url) {
  if (!config.mcpEnabled) return json(res, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'MCP service is disabled' } }, 403);
  // API Key 校验（与 HTTP API 共用）
  const auth = String(req.headers['authorization'] || '');
  const key = auth.replace(/^Bearer\s+/i, '') || String(req.headers['x-api-key'] || '');
  if (key !== config.apiKey) return json(res, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Invalid API key' } }, 401);
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
    return res.end(': MCP stream ready\n\n');
  }
  if (req.method === 'DELETE') { res.writeHead(200); return res.end(); }
  if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
  const body = await readBody(req);
  const { id, method, params } = body || {};
  const reply = (result) => json(res, { jsonrpc: '2.0', id, result });
  const replyErr = (code, message) => json(res, { jsonrpc: '2.0', id, error: { code, message } });
  try {
    if (method === 'initialize') {
      return reply({
        protocolVersion: (params && params.protocolVersion) || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'chui', title: 'Chui 素材管理', version: '1.0.0' }
      });
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') { res.writeHead(202); return res.end(); }
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply({ tools: MCP_TOOLS });
    if (method === 'tools/call') {
      const out = await mcpCallTool((params || {}).name, (params || {}).arguments || {});
      return reply({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], isError: false });
    }
    return replyErr(-32601, 'Method not found: ' + method);
  } catch (e) {
    return reply({ content: [{ type: 'text', text: 'Error: ' + e.message }], isError: true });
  }
}

async function handleApi(req, res, url, sid) {
  const p = url.pathname;
  const method = req.method;
  const q = url.searchParams;

  // ---- 开发者：HTTP API 服务（带 API Key 的外部访问，与 MCP 共用 Key） ----
  // 请求带 Authorization / X-API-Key 头时视为外部脚本调用——须开启 HTTP API 服务且 Key 正确；
  // 网页界面（不带头）不受影响。
  const hdrKey = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '') || req.headers['x-api-key'];
  if (hdrKey) {
    if (!config.apiEnabled) return json(res, { error: 'HTTP API 服务已停用' }, 403);
    if (String(hdrKey) !== config.apiKey) return json(res, { error: 'API Key 错误' }, 401);
  }

  // ---- 局域网访问控制：未开启则拒绝 ----
  const local = isLocalReq(req);
  if (!local && !config.lanEnabled) return json(res, { error: '局域网访问未开启，请在本机「偏好设置 → 网络」中打开' }, 403);

  // ---- 局域网只读：非本机且未带 API Key 的网页用户只允许读取 ----
  // 允许 GET/HEAD（浏览、搜索、预览、下载 /api/raw|preview|thumb/... 一律 GET）+ POST /api/file/:id/viewed（浏览记录）；
  // 其余修改类请求（POST/PATCH/DELETE：改名、移动、删除、设置、导入、文件夹/标签/看板增删改等）一律 403。
  // 带正确 API Key 的外部脚本 / MCP 调用是开发者接口，不受此限制（MCP 走独立 /mcp 端点，靠 API Key 鉴权）。
  if (!local && !hdrKey) {
    const isViewedLog = method === 'POST' && /^\/api\/file\/[\w-]+\/viewed$/.test(p);
    // 打开本地路径（资源管理器）/ 用本机默认软件打开（/api/open）是只读动作，局域网只读模式也允许
    const isOpenLocal = method === 'POST' && (p === '/api/open-local' || p === '/api/open');
    // 解除文件/文件夹占用/自动解锁：系统维护动作（不改库数据），局域网只读也允许
    const isUnlock = method === 'POST' && (/^\/api\/file\/[\w-]+\/(auto-)?unlock$/.test(p) || /^\/api\/folder\/[\w-]+\/unlock$/.test(p));
    // 切换资源库只影响本会话（服务端多库会话），不改资料库内容——局域网只读也允许；创建库仍禁止
    const isLibSwitch = method === 'POST' && p === '/api/library/switch';
    // 刷新文件夹信息（手机设置页「储存」）：按磁盘实况刷新库内文件/文件夹信息（保留标注）——只读动作，局域网也允许
    const isLibRebuild = method === 'POST' && p === '/api/library/rebuild';
    // 压缩包解压到指定路径（含其它电脑的 UNC 共享目录）：不改资料库数据，是「下载/导出」性质动作，局域网允许
    const isArcExtract = method === 'POST' && p === '/api/archive/extract';
    // 共享文件/文件夹（含子树）：局域网用户可编辑保存文本内容（.txt/.md 等）；删除/回收一律禁止
    const mTxtSave = method === 'POST' ? p.match(/^\/api\/file\/([\w-]+)\/text$/) : null;
    const isSharedTextSave = !!(mTxtSave && fileLanEditable(state.files.find(x => x.id === mTxtSave[1])));
    if (!(method === 'GET' || method === 'HEAD' || isViewedLog || isOpenLocal || isUnlock || isLibSwitch || isLibRebuild || isSharedTextSave || isArcExtract)) {
      return json(res, { error: '局域网只读访问，不能修改资料库' }, 403);
    }
  }

  // ---- 资料库 ----
  if (p === '/api/libraries' && method === 'GET') {
    const r = listLibrariesInfo();
    r.current = libIdForSession(sid);   // 「当前库」按会话走：各客户端互不影响
    return json(res, r);
  }
  if (p === '/api/libraries' && method === 'POST') {
    const b = await readBody(req);
    const r = createLibraryByName(b.name, b.location);
    if (r.ok && sid) sessionLib.set(sid, r.current);   // 建库方会话切到新库
    return json(res, r, r.error ? 400 : 200);
  }
  if (p === '/api/libraries/open' && method === 'POST') {
    const b = await readBody(req);
    const r = openLibraryAt(b.location);
    if (r.ok && sid) sessionLib.set(sid, r.current);   // 打开方会话切到该库
    return json(res, r, r.error ? 400 : 200);
  }
  // ---- 系统自带的文件夹选择对话框（仅本机；局域网访问回退网页目录浏览器） ----
  if (p === '/api/pick-folder' && method === 'POST') {
    if (!local) return json(res, { ok: false, error: '系统文件夹选择仅本机可用' }, 403);
    const b = await readBody(req).catch(() => ({}));
    const desc = String((b && b.description) || '选择文件夹').replace(/'/g, "''");
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      `$d.Description = '${desc}'`,
      '$d.ShowNewFolderButton = $true',
      '$r = $d.ShowDialog()',
      "if ($r -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output ('PICK:' + $d.SelectedPath) } else { Write-Output 'CANCEL' }"
    ].join('; ');
    const out = await new Promise(resolve => {
      let buf = '';
      let child;
      try {
        // windowsHide: true —— 弹系统文件夹选择框时绝不能带出 PowerShell 控制台黑框
        child = spawn('powershell.exe', ['-NoProfile', '-Sta', '-NonInteractive', '-Command', script], { windowsHide: true });
      } catch (e) { return resolve({ ok: false, error: '无法打开系统文件夹选择框' }); }
      child.stdout.on('data', d => { buf += d; });
      child.stderr.on('data', () => {});
      const timer = setTimeout(() => { try { child.kill(); } catch {} }, 300000);
      child.on('error', () => { clearTimeout(timer); resolve({ ok: false, error: '无法打开系统文件夹选择框' }); });
      child.on('close', () => {
        clearTimeout(timer);
        const m = buf.match(/PICK:(.+)/);
        if (m) resolve({ ok: true, path: m[1].trim() });
        else resolve({ ok: false, cancelled: true });
      });
    });
    return json(res, out);
  }
  // ---- 在服务器本机用资源管理器打开本地路径（盘符路径/UNC；只读动作） ----
  if (p === '/api/open-local' && method === 'POST') {
    const b = await readBody(req).catch(() => ({}));
    const raw = String((b && b.path) || '').trim();
    // 只接受本地路径形态：X:\、X:/ 或 \\server\share（正反斜杠均可），且不含换行等控制字符
    const isLocalPathValue = /^[a-z]:[\\/]/i.test(raw) || /^[\\/]{2}[^\\/]+[\\/][^\\/]/.test(raw);
    if (!isLocalPathValue || /[\r\n\0]/.test(raw)) return json(res, { ok: false, error: '不是有效的本地路径' }, 400);
    if (!fs.existsSync(raw)) return json(res, { ok: false, error: '路径不存在' }, 404);
    let isFile = false;
    try { isFile = fs.statSync(raw).isFile(); } catch {}
    // 参数数组形式 spawn，不走 shell，防注入；文件用 /select, 定位，文件夹直接打开
    const args = isFile ? ['/select,', raw] : [raw];
    try {
      spawn('explorer.exe', args, { windowsHide: true, detached: true }).on('error', () => {});
      return json(res, { ok: true, path: raw });
    } catch (e) {
      return json(res, { ok: false, error: '无法打开资源管理器' }, 500);
    }
  }
  if (p === '/api/fs-dirs' && method === 'POST') {
    // 简易目录浏览器数据：列出子文件夹（path 为空则列出磁盘根）
    const b = await readBody(req);
    let target = String(b.path || '').trim();
    if (!target) {
      const drives = [];
      for (const d of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
        try { if (fs.existsSync(d + ':\\')) drives.push(d + ':\\'); } catch {}
      }
      return json(res, { ok: true, path: '', parent: null, dirs: drives });
    }
    try { target = path.resolve(target); } catch { return json(res, { error: '路径中包含非法字符' }, 400); }
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) return json(res, { error: '路径不存在或不是文件夹' }, 400);
    let dirs = [];
    try {
      dirs = fs.readdirSync(target).filter(n => {
        try { return fs.statSync(path.join(target, n)).isDirectory() && !n.startsWith('$'); } catch { return false; }
      }).sort((a, b2) => a.localeCompare(b2));
    } catch {}
    const parent = path.dirname(target) === target ? null : path.dirname(target);
    return json(res, { ok: true, path: target, parent, dirs });
  }
  const mLib = p.match(/^\/api\/libraries\/(.+)$/);
  if (mLib) {
    const libId = decodeURIComponent(mLib[1]);
    const l = config.libs.find(x => x.id === libId);
    if (method === 'PATCH') {
      if (l) { const b = await readBody(req); if (b.name) l.name = String(b.name).slice(0, 40); saveConfig(); }
      return json(res, { ok: true });
    }
    if (method === 'DELETE') {
      // 删除库只把库从列表移除，绝不删除磁盘源文件（appdata 内部库同样不删盘）
      const r = removeLibrary(libId);
      return json(res, r, r.error ? 400 : 200);
    }
  }
  if (p === '/api/library/switch' && method === 'POST') {
    const b = await readBody(req);
    if (!config.libs.find(x => x.id === b.id)) return json(res, { error: 'not found' }, 404);
    const ctx = ensureRuntime(b.id);
    // 会话级切换：只改本会话的 currentLibraryId，其他客户端（含本机）各看各的库；
    // 带 API Key 的外部脚本无会话可言，沿用旧口径切全局默认库（MCP 走 switch_library 同此）
    if (hdrKey) { config.current = b.id; defaultCtx = ctx; saveConfig(); }
    else {
      if (sid) sessionLib.set(sid, b.id);
      if (local) { config.current = b.id; defaultCtx = ctx; saveConfig(); }   // 本机切换记为默认库（重启后延续）
    }
    return ALS.run(ctx, () => json(res, { ok: true, state }));
  }

  // ---- 后台批量任务进度（任务中心轮询；GET，局域网只读可看） ----
  if (p === '/api/jobs' && method === 'GET') {
    return json(res, { ok: true, jobs: jobsOf(ctxNow().id) });
  }

  // ---- 状态 ----
  if (p === '/api/state' && method === 'GET') {
    setImmediate(sweepMissingFiles);   // 本地（资源管理器）删除同步：外部删掉的文件/文件夹从库里移除（不阻塞 /api/state 响应）
    const out = Object.assign({}, state, { syncRev, library: config.libs.find(l => l.id === ctxNow().id) || config.libs.find(l => l.id === config.current) });
    out.folders = state.folders.filter(f => !f.trashed);   // 废纸篓中的文件夹不出现在文件夹树
    out.lanReadOnly = !local;   // 局域网用户只读（本机为 false）
    if (local) out.rootDir = FILES_DIR;   // 本机访问时提供素材根目录绝对路径（复制文件路径用）
    if (!local) {
      // 局域网用户：隐藏插件设置与 API Key 相关信息
      out.settings = Object.assign({}, state.settings);
      delete out.settings.pluginStore;
      delete out.settings.plugins;
    }
    return json(res, out);
  }
  // ---- 局域网访问设置（仅本机可看可改） ----
  if (p === '/api/network' && method === 'GET') {
    return json(res, { ok: true, lanEnabled: !!config.lanEnabled, urls: lanIPs().map(ip => `http://${ip}:${PORT}`) });
  }
  if (p === '/api/settings' && method === 'GET') {
    // 局域网只读用户不给 API Key（否则可伪装开发者接口绕过只读限制）
    const apiKey = (local || hdrKey) ? config.apiKey : '';
    return json(res, { ok: true, settings: state.settings, mcp: { enabled: !!config.mcpEnabled }, network: { lanEnabled: !!config.lanEnabled }, api: { enabled: !!config.apiEnabled, url: `http://127.0.0.1:${PORT}/api`, apiKey } });
  }
  if (p === '/api/settings' && method === 'POST') {
    const b = await readBody(req);
    if (b.cellInfo && typeof b.cellInfo === 'object') Object.assign(state.settings.cellInfo, b.cellInfo);
    if (b.plugins && typeof b.plugins === 'object') Object.assign(state.settings.plugins, b.plugins);
    if (Array.isArray(b.pluginStore)) state.settings.pluginStore = b.pluginStore;
    if (b.mcp && typeof b.mcp === 'object') {
      if ('enabled' in b.mcp) config.mcpEnabled = !!b.mcp.enabled;
      if (b.mcp.regenerateKey) config.apiKey = crypto.randomBytes(24).toString('hex');
      saveConfig();
    }
    if (b.api && typeof b.api === 'object') {
      if ('enabled' in b.api) config.apiEnabled = !!b.api.enabled;
      if (b.api.regenerateKey) config.apiKey = crypto.randomBytes(24).toString('hex');
      saveConfig();
    }
    if (b.network && typeof b.network === 'object') {
      if ('lanEnabled' in b.network) { config.lanEnabled = !!b.network.lanEnabled; saveConfig(); }
    }
    // 网盘 / 局域网同步配置（同步功能扩展：网盘接口留口 + 局域网文件夹索引自动同步）
    if (b.cloudSync && typeof b.cloudSync === 'object') {
      config.cloudSync = { enabled: b.cloudSync.enabled !== false, intervalMin: Math.max(1, +b.cloudSync.intervalMin || 30) };
      saveConfig();
    }
    if (b.lanSync && typeof b.lanSync === 'object') {
      config.lanSync = { enabled: b.lanSync.enabled !== false, intervalMin: Math.max(1, +b.lanSync.intervalMin || 10) };
      saveConfig();
    }
    // 侧栏/信息栏拖宽保存（clamp 180~520 / 240~520 由前端做，服务端存原值，但拒绝 NaN）
    for (const k of ['sidebarWidth', 'inspectorWidth']) {
      if (k in b) {
        if (typeof b[k] !== 'number' || !Number.isFinite(b[k])) return json(res, { error: k + ' 必须是有效数字' }, 400);
        state.settings[k] = b[k];
      }
    }
    for (const k of ['theme', 'grayscale', 'showSubFolderEntries', 'foldersAlwaysOnTop', 'maxCellHeight', 'sort', 'sound', 'locale', 'dblAction', 'thumbMaxHeight', 'thumbGap', 'shortcuts', 'privacyPassword', 'ignoredDupKeys', 'filterRules', 'quickItems', 'showFolderCounts', 'leftHand', 'wheelMode', 'autoPlayGif', 'maxCacheSize', 'ignoreRules', 'semanticSearch', 'playOriginal', 'customAccent']) {
      if (k in b) state.settings[k] = b[k];
    }
    saveState();
    return json(res, { ok: true, settings: state.settings });
  }

  // ---- 导入（大批量：扁平化清单后转后台分批任务，增量落盘/索引，进度进任务中心） ----
  if (p === '/api/import' && method === 'POST') {
    const body = await readBody(req);
    const paths = Array.isArray(body.paths) ? body.paths : [];
    const folderId = body.folderId || 'root';
    // 扁平化待导入清单（目录只建文件夹链，不逐个同步导入）；顶层目录沿用原语义：挂在 folderId 下
    const items = [];
    const collect = async (absPath, fid) => {
      const st = await fsp.stat(absPath).catch(() => null);
      if (!st) return;
      if (st.isFile()) { items.push({ abs: absPath, folderId: fid }); return; }
      let subId = fid;
      if (fid && fid !== 'root') {
        subId = 'f' + uid();
        state.folders.push({ id: subId, name: path.basename(absPath), parentId: fid, coverFileId: null, pinned: false, icon: '', iconColor: '', showSubEntries: null, createdAt: Date.now() });
      }
      const entries = await fsp.readdir(absPath, { withFileTypes: true });
      for (const e of entries) {
        if (e.name.startsWith('.')) continue;
        await collect(path.join(absPath, e.name), subId);
      }
    };
    for (const ap of paths) {
      if (typeof ap !== 'string' || !ap.trim()) continue;
      await collect(ap.trim(), folderId);
    }
    const job = jobStart('导入素材', items.length);
    const run = (async () => {
      await runBatches(items, job, async (it) => { await importOne(it.abs, it.folderId); }, 12);
      jobEnd(job, 'done');
      saveState(true);
    })();
    // 小批量直接等完成（保持旧接口语义）；大批量转后台任务，前端按任务中心进度增量刷新
    if (items.length <= 60) {
      await run;
      return json(res, { ok: true, jobId: job.id, imported: job.done, files: state.files.slice(-Math.max(0, job.done)) });
    }
    run.catch(() => {});
    return json(res, { ok: true, jobId: job.id, queued: true, total: items.length });
  }
  if (p === '/api/upload' && method === 'POST') {
    const folderId = q.get('folderId') || 'root';
    const fileName = decodeURIComponent(q.get('name') || ('upload-' + Date.now()));
    const buf = await readRawBody(req);
    const tmp = path.join(APPDATA, 'uploads');
    fs.mkdirSync(tmp, { recursive: true });
    // 临时落盘可带时间戳防重名；入库按原名（importOne 内做重名消歧）
    const tmpPath = path.join(tmp, Date.now() + '-' + fileName.replace(/[\\/:*?"<>|]/g, '_'));
    await fsp.writeFile(tmpPath, buf);
    const f = await importOne(tmpPath, folderId, { name: fileName.replace(/[\\/:*?"<>|]/g, '_') });
    await fsp.unlink(tmpPath).catch(() => {});
    saveState();
    return json(res, { ok: true, file: f });
  }
  if (p === '/api/eagle-import' && method === 'POST') {
    const b = await readBody(req);
    if (!state.settings.plugins.eagle) return json(res, { error: 'Eagle 导入插件已停用' }, 400);
    const n = await eagleImport(String(b.path || '').trim());
    saveState();
    return json(res, { ok: true, imported: n });
  }

  // ---- 局域网网盘链接导入：【不复制源文件】只建连接（记录 UNC/网络路径），数据进 scope 命名空间 ----
  if (p === '/api/link-import' && method === 'POST') {
    const body = await readBody(req);
    const paths = Array.isArray(body.paths) ? body.paths : [];
    const targetScope = body.scope === 'cloud' ? 'cloud' : 'lan';
    const folderId = body.folderId && state.folders.some(x => x.id === body.folderId) ? body.folderId : null;
    const files = [];
    const skipped = [];
    for (const raw of paths) {
      const abs = normFsPath(raw);
      if (!abs || !isNetPath(abs)) continue;
      // 只收真网络路径（UNC/网络映射盘）：本机磁盘路径拒绝，防止局域网范围出现「C:」等盘符目录链
      if (!(await isNetworkLinkPath(abs))) { skipped.push({ path: raw, reason: '仅支持网络路径（UNC \\\\server\\share 或网络映射盘）；本机磁盘文件请直接拖入导入' }); continue; }
      const st = await fsp.stat(abs).catch(() => null);
      if (!st) continue;
      if (st.isFile()) {
        const f = await importLink(abs, folderId || chainFolderFor(abs, targetScope), targetScope);
        if (f && !files.includes(f)) files.push(f);
      } else if (st.isDirectory()) {
        // 目录：按源端结构镜像目录链建索引（空目录也建文件夹），文件全部登记为连接
        const base = folderId || chainFolderFor(path.join(abs, 'x'), targetScope);
        const stack = [[abs, base]];
        while (stack.length) {
          const [d, fid] = stack.pop();
          let entries = [];
          try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch { continue; }
          for (const e of entries) {
            if (e.name.startsWith('.') || IGNORE_RE.test(e.name)) continue;
            const abs2 = path.join(d, e.name);
            if (e.isDirectory()) { stack.push([abs2, ensureLanFolder(fid, e.name, targetScope, 1).id]); continue; }
            if (!e.isFile()) continue;
            const f = await importLink(abs2, fid, targetScope);
            if (f && !files.includes(f)) files.push(f);
          }
        }
      }
    }
    saveState(true);
    if (!files.length && skipped.length) return json(res, { ok: false, error: skipped[0].reason, skipped }, 400);
    return json(res, { ok: true, imported: files.length, files, skipped });
  }

  // ---- 网盘连接（阿里云盘 / 蓝奏云盘 / 百度云盘，参考 CloudDrive 项目）：同步接口留口 ----
  if (p === '/api/cloud-drives' && method === 'GET') {
    return json(res, { ok: true, drives: config.cloudDrives || [], types: CLOUD_TYPES, sync: config.cloudSync || { enabled: true, intervalMin: 30 } });
  }
  if (p === '/api/cloud-drives' && method === 'POST') {
    const b = await readBody(req);
    const type = String(b.type || '');
    if (!CLOUD_TYPES[type]) return json(res, { error: '不支持的网盘类型（可选：阿里云盘 / 蓝奏云盘 / 百度云盘）' }, 400);
    const d = {
      id: 'cd' + uid(), type, name: String(b.name || CLOUD_TYPES[type].name).slice(0, 40) || CLOUD_TYPES[type].name,
      enabled: b.enabled !== false, auth: (b.auth && typeof b.auth === 'object') ? b.auth : {},
      createdAt: Date.now(), lastSync: null
    };
    config.cloudDrives.push(d);
    saveConfig();
    return json(res, { ok: true, drive: d });
  }
  const mCdTest = p.match(/^\/api\/cloud-drives\/([\w-]+)\/test$/);
  if (mCdTest && method === 'POST') {
    const d = (config.cloudDrives || []).find(x => x.id === mCdTest[1]);
    if (!d) return json(res, { error: 'not found' }, 404);
    try { await cloudAdapters[d.type].auth(d); return json(res, { ok: true }); }
    catch (e) { return json(res, { ok: false, error: e.message }); }
  }
  const mCd = p.match(/^\/api\/cloud-drives\/([\w-]+)$/);
  if (mCd && method === 'PATCH') {
    const d = (config.cloudDrives || []).find(x => x.id === mCd[1]);
    if (!d) return json(res, { error: 'not found' }, 404);
    const b = await readBody(req);
    if ('name' in b) d.name = String(b.name || '').slice(0, 40) || d.name;
    if ('enabled' in b) d.enabled = !!b.enabled;
    if (b.auth && typeof b.auth === 'object') d.auth = Object.assign({}, d.auth, b.auth);
    saveConfig();
    return json(res, { ok: true, drive: d });
  }
  if (mCd && method === 'DELETE') {
    config.cloudDrives = (config.cloudDrives || []).filter(x => x.id !== mCd[1]);
    saveConfig();
    return json(res, { ok: true });
  }
  // 网盘同步（接口留口：调度适配器 syncIndex，当前适配器为桩，返回「尚未开发」）
  if (p === '/api/cloud-sync' && method === 'POST') {
    const results = await syncCloudDrives();
    return json(res, { ok: true, results, note: '网盘同步接口已预留，具体实现待开发' });
  }

  // ---- 局域网同步：自动同步局域网内文件夹的索引数据（链接条目，不复制文件） ----
  if (p === '/api/lan-roots' && method === 'GET') {
    return json(res, { ok: true, roots: config.lanRoots || [], sync: config.lanSync || { enabled: true, intervalMin: 10 } });
  }
  if (p === '/api/lan-roots' && method === 'POST') {
    const b = await readBody(req);
    const rp = normFsPath(b.path);
    if (!rp || !isNetPath(rp)) return json(res, { error: '不是有效的网络路径（如 \\\\server\\share\\folder）' }, 400);
    // 局域网同步源只收真网络路径（UNC/网络映射盘）：本机磁盘目录同步会在局域网范围生成「C:」等盘符目录链
    if (!(await isNetworkLinkPath(rp))) return json(res, { error: '局域网同步源只支持网络路径（UNC \\\\server\\share 或网络映射盘）；本机磁盘目录请用「导入文件夹」' }, 400);
    const r = {
      id: 'lr' + uid(), path: rp, name: String(b.name || path.basename(rp) || rp).slice(0, 60),
      enabled: b.enabled !== false, createdAt: Date.now(), lastSync: null
    };
    config.lanRoots.push(r);
    saveConfig();
    return json(res, { ok: true, root: r });
  }
  const mLrSync = p.match(/^\/api\/lan-roots\/([\w-]+)\/sync$/);
  if (mLrSync && method === 'POST') {
    const results = await syncLanRoots(true, mLrSync[1]);
    saveState(true);
    return json(res, { ok: true, results });
  }
  const mLr = p.match(/^\/api\/lan-roots\/([\w-]+)$/);
  if (mLr && method === 'DELETE') {
    config.lanRoots = (config.lanRoots || []).filter(x => x.id !== mLr[1]);
    saveConfig();
    return json(res, { ok: true });
  }
  if (p === '/api/lan-sync' && method === 'POST') {
    const b = await readBody(req).catch(() => ({}));
    const results = await syncLanRoots(!!(b && b.force));
    saveState(true);
    return json(res, { ok: true, results });
  }

  // ---- 文件操作 ----
  const mFile = p.match(/^\/api\/file\/([\w-]+)$/);
  if (mFile && method === 'GET') {
    // 获取文件详情（OpenAPI 文档声明的接口，此处补齐实现）
    const f = state.files.find(x => x.id === mFile[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    return json(res, { ok: true, file: f });
  }
  if (mFile && method === 'PATCH') {
    const f = state.files.find(x => x.id === mFile[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    const b = await readBody(req);
    const allow = ['rating', 'color', 'tags', 'favorite', 'folderId', 'note', 'hidden', 'url', 'copyright', 'nameTags'];
    // 改名：磁盘同步改名（1:1）；重名加 `(n) ` 前缀
    if ('name' in b && b.name && b.name !== f.name) {
      if (isLinkEntry(f)) {
        // 链接条目：只改本地连接的显示名，不动网盘/局域网上的源文件
        f.name = String(b.name).replace(/[\\/:*?"<>|]/g, '_');
        f.ext = (path.extname(f.name).slice(1) || '').toLowerCase();
        f.type = typeOf(f.ext);
      } else {
      const relDir = path.dirname(f.path) === '.' ? '' : path.dirname(f.path);
      let name = String(b.name).replace(/[\\/:*?"<>|]/g, '_');
      let dest = safeInside(FILES_DIR, path.join(relDir, name));
      if (dest) {
        if (fs.existsSync(dest)) { name = uniqName(path.dirname(dest), name); dest = path.join(path.dirname(dest), name); }
        try {
          await renameWithRetry(absPathOf(f), dest);
          f.path = path.relative(FILES_DIR, dest);
          f.name = name;
          f.ext = (path.extname(name).slice(1) || '').toLowerCase();
          f.type = typeOf(f.ext);
        } catch (e) {
          // 瞬时占用（杀毒/索引/预览缩略图）不打断用户：进后台队列持续重试到成功，索引先提交新名字
          if (e && (e.code === 'EPERM' || e.code === 'EBUSY')) {
            enqueueRename(absPathOf(f), dest);
            f.path = path.relative(FILES_DIR, dest);
            f.name = name;
            f.ext = (path.extname(name).slice(1) || '').toLowerCase();
            f.type = typeOf(f.ext);
          }
        }
      }
      }
    }
    const prevFolderId = f.folderId;
    for (const k of allow) if (k in b) f[k] = b[k];
    if ('folderId' in b) {
      // 移动失败（磁盘没动）：回滚 folderId 并报错，绝不静默吞——否则索引说在新位置、磁盘还在原处
      if (await moveFileToFolder(f, b.folderId || 'root') === false) {
        f.folderId = prevFolderId;
        saveState();
        return json(res, { error: '移动失败：文件正被其他程序占用（杀毒/索引/预览缩略图等也可能短暂占用），请稍候重试' }, 500);
      }
    }
    saveState();
    return json(res, { ok: true, file: f });
  }
  // 复制副本（Ctrl+C / Ctrl+V 粘贴、"复制到文件夹"）：落盘新文件 + 新条目，副本继承标签/评分/颜色/备注等元数据
  const mFileCopy = p.match(/^\/api\/file\/([\w-]+)\/copy$/);
  if (mFileCopy && method === 'POST') {
    const f = state.files.find(x => x.id === mFileCopy[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    const b = await readBody(req);
    const folderId = b.folderId || 'root';
    const src = absPathOf(f);
    if (!fs.existsSync(src)) return json(res, { error: '源文件不在磁盘上' }, 400);
    const tmp = path.join(APPDATA, 'uploads');
    fs.mkdirSync(tmp, { recursive: true });
    const tmpPath = path.join(tmp, Date.now() + '-copy-' + f.name.replace(/[\\/:*?"<>|]/g, '_'));
    try {
      await fsp.copyFile(src, tmpPath);
      const nf = await importOne(tmpPath, folderId, { name: f.name });
      for (const k of ['tags', 'rating', 'color', 'favorite', 'note', 'url', 'copyright', 'nameTags', 'hidden']) {
        if (f[k] !== undefined && f[k] !== null) nf[k] = Array.isArray(f[k]) ? [...f[k]] : f[k];
      }
      saveState();
      return json(res, { ok: true, file: nf });
    } catch (e) {
      return json(res, { error: '复制失败：' + (e.message || e.code || '磁盘操作失败') }, 500);
    } finally {
      await fsp.unlink(tmpPath).catch(() => {});
    }
  }
  if (mFile && method === 'DELETE') {
    const f = state.files.find(x => x.id === mFile[1]);
    if (f) {
      await purgeFileOnDisk(f);
      state.files = state.files.filter(x => x.id !== f.id);
      pruneAutoFolders();   // 链接删除后回收自动目录链空壳（防止残留 C:\… 路径链）
      saveState();
    }
    return json(res, { ok: true });
  }
  const mCopy = p.match(/^\/api\/file\/([\w-]+)\/copy$/);
  if (mCopy && method === 'POST') {
    const f = state.files.find(x => x.id === mCopy[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    const b = await readBody(req);
    if (isLinkEntry(f)) {
      // 链接条目「创建副本」：不复制网盘/局域网源文件，只再建一个指向同一源文件的连接
      const nl = JSON.parse(JSON.stringify(f));
      nl.id = uid() + uid();
      nl.name = '副本 - ' + f.name;
      nl.importedAt = Date.now();
      nl.trashed = false; nl.trashedAt = null;
      if (b.folderId) nl.folderId = b.folderId;
      state.files.push(nl);
      makeThumb(nl);
      saveState();
      return json(res, { ok: true, file: nl });
    }
    const nf = JSON.parse(JSON.stringify(f));
    nf.id = uid() + uid();
    nf.name = '副本 - ' + f.name;
    nf.path = path.join(path.dirname(f.path), nf.name);
    nf.importedAt = Date.now();
    nf.trashed = false; nf.trashedAt = null;
    if (b.folderId) nf.folderId = b.folderId;
    nf.path = path.join(folderRelPath(nf.folderId), nf.name);
    let n = 1;
    while (fs.existsSync(path.join(FILES_DIR, nf.path))) nf.path = path.join(folderRelPath(nf.folderId), `(${n++}) ` + nf.name);
    try { fs.mkdirSync(path.dirname(path.join(FILES_DIR, nf.path)), { recursive: true }); } catch {}
    await fsp.copyFile(absPathOf(f), path.join(FILES_DIR, nf.path)).catch(() => {});
    // 副本也补时长（老记录没有 duration 字段时重新提取）
    if ((nf.type === 'video' || nf.type === 'audio') && nf.duration == null) nf.duration = await extractDuration(path.join(FILES_DIR, nf.path));
    state.files.push(nf);
    makeThumb(nf);
    saveState();
    return json(res, { ok: true, file: nf });
  }
  const mTrash = p.match(/^\/api\/file\/([\w-]+)\/trash$/);
  if (mTrash && method === 'POST') {
    const f = state.files.find(x => x.id === mTrash[1]);
    if (f) { f.trashed = true; f.trashedAt = Date.now(); await trashFileOnDisk(f); saveState(); }
    return json(res, { ok: true });
  }
  const mRestore = p.match(/^\/api\/file\/([\w-]+)\/restore$/);
  if (mRestore && method === 'POST') {
    const f = state.files.find(x => x.id === mRestore[1]);
    if (f) { f.trashed = false; f.trashedAt = null; await restoreFileOnDisk(f); saveState(); }
    return json(res, { ok: true });
  }
  const mViewed = p.match(/^\/api\/file\/([\w-]+)\/viewed$/);
  if (mViewed && method === 'POST') {
    const f = state.files.find(x => x.id === mViewed[1]);
    if (f) { f.viewedAt = Date.now(); saveState(); }
    return json(res, { ok: true });
  }
  if ((p === '/api/trash/empty' || p === '/api/trash/delete-all') && method === 'POST') {
    // 先整树清除被删文件夹，再清单个文件（含树内残留记录）
    for (const fd of state.folders.filter(x => x.trashed)) purgeFolderOnDisk(fd);
    for (const f of state.files.filter(x => x.trashed)) {
      await purgeFileOnDisk(f);
    }
    state.files = state.files.filter(x => !x.trashed);
    state.folders = state.folders.filter(x => !x.trashed);
    saveState();
    return json(res, { ok: true });
  }
  // 废纸篓：恢复全部（对应原版「恢复全部」；被删文件夹整树回原位）
  if (p === '/api/trash/restore-all' && method === 'POST') {
    let n = 0;
    for (const fd of state.folders.filter(x => x.trashed)) {
      if (topTrashedAncestor(fd.parentId)) continue;     // 子树随最外层整树恢复
      try { await restoreFolderOnDisk(fd); n++; } catch {}
    }
    for (const f of state.files.filter(x => x.trashed)) {
      try { await restoreFileOnDisk(f); f.trashed = false; f.trashedAt = null; n++; } catch {}
    }
    saveState();
    return json(res, { ok: true, restored: n });
  }
  // 清空最近使用（对应原版「清空最近使用」）
  if (p === '/api/recent/clear' && method === 'POST') {
    for (const f of state.files) if (f.viewedAt) f.viewedAt = null;
    saveState();
    return json(res, { ok: true });
  }
  // ---- 缓存管理（对应原版「缓存占用空间 / 最大缓存空间 / 清空缓存」） ----
  if (p === '/api/cache-stats' && method === 'GET') {
    const dirStat = d => {
      let size = 0, count = 0;
      const walk = dd => {
        let es = [];
        try { es = fs.readdirSync(dd, { withFileTypes: true }); } catch { return; }
        for (const e of es) {
          const p2 = path.join(dd, e.name);
          if (e.isDirectory()) walk(p2);
          else { try { size += fs.statSync(p2).size; count++; } catch {} }
        }
      };
      walk(d);
      return { size, count };
    };
    let thumbs = dirStat(THUMBS_DIR);
    const previews = dirStat(PREVIEWS_DIR);
    // 超出最大缓存空间时按最旧优先淘汰缩略图（可按需自动重建）
    const maxCache = +state.settings.maxCacheSize || 0;
    let evicted = 0;
    if (maxCache > 0 && thumbs.size > maxCache) {
      const files = [];
      const walk = dd => {
        let es = [];
        try { es = fs.readdirSync(dd, { withFileTypes: true }); } catch { return; }
        for (const e of es) {
          const p2 = path.join(dd, e.name);
          if (e.isDirectory()) continue;
          try { const st = fs.statSync(p2); files.push({ p: p2, size: st.size, m: st.mtimeMs }); } catch {}
        }
      };
      walk(THUMBS_DIR);
      files.sort((a, b) => a.m - b.m);
      let cur = thumbs.size;
      for (const it of files) {
        if (cur <= maxCache) break;
        try { fs.rmSync(it.p, { force: true }); cur -= it.size; evicted++; } catch {}
      }
      thumbs = dirStat(THUMBS_DIR);
    }
    return json(res, { ok: true, thumbs, previews, total: thumbs.size + previews.size, maxCacheSize: maxCache, evicted });
  }
  if (p === '/api/cache/clear' && method === 'POST') {
    const b = await readBody(req);
    const dir = (b.scope === 'previews') ? PREVIEWS_DIR : THUMBS_DIR;
    let removed = 0;
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        try { fs.rmSync(path.join(dir, e.name), { recursive: true, force: true }); removed++; } catch {}
      }
    } catch {}
    return json(res, { ok: true, removed });
  }

  // 批量操作
  if (p === '/api/batch' && method === 'POST') {
    const b = await readBody(req);
    const ids = Array.isArray(b.ids) ? b.ids : [];
    const files = state.files.filter(f => ids.includes(f.id));
    if (b.action === 'delete') {
      for (const f of files) {
        await purgeFileOnDisk(f);
      }
      state.files = state.files.filter(x => !ids.includes(x.id));
      saveState();
      return json(res, { ok: true, count: files.length });
    }
    const failed = [];   // 被占用/磁盘失败的条目 id（移动等动作部分成功时如实上报）
    for (const f of files) {
      if (b.action === 'trash') { f.trashed = true; f.trashedAt = Date.now(); await trashFileOnDisk(f); }
      else if (b.action === 'restore') { f.trashed = false; f.trashedAt = null; await restoreFileOnDisk(f); }
      else if (b.action === 'favorite') f.favorite = true;
      else if (b.action === 'unfavorite') f.favorite = false;
      else if (b.action === 'rating') f.rating = b.value || 0;
      else if (b.action === 'color') f.color = b.value || null;
      else if (b.action === 'addTag') { if (!f.tags.includes(b.value)) f.tags.push(b.value); }
      else if (b.action === 'removeTag') f.tags = f.tags.filter(t => t !== b.value);
      else if (b.action === 'move') { if (await moveFileToFolder(f, b.value || 'root') === false) failed.push(f.id); }   // 被占用移动失败的记账，绝不静默
    }
    saveState();
    return json(res, { ok: true, count: files.length, failed });
  }

  // ---- 文件夹 ----
  if (p === '/api/folders' && method === 'POST') {
    const b = await readBody(req);
    const parentId = b.parentId || 'root';
    // scope 命名空间：lan=局域网 / cloud=网盘 / local=本机（默认）——目录、标签等数据彼此隔离
    const fScope = (b.scope === 'lan' || b.scope === 'cloud') ? b.scope : 'local';
    // 原版式稀疏 ranking：大数间隔，便于中间插序
    const nextOrder = state.folders.filter(x => (x.parentId || 'root') === parentId && x.id !== 'root')
      .reduce((m, x) => Math.max(m, typeof x.order === 'number' ? x.order : -1), 0) + ORDER_STEP;
    const f = { id: 'f' + uid(), name: siblingFolderName(parentId, b.name || '新建文件夹'), parentId, coverFileId: null, pinned: false, icon: '', iconColor: '', showSubEntries: null, createdAt: Date.now(), order: nextOrder, scope: fScope };
    state.folders.push(f);
    if (LIB_MODE === 'standard' && fScope === 'local') { try { fs.mkdirSync(path.join(FILES_DIR, folderRelPath(f.id)), { recursive: true }); } catch {} }
    saveState();
    return json(res, { ok: true, folder: f });
  }
  // ---- 文件夹同级换序（拖动排序持久化）：ids = 目标层级内的完整新顺序 ----
  if (p === '/api/folders/reorder' && method === 'POST') {
    const b = await readBody(req);
    const parentId = b.parentId || 'root';
    const ids = Array.isArray(b.ids) ? b.ids : [];
    let i = 1;
    for (const id of ids) {
      const f = state.folders.find(x => x.id === id && x.id !== 'root' && (x.parentId || 'root') === parentId);
      if (f) f.order = i++ * ORDER_STEP;
    }
    for (const f of state.folders) {
      if (f.id === 'root' || (f.parentId || 'root') !== parentId || ids.includes(f.id)) continue;
      f.order = i++ * ORDER_STEP;
    }
    saveState();
    return json(res, { ok: true });
  }
  const mFolder = p.match(/^\/api\/folders\/([\w-]+)$/);
  if (mFolder && method === 'PATCH') {
    const f = state.folders.find(x => x.id === mFolder[1]);
    if (f) {
      const b = await readBody(req);
      const oldRel = folderRelPath(f.id);
      if ('order' in b) { const n = Number(b.order); if (Number.isFinite(n)) f.order = n; }
      // 结构字段（名字/父级）先算不落索引：磁盘改名成功后才提交——
      // 中途若被对账看到"新名字派生的路径不存在"，会按缺失清条目（"文件夹消失"变体重演）
      let nextParent = f.parentId;
      if ('parentId' in b && b.parentId !== f.id) {
        // 防环：不能把文件夹移进它自己或它的子孙里
        if (folderTreeIds(f.id).has(b.parentId)) return json(res, { error: '不能移动到自己的子文件夹内' }, 400);
        nextParent = b.parentId;
      }
      let nextName = 'name' in b ? b.name : f.name;
      // 1:1 目录树：同级重名消歧（改名/移动时）
      const structChanged = ('name' in b) || ('parentId' in b);
      if (structChanged) nextName = siblingFolderName(nextParent || 'root', nextName, f.id);
      if ('coverFileId' in b) f.coverFileId = b.coverFileId;
      if ('pinned' in b) f.pinned = !!b.pinned;
      if ('hidden' in b) f.hidden = !!b.hidden;
      if ('inheritHidden' in b) f.inheritHidden = !!b.inheritHidden;
      if ('icon' in b) f.icon = b.icon ? String(b.icon) : '';
      if ('iconColor' in b) f.iconColor = b.iconColor ? String(b.iconColor) : '';
      if ('showSubEntries' in b) f.showSubEntries = b.showSubEntries == null ? null : !!b.showSubEntries;
      // 标准库：文件夹树随磁盘移动/改名——【磁盘先改，成功才提交索引】
      // （此前 try{}catch{} 吞掉 EPERM/占用等失败：索引与磁盘分叉 → 对账按磁盘清掉条目 → "文件夹消失"）
      if (LIB_MODE === 'standard' && oldRel && structChanged && scopeOf(f) === 'local') {   // 网络命名空间文件夹：只改索引结构，不动磁盘
        // 虚拟打上目标名字/父级精确推导新盘路径（与 folderRelOf 同一套字符清洗口径）
        const relOfNext = (name) => folderRelOf(state.folders.map(x => x.id === f.id ? { ...x, name, parentId: nextParent } : x), f.id);
        let newRel = relOfNext(nextName);
        const srcAbs = path.join(FILES_DIR, oldRel);
        let dest = path.join(FILES_DIR, newRel);
        if (path.normalize(dest) !== path.normalize(srcAbs)) {
          // 磁盘层同名消歧：目标名被「磁盘上存在但索引里没有」的目录占住时（事故残留/外部新建），
          // Windows rename 会报 EPERM——与"文件被占用"同一个错误码，不消歧就被误报成占用
          if (fs.existsSync(dest)) {
            const base = nextName; let n = 1, cand = nextName;
            while (fs.existsSync(path.join(FILES_DIR, relOfNext(cand)))
              || state.folders.some(x => (x.parentId || 'root') === (nextParent || 'root') && x.id !== f.id && !x.trashed && x.name === cand)) cand = `(${n++}) ` + base;
            nextName = cand;
            newRel = relOfNext(nextName);
            dest = path.join(FILES_DIR, newRel);
          }
          try {
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            await renameWithRetry(srcAbs, dest);   // 瞬时占用（缩略图/杀毒/索引）带退避重试
          } catch (e) {
            const code = e && e.code;
            const busy = code === 'EPERM' || code === 'EBUSY';
            if (busy) {
              // 占用不打断用户：索引照常提交新名字，磁盘改名进后台队列持续重试到成功
              enqueueRename(srcAbs, dest);
            } else {
              saveState();
              return json(res, { error: '移动/改名失败：' + ((code === 'ENOTEMPTY' || code === 'EEXIST') ? '目标位置已有同名文件夹' : (e.message || code || '磁盘操作失败')) }, 500);
            }
          }
          for (const x of state.files) {
            if (isLinkEntry(x)) continue;   // 链接条目的 path 是网络路径，不参与本机磁盘改名连锁
            const np = path.normalize(x.path);
            const pre = path.normalize(oldRel) + path.sep;
            if (np.startsWith(pre)) x.path = path.join(newRel, np.slice(pre.length));
            else if (np === path.normalize(oldRel)) x.path = path.join(newRel, path.basename(x.path));
          }
        }
      }
      // 磁盘已就位（或纯属性变更）：此刻才提交结构字段
      f.parentId = nextParent;
      f.name = nextName;
      saveState();
    }
    return json(res, { ok: true });
  }
  if (mFolder && method === 'DELETE') {
    const target = state.folders.find(x => x.id === mFolder[1]);
    if (!target || target.id === 'root') return json(res, { ok: true });
    if (target.trashed) {
      // 已在废纸篓 → 彻底删除（含子树）
      const ids = folderTreeIds(target.id);
      ids.delete('root');
      purgeFolderOnDisk(target);
      for (const f of state.files) if (ids.has(f.folderId)) await purgeFileOnDisk(f);
      state.files = state.files.filter(x => !ids.has(x.folderId));
      state.folders = state.folders.filter(x => !ids.has(x.id));
      pruneAutoFolders();   // 连带回收因此空掉的自动目录链
    } else {
      // 整树移入废纸篓（保留原目录树 + 原名，子文件一并进废纸篓，可恢复）
      await trashFolderOnDisk(target);
    }
    saveState();
    return json(res, { ok: true });
  }

  // ---- 标签（自定义标签：创建/重命名/颜色/分组/合并/删除） ----
  if (p === '/api/tags' && method === 'POST') {
    const b = await readBody(req);
    const name = (b.name || '').trim();
    if (!name) return json(res, { error: '标签名称不能为空' }, 400);
    const groupId = b.groupId || 'tg-none';
    const tScope = (b.scope === 'lan' || b.scope === 'cloud') ? b.scope : 'local';   // 标签数据按 scope 命名空间与本机隔离
    if (state.tags.some(t => t.groupId === groupId && t.name === name && scopeOf(t) === tScope)) return json(res, { error: '该标签组下存在同名标签' }, 400);
    const t = { id: 'tag' + uid(), name, groupId, color: b.color || '#4f8ef7', scope: tScope };
    state.tags.push(t);
    saveState();
    return json(res, { ok: true, tag: t });
  }
  // 合并标签：把 sourceIds 合并到 targetId
  if (p === '/api/tags/merge' && method === 'POST') {
    const b = await readBody(req);
    const targetId = b.targetId || b.to;
    const srcIds = b.sourceIds || b.from || [];
    const target = state.tags.find(x => x.id === targetId);
    const sources = (srcIds || []).filter(id => id !== targetId && state.tags.some(t => t.id === id));
    if (!target) return json(res, { error: '目标标签不存在' }, 400);
    for (const f of state.files) {
      if (!f.tags.some(t => sources.includes(t))) continue;
      const set = new Set(f.tags.filter(t => !sources.includes(t)));
      set.add(target.id);
      f.tags = [...set];
    }
    state.tags = state.tags.filter(t => !sources.includes(t.id));
    saveState();
    return json(res, { ok: true, tag: target });
  }
  const mTag = p.match(/^\/api\/tags\/([\w-]+)$/);
  if (mTag && method === 'PATCH') {
    const t = state.tags.find(x => x.id === mTag[1]);
    if (t) {
      const b = await readBody(req);
      if ('name' in b) {
        const name = (b.name || '').trim();
        if (!name) return json(res, { error: '标签名称不能为空' }, 400);
        const groupId = 'groupId' in b ? (b.groupId || 'tg-none') : t.groupId;
        if (state.tags.some(x => x.id !== t.id && x.groupId === groupId && x.name === name)) return json(res, { error: '该标签组下存在同名标签' }, 400);
        t.name = name;
      }
      if ('groupId' in b) t.groupId = b.groupId || 'tg-none';
      if ('color' in b) t.color = b.color;
      saveState();
    }
    return json(res, { ok: true });
  }
  if (mTag && method === 'DELETE') {
    state.tags = state.tags.filter(x => x.id !== mTag[1]);
    for (const f of state.files) f.tags = f.tags.filter(t => t !== mTag[1]);
    saveState();
    return json(res, { ok: true });
  }

  // ---- 标签组（创建/重命名/颜色/排序/删除；删除后组内标签移至「未分类」） ----
  if (p === '/api/tagGroups' && method === 'POST') {
    const b = await readBody(req);
    const name = (b.name || '').trim();
    if (!name) return json(res, { error: '标签组名不为空' }, 400);
    const gScope = (b.scope === 'lan' || b.scope === 'cloud') ? b.scope : 'local';
    if (state.tagGroups.some(g => g.name === name && scopeOf(g) === gScope)) return json(res, { error: '存在同名标签组' }, 400);
    const g = { id: 'tg' + uid(), name, color: b.color || '#888888', order: state.tagGroups.length, scope: gScope };
    state.tagGroups.push(g);
    saveState();
    return json(res, { ok: true, group: g });
  }
  const mTg = p.match(/^\/api\/tagGroups\/([\w-]+)$/);
  if (mTg && method === 'PATCH') {
    const g = state.tagGroups.find(x => x.id === mTg[1]);
    if (g) {
      const b = await readBody(req);
      if ('name' in b) {
        const name = (b.name || '').trim();
        if (!name) return json(res, { error: '标签组名不为空' }, 400);
        if (state.tagGroups.some(x => x.id !== g.id && x.name === name)) return json(res, { error: '存在同名标签组' }, 400);
        g.name = name;
      }
      if ('color' in b) g.color = b.color;
      if ('order' in b) g.order = b.order;
      saveState();
    }
    return json(res, { ok: true });
  }
  // 标签组排序（成功排序标签组）
  if (p === '/api/tagGroups/reorder' && method === 'POST') {
    const b = await readBody(req);
    const ids = Array.isArray(b.ids) ? b.ids : [];
    let ok = true;
    ids.forEach((id, i) => {
      const g = state.tagGroups.find(x => x.id === id);
      if (g) g.order = i; else ok = false;
    });
    saveState();
    return ok ? json(res, { ok: true, message: '成功排序标签组' }) : json(res, { error: '标签组排序失败' }, 400);
  }
  if (mTg && method === 'DELETE') {
    if (mTg[1] === 'tg-none') return json(res, { error: '未分类不能删除' }, 400);
    state.tagGroups = state.tagGroups.filter(x => x.id !== mTg[1]);
    // 原版行为：删除标签组后，组内标签将移至未分类标签
    for (const t of state.tags) if (t.groupId === mTg[1]) t.groupId = 'tg-none';
    saveState();
    return json(res, { ok: true, message: '删除标签组后，组内标签将移至未分类标签' });
  }

  // ---- 画板 ----
  if (p === '/api/boards' && method === 'POST') {
    const b = await readBody(req);
    const bScope = (b.scope === 'lan' || b.scope === 'cloud') ? b.scope : 'local';
    const board = { id: 'b' + uid(), name: b.name || '新画板', parentId: b.parentId || null, filters: b.filters || {}, manualIds: [], pinned: false, sortOrder: state.boards.length, scope: bScope };
    state.boards.push(board);
    saveState();
    return json(res, { ok: true, board });
  }
  const mBoard = p.match(/^\/api\/boards\/([\w-]+)$/);
  if (mBoard && method === 'PATCH') {
    const b = state.boards.find(x => x.id === mBoard[1]);
    if (b) {
      const body = await readBody(req);
      if ('name' in body) b.name = body.name;
      if ('filters' in body) b.filters = body.filters;
      if ('pinned' in body) b.pinned = !!body.pinned;
      if ('parentId' in body) b.parentId = body.parentId;
      if ('manualIds' in body) b.manualIds = body.manualIds;
      saveState();
    }
    return json(res, { ok: true });
  }
  if (mBoard && method === 'DELETE') {
    const ids = new Set([mBoard[1]]);
    let ch = true;
    while (ch) { ch = false; for (const b of state.boards) if (ids.has(b.parentId) && !ids.has(b.id)) { ids.add(b.id); ch = true; } }
    state.boards = state.boards.filter(b => !ids.has(b.id));
    saveState();
    return json(res, { ok: true });
  }
  const mBoardEntries = p.match(/^\/api\/boards\/([\w-]+)\/entries$/);
  if (mBoardEntries && method === 'POST') {
    const b = state.boards.find(x => x.id === mBoardEntries[1]);
    if (!b) return json(res, { error: 'not found' }, 404);
    const body = await readBody(req);
    const ids = Array.isArray(body.ids) ? body.ids : [];
    b.manualIds = b.manualIds || [];
    if (body.mode === 'remove') b.manualIds = b.manualIds.filter(i => !ids.includes(i));
    else for (const i of ids) if (!b.manualIds.includes(i)) b.manualIds.push(i);
    saveState();
    return json(res, { ok: true });
  }
  if (p === '/api/boards/match' && method === 'POST') {
    const b = await readBody(req);
    const board = state.boards.find(x => x.id === b.id);
    if (!board) return json(res, { error: 'not found' }, 404);
    return json(res, { ok: true, files: state.files.filter(f => matchBoard(f, board)) });
  }

  // ---- 颜色相似搜索 ----
  if (p === '/api/color-search' && method === 'GET') {
    const hex = (q.get('hex') || '').replace('#', '');
    const tol = Math.max(10, Math.min(220, +q.get('tolerance') || 80));
    if (hex.length !== 6) return json(res, { ok: true, files: [] });
    const r = parseInt(hex.slice(0, 2), 16), g = parseInt(hex.slice(2, 4), 16), bl = parseInt(hex.slice(4, 6), 16);
    const scored = [];
    for (const f of state.files) {
      if (f.trashed || !f.dominant) continue;
      const d = f.dominant.replace('#', '');
      const dr = parseInt(d.slice(0, 2), 16), dg = parseInt(d.slice(2, 4), 16), db = parseInt(d.slice(4, 6), 16);
      const dist = Math.sqrt((r - dr) ** 2 + (g - dg) ** 2 + (bl - db) ** 2);
      if (dist <= tol) scored.push({ f, dist });
    }
    scored.sort((a, b) => a.dist - b.dist);
    return json(res, { ok: true, files: scored.map(s => s.f) });
  }

  // ---- 浏览磁盘（导入用） ----
  if (p === '/api/fs/list' && method === 'GET') {
    const dir = q.get('path') || '';
    if (!dir) return json(res, { ok: true, entries: [], drives: ['C:\\', 'D:\\', 'E:\\', 'F:\\', 'G:\\'] });
    const entries = [];
    try {
      for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
        if (e.name.startsWith('.')) continue;
        if (e.isDirectory()) entries.push({ name: e.name, path: path.join(dir, e.name), dir: true });
      }
    } catch (e) { return json(res, { ok: false, error: e.message }); }
    return json(res, { ok: true, entries });
  }

  // ---- 在系统中打开 / 定位 ----
  if (p === '/api/reveal' && method === 'POST') {
    const b = await readBody(req);
    const f = state.files.find(x => x.id === b.id);
    if (!f || process.platform !== 'win32') return json(res, { ok: false, error: '仅 Windows 支持在资源管理器中定位' });
    const abs = absPathOf(f).replace(/\//g, '\\');
    // 实测（E:\chui_test\reveal_probe4.js）：explorer.exe /select, 的两参/单参/单参带引号
    // 三种形式在本机全部静默无窗口（右键定位=点了没反应）。改用 Win32 官方
    // SHOpenFolderAndSelectItems：打开所在文件夹并选中文件，本机/UNC 通用。
    // C# 源码不含单引号，整体作 PS 单引号字符串安全
    const csharp = 'using System;using System.Text;using System.Runtime.InteropServices;public class Rv{'
      + '[DllImport("shell32.dll",CharSet=CharSet.Unicode)]public static extern IntPtr ILCreateFromPathW(string p);'
      + '[DllImport("shell32.dll")]public static extern IntPtr ILFindChild(IntPtr p,IntPtr c);'
      + '[DllImport("shell32.dll")]public static extern int SHOpenFolderAndSelectItems(IntPtr pidlFolder,uint cidl,IntPtr[] apidl,uint dwFlags);'
      + '[DllImport("shell32.dll")]public static extern void ILFree(IntPtr p);'
      + '[DllImport("user32.dll")]public static extern bool EnumWindows(EnumWindowsCb cb,IntPtr l);'
      + '[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern int GetWindowTextW(IntPtr h,StringBuilder s,int n);'
      + '[DllImport("user32.dll")]public static extern bool SetForegroundWindow(IntPtr h);'
      + '[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int n);'
      + '[DllImport("user32.dll")]public static extern bool IsIconic(IntPtr h);'
      + 'public delegate bool EnumWindowsCb(IntPtr h,IntPtr l);'
      + 'public static IntPtr Found;public static string Want;'
      + 'public static bool Cb(IntPtr h,IntPtr l){var sb=new StringBuilder(512);GetWindowTextW(h,sb,512);string t=sb.ToString();'
      + 'if(t.Length>0 && t.IndexOf(Want,StringComparison.OrdinalIgnoreCase)>=0){Found=h;return false;}return true;}'
      + 'public static void Foreground(IntPtr h){if(h!=IntPtr.Zero){if(IsIconic(h))ShowWindow(h,9);SetForegroundWindow(h);}}'
      // 定位后显式前置：Win11 常把新目录并入既有窗口的后台标签，表现为「点了没反应」
      + 'public static int Activate(string folderName){Found=IntPtr.Zero;Want=folderName;EnumWindows(Cb,IntPtr.Zero);'
      + 'if(Found==IntPtr.Zero)return 0;Foreground(Found);return 1;}'
      + 'public static int Reveal(string path){'
      + 'IntPtr item=ILCreateFromPathW(path);if(item==IntPtr.Zero)return -2;'
      + 'IntPtr par=ILCreateFromPathW(System.IO.Path.GetDirectoryName(path));'
      + 'if(par!=IntPtr.Zero){IntPtr rel=ILFindChild(par,item);if(rel!=IntPtr.Zero){'
      + 'int hr=SHOpenFolderAndSelectItems(par,1,new IntPtr[]{rel},0);ILFree(par);ILFree(item);return hr;}}'
      + 'int hr2=SHOpenFolderAndSelectItems(item,0,null,0);if(par!=IntPtr.Zero)ILFree(par);ILFree(item);return hr2;}'
      + 'public static int Exists(string path){return System.IO.File.Exists(path)||System.IO.Directory.Exists(path)?1:0;}}';
    const q = s => String(s).replace(/'/g, "''");
    const folderName = path.basename(path.dirname(abs));
    const ps = `Add-Type -TypeDefinition '${csharp}';`
      + `$hr=if([Rv]::Exists('${q(abs)}') -eq 0){'NOTFOUND'}else{[Rv]::Reveal('${q(abs)}').ToString()};`
      + `$fn='${q(folderName)}';`
      // 优先 COM 按 LocationName 精确匹配（含后台标签拿 HWND），退化到标题模糊匹配
      + `$sh=New-Object -ComObject Shell.Application;`
      + `$w=@($sh.Windows())|Where-Object{$_.LocationName -like ('*'+$fn+'*')}|Select-Object -First 1;`
      + `if($w){[Rv]::Foreground([IntPtr]$w.HWND)}else{$null=[Rv]::Activate($fn)};`
      + "if($hr -eq '0'){'OK'}else{$hr}";
    const ps1 = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(ps, 'utf16le').toString('base64')], { windowsHide: true });
    let out = '', errOut = '', done = false;
    const reply = o => { if (!done) { done = true; json(res, o); } };
    ps1.stdout.on('data', d => out += d);
    ps1.stderr.on('data', d => errOut += d);
    ps1.on('error', e => reply({ ok: false, error: e.message }));
    ps1.on('close', () => reply(/\bOK\b/.test(out.trim())
      ? { ok: true }
      : { ok: false, error: /NOTFOUND/.test(out) ? '文件不存在，可能已被移动或删除' : (errOut.trim() || `定位失败(${out.trim() || '无输出'})`) }));
    return;
  }
  if (p === '/api/open' && method === 'POST') {
    const b = await readBody(req);
    const f = state.files.find(x => x.id === b.id);
    if (f && process.platform === 'win32') {
      const abs = absPathOf(f).replace(/\//g, '\\');
      // 选择打开方式：显示名映射到可执行命令（start 别名解析不了中文显示名）；
      // 未映射的（UWP 照片/电影和电视等）回退系统默认应用
      const APP_CMD = {
        '记事本': 'notepad', '画图': 'mspaint',
        'Visual Studio Code': 'code', 'Microsoft Edge': 'msedge', 'Trae': 'Trae'
      };
      const app = APP_CMD[String(b.app || '').trim()] || '';
      const cmd = app ? `start "" "${app}" "${abs}"` : `start "" "${abs}"`;
      exec(cmd, { windowsHide: true });
    }
    return json(res, { ok: true });
  }

  // ---- 解除文件占用：查占用进程并可强制释放 ----
  const mUnlock = p.match(/^\/api\/file\/([\w-]+)\/unlock$/);
  if (mUnlock && method === 'POST') {
    const f = state.files.find(x => x.id === mUnlock[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    const abs = absPathOf(f);
    const b = await readBody(req).catch(() => ({}));
    const force = !!(b && b.force);

    // 1. 快速检查：能否以读写方式打开（未被占用则秒回）
    if (!isFileLocked(abs)) {
      return json(res, { ok: true, locked: false, unlocked: true, processes: [] });
    }

    // 2. 被占用 → 用 Restart Manager 查占用进程
    const procs = await getLockingProcesses(abs);

    if (!procs || procs.length === 0) {
      // 没查到具体进程（系统级锁/杀毒驱动层锁/查询失败）——只报占用状态
      return json(res, { ok: true, locked: true, unlocked: false, processes: [], info: procs ? '' : '无法确定占用进程' });
    }

    // 3. 强制解除：结束占用进程（跳过自身 PID）
    if (force) {
      for (const proc of procs) {
        if (proc.pid === process.pid) continue;
        await killProcess(proc.pid);
      }
      await new Promise(r => setTimeout(r, 500));
      const stillLocked = isFileLocked(abs);
      return json(res, { ok: true, locked: stillLocked, unlocked: !stillLocked, processes: procs });
    }

    // 未强制：只报告占用进程，由用户决定是否强制
    return json(res, { ok: true, locked: true, unlocked: false, processes: procs });
  }

  // ---- 自动解锁（关闭预览时调用）：释放本进程持有的句柄 + 结束本进程派生的 ffmpeg 等子进程 ----
  const mAutoUnlock = p.match(/^\/api\/file\/([\w-]+)\/auto-unlock$/);
  if (mAutoUnlock && method === 'POST') {
    const f = state.files.find(x => x.id === mAutoUnlock[1]);
    if (!f) return json(res, { ok: true });
    const abs = absPathOf(f);
    // 快速检查：没被占用就直接返回
    if (!isFileLocked(abs)) return json(res, { ok: true, locked: false });
    // 被占用 → 查占用进程；只结束本进程派生的子进程（ffmpeg/ffprobe/powershell），不动外部应用
    const procs = await getLockingProcesses(abs);
    if (procs && procs.length) {
      const INTERNAL = /^(ffmpeg|ffprobe|powershell|cmd|conhost)/i;
      for (const proc of procs) {
        if (proc.pid === process.pid) continue;
        if (INTERNAL.test(proc.name)) await killProcess(proc.pid);
      }
      await new Promise(r => setTimeout(r, 300));
    }
    return json(res, { ok: true, locked: isFileLocked(abs) });
  }

  // ---- 文件夹解除占用：遍历文件夹树内所有文件，查占用进程并可强制释放 ----
  const mFolderUnlock = p.match(/^\/api\/folder\/([\w-]+)\/unlock$/);
  if (mFolderUnlock && method === 'POST') {
    const fid = mFolderUnlock[1];
    const b = await readBody(req).catch(() => ({}));
    const force = !!(b && b.force);
    // 收集文件夹树内全部文件（含子孙文件夹）
    const ids = folderTreeIds(fid);
    const files = state.files.filter(x => ids.has(x.folderId) && !x.trashed);
    const lockedFiles = [];
    const allProcs = new Map();   // pid → name（跨文件去重）
    for (const f of files) {
      const abs = absPathOf(f);
      if (!isFileLocked(abs)) continue;
      const procs = await getLockingProcesses(abs);
      lockedFiles.push({ id: f.id, name: f.name, processes: procs || [] });
      if (procs) for (const pr of procs) allProcs.set(pr.pid, pr.name);
    }
    if (!lockedFiles.length) return json(res, { ok: true, locked: 0, processes: [] });
    if (force) {
      for (const [pid, name] of allProcs) {
        if (pid === process.pid) continue;
        await killProcess(pid);
      }
      await new Promise(r => setTimeout(r, 500));
      // 重查确认
      const stillLocked = lockedFiles.filter(lf => {
        const f = files.find(x => x.id === lf.id);
        return f && isFileLocked(absPathOf(f));
      });
      return json(res, { ok: true, locked: stillLocked.length, total: lockedFiles.length, processes: [...allProcs.entries()].map(([pid, name]) => ({ pid, name })) });
    }
    return json(res, { ok: true, locked: lockedFiles.length, total: files.length, processes: [...allProcs.entries()].map(([pid, name]) => ({ pid, name })), files: lockedFiles.map(x => x.name) });
  }

  // ---- 搜索（tantivy 式倒排索引 + BM25 相关性排序，同原版技术栈） ----
  if (p === '/api/search' && method === 'GET') {
    const k = (q.get('q') || '').trim();
    const field = q.get('field') || 'all';   // all=关键字 | filename=文件名 | tag=标签
    if (!k || !IDX) return json(res, { ok: true, files: [] });
    // 语义搜索关闭（strict=1）：全部分词都命中才算命中；默认语义宽松（任一分词命中）
    const hits = IDX.query(k, field, 500, !!q.get('strict'));
    const byId = new Map(state.files.map(f => [f.id, f]));
    const files = hits.map(h => byId.get(h.id)).filter(f => f && !f.trashed && !f.hidden);
    return json(res, { ok: true, files, scores: hits.map(h => +h.score.toFixed(4)) });
  }

  // ---- 重复文件扫描（按 大小+内容MD5 分组） ----
  if (p === '/api/duplicates' && method === 'GET') {
    const bySize = {};
    for (const f of state.files) {
      if (f.trashed || f.hidden) continue;
      (bySize[f.size] = bySize[f.size] || []).push(f);
    }
    const ignored = state.settings.ignoredDupKeys || [];
    const groups = [];
    for (const arr of Object.values(bySize)) {
      if (arr.length < 2) continue;
      const byHash = {};
      for (const f of arr) {
        let h;
        try { h = crypto.createHash('md5').update(fs.readFileSync(absPathOf(f))).digest('hex'); }
        catch (e) { continue; }
        (byHash[h] = byHash[h] || []).push(f);
      }
      for (const [h, g] of Object.entries(byHash)) {
        if (g.length > 1 && !ignored.includes(h)) groups.push({ key: h, files: g });
      }
    }
    return json(res, { ok: true, groups, ignoredCount: ignored.length });
  }
  if (p === '/api/duplicates/ignore' && method === 'POST') {
    const b = await readBody(req);
    const arr = Array.isArray(state.settings.ignoredDupKeys) ? state.settings.ignoredDupKeys : [];
    if (b.reset) state.settings.ignoredDupKeys = [];
    else if (b.key && !arr.includes(b.key)) arr.push(b.key), state.settings.ignoredDupKeys = arr;
    saveState();
    return json(res, { ok: true, ignored: (state.settings.ignoredDupKeys || []).length });
  }

  // ---- 数据库备份 / 恢复 / 重制缩略图 ----
  if (p === '/api/backup' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename="Chui-backup-' + new Date().toISOString().slice(0, 10) + '.json"' });
    return res.end(JSON.stringify(state));
  }
  if (p === '/api/restore' && method === 'POST') {
    const b = await readBody(req);
    if (!b || !Array.isArray(b.files) || !Array.isArray(b.folders)) return json(res, { error: '备份文件格式不正确' }, 400);
    state = b;
    saveState();
    return json(res, { ok: true, counts: { files: state.files.length, folders: state.folders.length, tags: (state.tags || []).length } });
  }
  if (p === '/api/thumbs/rebuild' && method === 'POST') {
    fs.rmSync(THUMBS_DIR, { recursive: true, force: true });
    fs.mkdirSync(THUMBS_DIR, { recursive: true });
    let done = 0;
    for (const f of state.files) { if (!f.trashed) { await makeThumb(f); done++; } }
    return json(res, { ok: true, done });
  }

  // ---- 缩略图 / 原文件 ----
  const mThumb = p.match(/^\/api\/thumb\/([\w-]+)$/);
  if (mThumb) {
    const f = state.files.find(x => x.id === mThumb[1]);
    const thumbPath = path.join(THUMBS_DIR, mThumb[1] + '.webp');
    if (f && !fs.existsSync(thumbPath)) await makeThumb(f);
    if (fs.existsSync(thumbPath)) return serveFile(res, thumbPath, 'image/webp', req);
    res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
    return res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><rect width="120" height="120" rx="10" fill="#2a2d33"/><text x="60" y="66" font-size="14" fill="#7a7f87" text-anchor="middle">${(f ? f.ext : '?').toUpperCase().slice(0, 5)}</text></svg>`);
  }
  // ---- 系统默认文件类型图标（Windows 外壳图标，按扩展名缓存） ----
  const mIcon = p.match(/^\/api\/fileicon\/([\w-]+)$/);
  if (mIcon) {
    const f = state.files.find(x => x.id === mIcon[1]);
    const ph = () => {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      return res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><rect width="120" height="120" rx="10" fill="#2a2d33"/><text x="60" y="66" font-size="14" fill="#7a7f87" text-anchor="middle">${(f ? f.ext : '?').toUpperCase().slice(0, 5)}</text></svg>`);
    };
    if (!f) return ph();
    const ext = (f.ext || '').toLowerCase().replace(/[^a-z0-9]/g, '') || 'file';
    const cacheDir = path.join(THUMBS_DIR, '_icons');
    // 按文件 id 缓存：外壳给的是「缩略图或图标」（PPTX/DOCX 等每文件不同，如 PPT 首页预览），不能按扩展名共享
    // 版本后缀 v3：GetDIBits 白底压平重写（v2 的 GDI+ FromHbitmap 丢 alpha → 黑底黑框）后旧缓存必须失效重建
    const out = path.join(cacheDir, f.id + '_v3.png');
    if (fs.existsSync(out)) return serveFile(res, out, 'image/png', req);
    const ok = await extractShellIcon(absPathOf(f), out);
    if (ok && fs.existsSync(out)) return serveFile(res, out, 'image/png', req);
    return ph();
  }
  // 可选文件名后缀段（/api/raw/:id/:fname）：仅为 3D 查看器（o3dv）按扩展名识别格式服务，忽略后缀直接出 :id 的文件
  const mRaw = p.match(/^\/api\/raw\/([\w-]+)(?:\/[^/]+)?$/);
  if (mRaw) {
    const f = state.files.find(x => x.id === mRaw[1]);
    if (!f) { res.writeHead(404); return res.end(); }
    return serveFile(res, absPathOf(f), MIME['.' + f.ext] || 'application/octet-stream', req);
  }
  // ---- 浏览器兼容预览（tif/psd/wma/ts 等解不动的格式自动转码后给浏览器） ----
  const mPrev = p.match(/^\/api\/preview\/([\w-]+)$/);
  if (mPrev && method === 'GET') {
    const f = state.files.find(x => x.id === mPrev[1]);
    if (!f) { res.writeHead(404); return res.end(); }
    // ?re=1 强制重编码：源码流损坏（h264 参考帧坏等）时浏览器解码器拒收，前端回退链最后一招
    const out = await makePreview(f, /[?&]re=1/.test(req.url || ''));
    if (out) {
      const mime = out.endsWith('.png') ? 'image/png' : out.endsWith('.mp3') ? 'audio/mpeg'
        : out.endsWith('.mp4') ? 'video/mp4' : out.endsWith('.webp') ? 'image/webp'
        : out.endsWith('.svg') ? 'image/svg+xml' : 'application/octet-stream';
      return serveFile(res, out, mime, req);
    }
    // 转不动就回原文件（浏览器再试一次或报错，不影响其它格式）
    return serveFile(res, absPathOf(f), MIME['.' + f.ext] || 'application/octet-stream', req);
  }

  // ---- 浏览器 CAD 交互查看器数据（内置 CAD 渲染内核直接打开原始图纸） ----
  // GET 出 DXF 数据流（dxf 原文件 / dwg 走 MiniCAD 转换持久缓存）；HEAD 只回编码头（文本解码用）
  const mCadDxf = p.match(/^\/api\/cad\/dxf\/([\w-]+)$/);
  if (mCadDxf && (method === 'GET' || method === 'HEAD')) {
    const f = state.files.find(x => x.id === mCadDxf[1]);
    if (!f || !['dxf', 'dwg'].includes((f.ext || '').toLowerCase())) { res.writeHead(404); return res.end(); }
    const dxfPath = await ensureCadDxf(f);
    if (!dxfPath) { res.writeHead(500); return res.end('CAD convert failed'); }
    const enc = sniffDxfEncoding(dxfPath);
    if (method === 'HEAD') {
      let size = 0;
      try { size = fs.statSync(dxfPath).size; } catch {}
      res.writeHead(200, {
        'Content-Type': 'application/dxf', 'Content-Length': size,
        'X-Dxf-Encoding': enc, 'Cache-Control': 'no-cache'
      });
      return res.end();
    }
    // DXF 是纯文本（大图可达几十 MB）：gzip 压缩传输（局域网端提速 5~10 倍），压缩产物磁盘缓存
    if (/gzip/i.test(req.headers['accept-encoding'] || '')) {
      const gzPath = await ensureDxfGzip(dxfPath);
      if (gzPath) {
        let glen = 0;
        try { glen = fs.statSync(gzPath).size; } catch {}
        res.writeHead(200, {
          'Content-Type': 'application/dxf', 'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding',
          'Content-Length': glen, 'X-Dxf-Encoding': enc, 'Cache-Control': 'no-cache'
        });
        fs.createReadStream(gzPath).pipe(res);
        return;
      }
    }
    return serveFile(res, dxfPath, 'application/dxf', req);
  }
  // CAD 查看器文字渲染字体：本机 Windows 字体（不入库、不外发，仅局域网查看器拉取渲染字形）
  // ?i=N 选字体槽：0=中文主字体（黑体），1=拉丁/符号兜底（²³ 等上标）
  const mCadFont = p.match(/^\/api\/cad\/font$/);
  if (mCadFont && method === 'GET') {
    const slot = /[?&]i=(\d+)/.exec(req.url || '');
    const fp = cadFontPath(slot ? +slot[1] : 0);
    if (!fp) { res.writeHead(404); return res.end(); }
    return serveFile(res, fp, 'font/ttf', req);
  }

  // ---- 插件管理 ----
  if (p === '/api/plugins' && method === 'GET') {
    return json(res, { ok: true, plugins: state.settings.pluginStore });
  }
  if (p === '/api/plugins' && method === 'POST') {
    const b = await readBody(req);
    const pl = state.settings.pluginStore.find(x => x.id === b.id);
    if (!pl) return json(res, { error: 'not found' }, 404);
    if ('enabled' in b) pl.enabled = !!b.enabled;
    if ('installed' in b) {
      pl.installed = !!b.installed;
      if (!pl.installed) pl.enabled = false;
      else if (pl.enabled === undefined) pl.enabled = true;
    }
    // 同步预览开关
    state.settings.plugins[pl.id] = pl.installed ? pl.enabled !== false : false;
    saveState();
    return json(res, { ok: true, plugins: state.settings.pluginStore, flags: state.settings.plugins });
  }

  // ---- 自定义缩略图 ----
  const mCustThumb = p.match(/^\/api\/file\/([\w-]+)\/thumb$/);
  if (mCustThumb && method === 'POST') {
    const f = state.files.find(x => x.id === mCustThumb[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    const buf = await readRawBody(req);
    const thumbPath = path.join(THUMBS_DIR, f.id + '.webp');
    if (sharp) {
      await sharp(buf).resize(400, 400, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toFile(thumbPath);
    } else {
      await fsp.writeFile(thumbPath, buf);
    }
    f.customThumb = true;
    saveState();
    return json(res, { ok: true });
  }
  if (mCustThumb && method === 'DELETE') {
    const f = state.files.find(x => x.id === mCustThumb[1]);
    if (f) {
      await fsp.unlink(path.join(THUMBS_DIR, f.id + '.webp')).catch(() => {});
      f.customThumb = false;
      await makeThumb(f);
      saveState();
    }
    return json(res, { ok: true });
  }

  // ---- 重制缩略图：删掉缓存与自定义标记，重新走默认生成流程 ----
  const mThumbRebuild = p.match(/^\/api\/file\/([\w-]+)\/thumb\/rebuild$/);
  if (mThumbRebuild && method === 'POST') {
    const f = state.files.find(x => x.id === mThumbRebuild[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    await fsp.unlink(path.join(THUMBS_DIR, f.id + '.webp')).catch(() => {});
    f.customThumb = false;
    await makeThumb(f);
    saveState();
    return json(res, { ok: true });
  }

  // ---- DOCX 文本提取（DOCX 预览插件） ----
  const mDocx = p.match(/^\/api\/docx\/([\w-]+)$/);
  if (mDocx && method === 'GET') {
    const f = state.files.find(x => x.id === mDocx[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    try {
      const text = await extractDocxText(absPathOf(f));
      return json(res, { ok: true, text });
    } catch (e) { return json(res, { error: e.message }, 500); }
  }

  // ---- EXIF 拍摄参数（相机/快门/光圈/ISO/镜头/GPS 等） ----
  const mExif = p.match(/^\/api\/file\/([\w-]+)\/exif$/);
  if (mExif && method === 'GET') {
    const f = state.files.find(x => x.id === mExif[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    const exif = await extractExif(absPathOf(f));
    return json(res, { ok: true, exif });
  }

  // ---- 媒体信息（音/视频时长、码率、编码、分辨率等） ----
  const mMediaInfo = p.match(/^\/api\/file\/([\w-]+)\/media-info$/);
  if (mMediaInfo && method === 'GET') {
    const f = state.files.find(x => x.id === mMediaInfo[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    const mi = await extractMediaInfo(absPathOf(f));
    return json(res, {
      ok: true,
      duration: mi.duration != null ? mi.duration : (f.duration != null ? f.duration : null),
      size: f.size != null ? f.size : null,
      format: mi.format || f.ext || null,
      bitrate: mi.bitrate,
      streams: mi.streams
    });
  }

  // ---- 图片变换（旋转/翻转/亮度），写回文件并重建缩略图 ----
  const mTrans = p.match(/^\/api\/file\/([\w-]+)\/transform$/);
  if (mTrans && method === 'POST') {
    const f = state.files.find(x => x.id === mTrans[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    if (isLinkEntry(f)) return json(res, { error: '网络链接文件不支持图片变换（不改动源端文件），请在源端编辑后再同步' }, 400);
    if (!sharp) return json(res, { error: '图片处理组件不可用' }, 500);
    const b = await readBody(req);
    const src = absPathOf(f);
    try {
      let img = sharp(src, { density: 96 });
      // 裁剪：选区为原图像素坐标（查看器裁剪框换算后传入），先裁剪再旋转/翻转
      const cr = b.crop;
      if (cr && Number(cr.width) > 0 && Number(cr.height) > 0) {
        img = img.extract({
          left: Math.max(0, Math.round(Number(cr.left) || 0)),
          top: Math.max(0, Math.round(Number(cr.top) || 0)),
          width: Math.round(Number(cr.width)),
          height: Math.round(Number(cr.height))
        });
      }
      if (b.rotate) img = img.rotate(Number(b.rotate) || 0);
      if (b.flip) img = img.flip();
      if (b.flop) img = img.flop();
      if (b.brightness && Number(b.brightness) !== 1) img = img.modulate({ brightness: Number(b.brightness) });
      // 调整尺寸：宽高都给=精确缩放（对话框锁定比例时换算后传精确值）；只给一边=按比例适配
      const rw = Math.round(Number(b.resize && b.resize.width)) || null, rh = Math.round(Number(b.resize && b.resize.height)) || null;
      if (rw && rh) img = img.resize(rw, rh, { fit: 'fill' });
      else if (rw || rh) img = img.resize(rw, rh, { fit: 'inside', withoutEnlargement: false });
      const tmp = src + '.xfm.tmp';
      const fmt = (f.ext || '').toLowerCase();
      if (fmt === 'jpg' || fmt === 'jpeg') await img.jpeg({ quality: 92 }).toFile(tmp);
      else if (fmt === 'png') await img.png().toFile(tmp);
      else if (fmt === 'webp') await img.webp({ quality: 92 }).toFile(tmp);
      else await img.png().toFile(tmp);
      await fsp.rename(tmp, src);
      const m = await sharp(src).metadata().catch(() => null);
      if (m) { f.width = m.width; f.height = m.height; }
      await fsp.unlink(path.join(THUMBS_DIR, f.id + '.webp')).catch(() => {});
      f.customThumb = false;
      await makeThumb(f);
      await fsp.unlink(path.join(PREVIEWS_DIR, f.id + '.webp')).catch(() => {});
      saveState();
      return json(res, { ok: true, file: f });
    } catch (e) { return json(res, { error: e.message }, 500); }
  }

  // ---- 文件去重（dedup 插件）：扫描重复组 / 合并（保留其一，其余永久删除并归并元数据） / 忽略组 ----
  if (p === '/api/dedup/scan' && method === 'POST') {
    return json(res, await mcpCallTool('find_duplicates', {}));
  }
  if (p === '/api/dedup/merge' && method === 'POST') {
    const b = await readBody(req);
    return json(res, await mcpCallTool('merge_duplicates', { keep_id: b.keepId, remove_ids: b.removeIds }));
  }
  if (p === '/api/dedup/ignore' && method === 'POST') {
    const b = await readBody(req);
    return json(res, await mcpCallTool('ignore_duplicates', { key: b.key, reset: !!b.reset }));
  }

  // ---- 音频：把内嵌封面设为缩略图（"首选封面作为音频缩略图"） ----
  const mAudCov = p.match(/^\/api\/file\/([\w-]+)\/audio-cover$/);
  if (mAudCov && method === 'POST') {
    const f = state.files.find(x => x.id === mAudCov[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    const src = absPathOf(f);
    const outPng = path.join(APPDATA, 'audio-cover-' + f.id + '.png');
    try {
      if (ffmpegPath) await runBin(ffmpegPath, ['-y', '-i', src, '-map', '0:v', '-frames:v', '1', outPng]);
      if (!fs.existsSync(outPng) || fs.statSync(outPng).size === 0) {
        return json(res, { error: '该音频没有内嵌封面' }, 400);
      }
      const thumbPath = path.join(THUMBS_DIR, f.id + '.webp');
      await sharp(outPng).resize(400, 400, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toFile(thumbPath);
      fsp.unlink(outPng).catch(() => {});
      f.customThumb = true;
      saveState();
      return json(res, { ok: true });
    } catch (e) {
      fsp.unlink(outPng).catch(() => {});
      return json(res, { error: '该音频没有内嵌封面' }, 400);
    }
  }

  if (p === '/api/openapi.json' && method === 'GET') {
    return json(res, {
      openapi: '3.0.3',
      info: { title: 'Chui HTTP API', version: '1.0', description: '本机脚本和工具可通过 API URL 和 API Key 访问 Chui。请在请求头加 Authorization: Bearer <API Key> 或 X-API-Key: <API Key>。由 HTTP API 和 MCP 服务共用。' },
      servers: [{ url: `http://127.0.0.1:${PORT}/api` }],
      components: { securitySchemes: { apiKeyAuth: { type: 'http', scheme: 'bearer' } } },
      security: [{ apiKeyAuth: [] }],
      paths: {
        '/state': { get: { summary: '获取资料库状态（文件/文件夹/标签/看板/设置）' } },
        '/search': { get: { summary: '全文搜索（?q=关键字&field=all|filename|tag，倒排索引+BM25）' } },
        '/color-search': { get: { summary: '颜色相似搜索（?hex=RRGGBB&tolerance=80，按主色距离升序）' } },
        '/file/{id}': { get: { summary: '获取文件详情' }, patch: { summary: '更新文件（name/note/rating/color/tags/favorite/hidden/folderId/url/copyright）' }, delete: { summary: '永久删除文件（连同磁盘文件）' } },
        '/file/{id}/copy': { post: { summary: '复制文件（生成「副本 -」副本入库，body {folderId} 可指定目标文件夹）' } },
        '/file/{id}/trash': { post: { summary: '移入废纸篓（可恢复）' } },
        '/file/{id}/restore': { post: { summary: '从废纸篓恢复' } },
        '/file/{id}/viewed': { post: { summary: '记录浏览时间（最近浏览）' } },
        '/file/{id}/thumb': { post: { summary: '设置自定义缩略图（上传图片字节）' }, delete: { summary: '移除自定义缩略图并恢复默认缩略图' } },
        '/file/{id}/thumb/rebuild': { post: { summary: '重制该文件缩略图' } },
        '/file/{id}/exif': { get: { summary: '获取 EXIF 拍摄参数' } },
        '/file/{id}/media-info': { get: { summary: '获取媒体信息（时长/码率/编码/分辨率）' } },
        '/file/{id}/transform': { post: { summary: '图片变换（rotate/flip/flop/brightness）并重建缩略图' } },
        '/file/{id}/audio-cover': { post: { summary: '把音频内嵌封面设为缩略图' } },
        '/file/{id}/text': { get: { summary: '读取文本内容（?enc=utf-8|gbk，默认 utf-8）' }, post: { summary: '保存文本内容（Markdown 编辑器/文本编辑器）' } },
        '/file/{id}/share': { post: { summary: '共享/取消共享文件（body {shared}，共享后局域网可编辑保存、不可删除）' } },
        '/folders/{id}/share': { post: { summary: '共享/取消共享文件夹（含子树，body {shared}）' } },
        '/raw/{id}': { get: { summary: '下载/读取原始文件（支持 Range）' } },
        '/preview/{id}': { get: { summary: '获取转码预览（psd/tif/heic/wma/ts 等浏览器不支持的格式自动转 webp/png/mp3/mp4）' } },
        '/thumb/{id}': { get: { summary: '获取缩略图 webp（无缓存自动生成）' } },
        '/fileicon/{id}': { get: { summary: '获取 Windows 系统文件类型图标 PNG' } },
        '/batch': { post: { summary: '批量操作（?action=delete/trash/restore/favorite/unfavorite/rating/color/addTag/removeTag/move）' } },
        '/import': { post: { summary: '按磁盘路径导入文件/文件夹（body {paths,folderId}，复制入库、源文件保留）' } },
        '/upload': { post: { summary: '上传文件（原始字节入库）' } },
        '/eagle-import': { post: { summary: 'Eagle 素材库整体导入（保留名称和标签）' } },
        '/open': { post: { summary: '用系统默认程序打开文件' } },
        '/reveal': { post: { summary: '在资源管理器中定位文件' } },
        '/open-local': { post: { summary: '在资源管理器打开本地路径/文件（body {path}）' } },
        '/pick-folder': { post: { summary: '弹出系统目录选择对话框' } },
        '/fs-dirs': { post: { summary: '列出目录树（目录选择器用）' } },
        '/fs/list': { get: { summary: '浏览磁盘目录（导入用，?path=）' } },
        '/folders': { post: { summary: '创建文件夹' } },
        '/folders/reorder': { post: { summary: '文件夹同级换序' } },
        '/folders/{id}': { patch: { summary: '更新文件夹（名称/图标/父级等）' }, delete: { summary: '删除文件夹' } },
        '/tags': { post: { summary: '创建标签' } },
        '/tags/{id}': { patch: { summary: '更新标签（name/color/groupId）' }, delete: { summary: '删除标签' } },
        '/tags/merge': { post: { summary: '合并多个标签到目标标签' } },
        '/tagGroups': { post: { summary: '创建标签组' } },
        '/tagGroups/{id}': { patch: { summary: '更新标签组（name/color）' }, delete: { summary: '删除标签组（组内标签移入未分类）' } },
        '/tagGroups/reorder': { post: { summary: '标签组换序' } },
        '/boards': { post: { summary: '创建看板（智能分组）' } },
        '/boards/{id}': { patch: { summary: '更新看板（名称/筛选条件/置顶等）' }, delete: { summary: '删除看板（含子看板）' } },
        '/boards/{id}/entries': { post: { summary: '看板手动条目添加/移除' } },
        '/boards/match': { post: { summary: '按看板筛选条件试算匹配条目' } },
        '/trash/empty': { post: { summary: '清空废纸篓（永久删除；/trash/delete-all 为别名）' } },
        '/trash/restore-all': { post: { summary: '恢复废纸篓全部条目' } },
        '/recent/clear': { post: { summary: '清空最近浏览记录' } },
        '/cache-stats': { get: { summary: '缓存统计（缩略图/预览占用）' } },
        '/cache/clear': { post: { summary: '清理缓存' } },
        '/duplicates': { get: { summary: '扫描重复文件（大小+MD5 分组）' } },
        '/duplicates/ignore': { post: { summary: '忽略/重置重复分组' } },
        '/duplicates/merge': { post: { summary: '合并重复文件（保留一个，标注合并）' } },
        '/backup': { get: { summary: '导出资料库备份 JSON' } },
        '/restore': { post: { summary: '从备份 JSON 恢复资料库（整体覆盖）' } },
        '/thumbs/rebuild': { post: { summary: '重建全部缩略图' } },
        '/libraries': { get: { summary: '列出资源库' }, post: { summary: '创建资源库' } },
        '/libraries/{id}': { patch: { summary: '重命名资源库' }, delete: { summary: '从列表移除资源库（不删磁盘源文件）' } },
        '/libraries/open': { post: { summary: '打开磁盘上的库文件夹并切换（body {location}）' } },
        '/library/switch': { post: { summary: '切换当前资源库' } },
        '/library/rebuild': { post: { summary: '重建当前库（磁盘扫描，保留标注）' } },
        '/settings': { get: { summary: '获取设置（含 API Key、MCP/网络开关）' }, post: { summary: '保存设置' } },
        '/network': { get: { summary: '局域网访问信息（开关与访问地址）' } },
        '/plugins': { get: { summary: '列出插件' }, post: { summary: '启用/停用/安装/卸载插件' } },
        '/docx/{id}': { get: { summary: '提取 DOCX 文本' } },
        '/epub/{id}': { get: { summary: '解析 EPUB 电子书章节' } },
        '/pptx/{id}': { get: { summary: '提取 PPTX 幻灯片文本' } },
        '/xlsx/{id}': { get: { summary: '提取 XLSX 表格数据' } },
        '/hdri/{id}': { get: { summary: 'HDR/EXR/Radiance 环境贴图预览（?exposure=曝光）' } },
        '/model3d/convert': { get: { summary: '3D 转换预览：STEP/IGES/3MF/OBJ 经 solidcraft-cli 转 STL 网格（?id=条目id，返回产物 URL）' } },
        '/model3d/model/{id}': { get: { summary: '获取 3D 转换产物（STL 网格）' } },
        '/pdf/page/{id}/{page}': { get: { summary: 'PDF 按页渲染 PNG（pdfcraft-cli，?dpi=96）' } },
        '/font/install': { post: { summary: '安装字体（body {id}，TTF/OTF/TTC/OTC，用户级）' } },
        '/font/uninstall': { post: { summary: '卸载字体（body {id}）' } },
        '/font/list': { get: { summary: '列出已安装的用户字体' } },
        '/convert': { post: { summary: '批量转换文件格式和尺寸' } },
        '/compress': { post: { summary: '批量压缩所选图片' } },
        '/rename': { post: { summary: '批量重命名文件和文件夹' } },
        '/smart/apply': { post: { summary: '应用智能生成的元信息（智能管理）' } },
        '/ai/settings': { get: { summary: '获取智能 AI 设置' }, post: { summary: '保存智能 AI 设置' } },
        '/mcp/info': { get: { summary: 'MCP 服务信息（endpoint/apiKey/enabled）' } },
        '/mcp/skill': { get: { summary: 'MCP 技能说明文档（SKILL.md）' } },
        '/openapi.json': { get: { summary: '本接口文档' } }
      }
    });
  }

  // ---- 文本读写（文本编辑器 / Markdown 编辑器） ----
  const mText = p.match(/^\/api\/file\/([\w-]+)\/text$/);
  if (mText && method === 'GET') {
    const f = state.files.find(x => x.id === mText[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    const buf = await fsp.readFile(absPathOf(f));
    // 自动识别 BOM
    let enc = q.get('enc') || '';
    if (!enc && buf.length > 1 && buf[0] === 0xFF && buf[1] === 0xFE) enc = 'utf-16';
    return json(res, { ok: true, content: decodeText(buf, enc || 'utf-8'), encoding: enc || 'utf-8' });
  }
  if (mText && method === 'POST') {
    const f = state.files.find(x => x.id === mText[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    const b = await readBody(req);
    const abs = absPathOf(f);
    await writeTextFile(abs, String(b.content ?? ''), b.encoding || 'utf-8');
    const st = await fsp.stat(abs);
    f.size = st.size; f.mtime = st.mtimeMs;
    saveState();
    return json(res, { ok: true, size: f.size });
  }

  // ---- 共享设置（仅主机）：共享后局域网用户可编辑保存（文本内容），删除始终禁止 ----
  const mShare = p.match(/^\/api\/file\/([\w-]+)\/share$/);
  if (mShare && method === 'POST') {
    if (!local && !hdrKey) return json(res, { error: '共享设置仅主机可操作' }, 403);
    const f = state.files.find(x => x.id === mShare[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    const b = await readBody(req);
    f.shared = !!b.shared;
    saveState();
    return json(res, { ok: true, shared: f.shared });
  }
  const mFShare = p.match(/^\/api\/folders\/([\w-]+)\/share$/);
  if (mFShare && method === 'POST') {
    if (!local && !hdrKey) return json(res, { error: '共享设置仅主机可操作' }, 403);
    const fd = state.folders.find(x => x.id === mFShare[1]);
    if (!fd) return json(res, { error: 'not found' }, 404);
    const b = await readBody(req);
    fd.shared = !!b.shared;
    saveState();
    return json(res, { ok: true, shared: fd.shared });
  }

  // ---- EPUB 电子书预览 ----
  const mEpub = p.match(/^\/api\/epub\/([\w-]+)$/);
  if (mEpub && method === 'GET') {
    const f = state.files.find(x => x.id === mEpub[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    if (!state.settings.plugins.epub) return json(res, { error: 'EPUB 预览插件已停用' }, 400);
    try { return json(res, Object.assign({ ok: true }, await extractEpub(absPathOf(f)))); }
    catch (e) { return json(res, { error: e.message }, 500); }
  }

  // ---- PPTX / PPT 预览（幻灯片图片真渲染 + 文本兜底） ----
  const mPptx = p.match(/^\/api\/pptx\/([\w-]+)$/);
  if (mPptx && method === 'GET') {
    const f = state.files.find(x => x.id === mPptx[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    if (!state.settings.plugins.pptxview) return json(res, { error: 'PPTX 预览插件已停用' }, 400);
    try {
      // 文本抽取（旧 .ppt 二进制抽不了 → 空数组）；幻灯片图片经 PowerPoint COM 导出（失败则只剩文本）
      const texts = await extractPptx(absPathOf(f)).catch(() => []);
      const names = await ensurePptSlides(f).catch(() => []);
      const slides = names.length
        ? names.map((n, i) => ({ index: i + 1, img: `/api/pptx/${f.id}/slide/${i + 1}`, texts: (texts[i] && texts[i].texts) || [] }))
        : texts.map(t => ({ index: t.index, texts: t.texts }));
      return json(res, { ok: true, slides });
    } catch (e) { return json(res, { error: e.message }, 500); }
  }
  const mPptSlide = p.match(/^\/api\/pptx\/([\w-]+)\/slide\/(\d+)$/);
  if (mPptSlide && method === 'GET') {
    const f = state.files.find(x => x.id === mPptSlide[1]);
    if (!f) { res.writeHead(404); return res.end(); }
    const fp = path.join(PREVIEWS_DIR, f.id + '.pptslides', 'slide_' + String(+mPptSlide[2]).padStart(3, '0') + '.png');
    if (!fs.existsSync(fp)) await ensurePptSlides(f).catch(() => {});
    if (fs.existsSync(fp)) return serveFile(res, fp, 'image/png', req);
    res.writeHead(404); return res.end();
  }

  // ---- Office 文档页预览（ApexDesk 转 PDF 后逐页出图：docx/odt/ods/odp/rtf/wps…） ----
  const mDoc = p.match(/^\/api\/docview\/([\w-]+)$/);
  if (mDoc && method === 'GET') {
    const f = state.files.find(x => x.id === mDoc[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    try {
      const pdf = await ensureDocPdf(f);
      const pages = await pdfPageCount(pdf);
      return json(res, { ok: true, pages, pageUrl: `/api/docview/${f.id}/page/` });
    } catch (e) { return json(res, { error: e.message }, 500); }
  }
  const mDocPg = p.match(/^\/api\/docview\/([\w-]+)\/page\/(\d+)$/);
  if (mDocPg && method === 'GET') {
    const f = state.files.find(x => x.id === mDocPg[1]);
    if (!f) { res.writeHead(404); return res.end(); }
    const out = await ensureDocPagePng(f, +mDocPg[2]).catch(() => null);
    if (out) return serveFile(res, out, 'image/png', req);
    res.writeHead(404); return res.end();
  }

  // ---- XLSX 预览 ----
  const mXlsx = p.match(/^\/api\/xlsx\/([\w-]+)$/);
  if (mXlsx && method === 'GET') {
    const f = state.files.find(x => x.id === mXlsx[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    if (!state.settings.plugins.xlsxview) return json(res, { error: 'XLSX 预览插件已停用' }, 400);
    try { return json(res, { ok: true, sheets: await extractXlsx(absPathOf(f)) }); }
    catch (e) { return json(res, { error: e.message }, 500); }
  }

  // ---- 压缩包查看（archive-viewer：列目录 / 流式读单文件 / 解压到指定路径，全程不落盘） ----
  const mArcList = p.match(/^\/api\/archive\/list\/([\w-]+)$/);
  if (mArcList && method === 'GET') {
    const f = state.files.find(x => x.id === mArcList[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    if (state.settings.plugins.archiveview === false) return json(res, { error: '压缩包查看插件已停用' }, 400);
    const miss = z7Missing();
    if (miss) return json(res, { error: miss }, 500);
    try {
      const r = await archiveList(f.name, absPathOf(f));
      return json(res, Object.assign({ ok: true, name: f.name }, r));
    } catch (e) { return json(res, { error: e.message }, 500); }
  }
  const mArcEntry = p.match(/^\/api\/archive\/entry\/([\w-]+)$/);
  if (mArcEntry && method === 'GET') {
    const f = state.files.find(x => x.id === mArcEntry[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    if (state.settings.plugins.archiveview === false) return json(res, { error: '压缩包查看插件已停用' }, 400);
    const miss = z7Missing();
    if (miss) return json(res, { error: miss }, 500);
    const entry = q.get('e') || '';
    if (!entry || entry.length > 2048) return json(res, { error: '条目参数无效' }, 400);
    // 条目名不落盘只做转发；防御性拒绝绝对路径/上跳/控制字符（压缩包内恶意名）
    if (/^([a-z]:|\/|\\\\)/i.test(entry) || /(^|\/)\.\.(\/|$)/.test(entry) || /[\r\n\0]/.test(entry)) {
      return json(res, { error: '条目路径不安全' }, 400);
    }
    const base = entry.split('/').pop();
    const mime = MIME['.' + (base.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';
    archiveEntryStream(f.name, absPathOf(f), entry, res, mime, q.get('dl') ? base : '');
    return;
  }
  if (p === '/api/archive/extract' && method === 'POST') {
    const b = await readBody(req);
    const f = state.files.find(x => x.id === b.id);
    if (!f) return json(res, { error: 'not found' }, 404);
    const miss = z7Missing();
    if (miss) return json(res, { error: miss }, 500);
    const dest = String(b.dest || '').trim();
    // 解压路径：盘符绝对路径或 UNC（\\server\share），允许局域网把包解到其它电脑的共享目录
    const isAbs = /^[a-z]:[\\/]/i.test(dest) || /^[\\/]{2}[^\\/]+[\\/][^\\/]/.test(dest);
    if (!isAbs || /[\r\n\0]/.test(dest)) return json(res, { error: '解压路径须是绝对路径（如 D:\\解压 或 \\\\电脑\\共享\\目录）' }, 400);
    if (!fs.existsSync(path.dirname(dest)) && !fs.existsSync(dest)) {
      // 根目录/UNC 共享根不允许递归乱建：只允许新建末级目录，父目录必须已存在
      return json(res, { error: '解压路径的上级目录不存在，请先创建' }, 400);
    }
    const entries = Array.isArray(b.entries) ? b.entries : [];
    try {
      await archiveExtractTo(f.name, absPathOf(f), dest, entries);
      return json(res, { ok: true, dest });
    } catch (e) { return json(res, { error: e.message }, 500); }
  }

  // ---- HDRI 预览（HDR / EXR / Radiance 环境贴图，带曝光控制） ----
  const mHdri = p.match(/^\/api\/hdri\/([\w-]+)$/);
  if (mHdri && method === 'GET') {
    const f = state.files.find(x => x.id === mHdri[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    if (!state.settings.plugins.hdri) return json(res, { error: 'HDRI 预览插件已停用' }, 400);
    const exposure = Math.max(0.1, Math.min(8, +q.get('exposure') || 1));
    const base = path.join(PREVIEWS_DIR, f.id + '.hdri.png');
    try {
      if (!fs.existsSync(base) || fs.statSync(base).size === 0) {
        const src = absPathOf(f);
        let made = false;
        const tmp = base + '.tmp.png';
        try { await sharp(src, { density: 96 }).png().toFile(tmp); made = true; } catch {}
        if (!made && fs.existsSync(IM_CONVERT)) {
          try { await runBin(IM_CONVERT, [src + '[0]', '-auto-gamma', tmp]); made = fs.existsSync(tmp) && fs.statSync(tmp).size > 0; } catch {}
        }
        if (!made && ffmpegPath) {
          try { await runBin(ffmpegPath, ['-y', '-i', src, '-frames:v', '1', tmp]); made = fs.existsSync(tmp) && fs.statSync(tmp).size > 0; } catch {}
        }
        if (!made) return json(res, { error: '无法解码该环境贴图' }, 500);
        await fsp.rename(tmp, base).catch(async () => { await fsp.copyFile(tmp, base).catch(() => {}); await fsp.unlink(tmp).catch(() => {}); });
      }
      const out = await sharp(base).modulate({ brightness: exposure }).jpeg({ quality: 86 }).toBuffer();
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      return res.end(out);
    } catch (e) { return json(res, { error: e.message }, 500); }
  }

  // ---- 3D 转换预览：SLDPRT/SLDASM 经 SolidWorks COM 转 STEP；STEP/IGES/3MF 经 solidcraft-cli 转网格（glTF，CLI 不支持时降级 STL）----
  if (p === '/api/model3d/convert' && method === 'GET') {
    const f = state.files.find(x => x.id === q.get('id'));
    if (!f) return json(res, { error: 'not found' }, 404);
    if (state.settings.plugins.model3d === false) return json(res, { error: '3D 模型预览插件已停用' }, 400);
    try {
      if (SW_EXTS.has((f.ext || '').toLowerCase())) {
        const r = await convertEntrySld(f);
        return json(res, { ok: true, id: f.id, format: r.format, cached: r.cached, url: `/api/model3d/model/${f.id}/${f.id}.step` });
      }
      const r = await convertEntryModel3d(f);
      return json(res, {
        ok: true, id: f.id, format: r.format, cached: r.cached, url: '/api/model3d/model/' + f.id,
        note: r.format === 'gltf' ? undefined : 'solidcraft-cli 0.30.1 不支持 glTF 导出，已降级为 STL 网格（three.js STLLoader 可直接加载）'
      });
    } catch (e) { return json(res, { error: e.message }, 500); }
  }
  const m3m = p.match(/^\/api\/model3d\/model\/([\w-]+)(?:\/[^/]+)?$/);
  if (m3m && method === 'GET') {
    // 可选文件名后缀段（/api/model3d/model/:id/:fname）：仅为 3d-viewer（o3dv）按扩展名识别格式服务，忽略后缀
    const f = state.files.find(x => x.id === m3m[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    for (const [fmt, mime] of [['gltf', 'model/gltf+json'], ['stl', 'model/stl'], ['step', 'model/step']]) {
      const fp = path.join(PREVIEWS_DIR, f.id + '.' + fmt);
      if (fs.existsSync(fp) && fs.statSync(fp).size > 0) {
        return serveFile(res, fp, mime, req);
      }
    }
    return json(res, { error: '尚未转换，请先调用 /api/model3d/convert' }, 404);
  }
  // ---- PDF 按页渲染：pdfcraft-cli render → 缓存 PNG，支持 ?dpi= ----
  const mpp = p.match(/^\/api\/pdf\/page\/([\w-]+)\/(\d+)$/);
  if (mpp && method === 'GET') {
    const f = state.files.find(x => x.id === mpp[1]);
    if (!f) return json(res, { error: 'not found' }, 404);
    const page = parseInt(mpp[2], 10) || 1;
    const dpi = Math.max(24, Math.min(300, +q.get('dpi') || 96));
    const outPng = path.join(PREVIEWS_DIR, f.id + '.p' + page + (dpi !== 96 ? '.d' + dpi : '') + '.png');
    if (!(fs.existsSync(outPng) && fs.statSync(outPng).size > 0)) {
      if (!(await pdfRenderPage(absPathOf(f), page, dpi, outPng))) {
        return json(res, { error: 'PDF 渲染失败（pdfcraft-cli 不可用或渲染出错）' }, 500);
      }
    }
    return serveFile(res, outPng, 'image/png', req);
  }

  // ---- 字体预览插件：安装 / 卸载 / 列表（用户级安装，无需管理员） ----
  if (p === '/api/font/list' && method === 'GET') {
    const r = await new Promise(resolve => {
      let out = '';
      const pr = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts' | Select-Object -Property * -ExcludeProperty PS* | Format-List"], { windowsHide: true });
      pr.stdout.on('data', d => out += d);
      pr.on('close', () => resolve(out));
      pr.on('error', () => resolve(''));
    });
    const fonts = [];
    for (const line of r.split(/\r?\n/)) {
      const m = line.match(/^(.+?)\s*:\s*(.+)$/);
      if (m && /\.(ttf|otf|ttc|otc)"/i.test(m[2]) || (m && /\.(ttf|otf|ttc|otc)$/i.test(m[2].trim()))) {
        fonts.push({ name: m[1].trim(), path: m[2].trim().replace(/^"|"$/g, '') });
      }
    }
    return json(res, { ok: true, fonts });
  }
  const mFontInst = p.match(/^\/api\/font\/(install|uninstall)$/);
  if (mFontInst && method === 'POST') {
    const b = await readBody(req);
    const f = state.files.find(x => x.id === b.id);
    if (!f) return json(res, { error: 'not found' }, 404);
    const src = absPathOf(f);
    const fontDir = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Windows', 'Fonts');
    const dst = path.join(fontDir, f.name);
    const regName = path.basename(f.name, path.extname(f.name)) + ` (${({ ttf: 'TrueType', ttc: 'TrueType', otf: 'OpenType', otc: 'OpenType' })[(f.ext || '').toLowerCase()] || 'TrueType'})`;
    if (mFontInst[1] === 'install') {
      try {
        fs.mkdirSync(fontDir, { recursive: true });
        await fsp.copyFile(src, dst);
        await runBin('reg', ['add', 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts', '/v', regName, '/t', 'REG_SZ', '/d', dst, '/f']);
        return json(res, { ok: true, installed: true, path: dst });
      } catch (e) { return json(res, { error: '安装失败：' + e.message }, 500); }
    } else {
      try {
        await runBin('reg', ['delete', 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts', '/v', regName, '/f']);
        await fsp.unlink(dst).catch(() => {});
        return json(res, { ok: true, uninstalled: true });
      } catch (e) { return json(res, { error: '卸载失败：' + e.message }, 500); }
    }
  }

  // ---- 格式转换插件：批量转换文件格式和尺寸 ----
  if (p === '/api/convert' && method === 'POST') {
    const b = await readBody(req);
    if (!sharp) return json(res, { error: '图片处理组件不可用' }, 500);
    const fmt = String(b.format || 'jpg').toLowerCase();
    const done = [], failed = [];
    for (const id of (b.ids || [])) {
      const f = state.files.find(x => x.id === id);
      if (!f || f.type !== 'image') { failed.push(id); continue; }
      try {
        let img = sharp(absPathOf(f), { density: 96 }).rotate();
        if (b.width || b.height) img = img.resize(+b.width || null, +b.height || null, { fit: 'inside', withoutEnlargement: true });
        const base = f.name.replace(/\.[^.]+$/, '');
        const srcDir = path.dirname(f.path);
        let rel = path.join(srcDir, `${base}.${fmt}`), n = 1;
        while (fs.existsSync(path.join(FILES_DIR, rel))) rel = path.join(srcDir, `(${n++}) ${base}.${fmt}`);
        const outAbs = path.join(FILES_DIR, rel);
        try { fs.mkdirSync(path.dirname(outAbs), { recursive: true }); } catch {}
        if (fmt === 'jpg' || fmt === 'jpeg') await img.jpeg({ quality: +(b.quality) || 92 }).toFile(outAbs);
        else if (fmt === 'png') await img.png().toFile(outAbs);
        else if (fmt === 'webp') await img.webp({ quality: +(b.quality) || 90 }).toFile(outAbs);
        else { failed.push(id); continue; }
        const st = await fsp.stat(outAbs);
        const nf = {
          id: uid() + uid(), name: path.basename(rel), path: rel, ext: fmt === 'jpeg' ? 'jpg' : fmt, type: 'image',
          size: st.size, width: null, height: null, mtime: st.mtimeMs, dominant: f.dominant, palette: f.palette,
          importedAt: Date.now(), rating: 0, color: null, tags: (f.tags || []).slice(), favorite: false,
          folderId: f.folderId, note: '', trashed: false, trashedAt: null, viewedAt: null, hidden: false, customThumb: false
        };
        const md = await sharp(outAbs).metadata().catch(() => null);
        if (md) { nf.width = md.width; nf.height = md.height; }
        state.files.push(nf);
        makeThumb(nf);
        done.push(nf.id);
      } catch { failed.push(id); }
    }
    saveState();
    return json(res, { ok: true, converted: done.length, ids: done, failed });
  }

  // ---- 图片压缩插件：批量压缩所选图片（原地重编码） ----
  if (p === '/api/compress' && method === 'POST') {
    const b = await readBody(req);
    if (!sharp) return json(res, { error: '图片处理组件不可用' }, 500);
    const quality = Math.max(20, Math.min(100, +b.quality || 75));
    let before = 0, after = 0; const done = [], failed = [];
    for (const id of (b.ids || [])) {
      const f = state.files.find(x => x.id === id);
      if (!f || f.type !== 'image') { failed.push(id); continue; }
      try {
        const abs = absPathOf(f);
        before += f.size;
        const tmp = abs + '.cmp.tmp';
        const fmt = (f.ext || '').toLowerCase();
        let img = sharp(abs, { density: 96 }).rotate();
        if (fmt === 'png') await img.png({ compressionLevel: 9, palette: true }).toFile(tmp);
        else if (fmt === 'webp') await img.webp({ quality }).toFile(tmp);
        else await img.jpeg({ quality, mozjpeg: true }).toFile(tmp);
        const st = await fsp.stat(tmp);
        if (st.size >= f.size) { await fsp.unlink(tmp); after += f.size; done.push(id); continue; }
        await fsp.rename(tmp, abs);
        f.size = st.size; f.mtime = st.mtimeMs;
        after += st.size;
        await fsp.unlink(path.join(THUMBS_DIR, f.id + '.webp')).catch(() => {});
        f.customThumb = false;
        await makeThumb(f);
        done.push(id);
      } catch { failed.push(id); }
    }
    saveState();
    return json(res, { ok: true, compressed: done.length, before, after, saved: Math.max(0, before - after), failed });
  }

  // ---- 重命名插件：批量重命名文件和文件夹 ----
  if (p === '/api/rename' && method === 'POST') {
    const b = await readBody(req);
    const ids = Array.isArray(b.ids) ? b.ids : [];
    const find = String(b.find ?? ''), replace = String(b.replace ?? '');
    const prefix = String(b.prefix ?? ''), suffix = String(b.suffix ?? '');
    const numbering = !!b.numbering, startN = +b.start || 1, digits = Math.max(1, Math.min(6, +b.digits || 3));
    let idx = startN, renamed = 0;
    for (const id of ids) {
      const f = state.files.find(x => x.id === id);
      const folder = f ? null : state.folders.find(x => x.id === id);
      const target = f || folder;
      if (!target) continue;
      let name = target.name;
      if (find) name = name.split(find).join(replace);
      else {
        const ext = f ? '.' + (f.ext || '') : '';
        let stem = f ? name.slice(0, name.length - ext.length) : name;
        stem = prefix + stem + suffix + (numbering ? ' ' + String(idx).padStart(digits, '0') : '');
        name = stem + ext;
      }
      name = name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 180) || target.name;
      idx++;
      if (name === target.name) continue;
      if (f) {
        if (isLinkEntry(f)) { f.name = name; f.ext = (path.extname(name).slice(1) || '').toLowerCase(); f.type = typeOf(f.ext); renamed++; continue; }   // 链接条目：只改连接显示名，不动源文件
        const oldPath = absPathOf(f);
        const newRel = f.path.replace(/[^/\\]*$/, name);
        try { await fsp.rename(oldPath, path.join(FILES_DIR, newRel)); f.path = newRel; f.name = name; f.ext = (path.extname(name).slice(1) || '').toLowerCase(); f.type = typeOf(f.ext); renamed++; } catch {}
      } else {
        const oldRel = folderRelPath(folder.id);
        folder.name = name;
        if (LIB_MODE === 'standard' && oldRel && scopeOf(folder) === 'local') {   // 网络命名空间文件夹：只改索引显示名
          try { fs.renameSync(path.join(FILES_DIR, oldRel), path.join(FILES_DIR, folderRelPath(folder.id))); } catch {}
        }
        renamed++;
      }
    }
    saveState();
    return json(res, { ok: true, renamed });
  }

  // ---- 文件去重插件：合并重复文件（保留一个，合并标注，删除其余） ----
  if (p === '/api/duplicates/merge' && method === 'POST') {
    const b = await readBody(req);
    const keep = state.files.find(x => x.id === b.keepId);
    const removes = (b.removeIds || []).map(id => state.files.find(x => x.id === id)).filter(Boolean);
    if (!keep || !removes.length) return json(res, { error: '参数不完整' }, 400);
    for (const r of removes) {
      for (const t of (r.tags || [])) if (!keep.tags.includes(t)) keep.tags.push(t);
      keep.rating = Math.max(keep.rating || 0, r.rating || 0);
      if (r.favorite) keep.favorite = true;
      if (!keep.note && r.note) keep.note = r.note;
      if (!keep.customThumb && r.customThumb) {
        try { await fsp.copyFile(path.join(THUMBS_DIR, r.id + '.webp'), path.join(THUMBS_DIR, keep.id + '.webp')); keep.customThumb = true; } catch {}
      }
      await purgeFileOnDisk(r);
      state.files = state.files.filter(x => x.id !== r.id);
    }
    saveState();
    return json(res, { ok: true, kept: keep.id, merged: removes.length });
  }

  // ---- 智能管理插件：应用智能生成的元信息（支持 task 分功能：tag/describe/name/rename/analyze/text/vision）----
  // （共用助手 renameEntryOnDisk / nameTagAppendOnDisk 定义在文件后部）
  if (p === '/api/smart/apply' && method === 'POST') {
    const b = await readBody(req);
    const ai = state.settings.ai || {};
    const task = String(b.task || '');   // 空 = 旧口径（本地标签 + AI/本地描述一次落齐）
    // 有效渠道参数：apiBase/apiKey/model 可整体覆盖，否则按 service 取 serviceBases/serviceKeys（'cloud' 视同 'zhipu'）
    const aiSvc = ai.service === 'cloud' ? 'zhipu' : (ai.service || '');
    const aiBase = String(ai.apiBase || (ai.serviceBases && ai.serviceBases[aiSvc]) || (aiSvc === 'zhipu' ? 'https://open.bigmodel.cn/api/paas/v4' : '')).replace(/\/$/, '');
    const aiKey = ai.apiKey || (ai.serviceKeys && ai.serviceKeys[aiSvc]) || '';
    const aiModel = ai.model || 'GLM-4V-Flash';
    // 各功能默认提示词（「偏好设置 → 智能」里可自定义覆盖 tag/rename/describe/vision）
    const TASK_DEF = {
      tag: { pk: 'tag', def: '为这个素材生成 3-6 个简短的中文标签，用逗号分隔，只输出标签：' },
      describe: { pk: 'describe', def: '为这个素材生成一句简短的中文描述，只输出描述：' },
      name: { pk: 'rename', def: '为这个素材起一个简短的中文名称（不含扩展名），只输出名称：' },
      rename: { pk: 'rename', def: '根据素材内容重新起一个简短的中文文件名（不含扩展名），只输出名称：' },
      analyze: { pk: 'describe', def: '分析这个素材的内容，输出简要分析（不超过 80 字）：' },
      text: { pk: 'describe', def: '围绕这个素材生成一段简短介绍文案（不超过 80 字）：' },
      vision: { pk: 'vision', def: '描述这张图片的内容，输出简要说明（不超过 80 字）：' }
    };
    // 调 AI（OpenAI 兼容接口；vision 任务附缩略图给视觉模型）；失败返回 ''
    const aiChat = async (f, def, model) => {
      if (!(ai.enabled && aiBase)) return '';
      const prompt = String((ai.prompts && ai.prompts[def.pk]) || def.def).trim() || def.def;
      const info = `\n文件名：${f.name}，类型：${f.type}，大小：${f.size}字节`;
      let content = prompt + info;
      if (task === 'vision') {
        content = [{ type: 'text', text: prompt + info }];
        try {
          const th = path.join(THUMBS_DIR, f.id + '.webp');
          const src = fs.existsSync(th) && fs.statSync(th).size > 0 ? th : absPathOf(f);
          const st = fs.statSync(src);
          if (st.size < 4 * 1048576) {
            const mime = src.endsWith('.webp') ? 'image/webp' : (MIME['.' + f.ext] || 'image/jpeg');
            content.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${(await fsp.readFile(src)).toString('base64')}` } });
          }
        } catch {}
      }
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 30000);
        const r = await fetch(aiBase + '/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(aiKey ? { Authorization: 'Bearer ' + aiKey } : {}) },
          body: JSON.stringify({ model: model || aiModel, messages: [{ role: 'user', content }] }),
          signal: ctrl.signal
        });
        clearTimeout(timer);
        const j = await r.json();
        return String(j?.choices?.[0]?.message?.content || '').trim();
      } catch { return ''; }
    };
    const results = [];
    const createdTags = [];   // 本次新建的标签对象，随结果返回给前端实时合并进标签库
    for (const id of (b.ids || [])) {
      const f = state.files.find(x => x.id === id);
      if (!f) continue;
      if (task === 'tag') {
        // 智能打标签：优先 AI 生成标签，AI 不可用退回本地规则；挂标签并按库约定联动文件名后缀
        let names = [];
        const aiText = await aiChat(f, TASK_DEF.tag, ai.tasks?.tag?.model);
        if (aiText) names = aiText.split(/[,，、;；\s]+/).map(s => s.trim()).filter(t => t && t.length <= 12).slice(0, 8);
        if (!names.length) {
          const typeNames = { image: '图片', video: '视频', audio: '音频', pdf: 'PDF', doc: '文档', archive: '压缩包', font: '字体', other: '其他' };
          names.push(typeNames[f.type] || '其他');
          if (f.width && f.height) {
            if (f.width > f.height) names.push('横图'); else if (f.height > f.width) names.push('竖图'); else names.push('方图');
            if (f.width * f.height >= 3840 * 2160) names.push('4K+');
          }
          if (f.size > 50 * 1048576) names.push('大文件');
        }
        const added = [];
        for (const t of names) {
          let tag = state.tags.find(x => x.name === t);   // 同名标签直接复用（不限组）
          if (!tag) { tag = { id: 'tag' + uid(), name: t, groupId: 'tg-smart', color: '#34c759' }; state.tags.push(tag); createdTags.push(tag); }
          if (!f.tags.includes(tag.id)) { f.tags.push(tag.id); added.push(t); }
        }
        for (const tname of added) await nameTagAppendOnDisk(f, tname);   // 标签↔文件名联动（与前端同一口径）
        results.push({ id: f.id, tags: added });
      } else if (task === 'describe' || task === 'analyze' || task === 'text' || task === 'vision') {
        let text = await aiChat(f, TASK_DEF[task], ai.tasks?.[task]?.model);
        if (!text && task !== 'vision') {
          const desc = [];
          if (f.width && f.height) desc.push(`分辨率 ${f.width}×${f.height}`);
          if (f.dominant) desc.push(`主色 ${f.dominant}`);
          if (f.mtime) desc.push(`修改于 ${new Date(f.mtime).toLocaleDateString('zh-CN')}`);
          text = desc.join('，');
        }
        if (text) f.note = text;
        results.push({ id: f.id, note: f.note });
      } else if (task === 'name' || task === 'rename') {
        let newName = await aiChat(f, TASK_DEF[task], ai.tasks?.[task]?.model);
        newName = String(newName || '').split('\n')[0].trim().replace(/[\\/:*?"<>|]/g, '_').slice(0, 120);
        if (newName) {
          const dot = f.name.lastIndexOf('.');
          const ext = dot > 0 ? f.name.slice(dot) : '';   // 保留扩展名
          await renameEntryOnDisk(f, newName + ext, true);
        }
        results.push({ id: f.id, name: f.name });
      } else {
        // 旧口径（无 task）：本地智能标签 + AI/本地描述一次落齐
        const typeNames = { image: '图片', video: '视频', audio: '音频', pdf: 'PDF', doc: '文档', archive: '压缩包', font: '字体', other: '其他' };
        const tags = [typeNames[f.type] || '其他'], desc = [];
        if (f.width && f.height) {
          const mp = (f.width * f.height / 1e6).toFixed(1);
          desc.push(`分辨率 ${f.width}×${f.height}（${mp} 百万像素）`);
          if (f.width > f.height) tags.push('横图'); else if (f.height > f.width) tags.push('竖图'); else tags.push('方图');
          if (f.width * f.height >= 3840 * 2160) tags.push('4K+');
        }
        if (f.size > 50 * 1048576) tags.push('大文件');
        if (f.dominant) desc.push(`主色 ${f.dominant}`);
        if (f.mtime) desc.push(`修改于 ${new Date(f.mtime).toLocaleDateString('zh-CN')}`);
        const aiText = await aiChat(f, { pk: 'describe', def: '为这个素材生成一句简短描述和若干标签，用逗号分隔：' }, '');
        f.note = aiText || desc.join('，') || f.note;
        for (const t of tags) {
          let tag = state.tags.find(x => x.name === t && x.groupId === 'tg-smart');
          if (!tag) { tag = { id: 'tag' + uid(), name: t, groupId: 'tg-smart', color: '#34c759' }; state.tags.push(tag); createdTags.push(tag); }
          if (!f.tags.includes(tag.id)) f.tags.push(tag.id);
        }
        results.push({ id: f.id, note: f.note, tags });
      }
    }
    const createdGroups = [];
    if (!state.tagGroups.some(g => g.id === 'tg-smart')) { const g = { id: 'tg-smart', name: '智能生成', color: '#34c759', order: state.tagGroups.length }; state.tagGroups.push(g); createdGroups.push(g); }
    // 每条结果带上最新文件对象：前端拿到即可就地合并显示（标签/描述/新名称），无需刷新页面
    for (const r of results) r.file = state.files.find(f => f.id === r.id) || null;
    saveState();
    return json(res, { ok: true, task: task || 'all', applied: results.length, ids: results.map(x => x.id), results, createdTags, createdGroups });
  }

  // ---- 智能 AI 设置（Ollama / LM Studio / OpenAI 兼容 / 云端占位） ----
  if (p === '/api/ai/settings' && method === 'GET') {
    // 密钥一律脱敏返回（首4 + **** + 末4），不明文出库
    const ai = JSON.parse(JSON.stringify(state.settings.ai || {}));
    ai.apiKey = maskKey(ai.apiKey || '');
    if (ai.serviceKeys) for (const k of Object.keys(ai.serviceKeys)) ai.serviceKeys[k] = maskKey(ai.serviceKeys[k] || '');
    return json(res, { ok: true, ai });
  }
  if (p === '/api/ai/settings' && method === 'POST') {
    const b = await readBody(req);
    const cur = state.settings.ai || {};
    const inc = Object.assign({}, b.ai || b);
    // 含 **** 的提交值 = 前端显示的脱敏值（未改动），保留原密钥；空字符串 = 明确清空
    const keepKey = (v, old) => (typeof v === 'string' && v.includes('****')) ? (old || '') : v;
    if ('apiKey' in inc) inc.apiKey = keepKey(inc.apiKey, cur.apiKey);
    if (inc.serviceKeys) {
      const old = cur.serviceKeys || {};
      inc.serviceKeys = Object.assign({}, old, Object.fromEntries(Object.entries(inc.serviceKeys).map(([k, v]) => [k, keepKey(v, old[k])])));
    }
    state.settings.ai = Object.assign({}, cur, inc);
    saveState();
    const out = JSON.parse(JSON.stringify(state.settings.ai));
    out.apiKey = maskKey(out.apiKey || '');
    if (out.serviceKeys) for (const k of Object.keys(out.serviceKeys)) out.serviceKeys[k] = maskKey(out.serviceKeys[k] || '');
    return json(res, { ok: true, ai: out });
  }
  // ---- 智能 AI 连接测试：用当前渠道参数发一条最小对话，验证 Key/地址/模型可用 ----
  if (p === '/api/ai/test' && method === 'POST') {
    const b = await readBody(req).catch(() => ({}));
    const ai = state.settings.ai || {};
    const svc = String((b && b.service) || (ai.service === 'cloud' ? 'zhipu' : ai.service) || '').trim();
    const base = String((b && b.apiBase) || ai.apiBase || (ai.serviceBases && ai.serviceBases[svc]) || (svc === 'zhipu' ? 'https://open.bigmodel.cn/api/paas/v4' : '')).replace(/\/$/, '');
    // 提交的密钥含 **** = 脱敏显示值，忽略之，用库内原密钥
    const rawKey = String((b && b.apiKey) || '');
    const key = (rawKey.includes('****') ? '' : rawKey) || ai.apiKey || (ai.serviceKeys && ai.serviceKeys[svc]) || '';
    const model = String((b && b.model) || ai.model || (svc === 'zhipu' ? 'GLM-4V-Flash' : '')).trim();
    if (!base) return json(res, { ok: false, error: '未配置 API 地址' });
    if (!model) return json(res, { ok: false, error: '未配置模型名称' });
    try {
      const t0 = Date.now();
      const r = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: '只回复两个字：正常' }], max_tokens: 16 })
      });
      const j = await r.json().catch(() => ({}));
      const m = j && j.choices && j.choices[0] && j.choices[0].message;
      const reply = m ? String(m.content || m.reasoning_content || '').slice(0, 80) : '';
      if (!r.ok || j.error) return json(res, { ok: false, status: r.status, model, error: (j && j.error && (j.error.message || j.error.msg || JSON.stringify(j.error))) || ('HTTP ' + r.status) });
      return json(res, { ok: true, model, ms: Date.now() - t0, reply });
    } catch (e) {
      return json(res, { ok: false, error: e.message });
    }
  }

  // ---- 重建资源库（基于当前文件结构重建，丢失旧标注前需确认） ----
  if (p === '/api/library/rebuild' && method === 'POST') {
    if (LIB_MODE === 'standard') {
      const r = await syncStandardLib();
      // 同步功能扩展：同步网盘（接口留口）与局域网内文件夹的索引数据
      const lanSyncR = await syncLanRoots(false).catch(() => []);
      const cloudSyncR = await syncCloudDrives().catch(() => []);
      return json(res, { ok: true, total: state.files.length, added: r.added, removed: r.removed, lanSync: lanSyncR, cloudSync: cloudSyncR });
    }
    const names = await fsp.readdir(FILES_DIR).catch(() => []);
    const byPath = new Map(state.files.map(x => [x.path, x]));
    const kept = [];
    let added = 0;
    for (const rel of names) {
      const abs = path.join(FILES_DIR, rel);
      const st = await fsp.stat(abs).catch(() => null);
      if (!st || !st.isFile()) continue;
      const old = byPath.get(rel);
      if (old) {
        // 老数据补时长（秒，浮点）
        if ((old.type === 'video' || old.type === 'audio') && old.duration == null) old.duration = await extractDuration(abs);
        kept.push(old); continue;
      }
      const ext = (path.extname(rel).slice(1) || '').toLowerCase();
      const file = {
        id: uid() + uid(), name: rel.replace(/^\(\d+\)\s/, ''), path: rel, ext, type: typeOf(ext),
        size: st.size, width: null, height: null, mtime: st.mtimeMs, dominant: null, palette: null,
        importedAt: Date.now(), rating: 0, color: null, tags: [], favorite: false, folderId: 'root',
        note: '', trashed: false, trashedAt: null, viewedAt: null, hidden: false, customThumb: false
      };
      if (ext === 'ts') {
        try {
          const fd = await fsp.open(abs, 'r');
          const buf = Buffer.alloc(400);
          await fd.read(buf, 0, 400, 0);
          await fd.close();
          if (!(buf[0] === 0x47 && buf[188] === 0x47)) file.type = 'doc';
        } catch {}
      }
      // 新入库的音/视频补时长（秒，浮点）
      if (file.type === 'video' || file.type === 'audio') file.duration = await extractDuration(abs);
      kept.push(file);
      added++;
    }
    state.files = kept;
    for (const f of state.files) makeThumb(f);
    saveState();
    return json(res, { ok: true, total: state.files.length, added });
  }

  // ---- 批量：文件名追加标签后缀（幂等；dry=1 试跑只报不改）----
  // 规则与前端「标签↔文件名同步」一致：每个标签名追加到主文件名后（多个用 _ 分隔），
  // 文件名已含该标签名/已追加过不加，扩展名不动；追加段记入 nameTags（删标签时只摘这些段）。
  if (p === '/api/library/tag-suffix' && method === 'POST') {
    const b = await readBody(req).catch(() => ({}));
    const dry = !!(b && b.dry);
    let renamed = 0, unchanged = 0, failed = 0;
    const samples = [];
    for (const f of state.files) {
      if (f.trashed) continue;
      const tnames = (f.tags || []).map(t => (state.tags.find(x => x.id === t) || {}).name)
        .map(s => String(s || '').trim()).filter(Boolean);
      const nt = Array.isArray(f.nameTags) ? f.nameTags.slice() : [];
      let newName = f.name;
      let changed = false;
      for (const tname of tnames) {
        if (nt.some(x => x.toLowerCase() === tname.toLowerCase())) continue;
        const dot = newName.lastIndexOf('.');
        const base = dot > 0 ? newName.slice(0, dot) : newName;
        const ext = dot > 0 ? newName.slice(dot) : '';
        if (newName.toLowerCase().includes(tname.toLowerCase())) continue;   // 已包含的不加（含后缀，如 pdf/max 类标签）
        nt.push(tname);
        newName = base + '_' + tname + ext;
        changed = true;
      }
      if (!changed) { unchanged++; continue; }
      if (dry) {
        renamed++;
        if (samples.length < 20) samples.push({ from: f.name, to: newName });
        continue;
      }
      // 磁盘改名（同 PATCH 口径：非法字符替换、重名加 (n) 前缀、限定库内）
      const relDir = path.dirname(f.path) === '.' ? '' : path.dirname(f.path);
      let name = String(newName).replace(/[\\/:*?"<>|]/g, '_');
      let dest = safeInside(FILES_DIR, path.join(relDir, name));
      if (dest) {
        if (fs.existsSync(dest)) { name = uniqName(path.dirname(dest), name); dest = path.join(path.dirname(dest), name); }
        try {
          await fsp.rename(absPathOf(f), dest);
          f.path = path.relative(FILES_DIR, dest);
          f.name = name;
          f.nameTags = nt;
          renamed++;
          if (samples.length < 20) samples.push({ from: newName, to: name });
          continue;
        } catch {}
      }
      failed++;
    }
    if (!dry && renamed) saveState();
    return json(res, { ok: true, dry, renamed, unchanged, failed, samples });
  }

  // ---- 批量：回填主色/色板（色盘相似搜索的底数；幂等，只补空缺）----
  if (p === '/api/library/palette-fill' && method === 'POST') {
    let filled = 0, skipped = 0, failed = 0;
    for (const f of state.files) {
      if (f.trashed) continue;
      if (f.type !== 'image' && f.type !== 'video') continue;
      if (f.dominant) { skipped++; continue; }
      if (await ensurePalette(f)) filled++; else failed++;
    }
    saveState();
    return json(res, { ok: true, filled, skipped, failed, total: state.files.length });
  }

  // ---- 批量：回填媒体宽高/时长（get_entry 直接可取；幂等，只补空缺）----
  if (p === '/api/library/media-fill' && method === 'POST') {
    const b = await readBody(req).catch(() => ({}));
    const dry = !!(b && b.dry);
    let filled = 0, skipped = 0, failed = 0;
    const samples = [], failSamples = [];
    for (const f of state.files) {
      if (f.trashed) continue;
      const needDim = (f.type === 'image' || f.type === 'video') && (f.width == null || f.height == null);
      const needDur = (f.type === 'video' || f.type === 'audio') && f.duration == null;
      if (!needDim && !needDur) { skipped++; continue; }
      const abs = absPathOf(f);
      const add = {};
      try {
        if (f.type === 'image') {
          if (needDim) {
            let md = null;
            try { md = await sharp(abs).metadata(); } catch {}
            if (md && md.width && md.height) { add.width = md.width; add.height = md.height; }
            else {
              // sharp 不支持的格式（如 PSD/PSB）：按文件头解析宽高（'8BPS'+版本2+保留6+通道2+高4+宽4，大端）
              try {
                const fd = fs.openSync(abs, 'r');
                const buf = Buffer.alloc(26);
                fs.readSync(fd, buf, 0, 26, 0);
                fs.closeSync(fd);
                if (buf.toString('latin1', 0, 4) === '8BPS') {
                  const w = buf.readUInt32BE(18), h = buf.readUInt32BE(14);
                  if (w > 0 && h > 0) { add.width = w; add.height = h; }
                }
              } catch {}
            }
          }
        } else if (needDim || needDur) {
          const mi = await extractMediaInfo(abs);
          if (needDur && mi.duration != null) add.duration = mi.duration;
          if (needDim) {
            const vs = (mi.streams || []).find(s => s.type === 'video' && s.width);
            if (vs) { add.width = vs.width; add.height = vs.height; }
          }
        }
      } catch {}
      const got = Object.keys(add).length;
      if (!got) { failed++; if (failSamples.length < 20) failSamples.push(`${f.name} [${f.type}/${f.ext}]`); continue; }
      if (!dry) Object.assign(f, add);
      filled++;
      if (samples.length < 20) samples.push({ name: f.name, ...add });
    }
    if (!dry) { saveState(); syncRev++; }
    return json(res, { ok: true, dry, filled, skipped, failed, total: state.files.length, samples, failSamples });
  }

  // ---- 磁盘同步代数（前端据此自动刷新；watcher/手动重建对账后递增）----
  if (p === '/api/sync-status' && method === 'GET') {
    startLibWatchers();   // 幂等：新建的库顺带挂上磁盘监控
    return json(res, { ok: true, rev: syncRev });
  }

  // ---- MCP 服务 ----
  if (p === '/api/mcp/info' && method === 'GET') {
    // 局域网只读用户不给 API Key（同 /api/settings）
    const apiKey = (local || hdrKey) ? config.apiKey : '';
    // URL 用请求主机名拼接：局域网客户端拿到的就是同网段可直接调用的 MCP 地址
    return json(res, { ok: true, enabled: !!config.mcpEnabled, url: `http://${req.headers.host || '127.0.0.1:' + PORT}/mcp`, lanUrl: `http://${bestLanIP()}:${PORT}/mcp`, lanUrls: lanIPs().filter(ip => !ip.startsWith('169.254.')).map(ip => `http://${ip}:${PORT}/mcp`), apiKey });
  }
  if (p === '/api/mcp/skill' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': 'attachment; filename="SKILL.md"' });
    return res.end(MCP_SKILL_MD);
  }

  json(res, { error: 'unknown api' }, 404);
}

// 启动时把所有已注册的旧版库一次性迁移到原版标准布局（已迁移/不可访问的自动跳过）；
// 须在所有模块级声明（TYPES 等 const）之后执行，否则迁移/标准库同步会命中 TDZ
for (const lib of config.libs) {
  try { migrateLegacyLibToStandard(libDirOf(lib)); } catch (e) { console.error('[migrate]', lib.id, e.message); }
}
// 磁盘监控：资源管理器内增删/移动文件与文件夹 → 自动对账（standard 库 1:1 镜像）
startLibWatchers();
loadLibrary(config.current);
defaultCtx = libCtxById.get(config.current) || defaultCtx;

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    // MCP 服务（带 API Key 鉴权），支持局域网访问
    if (url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) {
      // MCP 允许外部 AI 应用跨域访问
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
      return await handleMcp(req, res, url);
    }
    // 局域网访问总闸：未开启时，局域网连页面都不给访问
    if (!isLocalReq(req) && !config.lanEnabled) { res.writeHead(403); return res.end('LAN access disabled'); }
    if (url.pathname.startsWith('/api/')) {
      // 会话级「当前库」：按 cookie 把请求放进对应库的运行时上下文（多客户端各看各的库）
      const sid = sessionSid(req, res);
      const ctx = ensureRuntime(libIdForSession(sid));
      return await ALS.run(ctx, () => handleApi(req, res, url, sid));
    }
    // SPA 回退：非 /api、非既有静态资源的路径（直链分享如 /Hightop/设备组/x.psd）返回 index.html
    let fp;
    try { fp = path.join(WEB_DIR, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)); }
    catch { fp = path.join(WEB_DIR, 'index.html'); }
    if (!fp.startsWith(WEB_DIR)) { res.writeHead(403); return res.end(); }
    if (!fs.existsSync(fp) || fs.statSync(fp).isDirectory()) fp = path.join(WEB_DIR, 'index.html');
    serveFile(res, fp, MIME[path.extname(fp).toLowerCase()], req);
  } catch (e) {
    console.error(e);
    json(res, { error: e.message }, 500);
  }
});

// 监听所有网卡；局域网能否访问由 lanEnabled 总闸控制
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Chui 网页版已启动: http://127.0.0.1:${PORT}`);
  const ips = lanIPs();
  if (config.lanEnabled && ips.length) console.log(`局域网访问: ${ips.map(ip => `http://${ip}:${PORT}`).join(' , ')}`);
});
