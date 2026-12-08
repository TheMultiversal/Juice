const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ACTIVE_MS = 5 * 60 * 1000;
const VISIT_MS = 30 * 60 * 1000;
const ADMIN_MS = 8 * 60 * 60 * 1000;

function createAnalytics({ filename, password = '', clock = Date.now, durableStorage = true } = {}) {
  if (filename !== ':memory:') fs.mkdirSync(path.dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS visitors (id TEXT PRIMARY KEY, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, visits INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS last_seen_index ON visitors(last_seen);
    CREATE TABLE IF NOT EXISTS views (id TEXT PRIMARY KEY, visitor TEXT NOT NULL, time INTEGER NOT NULL, path TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS views_time_index ON views(time);
    CREATE TABLE IF NOT EXISTS daily (day TEXT PRIMARY KEY, visits INTEGER NOT NULL DEFAULT 0, views INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS daily_visitors (day TEXT NOT NULL, visitor TEXT NOT NULL, PRIMARY KEY(day, visitor));`);
  const meta = (key, value) => {
    db.prepare('INSERT OR IGNORE INTO meta VALUES (?, ?)').run(key, value);
    return db.prepare('SELECT value FROM meta WHERE key=?').get(key).value;
  };
  const secret = meta('cookie_secret', crypto.randomBytes(32).toString('hex'));
  const startedAt = meta('started_at', new Date(clock()).toISOString());
  const admins = new Map();
  const attempts = new Map();
  function sign(id) { return crypto.createHmac('sha256', secret).update(id).digest('hex'); }
  function equal(a, b) {
    const x = crypto.createHash('sha256').update(String(a)).digest();
    const y = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(x, y);
  }
  function cookies(req) {
    return Object.fromEntries((req.headers.cookie || '').split(';').map(c => {
      const at = c.indexOf('='); return at < 0 ? ['', ''] : [c.slice(0, at).trim(), c.slice(at + 1)];
    }));
  }
  function cookie(req, res, name, value, age) {
    res.append('Set-Cookie', `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${req.secure ? '; Secure' : ''}`);
  }
  function active() { return db.prepare('SELECT COUNT(*) AS count FROM visitors WHERE last_seen > ?').get(clock() - ACTIVE_MS).count; }
  function sameOrigin(req, res, next) {
    const origin = req.get('origin');
    if (req.get('sec-fetch-site') === 'cross-site' || (origin && origin !== `${req.protocol}://${req.get('host')}`)) {
      return res.status(403).json({ error: 'Invalid request origin' });
    }
    next();
  }
  function requireAdmin(req, res, next) {
    const token = cookies(req).juice_admin;
    if (!token || (admins.get(token) || 0) <= clock()) {
      if (token) admins.delete(token);
      return res.status(401).json({ error: 'Sign in to view analytics' });
    }
    next();
  }
  function install(app) {
    app.get('/admin', (req, res) => res.redirect('/admin.html'));
    app.use(['/admin.html', '/api/admin'], (req, res, next) => {
      res.set('X-Frame-Options', 'DENY');
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
      next();
    });
    app.use('/api/visits', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
    app.use('/api/admin', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
    app.get('/api/visits/active', (req, res) => res.json({ active: active(), windowSeconds: ACTIVE_MS / 1000 }));
    app.post('/api/visits', sameOrigin, (req, res) => {
      if (/bot|crawler|spider|headless|preview|slurp/i.test(req.get('user-agent') || '')) return res.json({ active: active() });
      const body = req.body || {};
      if (!/^\/[a-zA-Z0-9/_\-.]*$/.test(body.path || '') || body.path.length > 200 || !/^[a-f0-9-]{36}$/i.test(body.pageId || '')) {
        return res.status(400).json({ error: 'Invalid page visit' });
      }
      if (/^\/admin(?:\.html)?\/?$/.test(body.path)) return res.json({ active: active() });
      const signed = cookies(req).juice_visitor || '';
      const [candidate, signature] = signed.split('.');
      const id = /^[a-f0-9-]{36}$/i.test(candidate || '') && signature && equal(signature, sign(candidate)) ? candidate : crypto.randomUUID();
      const now = clock(), day = new Date(now).toISOString().slice(0, 10);
      db.exec('BEGIN IMMEDIATE');
      try {
        const previous = db.prepare('SELECT last_seen FROM visitors WHERE id=?').get(id);
        const newVisit = !previous || now - previous.last_seen >= VISIT_MS;
        db.prepare('INSERT INTO visitors VALUES (?, ?, ?, 1) ON CONFLICT(id) DO UPDATE SET last_seen=excluded.last_seen, visits=visitors.visits+?').run(id, now, now, newVisit ? 1 : 0);
        const inserted = db.prepare('INSERT OR IGNORE INTO views VALUES (?, ?, ?, ?)').run(`${id}:${body.pageId}`, id, now, body.path).changes;
        db.prepare('INSERT INTO daily VALUES (?, ?, ?) ON CONFLICT(day) DO UPDATE SET visits=visits+excluded.visits, views=views+excluded.views').run(day, newVisit ? 1 : 0, Number(inserted));
        db.prepare('INSERT OR IGNORE INTO daily_visitors VALUES (?, ?)').run(day, id);
        db.exec('COMMIT');
      } catch (err) { db.exec('ROLLBACK'); throw err; }
      cookie(req, res, 'juice_visitor', `${id}.${sign(id)}`, 365 * 24 * 3600);
      res.json({ active: active() });
    });
    app.post('/api/admin/login', sameOrigin, (req, res) => {
      if (password.length < 16) return res.status(503).json({ error: 'Admin access is not configured. Set ADMIN_PASSWORD to at least 16 characters on the server.' });
      const now = clock(), key = req.ip;
      for (const [k, v] of attempts) if (v.until <= now) attempts.delete(k);
      const attempt = attempts.get(key) || { count: 0, until: now + 15 * 60 * 1000 };
      if (attempt.count >= 5) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
      if (typeof req.body?.password !== 'string' || !equal(req.body.password, password)) {
        attempt.count++; attempts.set(key, attempt);
        return res.status(401).json({ error: 'Incorrect password' });
      }
      attempts.delete(key);
      for (const [token, expires] of admins) if (expires <= now) admins.delete(token);
      const token = crypto.randomBytes(32).toString('hex');
      admins.set(token, now + ADMIN_MS);
      cookie(req, res, 'juice_admin', token, ADMIN_MS / 1000);
      res.json({ ok: true });
    });
    app.post('/api/admin/logout', sameOrigin, (req, res) => {
      admins.delete(cookies(req).juice_admin);
      cookie(req, res, 'juice_admin', '', 0);
      res.json({ ok: true });
    });
    app.get('/api/admin/analytics', requireAdmin, (req, res) => {
      const today = new Date(clock()).toISOString().slice(0, 10);
      const daily = db.prepare(`SELECT d.day, d.visits, d.views, (SELECT COUNT(*) FROM daily_visitors v WHERE v.day=d.day) AS visitors FROM daily d ORDER BY d.day DESC LIMIT 30`).all();
      res.json({ startedAt, durableStorage, active: active(), activeWindowSeconds: ACTIVE_MS / 1000,
        totals: db.prepare('SELECT COUNT(*) AS visitors, COALESCE(SUM(visits),0) AS visits FROM visitors').get(),
        pageViews: db.prepare('SELECT COUNT(*) AS count FROM views').get().count,
        today: daily.find(d => d.day === today) || { day: today, visitors: 0, visits: 0, views: 0 },
        daily,
        pages: db.prepare('SELECT path, COUNT(*) AS views FROM views GROUP BY path ORDER BY views DESC LIMIT 20').all()
      });
    });
  }
  return { install, close: () => db.close() };
}
module.exports = { createAnalytics };
