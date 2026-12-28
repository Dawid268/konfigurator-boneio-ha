// Talks to the add-on backend when there is one. In a plain browser (or the published demo) every call fails
// softly and the UI falls back to copy/paste export.
export const server = { on: false, ha: false, esphome: false, info: null };

async function call(method, path, body) {
  // The browser header marks requests from this UI: the server then requires
  // a valid project _version on whole-project writes (legacy API clients
  // without the header keep working unchanged).
  const r = await fetch(path, { method, headers: { 'X-Konfigurator-Browser': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) { const e = new Error(text || `HTTP ${r.status}`); e.status = r.status; e.body = text; throw e; }
  return text ? JSON.parse(text) : null;
}
export const api = {
  get: (p) => call('GET', p),
  post: (p, b) => call('POST', p, b || {}),
  put: (p, b) => call('PUT', p, b),
  del: (p) => call('DELETE', p),
};

export async function detect() {
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 2500);
    const r = await fetch('api/status', { signal: ctl.signal }); clearTimeout(t);
    if (!r.ok) return server;
    const s = await r.json();
    if (s?.mode !== 'server') return server;
    Object.assign(server, { on: true, ha: !!s.ha, esphome: !!s.esphome, info: s });
  } catch { /* no backend */ }
  return server;
}

// Polls a job until it ends; onLines gets new output lines as they arrive.
// timeoutMs: optional timeout in milliseconds (default: no timeout)
export async function follow(jobId, onLines, timeoutMs = 0) {
  let since = 0;
  const startTime = Date.now();
  for (;;) {
    if (timeoutMs > 0 && Date.now() - startTime > timeoutMs) {
      try { await api.del(`api/jobs/${jobId}`); } catch { /* best effort: ask the server to stop the job */ }
      return 'timeout';
    }
    const st = await api.get(`api/jobs/${jobId}?since=${since}`);
    if (st.lines.length) onLines(st.lines);
    since = st.next;
    if (st.status !== 'running') return st.status;
    await new Promise((r) => setTimeout(r, 700));
  }
}
