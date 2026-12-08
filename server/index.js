import express from 'express';
import initSqlJs from 'sql.js';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import dns from 'node:dns/promises';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const dbPath = process.env.DB_FILE || path.join(dir, '..', 'data.db');

const SQL = await initSqlJs();
const rawDb = fs.existsSync(dbPath) ? new SQL.Database(fs.readFileSync(dbPath)) : new SQL.Database();

let dirty = false;
function flush() {
  if (!dirty) return;
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.writeFileSync(dbPath, Buffer.from(rawDb.export()));
  dirty = false;
}
setInterval(flush, 1000).unref();
process.on('exit', flush);

function bind(stmt, params = []) {
  if (params.length) stmt.bind(params);
}

const db = {
  exec(sql) {
    rawDb.run(sql);
    dirty = true;
    flush();
  },
  prepare(sql) {
    return {
      get(...params) {
        const stmt = rawDb.prepare(sql);
        try {
          bind(stmt, params);
          return stmt.step() ? stmt.getAsObject() : undefined;
        } finally {
          stmt.free();
        }
      },
      all(...params) {
        const stmt = rawDb.prepare(sql);
        const rows = [];
        try {
          bind(stmt, params);
          while (stmt.step()) rows.push(stmt.getAsObject());
          return rows;
        } finally {
          stmt.free();
        }
      },
      run(...params) {
        const stmt = rawDb.prepare(sql);
        try {
          bind(stmt, params);
          stmt.step();
        } finally {
          stmt.free();
        }
        const changes = rawDb.getRowsModified();
        const row = rawDb.prepare('SELECT last_insert_rowid() AS id');
        let lastInsertRowid = 0;
        try {
          if (row.step()) lastInsertRowid = Number(row.getAsObject().id);
        } finally {
          row.free();
        }
        dirty = true;
        flush();
        return { changes, lastInsertRowid };
      },
    };
  },
};

