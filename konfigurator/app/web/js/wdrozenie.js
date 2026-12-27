// "Start" wizard (for non-technical users), "Wdrożenie" (one-click deploy through the add-on) and "Ustawienia".
import { PROFILES, outputs, inputs, slug, genFiles, secretsMap, genHASync, applyHASyncMappings, genHAAutomations, profileFromDevice, parseCircuitsCSV, validate } from './gen.js';
import { buildFromWizard, ROOM_PRESETS, sampleProject } from './model.js';
import { generateAutoProposal, parseEsphomeYaml, diffProjects, projectHash, applyRoomTemplate, applySuggestedRules } from './auto.js';
import { server, api, follow } from './api.js';

export const REPO_URL = 'https://github.com/Dawid268/konfigurator-boneio-ha';
const BONEIO = PROFILES.filter((p) => p.vendor === 'boneIO' || p.id.startsWith('boneio'));
const cap = (profile) => { const c = { profile, gpioOut: ['GPIO16', 'GPIO17', 'GPIO18', 'GPIO19'], gpioIn: ['GPIO25', 'GPIO26', 'GPIO27', 'GPIO32'] }; return { out: outputs(c).length, in: inputs(c).length }; };
const room = (name, o = {}) => ({ name, lights: 1, sockets: 0, covers: 0, buttons: 1, ...o });

// ---------------------------------------------------------------- wizard state
function emptyWizard() {
  return {
    name: 'Mój dom',
    floors: [{ name: 'Parter', rooms: [] }],
    controllers: [],
    found: null,
    initialized: false, // true once user adds rooms or uses HA device
  };
}
let W = emptyWizard();
const D = { plan: null, log: [], busy: '', haDevices: null, haAreas: null, haFloors: null, esphomeFiles: null, esphomeScanError: null, selectedEsphomeFiles: null, pastedImports: [], addErrors: [], aiPreview: null, yamlImport: null, aiStatus: undefined, autoProposal: null, autoProposalBase: null, proposalRules: null };

// ---------------------------------------------------------------- automatic setup (no AI)
// The proposal is built by generateAutoProposal (auto.js) from a deep copy of
// the current project plus HA discovery, wizard data and imported ESPHome
// files. Nothing is applied until the user approves the preview below.

async function scanEsphomeFiles(ctx, force = false) {
  if (!server.on) return;
  if (D.esphomeFiles !== null && !force) return;
  try {
    D.esphomeFiles = await api.get('api/esphome/files');
    D.esphomeScanError = null;
    const prev = D.selectedEsphomeFiles;
    D.selectedEsphomeFiles = new Set(
      (prev ? [...prev].filter((p) => D.esphomeFiles.some((f) => f.path === p)) : D.esphomeFiles.map((f) => f.path)));
    if (prev && D.selectedEsphomeFiles.size === 0) {
      for (const f of D.esphomeFiles) D.selectedEsphomeFiles.add(f.path);
    }
  } catch (e) {
    D.esphomeFiles = [];
    D.esphomeScanError = e.body || e.message || 'nie udało się zeskanować katalogu ESPHome';
  }
  if (ctx.view() === 'start') ctx.render();
}

async function fetchHaKeys(ctx) {
  const keys = {};
  if (!server.on) return keys;
  const entries = new Set([
    ...(W.found || []).map((d) => d.entry_id),
    ...W.controllers.map((c) => c.haEntry),
    ...(ctx?.P().controllers || []).map((c) => c.haEntry),
  ].filter(Boolean));
  for (const entry of entries) {
    try {
      const r = await api.get(`api/ha/key/${entry}`);
      if (r?.key) keys[entry] = r.key;
    } catch { /* no stored key for this device */ }
  }
  return keys;
}

async function fetchHaAutomations() {
  if (!server.on || !server.ha) return [];
  try { const r = await api.get('api/ha/automations'); return Array.isArray(r) ? r : []; } catch { return []; }
}

async function parseYamlForImport(text) {
  if (server.on) {
    try { return await api.post('api/esphome/parse', { content: text }); } catch { /* fall back to local parser */ }
  }
  return parseEsphomeYaml(text);
}

function selectedImports() {
  const out = [];
  for (const f of D.esphomeFiles || []) {
    if (!D.selectedEsphomeFiles || D.selectedEsphomeFiles.has(f.path)) out.push(f.parsed);
  }
  for (const p of D.pastedImports || []) out.push(p);
  return out.filter(Boolean);
}

async function buildProposal(ctx) {
  const haKeys = await fetchHaKeys(ctx);
  const haAutomations = await fetchHaAutomations();
  const hasWizardCtrl = W.controllers.length > 0;
  const hasFoundCtrl = (W.found || []).some((d) => profileFromDevice(d)?.profile);
  const imports = selectedImports();
  const hasAnyCtrl = ctx.P().controllers.length > 0 || hasWizardCtrl || hasFoundCtrl || imports.some((p) => p?.node);
  const defaultProfile = hasAnyCtrl ? null : (document.getElementById('auto-profile')?.value || 'boneio-gen1-v07');
  const proposal = generateAutoProposal({
    project: ctx.P(),
    found: W.found || [],
    haAreas: D.haAreas || [],
    haFloors: D.haFloors || [],
    wizard: { name: W.name, floors: W.floors, controllers: W.controllers },
    imports,
    haKeys,
    haAutomations,
    defaultProfile,
    profileFromDeviceFn: profileFromDevice,
  });
  D.autoProposal = proposal;
  D.autoProposalBase = structuredClone(ctx.P());
  D.proposalRules = new Set(proposal.suggestedRules.map((r) => r.id));
  ctx.render();
  ctx.toast('Propozycja gotowa — sprawdź i zatwierdź');
}

function renderProposalPreview(ctx) {
  const { h } = ctx;
  const wrap = D.autoProposal;
  if (!wrap) return '';
  const base = D.autoProposalBase || ctx.P();
  const p = wrap.project;
  const diff = diffProjects(base, p);
  const baseCircuitIds = new Set((base.circuits || []).map((c) => c.id));
  const baseInputKeys = new Set((base.inputs || []).map((i) => `${i.ctrl}:${i.ch}`));
  const baseCtrlIds = new Set((base.controllers || []).map((c) => c.id));
  const ctrlName = (id) => p.controllers.find((c) => c.id === id)?.name || id;
  const warnHtml = wrap.warnings?.length
    ? `<div class="problems">${wrap.warnings.map((w) => `<div class="problem" style="--c:var(--warn)">${h(w)}</div>`).join('')}</div>` : '';
  const diffLine = (label, d) => {
    const bits = [];
    if (d.added.length) bits.push(`dodano ${d.added.length}`);
    if (d.changed.length) bits.push(`zmieniono ${d.changed.length}`);
    if (d.removed.length) bits.push(`usunięto ${d.removed.length}`);
    return bits.length ? `<span class="tag">${h(label)}: ${bits.join(', ')}</span>` : '';
  };
  const diffSummary = [diffLine('sterowniki', diff.controllers), diffLine('pokoje', diff.areas),
    diffLine('obwody', diff.circuits), diffLine('wejścia', diff.inputs), diffLine('reguły', diff.rules)]
    .filter(Boolean).join(' ');
  const listHtml = (title, d) => {
    const rows = [
      ...d.added.map((x) => `<li><span class="tag local">nowy</span> ${h(x.label)}</li>`),
      ...d.changed.map((x) => `<li><span class="tag ha">zmieniono</span> ${h(x.label)}</li>`),
      ...d.removed.map((x) => `<li><span class="tag err">usunięto</span> ${h(x.label)}</li>`),
    ];
    return rows.length ? `<details open><summary><b>${title}</b></summary><ul style="margin:6px 0;padding-left:20px">${rows.join('')}</ul></details>` : '';
  };
  const circuitRows = p.circuits.map((c) => {
    const isNew = !baseCircuitIds.has(c.id);
    return `<tr><td>${h(ctrlName(c.ctrl))}<br><small class="meta">${h(String(c.out).toUpperCase().replace('_', ' '))}${c.out2 ? ' + ' + h(String(c.out2).toUpperCase().replace('_', ' ')) : ''}</small></td>
      <td>${h(c.type)}</td>
      <td><input type="text" data-prop-circuit-name="${h(c.id)}" value="${h(c.name)}" aria-label="Nazwa obwodu ${h(c.id)}"></td>
      <td><select data-prop-circuit-area="${h(c.id)}" aria-label="Pokój obwodu ${h(c.id)}">
        <option value="">— bez pokoju —</option>${p.areas.map((a) => `<option value="${h(a.id)}"${a.id === c.area ? ' selected' : ''}>${h(a.name)}</option>`).join('')}</select></td>
      <td>${isNew ? `<button class="btn small ghost" data-act="proposal-del-circuit" data-id="${h(c.id)}">Usuń</button>` : '<span class="meta">istniejący</span>'}</td></tr>`;
  }).join('');
  const inputRows = p.inputs.filter((i) => i.kind !== 'unused').map((i) => {
    const key = `${i.ctrl}:${i.ch}`;
    const isNew = !baseInputKeys.has(key);
    return `<tr><td>${h(ctrlName(i.ctrl))} · ${h(String(i.ch).toUpperCase().replace('_', ' '))}</td><td>${h(i.name || i.ch)}</td>
      <td>${h(i.single || i.double || i.hold || '—')}</td>
      <td>${isNew ? `<button class="btn small ghost" data-act="proposal-del-input" data-k="${h(key)}">Usuń</button>` : '<span class="meta">istniejący</span>'}</td></tr>`;
  }).join('');
  const ctrlRows = p.controllers.map((c) => {
    const isNew = !baseCtrlIds.has(c.id);
    const nCirc = p.circuits.filter((x) => x.ctrl === c.id).length;
    const nIn = p.inputs.filter((x) => x.ctrl === c.id && x.kind !== 'unused').length;
    return `<li>${h(c.name)} <span class="meta">(${h(c.node)} · ${nCirc} obw. · ${nIn} wej.)</span>
      ${isNew ? ` <button class="btn small ghost" data-act="proposal-del-ctrl" data-id="${h(c.id)}">Usuń proponowany sterownik</button>` : ''}</li>`;
  }).join('');
  const emptyAreas = p.areas.filter((a) => !p.circuits.some((c) => c.area === a.id) && !p.inputs.some((i) => i.area === a.id && i.kind !== 'unused'));
  const templateHtml = emptyAreas.length ? `<div class="card" style="background:var(--panel2);margin-top:12px">
      <b>Pokoje bez obwodów (${emptyAreas.length})</b>
      <p class="hint" style="margin:4px 0 8px">Z Home Assistant importowane są same pokoje — bez wymyślanych świateł. Zaznacz pokoje i zastosuj szablon (1 światło + 1 przycisk), jeśli chcesz.</p>
      <div class="row wrap">${emptyAreas.map((a) => `<label class="check"><input type="checkbox" data-prop-template-room="${h(a.id)}"> ${h(a.name)}</label>`).join('')}</div>
      <button class="btn small" data-act="proposal-apply-template" style="margin-top:8px">Zastosuj szablon do zaznaczonych pokoi</button></div>` : '';
  const rulesHtml = wrap.suggestedRules?.length ? `<div class="card" style="background:var(--panel2);margin-top:12px">
      <b>Proponowane automatyzacje</b>
      <p class="hint" style="margin:4px 0 8px">Zaznaczone zostaną dodane po zatwierdzeniu. Działają też bez klocków (nie znikną w edytorze Logika).</p>
      ${wrap.suggestedRules.map((r) => `<label class="check" style="display:flex;gap:8px"><input type="checkbox" data-prop-rule="${h(r.id)}"${D.proposalRules?.has(r.id) ? ' checked' : ''}>
        <span><b>${h(r.title)}</b> <span class="meta">${r.trigger.type === 'time' ? `codziennie ${pad2(r.trigger.h)}:${pad2(r.trigger.m)}` : ''}</span></span></label>`).join('')}</div>` : '';
  return `<div class="card" style="margin-bottom:24px;border:2px solid var(--accent)" id="proposal-preview">
    <h2 style="margin-top:0">📋 Propozycja konfiguracji — podgląd przed zatwierdzeniem</h2>
    ${diffSummary ? `<p style="display:flex;gap:6px;flex-wrap:wrap">${diffSummary}</p>` : '<p class="hint">Brak zmian względem obecnego projektu.</p>'}
    ${warnHtml}
    <details open><summary><b>Sterowniki (${p.controllers.length})</b></summary><ul style="margin:6px 0;padding-left:20px">${ctrlRows}</ul></details>
    ${listHtml('Zmiany obwodów', diff.circuits)}
    ${listHtml('Zmiany wejść', diff.inputs)}
    <details open><summary><b>Obwody i przypisanie zacisków (${p.circuits.length})</b> — możesz zmienić nazwę i pokój</summary>
      <div class="card scroll" style="margin-top:8px"><table class="stack"><thead><tr><th>Zacisk</th><th>Rodzaj</th><th>Nazwa</th><th>Pokój</th><th></th></tr></thead>
      <tbody>${circuitRows || '<tr><td colspan="5">Brak obwodów</td></tr>'}</tbody></table></div></details>
    <details><summary><b>Wejścia (${p.inputs.filter((i) => i.kind !== 'unused').length})</b></summary>
      <div class="card scroll" style="margin-top:8px"><table class="stack"><thead><tr><th>Wejście</th><th>Nazwa</th><th>Akcja</th><th></th></tr></thead>
      <tbody>${inputRows || '<tr><td colspan="4">Brak wejść</td></tr>'}</tbody></table></div></details>
    ${templateHtml}
    ${rulesHtml}
    <div class="row wrap" style="gap:8px;margin-top:14px">
      <button class="btn primary" data-act="proposal-apply">✓ Zastosuj propozycję</button>
      <button class="btn ghost" data-act="proposal-cancel">✕ Odrzuć propozycję</button>
    </div>
    <p class="hint">Zastosowanie poprzedzi kopia zapasowa projektu; zmianę cofniesz przyciskiem „Cofnij”.</p>
  </div>`;
}
const pad2 = (n) => String(n).padStart(2, '0');

