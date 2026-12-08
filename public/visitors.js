(function () {
  if (/^\/admin(?:\.html)?\/?$/.test(location.pathname)) return;
  const pageId = crypto.randomUUID();
  let pending = false;
  window.juiceActiveVisitors = 0;
  window.juiceVisitorsUpdatedAt = 0;
  async function heartbeat() {
    if (document.hidden || pending) return;
    pending = true;
    try {
      const response = await fetch('/api/visits', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: location.pathname, pageId }), credentials: 'same-origin', cache: 'no-store'
      });
      if (response.ok) {
        const data = await response.json();
        window.juiceActiveVisitors = Number.isSafeInteger(data.active) ? data.active : 0;
        window.juiceVisitorsUpdatedAt = Date.now();
        window.dispatchEvent(new CustomEvent('juice:visitors', { detail: window.juiceActiveVisitors }));
      }
    } catch (_) { /* Existing simulated activity continues when tracking is unavailable. */ }
    finally { pending = false; }
  }
  // Serialize first requests from tabs so a new browser receives one shared cookie.
  function record() {
    if (navigator.locks) navigator.locks.request('juice-visitor-cookie', heartbeat).catch(() => {});
    else heartbeat();
  }
  record();
  setInterval(record, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) record(); });
})();