db.exec(`
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'student',
  active INTEGER NOT NULL DEFAULT 1,
  created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sources(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  type TEXT NOT NULL,
  subject TEXT NOT NULL,
  course TEXT,
  added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  hidden INTEGER NOT NULL DEFAULT 0,
  verified_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  verify_note TEXT,
  link_status INTEGER,
  checked TEXT,
  snapshot TEXT,
  snapshot_updated TEXT,
  created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS evals(
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cur INTEGER NOT NULL,
  rel INTEGER NOT NULL,
  aut INTEGER NOT NULL,
  acc INTEGER NOT NULL,
  pur INTEGER NOT NULL,
  note TEXT,
  updated TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(source_id, user_id)
);
CREATE TABLE IF NOT EXISTS lists(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS list_items(
  list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  note TEXT,
  PRIMARY KEY(list_id, source_id)
);
CREATE TABLE IF NOT EXISTS audit(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor INTEGER,
  action TEXT NOT NULL,
  detail TEXT,
  at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);

const cols = db.prepare('PRAGMA table_info(sources)').all().map((c) => c.name);
if (!cols.includes('snapshot_updated')) db.exec('ALTER TABLE sources ADD COLUMN snapshot_updated TEXT');
const listItemCols = db.prepare('PRAGMA table_info(list_items)').all().map((c) => c.name);
if (!listItemCols.includes('note')) db.exec('ALTER TABLE list_items ADD COLUMN note TEXT');

const TYPES = ['Website', 'Report', 'Journal article', 'Dataset', 'News', 'Book'];
const STOP_WORDS = new Set(['a', 'an', 'and', 'are', 'article', 'articles', 'about', 'for', 'from', 'in', 'of', 'on', 'or', 'paper', 'papers', 'research', 'source', 'sources', 'the', 'to', 'with']);
const rnd = (n) => crypto.randomBytes(n).toString('hex');
const hashPw = (pw) => {
  const s = rnd(16);
  return s + ':' + crypto.scryptSync(pw, s, 32).toString('hex');
};
const checkPw = (pw, h) => {
  const [s, k] = h.split(':');
  const a = crypto.scryptSync(pw, s, 32);
  const b = Buffer.from(k, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const log = (actor, action, detail) => db.prepare('INSERT INTO audit(actor,action,detail) VALUES(?,?,?)').run(actor, action, detail);

function normUrl(raw) {
  const u = new URL(raw);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('protocol');
  u.hash = '';
  [...u.searchParams.keys()].filter((k) => /^utm_|^fbclid$|^gclid$/.test(k)).forEach((k) => u.searchParams.delete(k));
  return u.href.replace(/\/$/, '');
}

async function safeHost(h) {
  try {
    const { address } = await dns.lookup(h);
    return net.isIP(address) === 4
      ? !/^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address)
      : !/^(::1|::$|fc|fd|fe80)/i.test(address);
  } catch {
    return false;
  }
}

async function grab(url) {
  for (let i = 0; i < 4; i++) {
    const u = new URL(url);
    if (!(await safeHost(u.hostname))) return { status: 0, text: null };
    const r = await fetch(u, {
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
      headers: { 'user-agent': 'SourceShelf/2.0 registry crawler' },
    });
    const loc = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && loc) {
      url = new URL(loc, u).href;
      continue;
    }
    let text = null;
    if (r.ok && (r.headers.get('content-type') || '').includes('text/html')) {
      const h = (await r.text()).slice(0, 600000);
      text = h
        .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 20000);
    }
    return { status: r.status, text };
  }
  return { status: 0, text: null };
}

async function snap(id) {
  const s = db.prepare('SELECT url, snapshot FROM sources WHERE id=?').get(id);
  if (!s) return;
  let res = { status: 0, text: null };
  try {
    res = await grab(s.url);
  } catch {
    /* network failure recorded as status 0 */
  }
  const changed = res.text && res.text !== s.snapshot;
  if (changed) {
    db.prepare('UPDATE sources SET link_status=?, checked=CURRENT_TIMESTAMP, snapshot=?, snapshot_updated=CURRENT_TIMESTAMP WHERE id=?')
      .run(res.status, res.text, id);
  } else {
    db.prepare('UPDATE sources SET link_status=?, checked=CURRENT_TIMESTAMP WHERE id=?')
      .run(res.status, id);
  }
}

const SRC = `SELECT s.id, s.url, s.title, s.type, s.subject, s.course, s.link_status, s.checked,
  s.snapshot_updated, s.hidden, s.created, s.verified_by, s.verify_note,
  CASE WHEN s.verified_by IS NOT NULL THEN 1 ELSE 0 END AS verified,
  CASE WHEN s.snapshot IS NOT NULL AND s.snapshot <> '' THEN 1 ELSE 0 END AS has_snapshot,
  (SELECT ROUND(AVG((cur+rel+aut+acc+pur)/5.0),2) FROM evals WHERE source_id=s.id) AS score,
  (SELECT COUNT(*) FROM evals WHERE source_id=s.id) AS raters
  FROM sources s`;

const app = express();
app.use(express.json({ limit: '50kb' }));
app.use((req, res, next) => {
  const sid = Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((a) => a[0])).sid;
  if (sid) {
    req.sid = sid;
    req.user = db.prepare('SELECT u.id,u.email,u.name,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>? AND u.active=1').get(sid, Date.now());
  }
  next();
});

const need = (...roles) => (req, res, next) =>
  !req.user ? res.status(401).json({ error: 'Sign in to do this.' })
    : roles.length && !roles.includes(req.user.role) ? res.status(403).json({ error: 'Your role cannot do this.' }) : next();
const A = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const bad = (res, fields, error = 'Fix the marked fields and try again.') => res.status(400).json({ error, fields });
const str = (v) => (typeof v === 'string' ? v.trim() : '');

const attempts = new Map();
function throttle(key) {
  const now = Date.now();
  const a = (attempts.get(key) || []).filter((t) => now - t < 600000);
  attempts.set(key, a);
  if (a.length >= 10) return false;
  a.push(now);
  return true;
}

function startSession(res, userId) {
  const token = rnd(32);
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(token, userId, Date.now() + 7 * 864e5);
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`);
}

// Auth routes
app.post('/api/auth/register', A((req, res) => {
  const name = str(req.body.name);
  const email = str(req.body.email).toLowerCase();
  const pw = String(req.body.password || '');
  const f = {};
  if (!name) f.name = 'Enter the name you want shown on evaluations.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) f.email = 'Enter a valid email address.';
  if (pw.length < 8) f.password = 'Use at least 8 characters.';
  if (Object.keys(f).length) return bad(res, f);
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) return bad(res, { email: 'An account with that email already exists.' });
  const r = db.prepare('INSERT INTO users(email,name,hash) VALUES(?,?,?)').run(email, name, hashPw(pw));
  log(r.lastInsertRowid, 'auth.register', email);
  startSession(res, r.lastInsertRowid);
  res.status(201).json({ id: r.lastInsertRowid, email, name, role: 'student' });
}));

app.post('/api/auth/login', A((req, res) => {
  const email = str(req.body.email).toLowerCase();
  const pw = String(req.body.password || '');
  if (!throttle(`${req.ip}:${email}`)) return res.status(429).json({ error: 'Too many sign-in attempts. Wait a few minutes.' });
  const u = db.prepare('SELECT id,email,name,hash,role,active FROM users WHERE email=?').get(email);
  if (!u || !checkPw(pw, u.hash)) return res.status(401).json({ error: 'Email or password did not match.' });
  if (!u.active) return res.status(403).json({ error: 'This account has been suspended.' });
  log(u.id, 'auth.login', null);
  startSession(res, u.id);
  res.json({ id: u.id, email: u.email, name: u.name, role: u.role });
}));