function deleteProposalCircuit(ctx, id) {
  const p = D.autoProposal?.project;
  if (!p) return;
  p.circuits = p.circuits.filter((c) => c.id !== id);
  for (const inp of p.inputs) {
    for (const g of ['single', 'double', 'hold']) {
      if (String(inp[g] || '').split(':')[1] === id) inp[g] = '';
    }
  }
  ctx.render();
}

// Reset wizard to empty state (called when switching to Start tab)
export function resetWizardIfNeeded() {
  if (!W.initialized && W.floors.every((f) => f.rooms.length === 0) && W.controllers.length === 0) {
    W = emptyWizard();
  }
}

function markInitialized() { W.initialized = true; }

function need() {
  let out = 0; let inp = 0;
  for (const f of W.floors) for (const r of f.rooms) { out += +r.lights + +r.sockets + 2 * r.covers; inp += +r.buttons + 2 * r.covers; }
  const have = W.controllers.reduce((a, c) => { const k = cap(c.profile); return { out: a.out + k.out, in: a.in + k.in }; }, { out: 0, in: 0 });
  const warnings = W.controllers.length && W.floors.some((f) => f.rooms.length > 0)
    ? buildFromWizard({ name: W.name, floors: W.floors, controllers: structuredClone(W.controllers) }).warnings
    : [];
  return { out, inp, have, warnings };
}

export function vStart(ctx) {
  const { h } = ctx; const n = need();
  const okOut = n.out <= n.have.out; const okIn = n.inp <= n.have.in; const fits = !n.warnings.length;
  const hasContent = W.floors.some((f) => f.rooms.length > 0);
  const canBuild = hasContent && W.controllers.length > 0;
  const num = (fi, ri, k, v) => `<input type="number" min="0" max="20" data-w="${fi}:${ri}:${k}" value="${h(v)}" aria-label="${k}">`;
  const floors = W.floors.map((f, fi) => `<div class="card wz-floor"><div class="fl-head"><input type="text" data-w="${fi}::name" value="${h(f.name)}" aria-label="Nazwa piętra" style="font-weight:700">
      <button class="btn small ghost" data-act="w-del-floor" data-f="${fi}">Usuń piętro</button></div>
    <table class="wz"><thead><tr><th>Pokój</th><th title="Obwody oświetlenia">Światła</th><th title="Gniazda sterowane">Gniazda</th><th>Rolety</th><th title="Przyciski w ścianie (bez przycisków rolet)">Przyciski</th><th></th></tr></thead>
    <tbody>${f.rooms.length ? f.rooms.map((r, ri) => `<tr><td><input type="text" data-w="${fi}:${ri}:name" value="${h(r.name)}" aria-label="Nazwa pokoju"></td>
      <td>${num(fi, ri, 'lights', r.lights)}</td><td>${num(fi, ri, 'sockets', r.sockets)}</td><td>${num(fi, ri, 'covers', r.covers)}</td><td>${num(fi, ri, 'buttons', r.buttons)}</td>
      <td><button class="btn small ghost" data-act="w-del-room" data-f="${fi}" data-r="${ri}" aria-label="Usuń ${h(r.name)}">✕</button></td></tr>`).join('') : '<tr><td colspan="6" class="hint" style="text-align:center;padding:12px">Dodaj pokoje przyciskami poniżej</td></tr>'}</tbody></table>
    <div class="row wrap">${(ROOM_PRESETS[f.name] || ROOM_PRESETS.Parter).filter((p) => !f.rooms.some((r) => r.name === p)).map((p) => `<button class="btn small ghost" data-act="w-add-room" data-f="${fi}" data-n="${h(p)}">+ ${h(p)}</button>`).join('')}
      <button class="btn small" data-act="w-add-room" data-f="${fi}" data-n="">+ inny pokój</button></div></div>`).join('');
  const ctrls = W.controllers.map((c, ci) => { const k = cap(c.profile); return `<div class="wz-ctrl"><select data-wc="${ci}:profile">${BONEIO.map((p) => `<option value="${p.id}"${p.id === c.profile ? ' selected' : ''}>${h(p.label)}</option>`).join('')}</select>
    <input type="text" data-wc="${ci}:name" value="${h(c.name)}" aria-label="Nazwa sterownika"><button class="btn small ghost" data-act="w-del-ctrl" data-c="${ci}" aria-label="Usuń sterownik">✕</button>
    <span class="meta">${k.out} wyjść · ${k.in} wejść${c.haEntry ? ' · <span class="tag local">z HA</span>' : ''}</span></div>`; }).join('');
  const found = (W.found || []).filter((d) => !W.controllers.some((c) => c.haEntry && c.haEntry === d.entry_id));
  const foundHtml = server.on ? (W.found === null ? '<p class="hint">Szukam sterowników w Home Assistant…</p>'
    : found.length ? `<p class="hint">Znalezione w Home Assistant:</p>${found.map((d) => { const g = profileFromDevice(d); return `<div class="wz-ctrl"><b>${h(d.name || d.title)}</b><span class="meta">${h(d.model || '?')} · ${h(d.host)}</span>
      ${g?.profile ? `<button class="btn small" data-act="w-use" data-e="${h(d.entry_id)}">Użyj</button>` : '<span class="meta">nieobsługiwana płyta</span>'}</div>`; }).join('')}` : '<p class="hint">W Home Assistant nie ma jeszcze sterowników ESPHome — dodaj je ręcznie poniżej.</p>') : '';
  const noCtrlHint = !W.controllers.length ? '<p class="hint warn">Dodaj sterownik z Home Assistant (powyżej) lub ręcznie, żeby móc utworzyć projekt.</p>' : '';
  const haAreasBtn = server.on && D.haAreas?.length ? `<button class="btn small ghost" data-act="w-import-ha-areas">Importuj pokoje z HA (${D.haAreas.length})</button>` : '';

  // Automatic setup panel — available without HA as long as the server runs
  // (and locally in the browser from wizard + pasted YAML).
  const foundUsable = (W.found || []).filter((d) => profileFromDevice(d)?.profile).length;
  const hasAnyCtrl = ctx.P().controllers.length > 0 || W.controllers.length > 0 || foundUsable > 0
    || (D.esphomeFiles || []).some((f) => f.parsed?.node);
  const filesCount = D.esphomeFiles?.length;
  const filesHtml = !server.on
    ? '<p class="hint">Skanowanie katalogu ESPHome działa w dodatku do Home Assistant. Tutaj wklej plik YAML poniżej.</p>'
    : D.esphomeFiles === null
      ? `<p class="hint">Nie zeskanowano jeszcze katalogu ESPHome.</p><button class="btn small" data-act="auto-scan">Skanuj katalog ESPHome</button>`
      : D.esphomeScanError
        ? `<p class="hint warn">Błąd skanowania: ${h(D.esphomeScanError)}</p><button class="btn small" data-act="auto-scan">Spróbuj ponownie</button>`
        : filesCount
          ? `<p class="hint">Znalezione pliki (odznacz te, których nie chcesz importować):</p>${D.esphomeFiles.map((f) => {
            const pf = f.parsed || {};
            const cnt = `${pf.outputs?.length || 0} wyjść · ${pf.inputs?.length || 0} wejść`;
            return `<label class="check"><input type="checkbox" data-esphome-file="${h(f.path)}"${!D.selectedEsphomeFiles || D.selectedEsphomeFiles.has(f.path) ? ' checked' : ''}>
              <span><code>${h(f.path)}</code> <span class="meta">${h(pf.node || '?')} · ${h(pf.profile || 'nieznana płyta')} · ${cnt}${pf.warnings?.length ? ` · ${pf.warnings.length} ostrzeżeń` : ''}${pf.error ? ' · błąd analizy' : ''}</span></span></label>`;
          }).join('')}<button class="btn small ghost" data-act="auto-scan" style="margin-top:6px">Odśwież skan</button>`
          : '<p class="hint">W katalogu ESPHome nie ma plików YAML.</p><button class="btn small" data-act="auto-scan">Skanuj ponownie</button>';
  const profileSelect = !hasAnyCtrl ? `<label class="f" style="max-width:420px"><span>Model sterownika do dodania (nie wykryto żadnego)</span>
      <select id="auto-profile">${PROFILES.map((p) => `<option value="${h(p.id)}"${p.id === 'boneio-gen1-v07' ? ' selected' : ''}>${h(p.label)}</option>`).join('')}</select></label>` : '';
  const autoSetupHtml = `<div class="card highlight" style="margin-bottom:24px;border-left:4px solid var(--accent)">
      <h2 style="margin-top:0">⚡ Szybka konfiguracja</h2>
      <p class="hint" style="margin-bottom:12px">Automatyczna konfiguracja bez AI: uzupełnia obecny projekt danymi z kreatora poniżej, Home Assistant (sterowniki i same pokoje — bez wymyślonych obwodów) oraz zeskanowanymi plikami ESPHome. Najpierw zobaczysz podgląd różnic — nic nie zmieni się bez Twojego zatwierdzenia.</p>
      <div class="auto-setup-status" style="display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));margin-bottom:12px">
        <div class="status-item" style="padding:12px;background:var(--bg2);border-radius:8px">
          <div style="font-weight:600;margin-bottom:4px">🔌 Sterowniki</div>
          ${foundUsable ? `<span class="tag local">${foundUsable} w HA</span>` : '<span class="meta">brak w HA (można dodać ręcznie)</span>'}
        </div>
        <div class="status-item" style="padding:12px;background:var(--bg2);border-radius:8px">
          <div style="font-weight:600;margin-bottom:4px">🏠 Pokoje</div>
          ${D.haAreas?.length ? `<span class="tag local">${D.haAreas.length} w HA</span>` : '<span class="meta">brak w HA (opisz dom poniżej)</span>'}
        </div>
        <div class="status-item" style="padding:12px;background:var(--bg2);border-radius:8px">
          <div style="font-weight:600;margin-bottom:4px">📁 Pliki ESPHome</div>
          ${server.on ? (filesCount ? `<span class="tag local">${filesCount} plików</span>` : '<span class="meta">brak / nieskanowane</span>') : '<span class="meta">tylko wklejony YAML</span>'}
        </div>
        <div class="status-item" style="padding:12px;background:var(--bg2);border-radius:8px">
          <div style="font-weight:600;margin-bottom:4px">🤖 Asystent AI</div>
          ${D.aiStatus?.available ? '<span class="tag local">Dostępny</span>' : '<span class="meta">opcjonalny, nieskonfigurowany</span>'}
        </div>
      </div>
      ${!server.on ? '<p class="hint warn">Tryb przeglądarki: działa automatyczna konfiguracja z kreatora i wklejonych plików YAML; skanowanie katalogu i klucze z HA wymagają serwera dodatku.</p>' : ''}
      ${!server.ha && server.on ? '<p class="hint">Home Assistant jest niedostępny — szybka konfiguracja działa dalej (kreator + pliki ESPHome).</p>' : ''}
      ${profileSelect}
      <button class="btn primary big" data-act="auto-setup" style="width:100%;margin-bottom:8px">🚀 Automatyczna konfiguracja</button>
      <details style="margin-top:10px"><summary><b>Pliki ESPHome do importu</b></summary>
        <div style="margin-top:8px">${filesHtml}</div>
        <label class="f" style="margin-top:12px"><span>Albo wklej plik YAML (boneIO / wygenerowany)</span>
          <textarea id="auto-yaml" rows="4" placeholder="esphome:&#10;  name: boneio-r1&#10;..."></textarea></label>
        <button class="btn small" data-act="auto-import-paste">Importuj wklejony plik do propozycji</button>
        ${D.pastedImports?.length ? `<p class="hint">Wklejonych plików w propozycji: ${D.pastedImports.length}</p>` : ''}
      </details>
      ${server.on && D.aiStatus?.available ? `
        <div style="margin-top:16px;padding-top:16px;border-top:1px solid var(--border)">
          <label class="f"><span>Lub opisz dom po polsku (AI)</span>
            <textarea id="ai-quick" rows="2" placeholder="Np.: Dom parterowy, 4 pokoje, w każdym 2 światła i 2 przyciski." style="margin-top:4px"></textarea>
          </label>
          <button class="btn" data-act="ai-quick-generate" style="margin-top:8px">Wygeneruj z AI</button>
        </div>` : ''}
    </div>`;

  const welcomeHtml = ctx.firstRun?.() ? `<div class="card" style="margin-bottom:24px;border-left:4px solid var(--ok)">
      <h2 style="margin-top:0">Jak zacząć?</h2>
      <p class="lede" style="margin-bottom:12px">To jest pusty projekt — przykładowy dom nie jest tu wczytany jako Twój. Wybierz:</p>
      <div class="row wrap" style="gap:8px">
        <button class="btn primary" data-act="auto-setup">⚡ Automatycznie</button>
        <button class="btn" data-act="start-manual">✍️ Ręcznie (kreator poniżej)</button>
        <button class="btn" data-act="auto-scan">📁 Import z katalogu ESPHome</button>
        <button class="btn ghost" data-act="start-sample">Zobacz przykładowy dom</button>
      </div>
      <p class="hint" style="margin-top:8px">Automatycznie: użyje pokoi i sterowników z kreatora, urządzeń z Home Assistant i plików ESPHome. Ręcznie: opisujesz dom w kreatorze poniżej. Import: zeskanuj katalog ESPHome lub wklej plik YAML. Przykładowy dom otworzysz tylko do podglądu — cofnięcie przywraca pusty projekt.</p>
    </div>` : '';

  const proposalHtml = renderProposalPreview(ctx);

  return `<h1>Start — opisz swój dom</h1>
  <p class="lede">Konfigurator automatycznie rozłoży obwody na sterowniki, podłączy przyciski i przygotuje wszystko dla ESPHome i Home Assistant.</p>
  ${welcomeHtml}
  ${autoSetupHtml}
  ${proposalHtml}
  <div class="wz-grid" id="wz"><div>
    <label class="f"><span>Nazwa domu</span><input type="text" data-wn value="${h(W.name)}"></label>
    ${floors}<div class="row wrap"><button class="btn" data-act="w-add-floor">+ Piętro</button>${haAreasBtn}</div></div>
  <aside class="card wz-side"><h2>Sterowniki</h2>${foundHtml}${ctrls}<button class="btn small" data-act="w-add-ctrl">+ Sterownik</button>
    ${noCtrlHint}
    ${hasContent ? `<div class="wz-need"><div class="${okOut ? 'ok' : 'bad'}">Wyjścia: <b>${n.out}</b> potrzebne / ${n.have.out} dostępne</div><div class="${okIn ? 'ok' : 'bad'}">Wejścia: <b>${n.inp}</b> potrzebne / ${n.have.in} dostępne</div>
    ${W.controllers.length && fits ? '<div class="ok">Wszystko się mieści ✔</div>' : W.controllers.length ? `<div class="bad">${h(n.warnings[0])}${n.warnings.length > 1 ? ` (+${n.warnings.length - 1})` : ''}</div><button class="btn small" data-act="w-fit">Dobierz sterowniki automatycznie</button>` : ''}</div>` : ''}
    <p class="hint">Każda roleta zajmuje 2 wyjścia i 2 przyciski (góra/dół). Przycisk pokoju: kliknięcie — światło, podwójne — drugie światło, przytrzymanie — gasi cały pokój.</p>
    <button class="btn primary big" data-act="w-build"${canBuild ? '' : ' disabled'}>Utwórz projekt</button>
    <p class="hint">Obecny projekt zostanie zastąpiony — możesz to cofnąć przyciskiem „Cofnij".</p></aside></div>`;
}


