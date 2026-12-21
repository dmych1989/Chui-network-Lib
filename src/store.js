/* Chui · SQLite 持久层 —— 同原版 Pixcall 技术栈（.pixcall/database/main.db，WAL 模式）
 *
 * 表结构对齐原版 main.db 实测 schema：
 *   entries / folders / boards / board_entries / tags / tag_groups / kvs / recent_entries
 * 差异点（为兼容本应用数据模型，均为向后兼容的超集）：
 *   - 主键用 TEXT（保留现有字符串 id，如文件夹 'root'）
 *   - folders / boards / tags 增加一列 ext（JSON）兜底本应用特有字段
 * 数据策略：每行 metadata/ext 存整对象 JSON（主数据），拆出的列仅供 SQL 索引与外部工具查询；
 * 读取时以 metadata 为主、拆列为辅，保证往返无损。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

// 连接按库缓存（多资源库并存：store.open(path) 只是「激活」该库的连接，不重复开库）
let db = null;
const conns = new Map();

const SCHEMA = `
CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY,
  revision INTEGER DEFAULT 0,
  parent_id TEXT,
  name TEXT NOT NULL,
  kind INTEGER NOT NULL DEFAULT 2,
  description TEXT,
  link TEXT,
  tags TEXT,
  rating INTEGER DEFAULT 0,
  size INTEGER DEFAULT 0,
  content_type TEXT,
  content_hash TEXT,
  metadata TEXT,
  ranking INTEGER DEFAULT 0,
  created_at INTEGER,
  updated_at INTEGER,
  source_path TEXT,
  name_pinyin TEXT,
  status INTEGER DEFAULT 0,
  inode INTEGER,
  mtime INTEGER,
  is_hidden INTEGER DEFAULT 0,
  is_deleted INTEGER DEFAULT 0,
  is_private INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_entries_parent_id_name ON entries (parent_id, name);
CREATE INDEX IF NOT EXISTS idx_entries_content_hash ON entries (content_hash);
CREATE INDEX IF NOT EXISTS idx_entries_ranking ON entries (parent_id, ranking);
CREATE TABLE IF NOT EXISTS folders (
  entry_id TEXT PRIMARY KEY,
  revision INTEGER DEFAULT 0,
  file_count INTEGER DEFAULT 0,
  folder_count INTEGER DEFAULT 0,
  ranking INTEGER DEFAULT 0,
  layout TEXT,
  sort_by TEXT,
  sort_order TEXT,
  cover_id TEXT,
  fixed_cover_id TEXT,
  icon TEXT,
  icon_color TEXT,
  file_size INTEGER DEFAULT 0,
  ext TEXT
);
CREATE TABLE IF NOT EXISTS boards (
  id TEXT PRIMARY KEY,
  revision INTEGER DEFAULT 0,
  parent_id TEXT,
  name TEXT,
  name_pinyin TEXT,
  filters TEXT,
  file_count INTEGER DEFAULT 0,
  folder_count INTEGER DEFAULT 0,
  ranking INTEGER DEFAULT 0,
  layout TEXT,
  sort_by TEXT,
  sort_order TEXT,
  created_at INTEGER,
  icon TEXT,
  icon_color TEXT,
  file_size INTEGER DEFAULT 0,
  description TEXT,
  ext TEXT
);
CREATE TABLE IF NOT EXISTS board_entries (
  board_id TEXT,
  entry_id TEXT,
  entry_kind INTEGER DEFAULT 2,
  PRIMARY KEY (board_id, entry_id)
);
CREATE TABLE IF NOT EXISTS tags (
  id TEXT PRIMARY KEY,
  revision INTEGER DEFAULT 0,
  group_id TEXT,
  name TEXT NOT NULL,
  pinyin TEXT,
  category TEXT,
  ext TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tags_group_id_name ON tags (IFNULL(group_id, ''), name);
CREATE TABLE IF NOT EXISTS tag_groups (
  id TEXT PRIMARY KEY,
  revision INTEGER DEFAULT 0,
  name TEXT,
  pinyin TEXT,
  color TEXT,
  ranking INTEGER DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tag_groups_name ON tag_groups (name);
CREATE TABLE IF NOT EXISTS kvs (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS recent_entries (entry_id TEXT PRIMARY KEY, last_opened_at INTEGER);
CREATE INDEX IF NOT EXISTS idx_recent_entries_last_opened_at ON recent_entries (last_opened_at DESC);
`;

function open(dbFile) {
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  let c = conns.get(dbFile);
  if (!c) {
    c = new DatabaseSync(dbFile);
    c.exec('PRAGMA journal_mode = WAL;');
    c.exec(SCHEMA);
    conns.set(dbFile, c);
  }
  db = c;
}

// 关闭当前句柄（旧版布局迁移时需要先关库再挪动 database/ 目录）；同时从缓存移除
function close() {
  if (db) {
    try { db.close(); } catch {}
    for (const [k, v] of conns) if (v === db) conns.delete(k);
    db = null;
  }
}

// 按路径关闭某个库的连接（移除资源库时释放文件句柄，便于清理磁盘）
function closePath(dbFile) {
  const c = conns.get(dbFile);
  if (!c) return;
  try { c.close(); } catch {}
  conns.delete(dbFile);
  if (db === c) db = null;
}

// ---------- 写入：全量快照（事务内替换，与防抖保存配合；数千条目耗时 ~几十 ms） ----------
function saveFull(state) {
  if (!db) return;
  const now = Date.now();
  const insEntry = db.prepare(`INSERT OR REPLACE INTO entries
    (id,parent_id,name,kind,description,link,tags,rating,size,content_type,content_hash,metadata,ranking,created_at,updated_at,source_path,mtime,is_hidden,is_deleted,is_private)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insFolder = db.prepare(`INSERT OR REPLACE INTO folders
    (entry_id,file_count,folder_count,ranking,icon,icon_color,cover_id,fixed_cover_id,ext)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const insBoard = db.prepare(`INSERT OR REPLACE INTO boards
    (id,parent_id,name,filters,created_at,icon,icon_color,description,file_count,ext)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const insBoardEntry = db.prepare('INSERT OR REPLACE INTO board_entries (board_id,entry_id,entry_kind) VALUES (?,?,?)');
  const insTag = db.prepare('INSERT OR REPLACE INTO tags (id,group_id,name,ext) VALUES (?,?,?,?)');
  const insTagGroup = db.prepare('INSERT OR REPLACE INTO tag_groups (id,name,color,ranking) VALUES (?,?,?,?)');
  const insKv = db.prepare('INSERT OR REPLACE INTO kvs (k,v) VALUES (?,?)');
  const insRecent = db.prepare('INSERT OR REPLACE INTO recent_entries (entry_id,last_opened_at) VALUES (?,?)');

  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM entries; DELETE FROM folders; DELETE FROM boards; DELETE FROM board_entries; DELETE FROM tags; DELETE FROM tag_groups; DELETE FROM recent_entries;');

    // 文件夹 → entries(kind=1) + folders 扩展
    const folders = state.folders || [];
    for (const fd of folders) {
      const fileCount = (state.files || []).filter(f => f.folderId === fd.id && !f.trashed).length;
      const folderCount = folders.filter(x => x.parentId === fd.id).length;
      insEntry.run(fd.id, fd.parentId || null, fd.name || '', 1, null, null, null, 0, 0, null, null,
        JSON.stringify(fd), fd.order || 0, fd.createdAt || now, now, null, null,
        fd.hidden ? 1 : 0, fd.trashed ? 1 : 0, 0);
      insFolder.run(fd.id, fileCount, folderCount, fd.order || 0, fd.icon || '', fd.iconColor || '',
        fd.coverFileId || null, null, JSON.stringify({
          pinned: !!fd.pinned, showSubEntries: fd.showSubEntries === undefined ? null : fd.showSubEntries,
          createdAt: fd.createdAt || now, hidden: !!fd.hidden, inheritHidden: fd.inheritHidden
        }));
    }
    // 文件 → entries(kind=2)，metadata 存整对象保证无损
    for (const f of (state.files || [])) {
      insEntry.run(f.id, f.folderId || 'root', f.name || '', 2, f.note || null, f.url || null,
        JSON.stringify(f.tags || []), f.rating || 0, f.size || 0, f.type || null, f.hash || f.md5 || null,
        JSON.stringify(f), f.importedAt || f.createdAt || now, f.importedAt || f.createdAt || now, now,
        f.path || null, f.mtime || 0, f.hidden ? 1 : 0, f.trashed ? 1 : 0, f.private ? 1 : 0);
      if (f.viewedAt) insRecent.run(f.id, f.viewedAt);
    }
    // 看板 → boards + board_entries（手动条目 manualIds）
    for (const b of (state.boards || [])) {
      insBoard.run(b.id, b.parentId || null, b.name || '', JSON.stringify(b.filters || {}), b.createdAt || now,
        b.icon || '', b.iconColor || '', b.description || null, (b.manualIds || []).length, JSON.stringify(b));
      for (const eid of (b.manualIds || [])) insBoardEntry.run(b.id, eid, 2);
    }
    // 标签与分组
    for (const g of (state.tagGroups || [])) insTagGroup.run(g.id, g.name || '', g.color || '', g.order || 0);
    for (const t of (state.tags || [])) insTag.run(t.id, t.groupId || null, t.name || '', JSON.stringify(t));
    // 设置与其余库级状态 → kvs
    insKv.run('settings', JSON.stringify(state.settings || {}));
    insKv.run('savedAt', String(now));
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }
}

// ---------- 读取：entries 为主重建 state 片段；返回 null 表示空库 ----------
function loadFromDb(fallback) {
  const rows = db.prepare('SELECT * FROM entries').all();
  if (!rows.length) return null;
  const out = JSON.parse(JSON.stringify(fallback));
  out.folders = []; out.files = []; out.boards = []; out.tags = []; out.tagGroups = [];
  for (const r of rows) {
    let base = {};
    try { base = JSON.parse(r.metadata || '{}'); } catch {}
    base.id = base.id || r.id;
    base.name = r.name || base.name || '';
    if (r.kind === 1) {
      // 文件夹：metadata 为主，拆列兜底
      base.parentId = r.parent_id || 'root';
      if (base.hidden === undefined) base.hidden = !!r.is_hidden;
      if (base.trashed === undefined) base.trashed = !!r.is_deleted;
      out.folders.push(base);
    } else {
      base.folderId = r.parent_id || 'root';
      if (base.note === undefined && r.description) base.note = r.description;
      if (base.rating === undefined) base.rating = r.rating || 0;
      if (base.size === undefined) base.size = r.size || 0;
      if (base.type === undefined && r.content_type) base.type = r.content_type;
      if (base.path === undefined && r.source_path) base.path = r.source_path;
      if (base.mtime === undefined) base.mtime = r.mtime || 0;
      if (base.importedAt === undefined) base.importedAt = r.created_at || 0;
      if (base.hidden === undefined) base.hidden = !!r.is_hidden;
      if (base.trashed === undefined) base.trashed = !!r.is_deleted;
      try { base.tags = (r.tags && JSON.parse(r.tags)) || []; } catch { base.tags = []; }
      out.files.push(base);
    }
  }
  for (const r of db.prepare('SELECT * FROM boards').all()) {
    let b = {};
    try { b = JSON.parse(r.ext || '{}'); } catch {}
    b.id = b.id || r.id; b.name = r.name || b.name || '';
    b.parentId = r.parent_id || b.parentId || null;
    try { b.filters = (r.filters && JSON.parse(r.filters)) || b.filters || {}; } catch { b.filters = {}; }
    if (b.createdAt === undefined) b.createdAt = r.created_at || 0;
    b.manualIds = db.prepare('SELECT entry_id FROM board_entries WHERE board_id = ?').all(r.id).map(x => x.entry_id);
    out.boards.push(b);
  }
  for (const r of db.prepare('SELECT * FROM tag_groups').all()) {
    out.tagGroups.push({ id: r.id, name: r.name || '', color: r.color || '#888888', order: r.ranking || 0 });
  }
  for (const r of db.prepare('SELECT * FROM tags').all()) {
    let t = {};
    try { t = JSON.parse(r.ext || '{}'); } catch {}
    t.id = t.id || r.id; t.name = r.name || t.name || '';
    t.groupId = r.group_id || t.groupId || 'tg-none';
    out.tags.push(t);
  }
  const kv = db.prepare('SELECT v FROM kvs WHERE k = ?');
  try {
    const s = kv.get('settings');
    if (s && s.v) out.settings = Object.assign({}, out.settings, JSON.parse(s.v));
  } catch {}
  return out;
}

// ---------- 旧版 library.json → SQLite 自动迁移（首次打开旧库时执行） ----------
// 原文件保留在原位（作为 legacy 布局标记），另复制一份 .imported.bak 备份；
// 库里有数据时不会再迁移，重复执行无害。
function migrateFromJson(jsonFile) {
  let st = null;
  try { st = JSON.parse(fs.readFileSync(jsonFile, 'utf8')); } catch { return false; }
  saveFull(st);
  try { fs.copyFileSync(jsonFile, jsonFile + '.imported.bak'); } catch {}
  return true;
}

// 打开库并装载：SQLite 有数据 → 用 SQLite；空库且有 library.json → 自动迁移后再读
// 返回 state 片段或 null（null = 全新库，调用方保留默认 state）
function hydrate(fallback, jsonFile) {
  const hasData = db.prepare('SELECT COUNT(*) AS c FROM entries').get().c > 0
    || db.prepare('SELECT COUNT(*) AS c FROM kvs').get().c > 0;
  if (!hasData && jsonFile && fs.existsSync(jsonFile)) {
    if (migrateFromJson(jsonFile)) return loadFromDb(fallback);
  }
  if (hasData) return loadFromDb(fallback);
  return null;
}

module.exports = { open, close, closePath, saveFull, hydrate };
