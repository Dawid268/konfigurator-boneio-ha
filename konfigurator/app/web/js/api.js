// Talks to the add-on backend when there is one. In a plain browser (or the published demo) every call fails
// softly and the UI falls back to copy/paste export.
export const server = { on: false, ha: false, esphome: false, ai: null, info: null };

async function call(method, path, body) {
  const r = await fetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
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

// AI assistant helpers
export const aiApi = {
  getConfig: () => api.get('api/ai/config'),
  setConfig: (cfg) => api.put('api/ai/config', cfg),
  generate: (description, project) => api.post('api/ai/generate', { description, project }),
  suggest: (project) => api.post('api/ai/suggest', { project }),
};

export async function detect() {
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 2500);
    const r = await fetch('api/status', { signal: ctl.signal }); clearTimeout(t);
    if (!r.ok) return server;
    const s = await r.json();
    if (s?.mode !== 'server') return server;
    Object.assign(server, { on: true, ha: !!s.ha, esphome: !!s.esphome, ai: s.ai || null, info: s });
  } catch { /* no backend */ }
  return server;
}

// Polls a job until it ends; onLines gets new output lines as they arrive.
export async function follow(jobId, onLines) {
  let since = 0;
  for (;;) {
    const st = await api.get(`api/jobs/${jobId}?since=${since}`);
    if (st.lines.length) onLines(st.lines);
    since = st.next;
    if (st.status !== 'running') return st.status;
    await new Promise((r) => setTimeout(r, 700));
  }
}