app.post('/api/auth/logout', (req, res) => {
  if (req.sid) db.prepare('DELETE FROM sessions WHERE token=?').run(req.sid);
  res.clearCookie('sid', { path: '/' });
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => res.json(req.user || null));

// Local register search (smart keyword matching + safe snapshot subquery)
app.get('/api/sources', A((req, res) => {
  const w = ['hidden=0'], p = [];
  const rawQ = str(req.query.q);
  if (rawQ) {
    const words = rawQ.toLowerCase().split(/\s+/).filter((t) => t && !STOP_WORDS.has(t));
    const terms = words.length ? words : [rawQ.toLowerCase()];
    for (const term of terms) {
      w.push('(title LIKE ? OR url LIKE ? OR subject LIKE ? OR course LIKE ?)');
      const like = `%${term}%`;
      p.push(like, like, like, like);
    }
  }
  if (str(req.query.snap_q)) {
    w.push('id IN (SELECT id FROM sources WHERE snapshot LIKE ?)');
    p.push(`%${str(req.query.snap_q)}%`);
  }
  if (TYPES.includes(req.query.type)) {
    w.push('type=?');
    p.push(req.query.type);
  }
  if (req.query.verified === '1') w.push('verified_by IS NOT NULL');
  if (req.query.live === '1') w.push('link_status >= 200 AND link_status < 400');
  const min = Number(req.query.min);
  if (min > 0) {
    w.push('score>=?');
    p.push(min);
  }

  let order = 'verified DESC, created DESC';
  if (req.query.sort === 'score') order = 'COALESCE(score, -1) DESC, created DESC';
  else if (req.query.sort === 'title') order = 'title COLLATE NOCASE ASC';
  else if (req.query.sort === 'verified') order = 'verified DESC, COALESCE(score, -1) DESC';

  res.json(db.prepare(`SELECT * FROM (${SRC}) WHERE ${w.join(' AND ')} ORDER BY ${order} LIMIT 250`).all(...p));
}));

// Intelligent Open Internet Registrar Search (topic-aware + title/topic relevance scoring)
app.get('/api/discover', A(async (req, res) => {
  const rawQ = str(req.query.q);
  if (!rawQ) return res.json([]);

  const terms = rawQ
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
  const query = terms.length ? terms.join(' ') : rawQ;
  const headers = { 'user-agent': 'SourceShelf/2.0 (mailto:admin@sourceshelf.local)' };

  const matchedTopicIds = new Set();
  const matchedTopicNames = new Set();
  try {
    const topicRes = await fetch(
      `https://api.openalex.org/topics?search=${encodeURIComponent(query)}&per_page=5`,
      { signal: AbortSignal.timeout(6000), headers }
    );
    if (topicRes.ok) {
      const topicData = await topicRes.json();
      for (const t of topicData.results || []) {
        if (t.id) matchedTopicIds.add(String(t.id).split('/').pop());
        if (t.display_name) matchedTopicNames.add(t.display_name.toLowerCase());
      }
    }
  } catch {
    // Proceed with works search if topic lookup times out
  }

  const filters = ['has_doi:true', 'cited_by_count:>4', 'language:en', 'type:!paratext'];
  const typeMap = {
    article: 'Journal article',
    book: 'Book',
    'book-chapter': 'Book',
    dataset: 'Dataset',
    report: 'Report',
    review: 'Journal article',
    preprint: 'Report',
  };

  if (matchedTopicIds.size) {
    const topicFilter = [...matchedTopicIds].slice(0, 3).join('|');
    const worksUrl =
      `https://api.openalex.org/works?search=${encodeURIComponent(query)}` +
      `&filter=${encodeURIComponent(filters.join(','))}&per_page=25`;
    const topicWorksUrl =
      `https://api.openalex.org/works?filter=${encodeURIComponent(`primary_topic.id:${topicFilter},${filters.join(',')}`)}` +
      `&sort=cited_by_count:desc&per_page=15`;

    const [r1, r2] = await Promise.allSettled([
      fetch(worksUrl, { signal: AbortSignal.timeout(10000), headers }),
      fetch(topicWorksUrl, { signal: AbortSignal.timeout(10000), headers }),
    ]);

    const mainOk = r1.status === 'fulfilled' && r1.value.ok;
    const topicOk = r2.status === 'fulfilled' && r2.value.ok;
    if (!mainOk && !topicOk) {
      return res.status(502).json({ error: 'OpenAlex registrar search is temporarily unavailable.' });
    }

    const d1 = mainOk ? await r1.value.json() : { results: [] };
    const d2 = topicOk ? await r2.value.json() : { results: [] };

    const seen = new Set();
    const combined = [];
    for (const w of [...(d1.results || []), ...(d2.results || [])]) {
      if (!w?.id || seen.has(w.id)) continue;
      seen.add(w.id);
      combined.push(w);
    }

    const scored = combined
      .map((w) => {
        const title = (w.title || 'Untitled work').trim();
        const titleLower = title.toLowerCase();
        const topicName = w.primary_topic?.display_name || w.concepts?.[0]?.display_name || 'General';
        const topicLower = topicName.toLowerCase();
        const topicId = String(w.primary_topic?.id || '').split('/').pop();
        const link = w.primary_location?.landing_page_url || w.doi || w.id;
        const publisher = w.primary_location?.source?.display_name || 'Peer-reviewed / Institutional';

        let relevance = 0;
        if (matchedTopicIds.has(topicId) || matchedTopicNames.has(topicLower)) relevance += 4;
        if (titleLower.includes(query.toLowerCase())) relevance += 5;

        let matchedTerms = 0;
        for (const term of terms) {
          if (titleLower.includes(term)) {
            relevance += 3;
            matchedTerms++;
          } else if (topicLower.includes(term)) {
            relevance += 2;
            matchedTerms++;
          }
        }

        const citeBoost = Math.min(Math.log10((w.cited_by_count || 0) + 1), 3);
        return {
          title,
          url: link,
          publisher,
          type: typeMap[w.type] || 'Journal article',
          subject: topicName,
          year: w.publication_year || null,
          cited_by: w.cited_by_count || 0,
          open_access: Boolean(w.open_access?.is_oa),
          relevance,
          matchedTerms,
          totalScore: relevance + citeBoost,
        };
      })
      .filter((x) => x.url && x.url.startsWith('http') && (x.relevance >= 2 || (terms.length > 0 && x.matchedTerms >= 1)))
      .sort((a, b) => b.totalScore - a.totalScore)
      .slice(0, 12);

    return res.json(scored);
  }

  const worksUrl =
    `https://api.openalex.org/works?search=${encodeURIComponent(query)}` +
    `&filter=${encodeURIComponent(filters.join(','))}&per_page=15`;
  const r = await fetch(worksUrl, { signal: AbortSignal.timeout(10000), headers });
  if (!r.ok) return res.status(502).json({ error: 'OpenAlex registrar search is temporarily unavailable.' });
  const data = await r.json();
  const results = (data.results || [])
    .map((w) => ({
      title: w.title || 'Untitled work',
      url: w.primary_location?.landing_page_url || w.doi || w.id,
      publisher: w.primary_location?.source?.display_name || 'Peer-reviewed / Institutional',
      type: typeMap[w.type] || 'Journal article',
      subject: w.primary_topic?.display_name || w.concepts?.[0]?.display_name || 'General',
      year: w.publication_year || null,
      cited_by: w.cited_by_count || 0,
      open_access: Boolean(w.open_access?.is_oa),
    }))
    .filter((x) => x.url && x.url.startsWith('http'))
    .slice(0, 12);

  res.json(results);
}));

app.get('/api/sources/:id', A((req, res) => {
  const s = db.prepare(`SELECT s.*,
    (SELECT name FROM users WHERE id=s.added_by) AS adder,
    (SELECT name FROM users WHERE id=s.verified_by) AS verifier,
    (SELECT ROUND(AVG((cur+rel+aut+acc+pur)/5.0),2) FROM evals WHERE source_id=s.id) AS score,
    (SELECT COUNT(*) FROM evals WHERE source_id=s.id) AS raters
    FROM sources s WHERE s.id=? AND s.hidden=0`).get(req.params.id);
  if (!s) return res.status(404).json({ error: 'Source not found.' });
  const evals = db.prepare('SELECT e.user_id,e.cur,e.rel,e.aut,e.acc,e.pur,e.note,e.updated,u.name FROM evals e JOIN users u ON u.id=e.user_id WHERE e.source_id=? ORDER BY e.updated DESC').all(s.id);
  res.json({ ...s, evals });
}));

app.post('/api/sources', need(), A(async (req, res) => {
  const title = str(req.body.title), type = str(req.body.type), subject = str(req.body.subject), course = str(req.body.course) || null;
  let url;
  try { url = normUrl(str(req.body.url)); } catch { return bad(res, { url: 'Enter a link starting with http:// or https://.' }); }
  const f = {};
  if (!title) f.title = 'Give the source a title.';
  if (!TYPES.includes(type)) f.type = 'Choose a source type.';
  if (!subject) f.subject = 'Enter a subject or topic.';
  if (Object.keys(f).length) return bad(res, f);
  const existing = db.prepare('SELECT id FROM sources WHERE url=?').get(url);
  if (existing) return res.status(409).json({ error: 'That link is already in the register.', id: existing.id });
  const r = db.prepare('INSERT INTO sources(url,title,type,subject,course,added_by) VALUES(?,?,?,?,?,?)').run(url, title, type, subject, course, req.user.id);
  log(req.user.id, 'source.create', `source ${r.lastInsertRowid} (${url})`);
  snap(r.lastInsertRowid);
  res.status(201).json({ id: r.lastInsertRowid });
}));

app.post('/api/sources/:id/eval', need(), A((req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM sources WHERE id=? AND hidden=0').get(id)) return res.status(404).json({ error: 'Source not found.' });
  const scores = Object.fromEntries(['cur', 'rel', 'aut', 'acc', 'pur'].map((k) => [k, Number(req.body[k])]));
  if (Object.values(scores).some((v) => !Number.isInteger(v) || v < 1 || v > 5)) return bad(res, {}, 'Each CRAAP score must be a whole number from 1 to 5.');
  const note = str(req.body.note);
  if (note.length > 500) return bad(res, { note: 'Keep the note under 500 characters.' });
  db.prepare(`INSERT INTO evals(source_id,user_id,cur,rel,aut,acc,pur,note) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(source_id,user_id) DO UPDATE SET cur=excluded.cur,rel=excluded.rel,aut=excluded.aut,acc=excluded.acc,pur=excluded.pur,note=excluded.note,updated=CURRENT_TIMESTAMP`)
    .run(id, req.user.id, scores.cur, scores.rel, scores.aut, scores.acc, scores.pur, note || null);
  log(req.user.id, 'eval.save', `source ${id}`);
  res.json({ ok: true });
}));

app.post('/api/sources/:id/verify', need('librarian', 'admin'), A((req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM sources WHERE id=?').get(id)) return res.status(404).json({ error: 'Source not found.' });
  const on = Boolean(req.body.verified), note = str(req.body.note);
  if (on && !note) return bad(res, { note: 'Write a short note explaining what you checked.' });
  db.prepare('UPDATE sources SET verified_by=?, verify_note=? WHERE id=?').run(on ? req.user.id : null, on ? note : null, id);
  log(req.user.id, on ? 'source.verify' : 'source.unverify', `source ${id}`);
  res.json({ ok: true });
}));

app.post('/api/sources/:id/check', need(), A(async (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM sources WHERE id=?').get(id)) return res.status(404).json({ error: 'Source not found.' });
  await snap(id);
  res.json(db.prepare('SELECT link_status, checked, snapshot_updated FROM sources WHERE id=?').get(id));
}));

// Reading lists routes
app.get('/api/lists', need(), (req, res) =>
  res.json(db.prepare('SELECT l.id,l.slug,l.title,(SELECT COUNT(*) FROM list_items WHERE list_id=l.id) AS n FROM lists l WHERE owner=? ORDER BY id DESC').all(req.user.id))
);

app.post('/api/lists', need(), A((req, res) => {
  const title = str(req.body.title);
  if (title.length < 3) return bad(res, { title: 'Give the list a name of at least 3 characters.' });
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) + '-' + rnd(3);
  const r = db.prepare('INSERT INTO lists(slug,title,owner) VALUES(?,?,?)').run(slug, title, req.user.id);
  res.status(201).json({ id: r.lastInsertRowid, slug, title });
}));

