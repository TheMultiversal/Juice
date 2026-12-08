(function () {
  const byId = id => document.getElementById(id);
  let loading = false;
  async function request(url, body) {
    const response = await fetch(url, { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) { const error = new Error(data.error || 'Request failed'); error.status = response.status; throw error; }
    return data;
  }
  function cell(row, text) { const td = document.createElement('td'); td.textContent = text; row.appendChild(td); return td; }
  function empty(table, columns) { const row = document.createElement('tr'); const td = cell(row, 'No visits recorded yet.'); td.colSpan = columns; td.className = 'empty'; table.appendChild(row); }
  async function refresh() {
    if (loading) return;
    loading = true;
    try {
      const data = await request('/api/admin/analytics');
      byId('login-section').hidden = true; byId('dashboard').hidden = false; byId('dashboard-error').textContent = '';
      byId('storage-warning').hidden = data.durableStorage !== false;
      byId('since').textContent = 'Tracking since ' + new Date(data.startedAt).toLocaleString() + '. Earlier visits are not available.';
      byId('cards').replaceChildren();
      for (const [label, value] of [['Active now · 5 min', data.active], ['Unique browsers · all time', data.totals.visitors], ['Visits · all time', data.totals.visits], ['Page views · all time', data.pageViews], ['Unique browsers · today UTC', data.today.visitors], ['Visits · today UTC', data.today.visits]]) {
        const card = document.createElement('div'); card.className = 'card';
        const title = document.createElement('span'); title.textContent = label;
        const number = document.createElement('strong'); number.textContent = value.toLocaleString();
        card.append(title, number); byId('cards').appendChild(card);
      }
      byId('daily').replaceChildren();
      const maximum = Math.max(1, ...data.daily.map(day => day.views));
      for (const day of data.daily) {
        const row = document.createElement('tr');
        [day.day, day.visitors, day.visits, day.views].forEach(value => cell(row, typeof value === 'number' ? value.toLocaleString() : value));
        const barCell = cell(row, ''); barCell.className = 'bar-cell'; const bar = document.createElement('div'); bar.className = 'bar'; bar.style.width = (day.views / maximum * 100) + '%'; barCell.appendChild(bar);
        byId('daily').appendChild(row);
      }
      if (!data.daily.length) empty(byId('daily'), 5);
      byId('pages').replaceChildren();
      for (const page of data.pages) { const row = document.createElement('tr'); cell(row, page.path); cell(row, page.views.toLocaleString()); byId('pages').appendChild(row); }
      if (!data.pages.length) empty(byId('pages'), 2);
      byId('updated').textContent = 'Last refreshed ' + new Date().toLocaleTimeString() + ' · updates every 30 seconds.';
    } catch (error) {
      if (error.status === 401) { byId('login-section').hidden = false; byId('dashboard').hidden = true; }
      else byId(byId('dashboard').hidden ? 'login-error' : 'dashboard-error').textContent = error.message;
    } finally { loading = false; }
  }
  byId('login-form').addEventListener('submit', async event => {
    event.preventDefault(); byId('login-button').disabled = true; byId('login-error').textContent = '';
    try { await request('/api/admin/login', { password: byId('password').value }); byId('password').value = ''; await refresh(); }
    catch (error) { byId('login-error').textContent = error.message; }
    finally { byId('login-button').disabled = false; }
  });
  byId('logout').addEventListener('click', async () => {
    try { await request('/api/admin/logout', {}); byId('dashboard').hidden = true; byId('login-section').hidden = false; }
    catch (error) { byId('dashboard-error').textContent = error.message; }
  });
  byId('refresh').addEventListener('click', refresh);
  refresh(); setInterval(() => { if (!byId('dashboard').hidden && !document.hidden) refresh(); }, 30000);
})();
