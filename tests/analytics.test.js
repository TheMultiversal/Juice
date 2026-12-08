const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createAnalytics } = require('../analytics');
const password = 'test-only-long-password-123';
async function fixture(t, options = {}) {
  let now = Date.parse('2026-12-08T12:00:00Z');
  const analytics = createAnalytics({ filename: ':memory:', password, clock: () => now, ...options });
  const app = express(); app.use(express.json()); analytics.install(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); analytics.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(url, body, cookie = '', headers = {}) {
    const response = await fetch(base + url, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Analytics test browser', Cookie: cookie, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json(), cookie: (response.headers.getSetCookie()[0] || '').split(';')[0] };
  }
  const admin = await request('/api/admin/login', { password });
  return { request, admin: admin.cookie, advance: ms => { now += ms; } };
}
const page = (pathname = '/') => ({ path: pathname, pageId: crypto.randomUUID() });

test('analytics are private and authenticated sessions can sign out', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/admin/analytics')).status, 401);
  assert.equal((await f.request('/api/admin/analytics', undefined, f.admin)).status, 200);
  await f.request('/api/admin/logout', {}, f.admin);
  assert.equal((await f.request('/api/admin/analytics', undefined, f.admin)).status, 401);
});
test('heartbeats deduplicate page views and established tabs share one visitor', async t => {
  const f = await fixture(t), view = page();
  const first = await f.request('/api/visits', view);
  await f.request('/api/visits', view, first.cookie);
  await f.request('/api/visits', page('/people.html'), first.cookie);
  const stats = (await f.request('/api/admin/analytics', undefined, f.admin)).data;
  assert.equal(stats.active, 1); assert.equal(stats.pageViews, 2);
  assert.equal(stats.totals.visitors, 1); assert.equal(stats.totals.visits, 1);
  assert.equal(stats.today.visitors, 1);
});
test('different browser cookies count separately and activity expires', async t => {
  const f = await fixture(t);
  await f.request('/api/visits', page()); await f.request('/api/visits', page());
  assert.equal((await f.request('/api/visits/active')).data.active, 2);
  f.advance(5 * 60 * 1000 + 1);
  assert.equal((await f.request('/api/visits/active')).data.active, 0);
});
test('return after thirty minutes adds a visit, not another unique browser', async t => {
  const f = await fixture(t), first = await f.request('/api/visits', page());
  f.advance(30 * 60 * 1000);
  await f.request('/api/visits', page(), first.cookie);
  const stats = (await f.request('/api/admin/analytics', undefined, f.admin)).data;
  assert.equal(stats.totals.visits, 2); assert.equal(stats.totals.visitors, 1);
});
test('known bots, admin views, invalid paths and cross-origin writes are excluded', async t => {
  const f = await fixture(t);
  await f.request('/api/visits', page(), '', { 'User-Agent': 'Googlebot' });
  await f.request('/api/visits', page('/admin.html'));
  assert.equal((await f.request('/api/visits', page('/?email=private'))).status, 400);
  assert.equal((await f.request('/api/visits', page(), '', { Origin: 'https://unrelated.invalid' })).status, 403);
  const stats = (await f.request('/api/admin/analytics', undefined, f.admin)).data;
  assert.equal(stats.totals.visitors, 0); assert.equal(stats.pageViews, 0);
});
test('tampering with visitor signatures does not impersonate an existing browser', async t => {
  const f = await fixture(t), first = await f.request('/api/visits', page());
  await f.request('/api/visits', page(), first.cookie.slice(0, -1) + 'x');
  assert.equal((await f.request('/api/admin/analytics', undefined, f.admin)).data.totals.visitors, 2);
});
test('login fails closed without a strong configured password and limits guessing', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 5; i++) assert.equal((await f.request('/api/admin/login', { password: 'wrong' })).status, 401);
  assert.equal((await f.request('/api/admin/login', { password })).status, 429);
  f.advance(15 * 60 * 1000 + 1);
  assert.equal((await f.request('/api/admin/login', { password })).status, 200);
  const unconfigured = await fixture(t, { password: '' });
  assert.equal((await unconfigured.request('/api/admin/login', { password })).status, 503);
});
test('visitor history and cookie signing survive closing and reopening storage', async t => {
  const directory = path.resolve('.runtime'); fs.mkdirSync(directory, { recursive: true });
  const filename = path.join(directory, `analytics-test-${crypto.randomUUID()}.sqlite`);
  const a = createAnalytics({ filename, password });
  const app = express(); app.use(express.json()); a.install(app);
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/visits`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(page()) });
  const cookie = response.headers.getSetCookie()[0].split(';')[0]; await response.json();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); a.close();
  const f = await fixture(t, { filename, clock: Date.now });
  await f.request('/api/visits', page(), cookie);
  const stats = (await f.request('/api/admin/analytics', undefined, f.admin)).data;
  assert.equal(stats.totals.visitors, 1); assert.equal(stats.pageViews, 2);
  t.after(() => { for (const suffix of ['', '-wal', '-shm']) { try { fs.unlinkSync(filename + suffix); } catch (error) { if (error.code !== 'ENOENT') throw error; } } });
});
test('UTC day rollover records each daily unique independently', async t => {
  const f = await fixture(t), first = await f.request('/api/visits', page());
  f.advance(24 * 60 * 60 * 1000);
  await f.request('/api/visits', page(), first.cookie);
  const refreshed = await f.request('/api/admin/login', { password });
  const stats = (await f.request('/api/admin/analytics', undefined, refreshed.cookie)).data;
  assert.equal(stats.daily.length, 2); assert.equal(stats.today.visitors, 1);
  assert.equal(stats.totals.visitors, 1); assert.equal(stats.totals.visits, 2);
});
test('public counter immediately respects actual traffic above simulated activity', () => {
  const vm = require('node:vm');
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const code = html.slice(html.indexOf('(function startUserCounter()'), html.indexOf('// Dashboard stats'));
  const element = { textContent: '' }, handlers = {}; let tick;
  const window = { juiceActiveVisitors: 0, addEventListener(name, handler) { handlers[name] = handler; } };
  vm.runInNewContext(code, { document: { getElementById: () => element }, window, Date, Math, setTimeout(callback) { tick = callback; } });
  window.juiceActiveVisitors = 100000; window.juiceVisitorsUpdatedAt = Date.now(); handlers['juice:visitors']({ detail: 100000 });
  assert.equal(Number(element.textContent.replace(/\D/g, '')), 100000);
  tick(); assert.ok(Number(element.textContent.replace(/\D/g, '')) >= 100000);
});