app.post('/api/lists/:id/items', need(), A((req, res) => {
  const list = db.prepare('SELECT id FROM lists WHERE id=? AND owner=?').get(req.params.id, req.user.id);
  if (!list) return res.status(404).json({ error: 'List not found.' });
  if (!db.prepare('SELECT 1 FROM sources WHERE id=? AND hidden=0').get(req.body.source_id)) return res.status(404).json({ error: 'Source not found.' });
  const note = str(req.body.note) || null;
  if (note && note.length > 300) return bad(res, { note: 'Keep the list note under 300 characters.' });
  db.prepare(`INSERT INTO list_items(list_id,source_id,note) VALUES(?,?,?)
    ON CONFLICT(list_id,source_id) DO UPDATE SET note=COALESCE(excluded.note, list_items.note)`)
    .run(list.id, req.body.source_id, note);
  res.status(201).json({ ok: true });
}));

app.delete('/api/lists/:id/items/:sid', need(), A((req, res) => {
  const list = db.prepare('SELECT id FROM lists WHERE id=? AND owner=?').get(req.params.id, req.user.id);
  if (!list) return res.status(404).json({ error: 'List not found.' });
  db.prepare('DELETE FROM list_items WHERE list_id=? AND source_id=?').run(list.id, req.params.sid);
  res.json({ ok: true });
}));