export async function discover(ctx) {
  if (!server.on) return;
  if (W.found === null) {
    try { W.found = await api.get('api/ha/devices'); } catch { W.found = []; }
  }
  if (D.haAreas === null && server.ha) {
    try { D.haAreas = await api.get('api/ha/areas'); } catch { D.haAreas = []; }
  }
  if (D.haFloors === null && server.ha) {
    try { D.haFloors = await api.get('api/ha/floors'); } catch { D.haFloors = []; }
  }
  if (D.esphomeFiles === null) await scanEsphomeFiles(ctx);
  if (D.aiStatus === undefined) {
    try { D.aiStatus = await api.get('api/ai/status'); } catch { D.aiStatus = null; }
  }
  if (ctx.view() === 'start') ctx.render();
}

function useDevice(d) {
  const g = profileFromDevice(d);
  const node = /\.local$/.test(d.host || '') ? d.host.replace(/\.local$/, '') : slug(d.title || d.name || 'boneio').replace(/_/g, '-');
  W.controllers.push({ profile: g.profile, pairs: g.pairs || {}, name: d.name || d.title, node: node.slice(0, 31), address: d.host || '', haEntry: d.entry_id });
  markInitialized();
}

function fit() {
  for (let i = W.controllers.length + 1; i <= 12; i++) {
    if (!need().warnings.length) break;
    W.controllers.push({ profile: 'boneio-gen1-v07', name: `Rozdzielnica R${i}`, node: `boneio-r${i}`, address: '' });
  }
}

// ---------------------------------------------------------------- deployment
const ctrlHost = (c) => c.address || `${c.node}.local`;
function logLines(lines) {
  D.log.push(...lines); if (D.log.length > 3000) D.log.splice(0, D.log.length - 3000);
  const el = document.getElementById('joblog');
  if (el) { el.textContent = D.log.join('\n'); el.scrollTop = el.scrollHeight; }
}
const say = (s) => logLines([`» ${s}`]);

export function vDeploy(ctx) {
  const { h, P } = ctx; const p = P();
  const pr = validate(p); const errs = pr.filter((x) => x.level === 'error');
  if (!server.on) {
    return `<h1>Wdrożenie</h1><p class="lede">Ta strona działa teraz w samej przeglądarce, więc nie może sama zapisać plików ani wgrać sterowników. Masz dwie drogi:</p>
    <div class="dep-grid"><div class="card"><h2>Automatycznie — dodatek do Home Assistant</h2><ol class="steps">
      <li>W Home Assistant: <b>Ustawienia → Dodatki → Sklep z dodatkami</b>, menu ⋮ → <b>Repozytoria</b>.</li>
      <li>Dodaj adres: <code>${h(REPO_URL)}</code></li><li>Zainstaluj „Konfigurator boneIO" i włącz „Pokaż na pasku bocznym".</li>
      <li>W konfiguratorze w HA wczytaj ten projekt (menu „Wczytaj") i kliknij <b>Zrób wszystko</b>.</li></ol>
      <button class="btn" data-act="copy-json">Kopiuj projekt do przeniesienia</button></div>
    <div class="card"><h2>Ręcznie — kopiuj i wklej</h2><p>Zakładka <a href="#eksport">Eksport</a> ma gotowe pliki: YAML dla każdego sterownika, <code>secrets.yaml</code> i automatyzacje HA, z instrukcją krok po kroku.</p></div></div>`;
  }
  const busy = D.busy; const dis = busy ? ' disabled' : '';
  const planHtml = D.plan ? `<table class="tbl plan"><tbody>${D.plan.map((f) => `<tr><td><code>${h(f.path)}</code></td><td><span class="tag ${f.status === 'same' ? 'ha' : f.status === 'new' ? 'local' : 'ha_first'}">${{ same: 'bez zmian', new: 'nowy', changed: 'zmiana' }[f.status]}</span>
    ${f.foreign ? '<span class="tag err">plik pisany ręcznie</span>' : ''}</td><td>${f.diff ? `<details><summary>różnice</summary><pre class="code">${h(f.diff)}</pre></details>` : ''}</td></tr>`).join('')}</tbody></table>` : '';
  const ha = D.haDevices;
  const installDis = (dis || errs.length || !server.esphome) ? ' disabled' : '';
  const ctrlRows = p.controllers.map((c) => { const inHa = ha && findHa(ha, c); return `<tr><td><b>${h(c.name)}</b><br><small class="meta">${h(c.node)} · ${h(ctrlHost(c))}</small></td>
    <td><button class="btn small" data-act="d-validate" data-n="${h(c.node)}"${dis}>Sprawdź</button> <button class="btn small" data-act="d-install" data-n="${h(c.node)}"${installDis}>Wgraj</button>
      <button class="btn small ghost" data-act="d-test" data-n="${h(c.node)}" title="Test wyjść i rozpoznawanie wejść">Test wejść/wyjść</button></td>
    <td>${!server.ha ? '<span class="meta">brak połączenia z HA</span>' : inHa ? '<span class="tag local">w HA</span>' : `<button class="btn small" data-act="d-add" data-n="${h(c.node)}"${dis}>Dodaj do HA</button>`}</td></tr>`; }).join('');
  const addErrHtml = D.addErrors.length ? `<div class="problems">${D.addErrors.map((e) => `<div class="problem" style="--c:var(--warn)">${h(e)}</div>`).join('')}</div>` : '';
  return `<h1>Wdrożenie</h1><p class="lede">Jeden przycisk zapisuje pliki w ESPHome, sprawdza je, wgrywa na sterowniki, dodaje sterowniki do Home Assistant i ustawia piętra, pokoje, etykiety i automatyzacje. Każdy krok możesz też uruchomić osobno.</p>
  ${errs.length ? `<div class="problems">${errs.map((x) => `<div class="problem" style="--c:var(--err)">${h(x.msg)}</div>`).join('')}</div>` : ''}
  <div class="row" style="margin:6px 0 18px"><button class="btn primary big" data-act="d-all"${dis || (errs.length ? ' disabled' : '')}>Zrób wszystko</button>
    ${busy ? `<span class="spin"></span><b>${h(busy)}</b><button class="btn small ghost" data-act="d-stop">Przerwij</button>` : ''}<span class="grow"></span>
    <span class="meta">ESPHome: ${server.esphome ? 'dostępny' : 'brak — wgrywaj w ESPHome Device Builder'} · Home Assistant: ${server.ha ? 'połączony' : 'brak'}</span></div>
  <div class="dep-grid"><div>
    <div class="card"><h2>1. Pliki ESPHome</h2><p class="hint">Trafiają do <code>${h(server.info?.esphome_dir || 'esphome')}</code>. Zmieniane pliki są wcześniej kopiowane do <code>.konfigurator-kopie</code>.</p>
      <div class="row"><button class="btn" data-act="d-plan"${dis}>Pokaż zmiany</button><button class="btn" data-act="d-apply"${dis}>Zapisz pliki</button></div>${planHtml}</div>
    <div class="card"><h2>2. Sterowniki</h2><table class="tbl"><tbody>${ctrlRows}</tbody></table>
      <p class="hint">Pierwsze wgranie trwa kilka minut (kompilacja). Sterownik musi być w sieci; gdy ma dziś inną nazwę, wpisz jego adres IP w ustawieniach sterownika.</p>
      ${ioPanelHtml(ctx)}</div>
    <div class="card"><h2>3. Home Assistant</h2><p class="hint">Tworzy brakujące piętra, pokoje i etykiety, przypisuje urządzenia do pokoi i zapisuje automatyzacje z prefiksem <code>ks_</code>. Automatyzacje ks_ spoza projektu pokazuje przed synchronizacją i usuwa je dopiero po Twoim potwierdzeniu; Twoich automatyzacji nie rusza.</p>
      ${addErrHtml}
      <div class="row wrap"><button class="btn" data-act="d-sync"${dis || (server.ha ? '' : ' disabled')}>Synchronizuj z Home Assistant</button>
      <button class="btn ghost" data-act="d-list-ha-backups"${server.ha ? '' : ' disabled'}>Pokaż kopie automatyzacji ks_</button></div>
      <div id="ha-backups-list" style="margin-top:8px"></div>
      <p class="hint">Przed synchronizacją konfigurator zapisuje kopię automatyzacji <code>ks_</code>, które zmieni lub usunie — możesz ją tu przywrócić.</p></div></div>
    <div class="card"><h2>Dziennik</h2><pre class="code log" id="joblog">${h(D.log.join('\n') || 'Tu pojawią się komunikaty.')}</pre></div></div>`;
}

const findHa = (devs, c) => devs.find((d) => (d.name || '').toLowerCase() === c.name.toLowerCase() || (d.host || '').replace(/\.local$/, '') === c.node || (c.address && d.host === c.address));

function payload(ctx) {
  const p = ctx.P();
  return { files: genFiles(p).map(({ path, content }) => ({ path, content })), secrets: secretsMap(p, ctx.keyFor), project: p };
}

async function step(ctx, label, fn) {
  D.busy = label; ctx.render();
  try { return await fn(); } finally { D.busy = ''; ctx.render(); }
}

async function plan(ctx) { D.plan = await api.post('api/plan', payload(ctx)); return D.plan; }

async function apply(ctx, force = []) {
  const r = await api.post('api/apply', { ...payload(ctx), force });
  say(r.written.length ? `Zapisano: ${r.written.join(', ')}${r.backup ? ` (kopia: ${r.backup})` : ''}` : 'Pliki były już aktualne');
  D.plan = null; return r;
}

