/* Chui · tantivy 式全文索引（纯 JS 同构实现）
 *
 * 原版 Pixcall 用 Rust tantivy 做 .pixcall/index/ 倒排索引；本实现保持同等形态：
 *   - 中文按 bigram + 单字切分，ASCII 按字母数字词元切分（小写化）
 *   - 字段级倒排表（name / tags / note / type）+ BM25 打分（k1=1.2, b=0.75）
 *   - 持久化到 .pixcall/index/chui-index.json，加载时校验文档数，不一致自动重建
 */
'use strict';
const fs = require('fs');
const path = require('path');

const FIELDS = ['name', 'tags', 'note', 'type'];
const BOOST = { name: 2.0, tags: 1.8, note: 1.0, type: 0.5 };
const K1 = 1.2, B = 0.75;

// 分词：CJK 单字+相邻 bigram；ASCII 连续字母数字为一个词元
function tokenize(text) {
  const out = [];
  const s = String(text || '');
  let i = 0;
  const isCJK = c => c >= '\u4e00' && c <= '\u9fff';
  const isAN = c => /[a-z0-9]/i.test(c);
  while (i < s.length) {
    const c = s[i];
    if (isCJK(c)) {
      out.push(c);
      if (i + 1 < s.length && isCJK(s[i + 1])) out.push(c + s[i + 1]);
      i++;
    } else if (isAN(c)) {
      let j = i + 1;
      while (j < s.length && isAN(s[j])) j++;
      out.push(s.slice(i, j).toLowerCase());
      i = j;
    } else i++;
  }
  return out;
}

class TantivyIndex {
  constructor(indexDir) {
    this.dir = indexDir;
    this.file = path.join(indexDir, 'chui-index.json');
    this.docs = new Map();        // id → {fp} 内容指纹
    this.postings = new Map();    // field → Map(term → Set(id))
    this.docLen = new Map();      // field → Map(id → 词元数)
    this.totalLen = {};           // field → 全库词元总数
    this.dirty = false;
    this.flushTimer = null;
  }