app.get('/api/lists/public/:slug', A((req, res) => {
  const l = db.prepare('SELECT l.id,l.slug,l.title,l.owner,u.name AS owner_name FROM lists l JOIN users u ON u.id=l.owner WHERE l.slug=?').get(req.params.slug);
  if (!l) return res.status(404).json({ error: 'This list does not exist or was deleted.' });
  const items = db.prepare(`SELECT s.*, li.note AS list_note
    FROM (${SRC}) s JOIN list_items li ON li.source_id=s.id
    WHERE s.hidden=0 AND li.list_id=?`).all(l.id);
  res.json({ ...l, owner: l.owner_name, items });
}));

// Admin routes
const admin = express.Router();
admin.use(need('admin'));

admin.get('/stats', (req, res) => {
  const n = (q) => db.prepare(q).get().n;
  res.json({
    users: n('SELECT COUNT(*) n FROM users'),
    librarians: n("SELECT COUNT(*) n FROM users WHERE role='librarian'"),
    sources: n('SELECT COUNT(*) n FROM sources'),
    hidden: n('SELECT COUNT(*) n FROM sources WHERE hidden=1'),
    verified: n('SELECT COUNT(*) n FROM sources WHERE verified_by IS NOT NULL'),
    unrated: n('SELECT COUNT(*) n FROM sources WHERE id NOT IN (SELECT source_id FROM evals)'),
    dead: n('SELECT COUNT(*) n FROM sources WHERE link_status IS NOT NULL AND (link_status=0 OR link_status>=400)'),
    evals: n('SELECT COUNT(*) n FROM evals'),
    lists: n('SELECT COUNT(*) n FROM lists'),
  });
});