async function ensureFilesWritten(ctx, force = []) {
  const pl = await plan(ctx);
  const foreign = pl.filter((f) => f.foreign && !force.includes(f.path)).map((f) => f.path);
  if (foreign.length) {
    const e = new Error(`Zablokowane przez pliki ręczne: ${foreign.join(', ')}`);
    e.blocked = foreign;
    throw e;
  }
  const changed = pl.filter((f) => f.status !== 'same');
  if (changed.length) {
    await apply(ctx, force);
  }
  return pl;
}

// Copy the browser's current project before the UI replaces it wholesale
// (auto setup / AI / wizard). The server file may lag behind autosave, so the
// current project is sent with the request and backed up verbatim.
async function backupBeforeReplace(ctx) {
  if (!server.on) return true;
  try {
    await api.post('api/backups/projects/before-replace', ctx.P());
    return true;
  } catch (e) {
    ctx.toast(`Nie udało się utworzyć kopii projektu przed zastąpieniem — przerwano (${e.body || e.message})`);
    say(`Nie udało się utworzyć kopii przed zastąpieniem projektu — nic nie zastąpiono`);
    return false;
  }
}

const JOB_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes

async function job(ctx, kind, node) {
  const c = ctx.P().controllers.find((x) => x.node === node);
  const { job: id } = await api.post(`api/esphome/${kind}/${node}`, kind === 'install' ? { address: ctrlHost(c) } : {});
  D.job = id;
  const buf = [];
  const startTime = Date.now();
  const st = await follow(id, kind === 'validate' ? (l) => buf.push(...l) : logLines, JOB_TIMEOUT_MS);
  D.job = null;
  if (st === 'timeout') {
    try { await api.del(`api/jobs/${id}`); } catch { /* best effort */ }
    say(`${kind === 'install' ? 'Wgrywanie' : 'Sprawdzenie'} ${node}: TIMEOUT po ${Math.round((Date.now() - startTime) / 60000)} min — zatrzymano zadanie`);
    return false;
  }
  if (kind === 'validate' && st !== 'ok') {
    const i = buf.findIndex((l) => /Failed config|ERROR/.test(l));
    logLines(i >= 0 ? buf.slice(i) : buf.slice(-60));
  }
  say(`${kind === 'install' ? 'Wgrywanie' : 'Sprawdzenie'} ${node}: ${st === 'ok' ? 'OK' : 'BŁĄD'}`);
  return st === 'ok';
}

async function haDevices() { try { D.haDevices = await api.get('api/ha/devices'); } catch { D.haDevices = []; } return D.haDevices; }

async function addToHa(ctx, c) {
  try {
    const r = await api.post('api/ha/add', { host: ctrlHost(c), key: ctx.keyFor(c.node) });
    say(`${c.name}: ${r.result}`);
    return true;
  } catch (e) {
    const msg = `${c.name}: nie udało się dodać do HA — ${e.body || e.message}`;
    D.addErrors.push(msg);
    say(msg);
    return false;
  }
}

// ---- Live IO test panel: exact output switching + press-to-recognise input listening ----
function stopIoListen() {
  if (D.io?.timer) { clearInterval(D.io.timer); D.io.timer = null; }
  if (D.io) D.io.listening = false;
}

function ioPanelHtml(ctx) {
  const io = D.io;
  if (!io) return '';
  const { h, P } = ctx; const p = P();
  const ctrl = p.controllers.find((c) => c.node === io.node);
  if (!ctrl) return '';
  const circuits = p.circuits.filter((c) => c.ctrl === ctrl.id);
  const outBtn = (c, action, label) => `<button class="btn small" data-act="d-io-out" data-c="${h(c.id)}" data-a="${action}"${server.ha && server.on ? '' : ' disabled'}>${label}</button>`;
  const outRows = circuits.length ? circuits.map((c) => `<tr><td>${h(c.name)}<br><small class="meta">${h(String(c.out).toUpperCase().replace('_', ' '))}${c.out2 ? ' + ' + h(String(c.out2).toUpperCase().replace('_', ' ')) : ''} · ${h(c.type)}</small></td>
    <td style="white-space:nowrap">${c.type === 'cover'
      ? `${outBtn(c, 'on', 'Otwórz')} ${outBtn(c, 'off', 'Zamknij')}`
      : `${outBtn(c, 'on', 'Włącz')} ${outBtn(c, 'off', 'Wyłącz')} ${outBtn(c, 'toggle', 'Przełącz')}`}</td></tr>`).join('')
    : '<tr><td colspan="2" class="hint">Ten sterownik nie ma obwodów w projekcie.</td></tr>';
  const found = io.found ? `<div class="card" style="background:var(--panel2);margin-top:12px">
      <b>Rozpoznano wejście ${h(String(io.found.ch).toUpperCase().replace('_', ' '))}</b>
      <span class="meta">(${h(io.found.entity_id || 'bez encji HA')}${io.found.name && io.found.name !== io.found.ch ? ` · „${h(io.found.name)}”` : ''})</span>
      <div class="f2" style="margin-top:8px">
        <label class="f"><span>Nazwa wejścia</span><input type="text" id="io-found-name" value="${h(io.found.kind === 'unused' ? '' : (io.found.name || ''))}" placeholder="np. Przycisk przy drzwiach"></label>
        <label class="f"><span>Pokój</span><select id="io-found-area"><option value="">— bez pokoju —</option>
          ${p.areas.map((a) => `<option value="${h(a.id)}"${io.found.area === a.id ? ' selected' : ''}>${h(a.name)}</option>`).join('')}</select></label>
      </div>
      <div class="row wrap" style="margin-top:8px"><button class="btn primary small" data-act="d-io-assign">Przypisz nazwę i pokój</button>
      <button class="btn small ghost" data-act="d-io-listen-start">Nasłuchaj ponownie</button></div></div>` : '';
  const listenWarnings = (io.listenWarnings || []).map((w) => `<div class="problem" style="--c:var(--warn)">${h(w.message)}</div>`).join('');
  return `<div class="card" id="io-panel" style="margin-top:16px;border:2px solid var(--accent)">
    <div class="row wrap"><h2 style="margin:0">Test wejść i wyjść: ${h(ctrl.name)}</h2><span class="grow"></span>
      <button class="btn small ghost" data-act="d-io-close">Zamknij</button></div>
    ${!server.on ? '<p class="hint warn">Panel testowy działa w dodatku do Home Assistant (połączony serwer).</p>' : ''}
    ${server.on && !server.ha ? '<p class="hint warn">Brak połączenia z Home Assistant — test wyjść i nasłuch wymagają HA.</p>' : ''}
    <h3>Test wyjść</h3>
    <p class="hint warn">Wyjścia sterują instalacją elektryczną. Każde przełączenie wymaga osobnego potwierdzenia i trafia do dokładnej encji obwodu w HA.</p>
    <table class="tbl"><tbody>${outRows}</tbody></table>
    <h3>Rozpoznawanie wejść</h3>
    <p class="hint">Uruchom nasłuch, naciśnij fizyczny przycisk w ścianie — konfigurator wskaże konkretne wejście, a Ty je nazwiesz i przypiszesz do pokoju. Działają encje zdarzeń przycisków (gdy włączone jest wysyłanie kliknięć do HA), czujniki oraz wolne wejścia udostępnione opcją poniżej.</p>
    <label class="check"><input type="checkbox" data-io-expose${p.settings?.exposeUnusedInputs ? ' checked' : ''}> Udostępniaj nieużywane wejścia (i przyciski rolety „trzymaj”) w HA, aby dało się je rozpoznać</label>
    <p class="hint">Po zmianie tej opcji zapisz pliki i wgraj firmware na sterownik (krok „Zrób wszystko”), zanim rozpoczniesz nasłuch dla wolnych wejść.</p>
    ${listenWarnings}
    <div class="row wrap" style="margin-top:8px">
      ${io.listening
        ? `<span class="spin"></span><b>Nasłuch trwa — naciśnij przycisk…</b><button class="btn small" data-act="d-io-listen-stop">Zatrzymaj nasłuch</button>`
        : `<button class="btn small primary" data-act="d-io-listen-start"${server.ha && server.on ? '' : ' disabled'}>▶ Nasłuch — naciśnij przycisk</button>`}
    </div>
    ${found}
    ${io.msg ? `<p class="hint" style="margin-top:8px">${h(io.msg)}</p>` : ''}
    ${io.err ? `<p class="hint err" style="margin-top:8px">${h(io.err)}</p>` : ''}
  </div>`;
}

async function ioTestOutput(ctx, circuitId, action) {
  const p = ctx.P();
  const circuit = p.circuits.find((c) => c.id === circuitId);
  const ctrl = circuit && p.controllers.find((c) => c.id === circuit.ctrl);
  if (!circuit || !ctrl) return;
  const verb = { on: circuit.type === 'cover' ? 'otworzyć' : 'włączyć', off: circuit.type === 'cover' ? 'zamknąć' : 'wyłączyć', toggle: 'przełączyć' }[action] || action;
  const ok = await ctx.ask(`<h2>Przełączyć wyjście?</h2>
    <p>Wyjścia sterują instalacją elektryczną. Czy na pewno chcesz ${verb} obwód <b>${ctx.h(circuit.name)}</b>
    (${ctx.h(ctrl.name)}, ${ctx.h(String(circuit.out).toUpperCase().replace('_', ' '))}) przez Home Assistant?</p>`);
  if (!ok) { D.io.msg = 'Anulowano — wyjścia bez zmian.'; D.io.err = ''; ctx.render(); return; }
  try {
    const r = await api.post(`api/esphome/test/${ctrl.node}/output/${circuit.out}`, { circuit_id: circuit.id, action, project: ctx.P() });
    D.io.msg = `${r.message || 'Wykonano'} (encja ${r.entity_id || '?'})`;
    D.io.err = '';
    say(`Test wyjścia ${circuit.name}: ${D.io.msg}`);
  } catch (e) {
    D.io.err = e.body || e.message || 'Błąd testu wyjścia';
    D.io.msg = '';
    say(`Test wyjścia ${circuit.name} nie powiódł się: ${D.io.err}`);
  }
  ctx.render();
}

async function ioListenStart(ctx) {
  const ctrl = ctx.P().controllers.find((c) => c.node === D.io?.node);
  if (!ctrl) return;
  stopIoListen();
  D.io.channels = inputs(ctrl).map((i) => i.id);
  try {
    const r = await api.post(`api/esphome/inputs/${ctrl.node}/listen/start`, { project: ctx.P(), channels: D.io.channels });
    D.io.snapshot = r.snapshot || {};
    D.io.listenWarnings = r.warnings || [];
    D.io.found = null; D.io.err = '';
    D.io.msg = r.watch?.length ? 'Nasłuch uruchomiony — naciśnij przycisk w ścianie.' : 'Brak wejść do nasłuchu dla tego sterownika.';
    D.io.listening = true;
    const poll = async () => {
      if (!D.io?.listening || D.io.pollBusy) return;
      D.io.pollBusy = true;
      try {
        const pr = await api.post(`api/esphome/inputs/${ctrl.node}/listen/poll`, { project: ctx.P(), channels: D.io.channels, snapshot: D.io.snapshot });
        D.io.snapshot = pr.snapshot || D.io.snapshot;
        if (pr.changed?.length) {
          stopIoListen();
          D.io.found = { ...pr.changed[0], area: ctx.P().inputs.find((i) => i.ctrl === ctrl.id && i.ch === pr.changed[0].ch)?.area || '' };
          D.io.msg = pr.changed.length > 1 ? `Rozpoznano ${pr.changed.length} wejść naraz — pokazano pierwsze (${pr.changed[0].ch}).` : '';
          ctx.render();
        }
      } catch { /* transient HA hiccup: keep listening */ }
      finally { D.io.pollBusy = false; }
    };
    D.io.timer = setInterval(poll, 1000);
    ctx.render();
    poll();
  } catch (e) {
    D.io.err = e.body || e.message || 'Nie udało się uruchomić nasłuchu';
    D.io.msg = '';
    ctx.render();
  }
}

function ioAssignFound(ctx) {
  const found = D.io?.found;
  if (!found) return;
  const name = document.getElementById('io-found-name')?.value?.trim() || '';
  const area = document.getElementById('io-found-area')?.value || '';
  const ctrl = ctx.P().controllers.find((c) => c.node === D.io.node);
  if (!ctrl) return;
  ctx.mutate(() => {
    let inp = ctx.P().inputs.find((i) => i.ctrl === ctrl.id && i.ch === found.ch);
    if (!inp) {
      inp = { ctrl: ctrl.id, ch: found.ch, kind: 'button', name: name || found.ch, area, mode: 'local', toHA: true, single: '', double: '', hold: '' };
      ctx.P().inputs.push(inp);
    } else {
      if (inp.kind === 'unused') { inp.kind = 'button'; inp.mode = inp.mode || 'local'; inp.toHA = inp.toHA !== false; inp.single ||= ''; inp.double ||= ''; inp.hold ||= ''; }
      if (name) inp.name = name;
      inp.area = area;
    }
    if (name) inp.name = name;
    inp.area = area;
  });
  D.io.found = null;
  D.io.msg = `Przypisano wejście ${String(found.ch).toUpperCase().replace('_', ' ')}${name ? ` jako „${name}”` : ''} — wgraj pliki na sterownik, aby nazwa trafiła do firmware.`;
  D.io.err = '';
  ctx.toast('Rozpoznane wejście zapisane w projekcie');
  ctx.render();
}