  load(state) {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && raw.postings) {
        this.docs = new Map(raw.docs || []);
        this.postings = new Map();
        for (const [f, terms] of Object.entries(raw.postings)) {
          const m = new Map();
          for (const [t, ids] of Object.entries(terms)) m.set(t, new Set(ids));
          this.postings.set(f, m);
        }
        this.docLen = new Map();
        for (const [f, m] of Object.entries(raw.docLen || {})) this.docLen.set(f, new Map(Object.entries(m)));
        this.totalLen = raw.totalLen || {};
      }
    } catch {}
    this.sync(state);
    // 索引损坏/过期兜底：文档数为 0 但库里有可见文件 → 全量重建
    if (!this.docs.size && (state.files || []).some(f => !f.trashed)) this.rebuild(state);
  }

  _indexDoc(id, doc) {
    for (const field of FIELDS) {
      const terms = tokenize(doc[field]);
      if (!this.postings.has(field)) this.postings.set(field, new Map());
      if (!this.docLen.has(field)) this.docLen.set(field, new Map());
      const post = this.postings.get(field), lens = this.docLen.get(field);
      lens.set(id, terms.length);
      this.totalLen[field] = (this.totalLen[field] || 0) + terms.length;
      for (const t of terms) {
        let set = post.get(t);
        if (!set) { set = new Set(); post.set(t, set); }
        set.add(id);
      }
    }
    this.docs.set(id, doc);
  }

  _removeDoc(id) {
    const doc = this.docs.get(id);
    if (!doc) return;
    for (const field of FIELDS) {
      const post = this.postings.get(field), lens = this.docLen.get(field);
      const len = lens.get(id) || 0;
      this.totalLen[field] = Math.max(0, (this.totalLen[field] || 0) - len);
      lens.delete(id);
      for (const t of tokenize(doc[field])) {
        const set = post.get(t);
        if (set) { set.delete(id); if (!set.size) post.delete(t); }
      }
    }
    this.docs.delete(id);
  }

  fingerprint(f, tagName) {
    return [f.name, tagName(f), f.note || '', f.type || '', f.trashed ? 1 : 0].join('\u0001');
  }

  add(id, doc) { this._indexDoc(id, doc); this.dirty = true; }
  remove(id) { this._removeDoc(id); this.dirty = true; }

  rebuild(state) {
    this.docs = new Map(); this.postings = new Map(); this.docLen = new Map(); this.totalLen = {};
    this.sync(state, true);
    this.flushNow();
  }

  // 与 state.files 增量对齐（保存防抖时调用）：trashed/内容变化/消失的文件同步进索引
  sync(state, force) {
    const tagName = id => (state.tags.find(t => t.id === id) || {}).name || '';
    const seen = new Set();
    for (const f of (state.files || [])) {
      if (f.trashed) continue;
      seen.add(f.id);
      const fp = this.fingerprint(f, tagName);
      const doc = { name: f.name || '', tags: (f.tags || []).map(tagName).join(' '), note: f.note || '', type: f.type || '' };
      const old = this.docs.get(f.id);
      if (!old) { this._indexDoc(f.id, doc); this.docs.get(f.id).fp = fp; this.dirty = true; }
      else if (force || old.fp !== fp) {
        const oldDoc = { name: old.name, tags: old.tags, note: old.note, type: old.type };
        this._removeDoc(f.id); this._indexDoc(f.id, doc);
        this.docs.get(f.id).fp = fp;
        this.dirty = true;
      }
    }
    for (const id of [...this.docs.keys()]) if (!seen.has(id)) { this._removeDoc(id); this.dirty = true; }
  }

  // BM25 查询：field = all|name|tag|note；OR 语义并集，单字/短词做前缀扩展（输入未完成时也能命中）
  // strict=true 严格模式：全部分词都命中才算命中（交集）；默认语义宽松（任一分词命中）
  query(q, field, limit, strict) {
    const terms = tokenize(q);
    if (!terms.length) return [];
    const fields = (!field || field === 'all' || field === 'name') ? FIELDS
      : field === 'filename' ? ['name'] : field === 'tag' ? ['tags'] : FIELDS;
    const N = Math.max(1, this.docs.size);
    const perTerm = terms.map(() => new Map());   // 每个词元的 id → score
    for (const f of fields) {
      const post = this.postings.get(f);
      if (!post) continue;
      const lens = this.docLen.get(f) || new Map();
      const avgdl = (this.totalLen[f] || 0) / N;
      const boost = BOOST[f] || 1;
      const collect = (m, t, exact) => {
        let hitTerms = [];
        if (exact && post.has(t)) hitTerms = [t];
        else { for (const key of post.keys()) if (key.startsWith(t)) hitTerms.push(key); }
        for (const term of hitTerms) {
          const ids = post.get(term);
          if (!ids) continue;
          const df = ids.size;
          const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
          for (const id of ids) {
            const tf = 1; // 集合式倒排不存频次：命中即计一次；多次词元命中自然累加
            const dl = lens.get(id) || 1;
            const norm = (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * dl / (avgdl || 1)));
            m.set(id, (m.get(id) || 0) + idf * norm * boost);
          }
        }
      };
      terms.forEach((t, i) => collect(perTerm[i], t, i < terms.length - 1));
    }
    const scores = new Map();
    if (strict) {
      // 以首个词元命中的文档为基逐词元核对（都命中才收），分数为各词元之和
      for (const [id, s0] of (perTerm[0] || new Map())) {
        let sum = s0, okAll = true;
        for (let i = 1; i < perTerm.length; i++) {
          const s = perTerm[i].get(id);
          if (!s) { okAll = false; break; }
          sum += s;
        }
        if (okAll) scores.set(id, sum);
      }
    } else {
      for (const m of perTerm) for (const [id, s] of m) scores.set(id, (scores.get(id) || 0) + s);
    }
    return [...scores.entries()]
      .map(([id, score]) => ({ id, score }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit || 500);
  }

  flushNow() {
    if (!this.dirty) return;
    this.dirty = false;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const postings = {};
      for (const [f, m] of this.postings) postings[f] = Object.fromEntries([...m.entries()].map(([t, ids]) => [t, [...ids]]));
      const docLen = {};
      for (const [f, m] of this.docLen) docLen[f] = Object.fromEntries(m);
      const docs = [...this.docs.entries()].map(([id, d]) => [id, { fp: d.fp, name: d.name, tags: d.tags, note: d.note, type: d.type }]);
      fs.writeFileSync(this.file, JSON.stringify({ v: 1, docs, postings, docLen, totalLen: this.totalLen }));
    } catch (e) { this.dirty = true; }
  }

  // 防抖写盘（对齐原版 tantivy 后台提交节奏）
  flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => this.flushNow(), 800);
  }
}

module.exports = TantivyIndex;