admin.get('/users', (req, res) => {
  const q = str(req.query.q).toLowerCase();
  let rows = db.prepare(`
    SELECT u.id, u.email, u.name, u.role, u.active, u.created,
      (SELECT COUNT(*) FROM evals WHERE user_id=u.id) AS evals,
      (SELECT COUNT(*) FROM sources WHERE added_by=u.id) AS sources,
      (SELECT COUNT(*) FROM lists WHERE owner=u.id) AS lists
    FROM users u ORDER BY u.id DESC
  `).all();
  if (q) rows = rows.filter((u) => u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q) || u.role.toLowerCase().includes(q));
  res.json(rows);
});

admin.post('/users', A((req, res) => {
  const name = str(req.body.name);
  const email = str(req.body.email).toLowerCase();
  const password = String(req.body.password || '');
  const role = str(req.body.role || 'student');
  const active = req.body.active === false || req.body.active === 0 ? 0 : 1;
  const f = {};
  if (!name) f.name = 'Name is required.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) f.email = 'Valid email is required.';
  if (password.length < 8) f.password = 'Password must be at least 8 characters.';
  if (!['student', 'librarian', 'admin'].includes(role)) f.role = 'Unknown role.';
  if (Object.keys(f).length) return bad(res, f);
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) return bad(res, { email: 'Email already in use.' });
  const r = db.prepare('INSERT INTO users(email,name,hash,role,active) VALUES(?,?,?,?,?)').run(email, name, hashPw(password), role, active);
  log(req.user.id, 'admin.user.create', `user ${r.lastInsertRowid} (${email}, ${role})`);
  res.status(201).json({ id: r.lastInsertRowid });
}));

admin.patch('/users/:id', A((req, res) => {
  const id = Number(req.params.id);
  const u = db.prepare('SELECT id,email,name,role,active FROM users WHERE id=?').get(id);
  if (!u) return res.status(404).json({ error: 'User not found.' });

  const name = req.body.name !== undefined ? str(req.body.name) : u.name;
  const email = req.body.email !== undefined ? str(req.body.email).toLowerCase() : u.email;
  const role = req.body.role !== undefined ? str(req.body.role) : u.role;
  const active = req.body.active !== undefined ? (req.body.active ? 1 : 0) : u.active;
  const password = req.body.password !== undefined ? String(req.body.password) : '';

  const f = {};
  if (!name) f.name = 'Name is required.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) f.email = 'Valid email is required.';
  if (!['student', 'librarian', 'admin'].includes(role)) f.role = 'Unknown role.';
  if (password && password.length < 8) f.password = 'New password must be at least 8 characters.';
  if (id === req.user.id && role !== u.role) f.role = 'Cannot change your own role.';
  if (id === req.user.id && active === 0) f.active = 'Cannot suspend your own active account.';
  if (Object.keys(f).length) return bad(res, f);

  const dup = db.prepare('SELECT id FROM users WHERE email=? AND id<>?').get(email, id);
  if (dup) return bad(res, { email: 'Email already in use.' });

  db.prepare('UPDATE users SET name=?,email=?,role=?,active=? WHERE id=?').run(name, email, role, active, id);
  if (password) db.prepare('UPDATE users SET hash=? WHERE id=?').run(hashPw(password), id);
  if (!active || password) db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
  log(req.user.id, 'admin.user.update', `user ${id} (${email}, role=${role}, active=${active}, pwReset=${Boolean(password)})`);
  res.json({ ok: true });
}));

admin.delete('/users/:id', A((req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) return res.status(400).json({ error: 'You cannot delete your own account.' });
  const r = db.prepare('DELETE FROM users WHERE id=?').run(id);
  if (!r.changes) return res.status(404).json({ error: 'User not found.' });
  log(req.user.id, 'admin.user.delete', `user ${id}`);
  res.json({ ok: true });
}));

admin.get('/sources', (req, res) => {
  const q = str(req.query.q).toLowerCase();
  let rows = db.prepare(`SELECT * FROM (${SRC}) ORDER BY hidden DESC, created DESC LIMIT 500`).all();
  if (q) rows = rows.filter((s) => s.title.toLowerCase().includes(q) || s.url.toLowerCase().includes(q) || s.subject.toLowerCase().includes(q) || (s.course || '').toLowerCase().includes(q));
  res.json(rows);
});