function staleKsAutomations(ctx, existing) {
  const wanted = new Set([...genHAAutomations(ctx.P()).matchAll(/^- id: (ks_\S+)/gm)].map((m) => m[1]));
  return (existing || []).map((c) => c && c.id).filter((id) => id && !wanted.has(id));
}

async function sync(ctx, opts = {}) {
  const r = await api.post('api/ha/sync', { ...genHASync(ctx.P()), confirm_delete_stale: !!opts.confirmDeleteStale });
  const resp = (r && typeof r === 'object' && !Array.isArray(r)) ? r : { log: Array.isArray(r) ? r : [] };
  const log = resp.log || [];
  logLines(log.map((x) => `  ${x}`));
  for (const w of resp.warnings || []) say(`⚠ ${w.message || w.code || 'ostrzeżenie synchronizacji'}`);
  // Save the returned HA ids into the current project (autosave then keeps them).
  if ((resp.mappings || []).length || (resp.floor_mappings || []).length || (resp.area_mappings || []).length) {
    ctx.mutate(() => applyHASyncMappings(ctx.P(), resp));
  }
  const missing = log.filter((x) => x.includes('nie ma jeszcze w HA'));
  if ((resp.warnings || []).length) ctx.toast(`Synchronizacja z ${resp.warnings.length} ostrzeżeniami — szczegóły w dzienniku`);
  else if (missing.length) say(`Home Assistant zsynchronizowany częściowo — brakuje sterownika w HA: ${missing.join('; ')}`);
  else say('Home Assistant zsynchronizowany');
  return log;
}

async function doAll(ctx) {
  const p = ctx.P(); D.log = []; D.addErrors = [];
  const partial = [];
  const finishPartial = (msg) => {
    say(`Wdrożenie częściowe${partial.length ? ` — ${partial.join('; ')}` : ''}${msg ? ` (${msg})` : ''}`);
    ctx.toast('Wdrożenie zakończone częściowo');
  };

  const errs = validate(p).filter((x) => x.level === 'error');
  if (errs.length) {
    finishPartial('projekt ma błędy walidacji — nic nie zapisano ani nie wgrano');
    return say(`Popraw błędy w projekcie i spróbuj ponownie: ${errs.map((x) => x.msg).join('; ')}`);
  }

  const pl = await step(ctx, 'Porównuję pliki…', () => plan(ctx));
  const foreign = pl.filter((f) => f.foreign).map((f) => f.path);
  const toWrite = pl.filter((f) => f.status !== 'same');
  const summaryFiles = toWrite.length
    ? `<ul>${toWrite.map((f) => `<li><code>${ctx.h(f.path)}</code> — ${f.status === 'new' ? 'nowy plik' : 'zmiana'}${f.foreign ? ' <b>(plik pisany ręcznie — zostanie nadpisany)</b>' : ''}</li>`).join('')}</ul>`
    : '<p>Żadne pliki się nie zmienią (wszystkie aktualne).</p>';
  const summarySteps = [
    server.esphome
      ? `Sprawdzenie plików każdego sterownika, potem wgranie na: ${p.controllers.map((c) => ctx.h(c.name)).join(', ') || 'brak sterowników'} (sterowniki zrestartują się).`
      : 'Brak ESPHome w dodatku — pliki wgraj ręcznie w ESPHome Device Builder; wynik będzie częściowy.',
    server.ha
      ? 'Dodanie brakujących sterowników do Home Assistant oraz synchronizacja pięter, pokoi, etykiet i automatyzacji ks_.'
      : 'Brak połączenia z Home Assistant — krok HA zostanie pominięty; wynik będzie częściowy.',
  ].join('</li><li>');
  const staleKs = server.ha ? staleKsAutomations(ctx, await fetchHaAutomations()) : [];
  const confirmed = await ctx.ask(`<h2>Wdrożyć zmiany?</h2>
    <p><b>Pliki do zapisania:</b></p>${summaryFiles}
    ${foreign.length ? `<p class="hint warn">Pliki pisane ręcznie (${foreign.map(ctx.h).join(', ')}) zostaną zastąpione; ich kopie trafią do <code>.konfigurator-kopie</code>.</p>` : ''}
    ${staleKs.length ? `<p class="hint warn">Automatyzacje ks_ w HA spoza tego projektu zostaną <b>usunięte</b>: ${staleKs.map(ctx.h).join(', ')}. Potwierdzenie poniżej usuwa też je — bez potwierdzenia ich nie usuwamy.</p>` : ''}
    <p><b>Kolejne kroki:</b></p><ul><li>${summarySteps}</li></ul>
    <p class="hint">Nic nie zostanie zapisane ani wgrane, dopóki nie potwierdzisz.</p>`);
  if (!confirmed) return say('Przerwano przed zapisem — nic nie zapisano ani nie wgrano');

  await step(ctx, 'Zapisuję pliki…', () => apply(ctx, foreign));

  if (server.esphome) {
    for (const c of p.controllers) {
      if (!(await step(ctx, `Sprawdzam ${c.name}…`, () => job(ctx, 'validate', c.node)))) {
        partial.push(`nieudane sprawdzenie ${c.name}`);
        finishPartial();
        return say('Popraw błędy w projekcie i spróbuj ponownie');
      }
    }
    for (const c of p.controllers) {
      if (!(await step(ctx, `Wgrywam ${c.name}…`, () => job(ctx, 'install', c.node)))) {
        partial.push(`nieudane wgranie ${c.name}`);
        finishPartial();
        return say(`Nie udało się wgrać ${c.name} — sprawdź adres w ustawieniach sterownika`);
      }
    }
  } else {
    partial.push('pominięto wgrywanie — brak ESPHome w dodatku');
    say('Brak ESPHome w dodatku — wgraj pliki w ESPHome Device Builder (Install → Wirelessly)');
  }

  if (!server.ha) {
    partial.push('pomijam synchronizację HA — brak połączenia z Home Assistant');
    finishPartial();
    return;
  }
  const devs = await step(ctx, 'Sprawdzam Home Assistant…', haDevices);
  let allAdded = true;
  for (const c of p.controllers) {
    if (!findHa(devs, c)) {
      const ok = await step(ctx, `Dodaję ${c.name} do HA…`, () => addToHa(ctx, c));
      if (!ok) allAdded = false;
    }
  }
  if (!allAdded || D.addErrors.length) partial.push(`nie dodano do HA: ${D.addErrors.length} sterowników`);
  const syncLog = await step(ctx, 'Synchronizuję HA…', () => sync(ctx, { confirmDeleteStale: staleKs.length > 0 }));
  const missingInHa = (syncLog || []).filter((x) => x.includes('nie ma jeszcze w HA'));
  if (missingInHa.length) partial.push(`brak sterownika w HA podczas synchronizacji: ${missingInHa.join('; ')}`);
  await haDevices();

  if (partial.length === 0) {
    say('Gotowe ✔'); ctx.toast('Wdrożenie zakończone');
  } else {
    finishPartial();
  }
}

// ---------------------------------------------------------------- settings (advanced)
export function vSettings(ctx) {
  const { h, P } = ctx; const p = P(); const t = p.settings.timing || { click: 0.4, gap: 0.3, hold: 0.7 };
  const num = (k, v, step = 0.05) => `<input type="number" step="${step}" min="0.05" max="5" data-set="timing.${k}" value="${h(v)}">`;
  const backupsHtml = server.on ? `<div class="card"><h2>Kopie zapasowe</h2>
    <p class="hint">Kopie projektu tworzone są automatycznie przed zmianami i wdrożeniem. Pliki ESPHome kopiowane są przy każdym zapisie.</p>
    <div class="row wrap" style="margin-bottom:12px"><button class="btn" data-act="s-backup">Utwórz kopię ręcznie</button><button class="btn" data-act="s-list-backups">Pokaż kopie projektu</button><button class="btn" data-act="s-list-esphome-backups">Pokaż kopie ESPHome</button></div>
    <div id="backups-list"></div>
    <p class="hint warn" style="margin-top:12px">⚠️ Kopie zawierają klucze API sterowników — przechowuj je bezpiecznie.</p></div>` : '';
  return `<h1>Ustawienia</h1><div class="dep-grid"><div>
  <div class="card"><h2>Przyciski</h2><div class="set3"><label class="f"><span>Maks. czas kliknięcia [s]</span>${num('click', t.click)}</label>
    <label class="f"><span>Przerwa przy podwójnym [s]</span>${num('gap', t.gap)}</label><label class="f"><span>Przytrzymanie od [s]</span>${num('hold', t.hold)}</label></div>
    <p class="hint">Krótsze czasy = szybsza reakcja, ale trudniej trafić podwójne kliknięcie. Pojedyncze kliknięcie czeka na ewentualne drugie tylko wtedy, gdy przycisk ma przypisane podwójne.</p></div>
  <div class="card"><h2>ESPHome</h2><label class="f"><span>Minimalna wersja ESPHome</span><input type="text" data-set="esphomeMin" value="${h(p.settings.esphomeMin)}"></label>
    <label class="f"><span>Strefa czasowa (reguły czasowe)</span><input type="text" data-set="timezone" value="${h(p.settings.timezone || 'Europe/Warsaw')}"></label>
    <label class="check"><input type="checkbox" data-io-expose${p.settings.exposeUnusedInputs ? ' checked' : ''}> Udostępniaj nieużywane wejścia w HA (rozpoznawanie przycisków)</label>
    <p class="hint">Wolne wejścia pojawią się jako encje diagnostyczne, a przyciski rolety w trybie „trzymaj” dostaną encję zdarzeń — dzięki temu nasłuch w zakładce Wdrożenie rozpozna naciśnięty przycisk. Wymaga zapisania plików i wgrania firmware.</p></div>
  <div class="card"><h2>Import obwodów z arkusza</h2><p class="hint">Wklej kolumny z Excela: <code>sterownik; wyjście; rodzaj; nazwa; pokój; etykiety; zabezpieczenie; otwieranie [s]; zamykanie [s]</code>. Istniejące obwody na tych samych wyjściach zostaną zastąpione.</p>
    <textarea id="csv" placeholder="R1;1;światło;Sufit;Salon;oświetlenie;F1"></textarea><button class="btn" data-act="s-csv">Importuj</button></div>
  <div class="card"><h2>Import istniejących plików ESPHome</h2><p class="hint">Wklej zawartość pliku YAML boneIO, aby zaimportować rozpoznane wyjścia i wejścia do projektu. Dodaje nowy sterownik lub aktualizuje istniejący.</p>
    <textarea id="esphome-yaml" rows="6" placeholder="esphome:\n  name: boneio-r1\n..."></textarea><button class="btn" data-act="s-import-yaml">Analizuj i importuj</button>
    <div id="yaml-result" style="margin-top:8px"></div></div>
  <div class="card"><h2>Szablony przycisków</h2><p class="hint">Zastosuj standardowe przypisania do wszystkich wolnych przycisków w wybranym pokoju lub na całym sterowniku.</p>
    <div class="f2"><label class="f"><span>Szablon</span><select id="btn-template">
      <option value="room">Pokój: 1× światło, 2× drugie, przytrzymanie = gasi pokój</option>
      <option value="cover">Roleta: 1× góra/dół (trzymaj), 2× całkowicie</option>
      <option value="toggle">Prosty: 1× przełącz przypisane światło</option>
    </select></label>
    <label class="f"><span>Zakres</span><select id="btn-scope">
      <option value="">Wszystkie wolne przyciski</option>
      ${p.controllers.map((c) => `<option value="ctrl:${h(c.id)}">Sterownik: ${h(c.name)}</option>`).join('')}
      ${p.areas.map((a) => `<option value="area:${h(a.id)}">Pokój: ${h(a.name)}</option>`).join('')}
    </select></label></div>
    <button class="btn" data-act="s-apply-template">Zastosuj szablon</button></div></div>
  <div><div class="card"><h2>Własny YAML na sterowniku</h2><p class="hint">Dla zaawansowanych: dowolne sekcje ESPHome (czujniki, Modbus, 1-Wire…) dołączane do pliku sterownika jako pakiet. Konfigurator nie zmienia tego tekstu.</p>
    ${p.controllers.map((c) => `<label class="f"><span>${h(c.name)} <code>${h(c.node)}</code></span><textarea class="mono" data-extra="${h(c.id)}" spellcheck="false" placeholder="sensor:\n  - platform: dallas_temp\n    ...">${h(c.extraYaml || '')}</textarea></label>`).join('')}</div>
  ${backupsHtml}
  <div class="card"><h2>Asystent AI</h2><p class="hint">Opcjonalny asystent AI pomaga tworzyć i edytować projekt na podstawie opisu w języku naturalnym (po polsku).</p>
    <label class="f"><span>Dostawca</span><select data-set="ai.provider"><option value="">Wyłączony</option><option value="meta"${(p.settings.ai?.provider) === 'meta' ? ' selected' : ''}>Meta (Muse Ember 1.1)</option><option value="openai"${(p.settings.ai?.provider) === 'openai' ? ' selected' : ''}>OpenAI (GPT-4o)</option><option value="anthropic"${(p.settings.ai?.provider) === 'anthropic' ? ' selected' : ''}>Anthropic (Claude)</option></select></label>
    <p class="hint">Klucz API ustaw jako zmienną środowiskową <code>KS_AI_KEY</code> (lub <code>OPENAI_API_KEY</code> / <code>ANTHROPIC_API_KEY</code>) lub w sekretach Home Assistant.</p>
    ${p.settings.ai?.provider ? `<div class="ai-panel" style="margin-top:12px">
      <label class="f"><span>Opisz projekt lub zmiany po polsku</span><textarea id="ai-prompt" rows="4" placeholder="Np.: Dom parterowy, 3 pokoje (salon, sypialnia, kuchnia), po 2 światła i 2 przyciski w każdym. Jedna roleta w salonie."></textarea></label>
      <div class="row wrap" style="margin-top:8px"><button class="btn" data-act="ai-generate">Wygeneruj nowy projekt</button><button class="btn ghost" data-act="ai-edit">Zmodyfikuj obecny projekt</button></div>
      <div id="ai-result" style="margin-top:12px"></div></div>` : '<p class="hint" style="margin-top:8px">Wybierz dostawcę AI, aby włączyć asystenta.</p>'}</div>
  <div class="card"><h2>Projekt</h2><div class="row wrap"><button class="btn" data-act="s-download">Pobierz plik projektu</button><button class="btn" data-act="copy-json">Kopiuj projekt</button></div>
    <p class="hint">Plik projektu zawiera klucze API sterowników — traktuj go jak hasło.</p></div></div></div>`;
}