admin.post('/sources', A(async (req, res) => {
  const title = str(req.body.title), type = str(req.body.type), subject = str(req.body.subject), course = str(req.body.course) || null;
  const hidden = req.body.hidden ? 1 : 0;
  let url;
  try { url = normUrl(str(req.body.url)); } catch { return bad(res, { url: 'Enter a valid http(s) URL.' }); }
  const f = {};
  if (!title) f.title = 'Title is required.';
  if (!TYPES.includes(type)) f.type = 'Choose a valid source type.';
  if (!subject) f.subject = 'Subject is required.';
  if (Object.keys(f).length) return bad(res, f);
  const existing = db.prepare('SELECT id FROM sources WHERE url=?').get(url);
  if (existing) return res.status(409).json({ error: 'That URL is already in the register.', id: existing.id });
  const r = db.prepare('INSERT INTO sources(url,title,type,subject,course,added_by,hidden) VALUES(?,?,?,?,?,?,?)').run(url, title, type, subject, course, req.user.id, hidden);
  log(req.user.id, 'admin.source.create', `source ${r.lastInsertRowid} (${url})`);
  snap(r.lastInsertRowid);
  res.status(201).json({ id: r.lastInsertRowid });
}));

admin.post('/sources/bulk', A(async (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  if (!items.length) return bad(res, {}, 'Provide at least one source to import.');

  let added = 0;
  let skipped = 0;
  const createdIds = [];

  for (const item of items.slice(0, 200)) {
    const title = str(item.title);
    const type = TYPES.includes(str(item.type)) ? str(item.type) : 'Website';
    const subject = str(item.subject) || 'General';
    const course = str(item.course) || null;
    const hidden = item.hidden ? 1 : 0;

    let url;
    try { url = normUrl(str(item.url)); } catch { skipped++; continue; }
    if (!title) { skipped++; continue; }
    if (db.prepare('SELECT 1 FROM sources WHERE url=?').get(url)) { skipped++; continue; }

    const r = db.prepare('INSERT INTO sources(url,title,type,subject,course,added_by,hidden) VALUES(?,?,?,?,?,?,?)')
      .run(url, title, type, subject, course, req.user.id, hidden);
    createdIds.push(r.lastInsertRowid);
    added++;
  }

  log(req.user.id, 'admin.source.bulk', `added=${added}, skipped=${skipped}`);
  (async () => { for (const id of createdIds) await snap(id); })();
  res.status(201).json({ added, skipped });
}));

admin.patch('/sources/:id', A((req, res) => {
  const id = Number(req.params.id);
  const s = db.prepare('SELECT * FROM sources WHERE id=?').get(id);
  if (!s) return res.status(404).json({ error: 'Source not found.' });

  const title = req.body.title !== undefined ? str(req.body.title) : s.title;
  const type = req.body.type !== undefined ? str(req.body.type) : s.type;
  const subject = req.body.subject !== undefined ? str(req.body.subject) : s.subject;
  const course = req.body.course !== undefined ? (str(req.body.course) || null) : s.course;
  const hidden = req.body.hidden !== undefined ? (req.body.hidden ? 1 : 0) : s.hidden;
  let url = s.url;
  if (req.body.url !== undefined) {
    try { url = normUrl(str(req.body.url)); } catch { return bad(res, { url: 'Enter a valid http(s) URL.' }); }
  }

  const f = {};
  if (!title) f.title = 'Title is required.';
  if (!TYPES.includes(type)) f.type = 'Choose a valid source type.';
  if (!subject) f.subject = 'Subject is required.';
  if (Object.keys(f).length) return bad(res, f);

  const dup = db.prepare('SELECT id FROM sources WHERE url=? AND id<>?').get(url, id);
  if (dup) return bad(res, { url: 'Another source already uses this URL.' });

  let verifiedBy = s.verified_by;
  let verifyNote = req.body.verify_note !== undefined ? (str(req.body.verify_note) || null) : s.verify_note;
  if (req.body.verified !== undefined) {
    if (req.body.verified) {
      verifiedBy = s.verified_by || req.user.id;
      if (!verifyNote) verifyNote = 'Verified by administrator';
    } else {
      verifiedBy = null;
      verifyNote = null;
    }
  }

  db.prepare('UPDATE sources SET url=?,title=?,type=?,subject=?,course=?,hidden=?,verified_by=?,verify_note=? WHERE id=?')
    .run(url, title, type, subject, course, hidden, verifiedBy, verifyNote, id);
  log(req.user.id, 'admin.source.update', `source ${id} (${title})`);
  res.json({ ok: true });
}));