// ---------------------------------------------------------------- events
export function onChange(ctx, t) {
  const v = t.value;
  if (t.dataset.ioExpose !== undefined) {
    ctx.mutate(() => { ctx.P().settings ||= {}; ctx.P().settings.exposeUnusedInputs = !!t.checked; }, { render: false });
    ctx.toast(t.checked ? 'Wolne wejścia będą udostępnione w HA — wgraj firmware, aby zaczęły działać' : 'Wolne wejścia wrócą do encji wyłączonych');
    return true;
  }
  if (t.dataset.propCircuitName !== undefined) {
    const c = D.autoProposal?.project.circuits.find((x) => x.id === t.dataset.propCircuitName);
    if (c) c.name = v;
    return true;
  }
  if (t.dataset.propCircuitArea !== undefined) {
    const c = D.autoProposal?.project.circuits.find((x) => x.id === t.dataset.propCircuitArea);
    if (c) c.area = v;
    return true;
  }
  if (t.dataset.propRule) {
    D.proposalRules ||= new Set();
    if (t.checked) D.proposalRules.add(t.dataset.propRule); else D.proposalRules.delete(t.dataset.propRule);
    return true;
  }
  if (t.dataset.propTemplateRoom !== undefined) return true;
  if (t.dataset.esphomeFile !== undefined) {
    D.selectedEsphomeFiles ||= new Set();
    if (t.checked) D.selectedEsphomeFiles.add(t.dataset.esphomeFile); else D.selectedEsphomeFiles.delete(t.dataset.esphomeFile);
    return true;
  }
  if (t.dataset.w) {
    const [fi, ri, k] = t.dataset.w.split(':');
    if (k === 'name' && ri === '') W.floors[fi].name = v;
    else { W.floors[fi].rooms[ri][k] = k === 'name' ? v : Math.max(0, Math.min(20, Number(v) || 0)); markInitialized(); }
    return ctx.render(), true;
  }
  if (t.dataset.wc) { const [ci, k] = t.dataset.wc.split(':'); W.controllers[ci][k] = v; if (k === 'name' && !W.controllers[ci].haEntry) W.controllers[ci].node = slug(v).replace(/_/g, '-').slice(0, 31); return ctx.render(), true; }
  if (t.dataset.wn !== undefined) { W.name = v; return true; }
  if (t.dataset.set) {
    ctx.mutate(() => {
      const s = ctx.P().settings;
      const [a, b] = t.dataset.set.split('.');
      if (a === 'ai') {
        s.ai ||= {}; s.ai[b] = v || undefined;
      } else if (b) {
        s[a] ||= { click: 0.4, gap: 0.3, hold: 0.7 }; s[a][b] = Number(v);
      } else s[a] = v;
    }, { render: false });
    return true;
  }
  if (t.dataset.extra) { ctx.mutate(() => { ctx.P().controllers.find((c) => c.id === t.dataset.extra).extraYaml = v; }, { render: false }); ctx.toast('Zapisano własny YAML'); return true; }
  return false;
}