admin.post('/sources/:id/check', A(async (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM sources WHERE id=?').get(id)) return res.status(404).json({ error: 'Source not found.' });
  await snap(id);
  log(req.user.id, 'admin.source.check', `source ${id}`);
  res.json({ ok: true });
}));

admin.delete('/sources/:id', A((req, res) => {
  const id = Number(req.params.id);
  const r = db.prepare('DELETE FROM sources WHERE id=?').run(id);
  if (!r.changes) return res.status(404).json({ error: 'Source not found.' });
  log(req.user.id, 'admin.source.delete', `source ${id}`);
  res.json({ ok: true });
}));

admin.get('/evals', (req, res) => {
  const q = str(req.query.q).toLowerCase();
  let rows = db.prepare(`
    SELECT e.source_id, e.user_id, e.cur, e.rel, e.aut, e.acc, e.pur, e.note, e.updated,
      ROUND((e.cur+e.rel+e.aut+e.acc+e.pur)/5.0, 2) AS avg_score,
      u.name AS user_name, u.email AS user_email, s.title AS source_title, s.url AS source_url
    FROM evals e
    JOIN users u ON u.id=e.user_id
    JOIN sources s ON s.id=e.source_id
    ORDER BY e.updated DESC LIMIT 300
  `).all();
  if (q) {
    rows = rows.filter((r) =>
      r.source_title.toLowerCase().includes(q) ||
      r.user_name.toLowerCase().includes(q) ||
      (r.note || '').toLowerCase().includes(q)
    );
  }
  res.json(rows);
});

admin.delete('/evals/:sourceId/:userId', A((req, res) => {
  const sourceId = Number(req.params.sourceId);
  const userId = Number(req.params.userId);
  const r = db.prepare('DELETE FROM evals WHERE source_id=? AND user_id=?').run(sourceId, userId);
  if (!r.changes) return res.status(404).json({ error: 'Evaluation not found.' });
  log(req.user.id, 'admin.eval.delete', `source ${sourceId} user ${userId}`);
  res.json({ ok: true });
}));

admin.get('/lists', (req, res) => {
  res.json(db.prepare(`
    SELECT l.id, l.slug, l.title, l.owner, u.name AS owner_name, u.email AS owner_email,
      (SELECT COUNT(*) FROM list_items WHERE list_id=l.id) AS items
    FROM lists l JOIN users u ON u.id=l.owner ORDER BY l.id DESC
  `).all());
});

admin.delete('/lists/:id', A((req, res) => {
  const id = Number(req.params.id);
  const r = db.prepare('DELETE FROM lists WHERE id=?').run(id);
  if (!r.changes) return res.status(404).json({ error: 'Reading list not found.' });
  log(req.user.id, 'admin.list.delete', `list ${id}`);
  res.json({ ok: true });
}));

admin.post('/check-all', A((req, res) => {
  const ids = db.prepare('SELECT id FROM sources').all().map((r) => r.id);
  (async () => { for (const id of ids) await snap(id); })();
  log(req.user.id, 'check-all', `${ids.length} sources`);
  res.json({ queued: ids.length });
}));

admin.get('/audit', (req, res) => {
  const q = str(req.query.q).toLowerCase();
  let rows = db.prepare('SELECT a.id,a.action,a.detail,a.at,u.name FROM audit a LEFT JOIN users u ON u.id=a.actor ORDER BY a.id DESC LIMIT 300').all();
  if (q) rows = rows.filter((l) => l.action.toLowerCase().includes(q) || (l.detail || '').toLowerCase().includes(q) || (l.name || '').toLowerCase().includes(q));
  res.json(rows);
});

app.use('/api/admin', admin);

app.get('/admin', (req, res) => res.sendFile(path.join(dir, '..', 'public', 'admin.html')));
app.use(express.static(path.join(dir, '..', 'public')));
app.use('/api', (req, res) => res.status(404).json({ error: 'Unknown endpoint.' }));

app.use((err, req, res, next) => {
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid request format.' });
  if (err?.code === 'SQLITE_CONSTRAINT_UNIQUE' || /UNIQUE constraint failed/i.test(err?.message || '')) return res.status(409).json({ error: 'That record already exists.' });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

const port = Number(process.env.PORT) || 3000;
const server = app.listen(port, '127.0.0.1', () => {
  if (!db.prepare('SELECT 1 FROM users').get()) {
    const pw = process.env.ADMIN_PASSWORD || rnd(6);
    const email = (process.env.ADMIN_EMAIL || 'admin@sourceshelf.local').toLowerCase();
    db.prepare('INSERT INTO users(email,name,hash,role) VALUES(?,?,?,?)').run(email, 'Administrator', hashPw(pw), 'admin');
    console.log(`First run. Admin account created: ${email} / ${pw}  (set ADMIN_EMAIL and ADMIN_PASSWORD to choose your own)`);
  }
  console.log(`Source Shelf on http://localhost:${port}  (admin: /admin)`);
});

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${port} is already in use.` : e);
  process.exit(1);
});