export function onClick(ctx, b) {
  const a = b.dataset.act; const run = (label, fn) => step(ctx, label, fn).catch((e) => { say(`Błąd: ${e.body || e.message}`); ctx.toast('Coś poszło nie tak — zobacz dziennik'); });
  switch (a) {
    // Auto-setup actions
    case 'auto-setup': {
      buildProposal(ctx).catch((e) => ctx.toast(`Nie udało się wygenerować propozycji: ${e.body || e.message}`));
      return true;
    }
    case 'auto-scan': {
      if (!server.on) return ctx.toast('Skanowanie katalogu ESPHome działa tylko w dodatku do Home Assistant — tutaj wklej plik YAML'), true;
      scanEsphomeFiles(ctx, true).then(() => ctx.toast(D.esphomeFiles?.length ? `Znaleziono ${D.esphomeFiles.length} plików ESPHome` : 'Brak plików YAML w katalogu ESPHome'));
      return true;
    }
    case 'auto-import-paste': {
      const text = document.getElementById('auto-yaml')?.value?.trim();
      if (!text) return ctx.toast('Wklej najpierw zawartość pliku YAML'), true;
      parseYamlForImport(text).then((parsed) => {
        if (parsed.error) return ctx.toast(`Nie udało się przeanalizować pliku: ${parsed.error}`);
        D.pastedImports = [...(D.pastedImports || []), parsed];
        buildProposal(ctx);
      }).catch((e) => ctx.toast(`Błąd importu: ${e.body || e.message}`));
      return true;
    }
    case 'start-manual': {
      document.getElementById('wz')?.scrollIntoView({ behavior: 'smooth' });
      return true;
    }
    case 'start-sample': {
      ctx.ask(`<h2>Otworzyć przykładowy dom?</h2><p>Przykładowy projekt zastąpi obecny (pusty albo zapisany) tylko do podglądu — cofnięcie przyciskiem „Cofnij” przywraca poprzedni stan.</p>`).then(async (ok) => {
        if (ok && await backupBeforeReplace(ctx)) {
          ctx.setProject(sampleProject());
          ctx.toast('Otwarto przykładowy dom — to nie jest Twój projekt');
        }
      });
      return true;
    }
    case 'proposal-apply': {
      if (!D.autoProposal) return ctx.toast('Brak propozycji'), true;
      if (projectHash(ctx.P()) !== D.autoProposal.baseHash) {
        return ctx.toast('Projekt zmienił się od wygenerowania propozycji — wygeneruj ją ponownie, aby nie nadpisać nowych zmian'), true;
      }
      const selectedRules = (D.autoProposal.suggestedRules || []).filter((r) => D.proposalRules?.has(r.id));
      ctx.ask(`<h2>Zastosować propozycję?</h2>
        <p>Obecny projekt zostanie zastąpiony propozycją${selectedRules.length ? ` wraz z ${selectedRules.length} automatyzacjami` : ''}. Przedtem powstanie kopia zapasowa, a zmianę cofniesz przyciskiem „Cofnij”.</p>`).then(async (ok) => {
        if (ok && D.autoProposal && await backupBeforeReplace(ctx)) {
          applySuggestedRules(D.autoProposal.project, selectedRules);
          ctx.setProject(D.autoProposal.project);
          D.autoProposal = null;
          D.pastedImports = [];
          ctx.toast('Projekt zastosowany');
          location.hash = '#sterowniki';
        }
      });
      return true;
    }
    case 'proposal-cancel': {
      D.autoProposal = null;
      D.pastedImports = [];
      ctx.render();
      return true;
    }
    case 'proposal-del-circuit': {
      deleteProposalCircuit(ctx, b.dataset.id);
      return true;
    }
    case 'proposal-del-input': {
      const p = D.autoProposal?.project;
      if (p) p.inputs = p.inputs.filter((i) => `${i.ctrl}:${i.ch}` !== b.dataset.k);
      ctx.render();
      return true;
    }
    case 'proposal-del-ctrl': {
      const p = D.autoProposal?.project;
      if (p) {
        p.circuits = p.circuits.filter((c) => c.ctrl !== b.dataset.id);
        p.inputs = p.inputs.filter((i) => i.ctrl !== b.dataset.id);
        p.controllers = p.controllers.filter((c) => c.id !== b.dataset.id);
      }
      ctx.render();
      return true;
    }
    case 'proposal-apply-template': {
      const p = D.autoProposal?.project;
      if (!p) return ctx.toast('Brak propozycji'), true;
      const ids = [...document.querySelectorAll('[data-prop-template-room]:checked')].map((x) => x.dataset.propTemplateRoom);
      if (!ids.length) return ctx.toast('Zaznacz najpierw pokoje'), true;
      const ws = applyRoomTemplate(p, ids);
      D.autoProposal.warnings = [...new Set([...(D.autoProposal.warnings || []), ...ws])];
      ctx.render();
      ctx.toast(`Zastosowano szablon do ${ids.length} pokoi`);
      return true;
    }
    case 'w-add-room': { const n = b.dataset.n || 'Pokój'; W.floors[b.dataset.f].rooms.push(room(n, n === 'Garaż' ? { sockets: 1 } : {})); markInitialized(); break; }
    case 'w-del-room': W.floors[b.dataset.f].rooms.splice(b.dataset.r, 1); break;
    case 'w-add-floor': W.floors.push({ name: W.floors.length === 1 ? 'Piętro' : `Piętro ${W.floors.length}`, rooms: [] }); break;
    case 'w-del-floor': W.floors.splice(b.dataset.f, 1); break;
    case 'w-add-ctrl': { const i = W.controllers.length + 1; W.controllers.push({ profile: 'boneio-gen1-v07', name: `Rozdzielnica R${i}`, node: `boneio-r${i}`, address: '' }); break; }
    case 'w-del-ctrl': W.controllers.splice(b.dataset.c, 1); break;
    case 'w-use': { const d = W.found.find((x) => x.entry_id === b.dataset.e); useDevice(d); break; }
    case 'w-fit': fit(); break;
    case 'w-import-ha-areas': {
      if (!D.haAreas?.length) return ctx.toast('Brak pokoi w Home Assistant'), true;
      const existing = new Set(W.floors.flatMap((f) => f.rooms.map((r) => r.name.toLowerCase())));
      let added = 0;
      for (const area of D.haAreas) {
        if (existing.has(area.name.toLowerCase())) continue;
        const floorName = area.floor_name || area.floor_id || '';
        let floor = W.floors.find((f) => floorName && (f.name.toLowerCase() === floorName.toLowerCase()
          || f.id === slug(floorName).replace(/_/g, '-'))) || null;
        if (!floor && floorName) { floor = { name: floorName, rooms: [] }; W.floors.push(floor); }
        floor ||= W.floors[0];
        if (floor) { floor.rooms.push(room(area.name)); added++; markInitialized(); }
      }
      ctx.toast(added ? `Dodano ${added} pokoi z Home Assistant` : 'Wszystkie pokoje z HA już są w projekcie');
      break;
    }
    case 'w-build': {
      if (!W.controllers.length) return ctx.toast('Dodaj co najmniej jeden sterownik'), true;
      if (!W.floors.some((f) => f.rooms.length > 0)) return ctx.toast('Dodaj co najmniej jeden pokój'), true;
      const hasExistingProject = ctx.P().circuits.length > 0 || ctx.P().inputs.some((i) => i.kind !== 'unused');
      if (hasExistingProject) {
        ctx.ask(`<h2>Zastąpić obecny projekt?</h2><p>Masz już skonfigurowane obwody i przyciski. Nowy projekt z kreatora je zastąpi. Możesz to cofnąć przyciskiem „Cofnij".</p>`).then((ok) => {
          if (ok) doBuild(ctx);
        });
        return true;
      }
      doBuild(ctx);
      return true;
    }
    case 'd-plan': run('Porównuję pliki…', () => plan(ctx)); return true;
    case 'd-apply': run('Zapisuję pliki…', async () => {
      const pl = await plan(ctx); const foreign = pl.filter((f) => f.foreign).map((f) => f.path);
      if (foreign.length && !(await ctx.ask(`<h2>Nadpisać pliki pisane ręcznie?</h2><p>${foreign.map(ctx.h).join(', ')} — kopia trafi do <code>.konfigurator-kopie</code>.</p>`))) return;
      await apply(ctx, foreign);
    }); return true;
    case 'd-validate': run(`Sprawdzam ${b.dataset.n}…`, async () => {
      const node = b.dataset.n;
      const pl = await plan(ctx);
      const changed = pl.filter((f) => f.status !== 'same');
      const foreign = pl.filter((f) => f.foreign).map((f) => f.path);
      if (changed.length) {
        const ok = await ctx.ask(`<h2>Zapisać pliki przed sprawdzeniem?</h2>
          <p>Sprawdzenie sterownika <b>${ctx.h(node)}</b> używa plików zapisanych w katalogu ESPHome. Zmienione pliki: <b>${changed.map((f) => ctx.h(f.path)).join(', ')}</b>.</p>
          ${foreign.length ? `<p class="hint warn">Pliki pisane ręcznie (${foreign.map(ctx.h).join(', ')}) zostaną nadpisane (z kopią w <code>.konfigurator-kopie</code>).</p>` : ''}
          <p class="hint">Bez potwierdzenia plików nie nadpisujemy.</p>`);
        if (!ok) { say(`Sprawdzenie ${node} anulowane — plików nie zapisano`); return; }
      }
      try { await ensureFilesWritten(ctx, foreign); } catch (e) { if (e.blocked) { say(`Zablokowane przez: ${e.blocked.join(', ')}`); return; } throw e; }
      await job(ctx, 'validate', node);
    }); return true;
    case 'd-install': run(`Wgrywam ${b.dataset.n}…`, async () => {
      const node = b.dataset.n;
      const errs = validate(ctx.P()).filter((x) => x.level === 'error');
      if (errs.length) {
        say(`Nie można wgrać ${node} — projekt ma błędy walidacji: ${errs.map((x) => x.msg).join('; ')}`);
        ctx.toast('Najpierw popraw błędy walidacji projektu');
        return;
      }
      const c = ctx.P().controllers.find((x) => x.node === node);
      const pl = await plan(ctx);
      const changed = pl.filter((f) => f.status !== 'same');
      const foreign = pl.filter((f) => f.foreign).map((f) => f.path);
      const ok = await ctx.ask(`<h2>Wgrać na sterownik ${ctx.h(c?.name || node)}?</h2>
        <p>${changed.length ? `Najpierw zapisane zostaną zmienione pliki: <b>${changed.map((f) => ctx.h(f.path)).join(', ')}</b>.` : 'Pliki w katalogu ESPHome są już aktualne.'}
        ${foreign.length ? `<span class="hint warn">Pliki pisane ręcznie (${foreign.map(ctx.h).join(', ')}) zostaną nadpisane.</span>` : ''}</p>
        <p>Sterownik (<code>${ctx.h(c ? ctrlHost(c) : node)}</code>) zrestartuje się — na kilka sekund wyjścia mogą się wyłączyć. Pierwsza kompilacja trwa kilka minut.</p>`);
      if (!ok) { say(`Wgrywanie ${node} anulowane — nic nie wgrano`); return; }
      try { await ensureFilesWritten(ctx, foreign); } catch (e) { if (e.blocked) { say(`Zablokowane przez: ${e.blocked.join(', ')}`); return; } throw e; }
      await job(ctx, 'install', node);
    }); return true;
    case 'd-add': run('Dodaję do HA…', async () => { await addToHa(ctx, ctx.P().controllers.find((c) => c.node === b.dataset.n)); await haDevices(); }); return true;
    case 'd-sync': run('Synchronizuję HA…', async () => {
      const stale = staleKsAutomations(ctx, await fetchHaAutomations());
      let confirmDelete = false;
      if (stale.length) {
        confirmDelete = await ctx.ask(`<h2>Automatyzacje ks_ spoza projektu</h2>
          <p>Te automatyzacje ks_ są w Home Assistant, ale nie ma ich w projekcie (nie udało się ich odtworzyć albo zostały usunięte z projektu):</p>
          <ul>${stale.map((id) => `<li><code>${ctx.h(id)}</code></li>`).join('')}</ul>
          <p><b>OK</b> = usuń je przy synchronizacji. <b>Anuluj</b> = zachowaj je w HA (synchronizacja bez usuwania).</p>`);
        if (!confirmDelete) say(`Zachowano automatyzacje ks_ spoza projektu: ${stale.join(', ')}`);
      }
      await sync(ctx, { confirmDeleteStale: confirmDelete });
    }); return true;
    case 'd-list-ha-backups': {
      const list = document.getElementById('ha-backups-list');
      if (!list) return true;
      list.innerHTML = '<p class="hint">Ładowanie…</p>';
      api.get('api/ha/automation-backups').then((backups) => {
        list.innerHTML = backups.length
          ? `<table class="tbl"><thead><tr><th>Data</th><th>Automatyzacje</th><th></th></tr></thead><tbody>${backups.map((bk) => `<tr><td><small>${ctx.h(bk.time)}</small></td><td>${ctx.h(bk.ids.join(', '))}</td><td><button class="btn small" data-act="d-restore-ha-backup" data-f="${ctx.h(bk.filename)}">Przywróć</button></td></tr>`).join('')}</tbody></table>`
          : '<p class="hint">Brak kopii automatyzacji ks_.</p>';
      }).catch((e) => { list.innerHTML = `<p class="hint err">Błąd: ${ctx.h(e.body || e.message)}</p>`; });
      return true;
    }
    case 'd-restore-ha-backup': {
      const filename = b.dataset.f;
      ctx.ask(`<h2>Przywrócić kopię automatyzacji ks_?</h2><p>Automatyzacje zapisane w kopii <b>${ctx.h(filename)}</b> zostaną wysłane do Home Assistant. Nie zmienia to pozostałych automatyzacji ani nie wgrywa firmware na sterowniki.</p>`).then((ok) => {
        if (ok) api.post(`api/ha/automation-backups/${filename}/restore`).then((r) => { say(`Przywrócono automatyzacje ks_: ${r.restored.join(', ')}`); ctx.toast('Przywrócono kopię automatyzacji'); }).catch((e) => { say(`Błąd przywracania kopii automatyzacji: ${e.body || e.message}`); ctx.toast('Nie udało się przywrócić kopii automatyzacji'); });
      });
      return true;
    }
    case 'd-all': doAll(ctx).catch((e) => { D.busy = ''; say(`Błąd: ${e.body || e.message}`); ctx.render(); }); return true;
    case 'd-stop': if (D.job) api.del(`api/jobs/${D.job}`); return true;
    case 'd-test': {
      stopIoListen();
      D.io = { node: b.dataset.n, msg: '', err: '', found: null, listening: false, listenWarnings: [], channels: [], snapshot: {}, timer: null, pollBusy: false };
      ctx.render();
      document.getElementById('io-panel')?.scrollIntoView({ block: 'nearest' });
      return true;
    }
    case 'd-io-close': stopIoListen(); D.io = null; ctx.render(); return true;
    case 'd-io-out': ioTestOutput(ctx, b.dataset.c, b.dataset.a).catch((e) => ctx.toast(`Błąd: ${e.body || e.message}`)); return true;
    case 'd-io-listen-start': ioListenStart(ctx).catch((e) => ctx.toast(`Błąd: ${e.body || e.message}`)); return true;
    case 'd-io-listen-stop': stopIoListen(); if (D.io) D.io.msg = 'Zatrzymano nasłuch.'; ctx.render(); return true;
    case 'd-io-assign': ioAssignFound(ctx); return true;
    case 's-csv': {
      const p = ctx.P(); const { circuits, errors } = parseCircuitsCSV(p, document.getElementById('csv').value);
      if (circuits.length) ctx.mutate(() => { const keys = new Set(circuits.flatMap((c) => [`${c.ctrl}:${c.out}`, c.out2 && `${c.ctrl}:${c.out2}`])); p.circuits = p.circuits.filter((c) => !keys.has(`${c.ctrl}:${c.out}`) && !keys.has(`${c.ctrl}:${c.out2}`)).concat(circuits); });
      ctx.toast(`Zaimportowano ${circuits.length} obwodów${errors.length ? `, problemy: ${errors.length}` : ''}`);
      if (errors.length) ctx.ask(`<h2>Uwagi do importu</h2><ul>${errors.map((x) => `<li>${ctx.h(x)}</li>`).join('')}</ul>`);
      return true;
    }
    case 's-import-yaml': {
      const yamlText = document.getElementById('esphome-yaml')?.value?.trim();
      if (!yamlText) return ctx.toast('Wklej zawartość pliku YAML'), true;
      const resultDiv = document.getElementById('yaml-result');
      parseYamlForImport(yamlText).then((result) => {
        D.yamlImport = result;
        if (result.error) {
          if (resultDiv) resultDiv.innerHTML = `<p class="hint" style="color:var(--err)">${ctx.h(result.error)}</p>`;
          return;
        }
        if (resultDiv) resultDiv.innerHTML = `<div class="card" style="background:var(--panel2)">
          <p><b>Znaleziono:</b> ${result.node ? `sterownik <code>${ctx.h(result.node)}</code>` : 'nieznany sterownik'} (${ctx.h(result.profile || 'nieznana płyta')})</p>
          <p>Wyjścia: ${result.outputs.length}, Wejścia: ${result.inputs.length}</p>
          ${result.areas?.length ? `<p>Pokoje: ${result.areas.map((a) => ctx.h(a.name)).join(', ')}</p>` : ''}
          ${result.warnings?.length ? `<ul>${result.warnings.map((w) => `<li class="hint warn">${ctx.h(w)}</li>`).join('')}</ul>` : ''}
          <p class="hint">Import uzupełni obecny projekt (bez nadpisywania typów, akcji i ustawień), po zatwierdzeniu. Podgląd różnic zobaczysz w zakładce Start.</p>
          <div class="row" style="margin-top:12px"><button class="btn primary" data-act="s-import-yaml-apply">Importuj do projektu</button></div>
        </div>`;
      }).catch((e) => { if (resultDiv) resultDiv.innerHTML = `<p class="hint err">Błąd: ${ctx.h(e.body || e.message)}</p>`; });
      return true;
    }
    case 's-import-yaml-apply': {
      if (!D.yamlImport) return ctx.toast('Najpierw przeanalizuj plik YAML'), true;
      const parsed = D.yamlImport;
      fetchHaAutomations().then((haAutomations) => {
      const proposal = generateAutoProposal({ project: ctx.P(), imports: [parsed], haAutomations });
      const d = diffProjects(ctx.P(), proposal.project);
      const warnHtml = proposal.warnings.length
        ? `<ul>${proposal.warnings.map((w) => `<li>${ctx.h(w)}</li>`).join('')}</ul>` : '<p>Brak ostrzeżeń.</p>';
      ctx.ask(`<h2>Zaimportować plik${parsed.node ? ` (${ctx.h(parsed.node)})` : ''}?</h2>
        <p>Dodano: ${d.circuits.added.length} obwodów, ${d.inputs.added.length} wejść, ${d.controllers.added.length} sterowników.
        Zmieniono: ${d.circuits.changed.length + d.inputs.changed.length} istniejących elementów (tylko brakujące pola).</p>
        ${warnHtml}
        <p class="hint">Przed importem powstanie kopia zapasowa; zmianę cofniesz przyciskiem „Cofnij”.</p>`).then(async (ok) => {
        if (ok && await backupBeforeReplace(ctx)) {
          ctx.setProject(proposal.project);
          D.yamlImport = null;
          const el = document.getElementById('yaml-result');
          if (el) el.innerHTML = '';
          ctx.toast('Zaimportowano plik ESPHome');
        }
      });
      });
      return true;
    }
    case 's-apply-template': {
      const template = document.getElementById('btn-template')?.value;
      const scope = document.getElementById('btn-scope')?.value || '';
      const p = ctx.P();
      const [scopeKind, scopeId] = scope.split(':');
      
      // Find inputs that match the scope
      let targetInputs = p.inputs.filter((i) => i.kind === 'button' || i.kind === 'unused');
      if (scopeKind === 'ctrl') {
        targetInputs = targetInputs.filter((i) => i.ctrl === scopeId);
      } else if (scopeKind === 'area') {
        targetInputs = targetInputs.filter((i) => i.area === scopeId);
      }
      
      // Find inputs without assignments (or unused)
      const freeInputs = targetInputs.filter((i) => i.kind === 'unused' || (!i.single && !i.double && !i.hold));
      if (!freeInputs.length) {
        ctx.toast('Brak wolnych przycisków w wybranym zakresie');
        return true;
      }
      
      let assigned = 0;
      ctx.mutate(() => {
        for (const inp of freeInputs) {
          // Find circuits in the same area or on the same controller
          const areaCircuits = inp.area ? p.circuits.filter((c) => c.area === inp.area) : p.circuits.filter((c) => c.ctrl === inp.ctrl);
          const lights = areaCircuits.filter((c) => c.type === 'light');
          const covers = areaCircuits.filter((c) => c.type === 'cover');
          
          if (inp.kind === 'unused') inp.kind = 'button';
          
          if (template === 'room' && lights.length > 0) {
            inp.single = `toggle:${lights[0].id}`;
            if (lights.length > 1) inp.double = `toggle:${lights[1].id}`;
            const area = p.areas.find((a) => a.id === inp.area);
            if (area) inp.hold = `scope:light:area:${area.id}`;
            assigned++;
          } else if (template === 'cover' && covers.length > 0) {
            inp.single = `cover_up_hold:${covers[0].id}`;
            inp.double = `cover_up:${covers[0].id}`;
            assigned++;
          } else if (template === 'toggle' && lights.length > 0) {
            inp.single = `toggle:${lights[0].id}`;
            assigned++;
          }
        }
      });
      
      ctx.toast(assigned ? `Zastosowano szablon do ${assigned} przycisków` : 'Brak pasujących obwodów dla szablonu');
      return true;
    }
    case 's-download': {
      const blob = new Blob([JSON.stringify(ctx.P(), null, 1)], { type: 'application/json' });
      const el = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `${slug(ctx.P().name) || 'projekt'}.json` }); el.click(); return true;
    }
    case 's-backup': {
      api.post('api/backups/projects').then((r) => ctx.toast(r.created ? `Utworzono kopię: ${r.created}` : 'Kopia już istnieje (bez zmian)')).catch((e) => ctx.toast(`Błąd: ${e.message}`));
      return true;
    }
    case 's-list-backups': {
      showProjectBackups(ctx);
      return true;
    }
    case 's-list-esphome-backups': {
      showEsphomeBackups(ctx);
      return true;
    }
    case 's-restore-backup': {
      const filename = b.dataset.f;
      ctx.ask(`<h2>Przywrócić kopię?</h2><p>Obecny projekt zostanie zastąpiony kopią <b>${ctx.h(filename)}</b>. Przed przywróceniem zostanie utworzona kopia obecnego stanu.</p>`).then((ok) => {
        if (ok) api.post(`api/backups/projects/${filename}/restore`).then(() => { ctx.toast('Przywrócono kopię'); location.reload(); }).catch((e) => ctx.toast(`Błąd: ${e.message}`));
      });
      return true;
    }
    case 's-delete-backup': {
      const filename = b.dataset.f;
      ctx.ask(`<h2>Usunąć kopię?</h2><p>Kopia <b>${ctx.h(filename)}</b> zostanie trwale usunięta.</p>`).then((ok) => {
        if (ok) api.del(`api/backups/projects/${filename}`).then(() => { ctx.toast('Usunięto kopię'); showProjectBackups(ctx); }).catch((e) => ctx.toast(`Błąd: ${e.message}`));
      });
      return true;
    }
    case 's-restore-esphome': {
      const dirname = b.dataset.d;
      const linked = b.dataset.p;
      ctx.ask(`<h2>Przywrócić pliki ESPHome?</h2><p>Pliki z kopii <b>${ctx.h(dirname)}</b> zastąpią obecne (pliki utworzone przez tamten zapis zostaną usunięte). Obecne pliki zostaną najpierw skopiowane.</p>
        ${linked ? `<p class="hint">Ta kopia jest powiązana z kopią projektu <b>${ctx.h(linked)}</b> — aby przywrócić spójny stan, przywróć ją osobno z listy kopii projektu.</p>` : ''}
        <p class="hint warn">Przywrócenie plików nie wgrywa firmware na sterownik — sterownik nadal działa z wgranym wcześniej oprogramowaniem.</p>`).then((ok) => {
        if (ok) api.post(`api/backups/esphome/${dirname}/restore`).then((r) => ctx.toast(`Przywrócono pliki (bez wgrywania firmware): ${r.restored.join(', ')}${r.removed?.length ? `; usunięto: ${r.removed.join(', ')}` : ''}`)).catch((e) => ctx.toast(`Błąd: ${e.body || e.message}`));
      });
      return true;
    }
    case 'ai-quick-generate': {
      const prompt = document.getElementById('ai-quick')?.value?.trim();
      if (!prompt) return ctx.toast('Wpisz opis swojego domu'), true;
      const btn = b;
      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span> Generuję...';
      api.post('api/ai/generate', { description: prompt, edit: false }).then((r) => {
        btn.disabled = false;
        btn.textContent = 'Wygeneruj projekt z AI';
        if (r.error) {
          ctx.toast(`Błąd AI: ${r.error}`);
          return;
        }
        // Store project object (not string) for consistency
        D.aiPreview = { project: r.project, summary: r.summary };
        
        // Build readable preview
        const p = r.project;
        const preview = [
          `<b>Nazwa:</b> ${ctx.h(p.name || 'Nowy projekt')}`,
          `<b>Piętra:</b> ${(p.floors || []).map(f => ctx.h(f.name)).join(', ') || 'brak'}`,
          `<b>Pokoje:</b> ${(p.areas || []).map(a => ctx.h(a.name)).join(', ') || 'brak'}`,
          `<b>Sterowniki:</b> ${(p.controllers || []).length}`,
          `<b>Obwody:</b> ${(p.circuits || []).length}`,
          `<b>Wejścia:</b> ${(p.inputs || []).length}`,
        ].join('<br>');
        
        ctx.ask(`<h2>Podgląd projektu z AI</h2>
          <p>${ctx.h(r.summary)}</p>
          <div style="background:var(--bg2);padding:12px;border-radius:8px;margin:12px 0">${preview}</div>
          <details><summary>Szczegóły (JSON)</summary><pre class="code" style="max-height:200px;overflow:auto;font-size:11px">${ctx.h(JSON.stringify(p, null, 2))}</pre></details>
          <p class="hint">Możesz projekt zatwierdzić lub wrócić i zmodyfikować opis.</p>`).then(async (ok) => {
          if (ok && D.aiPreview?.project && await backupBeforeReplace(ctx)) {
            ctx.setProject(D.aiPreview.project);
            D.aiPreview = null;
            ctx.toast('Projekt utworzony przez AI');
            location.hash = '#rozdzielnica';
          } else {
            D.aiPreview = null;
            ctx.render();
          }
        });
      }).catch((e) => {
        btn.disabled = false;
        btn.textContent = 'Wygeneruj projekt z AI';
        ctx.toast(`Błąd: ${e.message || e.body}`);
      });
      return true;
    }
    case 'ai-generate':
    case 'ai-edit': {
      const prompt = document.getElementById('ai-prompt')?.value?.trim();
      if (!prompt) return ctx.toast('Wpisz opis projektu'), true;
      const resultDiv = document.getElementById('ai-result');
      if (resultDiv) resultDiv.innerHTML = '<p class="hint"><span class="spin"></span> Generuję...</p>';
      api.post('api/ai/generate', { description: prompt, edit: a === 'ai-edit' }).then((r) => {
        if (r.error) {
          if (resultDiv) resultDiv.innerHTML = `<p class="hint err" style="color:var(--err)">${ctx.h(r.error)}</p>`;
          return;
        }
        if (resultDiv) resultDiv.innerHTML = `<div class="card" style="background:var(--panel2)">
          <p><b>Podgląd:</b> ${ctx.h(r.summary)}</p>
          <details><summary>Pokaż JSON</summary><pre class="code" style="max-height:200px;overflow:auto">${ctx.h(JSON.stringify(r.project, null, 2))}</pre></details>
          <div class="row" style="margin-top:12px"><button class="btn primary" data-act="ai-apply">Zastosuj projekt</button><button class="btn ghost" data-act="ai-cancel">Anuluj</button></div>
        </div>`;
        D.aiPreview = r.project;
      }).catch((e) => {
        if (resultDiv) resultDiv.innerHTML = `<p class="hint err" style="color:var(--err)">Błąd: ${ctx.h(e.message || e.body)}</p>`;
      });
      return true;
    }
    case 'ai-apply': {
      if (!D.aiPreview) return ctx.toast('Brak podglądu do zastosowania'), true;
      const projectToApply = D.aiPreview.project || D.aiPreview;
      ctx.ask(`<h2>Zastosować projekt z AI?</h2><p>Obecny projekt zostanie zastąpiony. Możesz to cofnąć przyciskiem „Cofnij".</p>`).then(async (ok) => {
        if (ok && projectToApply && await backupBeforeReplace(ctx)) {
          ctx.setProject(projectToApply);
          D.aiPreview = null;
          ctx.toast('Projekt zastosowany');
          location.hash = '#rozdzielnica';
        }
      });
      return true;
    }
    case 'ai-cancel': {
      D.aiPreview = null;
      const resultDiv = document.getElementById('ai-result');
      if (resultDiv) resultDiv.innerHTML = '';
      return true;
    }
    default: return false;
  }
  ctx.render(); return true;
}

async function showProjectBackups(ctx) {
  const list = document.getElementById('backups-list');
  if (!list) return;
  list.innerHTML = '<p class="hint">Ładowanie…</p>';
  try {
    const backups = await api.get('api/backups/projects');
    if (!backups.length) {
      list.innerHTML = '<p class="hint">Brak kopii zapasowych projektu.</p>';
      return;
    }
    const reasonLabels = { auto: 'automatyczna', manual: 'ręczna', 'before-save': 'przed zapisem', 'before-deploy': 'przed wdrożeniem', 'before-restore': 'przed przywróceniem' };
    list.innerHTML = `<table class="tbl"><thead><tr><th>Data</th><th>Powód</th><th>Nazwa</th><th>Sterowniki</th><th>Obwody</th><th></th></tr></thead><tbody>
      ${backups.map((b) => `<tr><td><small>${ctx.h(b.time)}</small></td><td><span class="tag">${ctx.h(reasonLabels[b.reason] || b.reason)}</span></td><td>${ctx.h(b.name)}</td><td>${b.controllers}</td><td>${b.circuits}</td>
        <td><button class="btn small" data-act="s-restore-backup" data-f="${ctx.h(b.filename)}">Przywróć</button> <button class="btn small ghost" data-act="s-delete-backup" data-f="${ctx.h(b.filename)}">Usuń</button></td></tr>`).join('')}
    </tbody></table>`;
  } catch (e) {
    list.innerHTML = `<p class="hint err">Błąd: ${ctx.h(e.message)}</p>`;
  }
}

async function showEsphomeBackups(ctx) {
  const list = document.getElementById('backups-list');
  if (!list) return;
  list.innerHTML = '<p class="hint">Ładowanie…</p>';
  try {
    const backups = await api.get('api/backups/esphome');
    if (!backups.length) {
      list.innerHTML = '<p class="hint">Brak kopii zapasowych plików ESPHome.</p>';
      return;
    }
    list.innerHTML = `<table class="tbl"><thead><tr><th>Data</th><th>Pliki</th><th>Kopia projektu</th><th></th></tr></thead><tbody>
      ${backups.map((b) => `<tr><td><small>${ctx.h(b.time)}</small></td><td>${ctx.h(b.files.join(', '))}${b.created?.length ? `<br><small class="meta">utworzy ten zapis: ${ctx.h(b.created.join(', '))}</small>` : ''}</td>
        <td>${b.project_backup ? `<code>${ctx.h(b.project_backup)}</code>` : '<span class="meta">—</span>'}</td>
        <td><button class="btn small" data-act="s-restore-esphome" data-d="${ctx.h(b.dirname)}" data-p="${ctx.h(b.project_backup || '')}">Przywróć</button></td></tr>`).join('')}
    </tbody></table>
    <p class="hint warn">Przywrócenie plików nie wgrywa firmware na sterownik. Aby przywrócić też projekt powiązany z kopią, użyj przycisku „Przywróć” przy tej kopii projektu powyżej.</p>`;
  } catch (e) {
    list.innerHTML = `<p class="hint err">Błąd: ${ctx.h(e.message)}</p>`;
  }
}

async function doBuild(ctx) {
  if (!(await backupBeforeReplace(ctx))) return;
  const { project, warnings } = buildFromWizard({ name: W.name, floors: W.floors, controllers: W.controllers });
  ctx.setProject(project);
  for (const c of W.controllers.filter((x) => x.haEntry)) {
    api.get(`api/ha/key/${c.haEntry}`).then((r) => {
      if (r?.key && atob(r.key).length === 32) ctx.mutate(() => { ctx.P().keys[c.node] = r.key; }, { render: false });
    }).catch(() => {});
  }
  ctx.toast(warnings.length ? `Projekt utworzony z uwagami: ${warnings.length}` : 'Projekt gotowy — sprawdź rozdzielnicę');
  if (warnings.length) ctx.ask(`<h2>Projekt utworzony, ale…</h2><ul>${warnings.map((w) => `<li>${ctx.h(w)}</li>`).join('')}</ul><p>Dodaj sterownik albo zmniejsz liczby i utwórz projekt ponownie.</p>`);
  location.hash = '#sterowniki';
}

export async function onDeployShown(ctx) { if (server.ha && D.haDevices === null) { D.haDevices = []; await haDevices(); ctx.render(); } }
