// "Start" wizard (for non-technical users), "Wdrożenie" (one-click deploy through the add-on) and "Ustawienia".
import { PROFILES, outputs, inputs, slug, genFiles, secretsMap, genHASync, applyHASyncMappings, genHAAutomations, profileFromDevice, parseCircuitsCSV, validate } from './gen.js';
import { buildFromWizard, ROOM_PRESETS, sampleProject } from './model.js';
import { generateAutoProposal, parseEsphomeYaml, diffProjects, projectHash, applyRoomTemplate, applySuggestedRules } from './auto.js';
import { server, api, follow } from './api.js';

export const REPO_URL = 'https://github.com/Dawid268/konfigurator-boneio-ha';
const BONEIO = PROFILES.filter((p) => p.vendor === 'boneIO' || p.id.startsWith('boneio'));
const cap = (profile) => { const c = { profile, gpioOut: ['GPIO16', 'GPIO17', 'GPIO18', 'GPIO19'], gpioIn: ['GPIO25', 'GPIO26', 'GPIO27', 'GPIO32'] }; return { out: outputs(c).length, in: inputs(c).length }; };
const room = (name, o = {}) => ({ name, lights: 1, sockets: 0, covers: 0, buttons: 1, ...o });

// Guided first start: ready-made rooms the new user ticks in one click and
// then fine-tunes (lights / sockets / covers / buttons counts).
export const FIRST_ROOMS = [
  { name: 'Salon', lights: 2, sockets: 2, covers: 1, buttons: 1 },
  { name: 'Kuchnia', lights: 1, sockets: 2, covers: 1, buttons: 1 },
  { name: 'Sypialnia', lights: 1, sockets: 1, covers: 1, buttons: 1 },
  { name: 'Łazienka', lights: 1, sockets: 1, covers: 0, buttons: 1 },
  { name: 'Hol', lights: 1, sockets: 0, covers: 0, buttons: 1 },
];

/** Tick/untick a ready-made room on the first wizard floor (idempotent, keeps edited counts). */
export function applyFirstRoomChoice(floors, name, on) {
  const preset = FIRST_ROOMS.find((r) => r.name === name);
  if (!preset) return floors;
  if (!floors.length) floors.push({ name: 'Parter', rooms: [] });
  const rooms = floors[0].rooms ||= [];
  const idx = rooms.findIndex((r) => r.name === name);
  if (on && idx < 0) rooms.push(room(name, { lights: preset.lights, sockets: preset.sockets, covers: preset.covers, buttons: preset.buttons }));
  if (!on && idx >= 0) rooms.splice(idx, 1);
  return floors;
}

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
const D = { plan: null, log: [], busy: '', haDevices: null, haAreas: null, haFloors: null, esphomeFiles: null, esphomeScanError: null, selectedEsphomeFiles: null, pastedImports: [], addErrors: [], aiPreview: null, aiSelected: null, aiImage: null, aiPrompt: '', yamlImport: null, aiStatus: undefined, autoProposal: null, autoProposalBase: null, proposalRules: null };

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
  // Guided first start: never build a proposal out of thin air. With no
  // rooms ticked/described, no controller, no HA device and no imported
  // file (and an empty project) there is nothing real to propose — send the
  // user to the room/controller steps instead of creating an empty shell.
  const hasWizardRooms = W.floors.some((f) => (f.rooms || []).some((r) => r.name));
  const hasProjectData = ctx.P().controllers.length > 0 || ctx.P().circuits.length > 0 || ctx.P().areas.length > 0;
  if (!hasWizardRooms && !hasWizardCtrl && !hasFoundCtrl && !imports.some((p) => p?.node) && !hasProjectData) {
    ctx.toast('Najpierw zaznacz pokoje i wybierz sterownik poniżej');
    const panel = document.getElementById('first-start') || document.getElementById('wz');
    panel?.scrollIntoView({ behavior: 'smooth' });
    panel?.querySelector('input[type=checkbox]')?.focus({ preventScroll: true });
    return;
  }
  const hasAnyCtrl = ctx.P().controllers.length > 0 || hasWizardCtrl || hasFoundCtrl || imports.some((p) => p?.node);
  const defaultProfile = hasAnyCtrl ? null
    : (document.getElementById('first-profile')?.value || document.getElementById('auto-profile')?.value || D.firstProfile || 'boneio-gen1-v07');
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
  document.getElementById('proposal-preview')?.scrollIntoView({ behavior: 'smooth' });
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

// ---------------------------------------------------------------- AI assistant
// The panel lives on its own tab (always visible, also in simple mode), in
// Settings, and is linked from Start. Generation never touches the project:
// the backend merges the proposal with the current one and returns a
// preview; the user picks which changes to apply. Applying re-checks that
// the project did not change while the model was working, backs the current
// project up, and goes through ctx.setProject (so „Cofnij” works).
const AI_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const AI_IMAGE_MAX = 5 * 1024 * 1024;
const AI_EXAMPLES = [
  { label: 'Dodaj oświetlenie do salonu', prompt: 'Dodaj do salonu dwa obwody oświetlenia i przycisk przy drzwiach, który przełącza pierwszy z nich.' },
  { label: 'Dodaj roletę w sypialni', prompt: 'Dodaj roletę w sypialni na wolnej parze wyjść i przyciski góra/dół.' },
  { label: 'Popraw istniejący przycisk', prompt: 'Ustaw przycisk w salonie tak, aby pojedyncze kliknięcie przełączało sufit w salonie, a podwójne drugie światło w salonie.' },
  { label: 'Rozpoznaj zdjęcie rozdzielnicy', prompt: 'Na podstawie załączonego zdjęcia rozdzielnicy zaproponuj obwody i przyciski do tego projektu.' },
];
const AI_KIND_LABEL = { added: ['nowy', 'local'], changed: ['zmieniono', 'ha'], removed: ['usunięto', 'err'] };

export async function refreshAiStatus(ctx) {
  if (!server.on) { D.aiStatus = null; return; }
  const prov = ctx.P().settings?.ai?.provider || '';
  try { D.aiStatus = await api.get(`api/ai/status${prov ? `?provider=${encodeURIComponent(prov)}` : ''}`); }
  catch { D.aiStatus = null; }
  if (document.getElementById('ai-provider') || document.getElementById('ai-prompt')) ctx.render();
}

export function ensureAiStatus(ctx) {
  if (D.aiStatus === undefined) refreshAiStatus(ctx);
}

function aiStatusHtml(ctx) {
  const { h } = ctx;
  const st = D.aiStatus;
  const prov = st?.provider || ctx.P().settings?.ai?.provider || '';
  if (st?.available) {
    return `<p class="hint"><span class="tag local">Dostępny</span> Dostawca: <b>${h(st.providers?.[prov]?.name || prov)}</b>.
      Klucze API sterowników, własne YAML i adresy nigdy nie są wysyłane do dostawcy.</p>`;
  }
  const envKeys = prov ? (st?.providers?.[prov]?.env_keys || []) : [];
  const envHint = envKeys.length
    ? `albo zmienne środowiskowe: ${envKeys.map((k) => `<code>${h(k)}</code>`).join(', ')}`
    : 'albo zmienne środowiskowe <code>KS_AI_KEY</code> (dowolny dostawca), <code>OPENAI_API_KEY</code> lub <code>ANTHROPIC_API_KEY</code> — zależnie od dostawcy';
  return `<div class="hint warn" style="margin-bottom:12px"><b>Asystent AI jest opcjonalny i teraz niedostępny</b> —
    konfigurator działa bez niego (automatyczna konfiguracja i edytory poniżej działają normalnie). Aby włączyć AI:
    <ol style="margin:6px 0 6px 18px"><li>W opcjach dodatku Home Assistant ustaw <code>ai_provider</code> na <code>meta</code>, <code>openai</code> albo <code>anthropic</code>.</li>
    <li>Ustaw <code>ai_api_key</code> (klucz wybranego dostawcy), ${envHint}.</li>
    <li>Zapisz opcje dodatku i odśwież tę stronę — stan zaktualizuje się sam.</li></ol></div>`;
}

function aiImageHtml(ctx) {
  const { h } = ctx;
  if (D.aiImage) {
    const kb = Math.max(1, Math.round(D.aiImage.size / 1024));
    return `<div class="row wrap" style="align-items:center;gap:8px">
      <img src="${h(D.aiImage.dataUrl)}" alt="Załączone zdjęcie" style="max-height:90px;border-radius:6px;border:1px solid var(--border)">
      <span class="meta">${h(D.aiImage.name)} · ${kb} KB</span>
      <button class="btn small ghost" data-act="ai-image-remove">✕ Usuń zdjęcie</button></div>`;
  }
  return `<label class="f"><span>Zdjęcie (opcjonalnie): rozdzielnica lub plan</span>
    <input type="file" id="ai-image" accept="image/png,image/jpeg,image/webp"></label>
    <p class="hint">Dozwolone formaty: JPEG, PNG, WebP; maks. 5 MB. Zdjęcie zobaczy tylko wybrany dostawca AI.</p>`;
}

function aiPreviewHtml(ctx) {
  const pv = D.aiPreview;
  if (!pv) return '';
  const { h } = ctx;
  const items = pv.items || [];
  const selected = D.aiSelected || new Set(items.map((it, i) => (it.kind === 'removed' ? null : i)).filter((x) => x !== null));
  const body = items.length
    ? `<p style="margin-top:8px"><b>Proponowane zmiany (${items.length})</b> — odznacz te, których nie chcesz zastosować.
      Usunięcia są odznaczone domyślnie i wymagają świadomego włączenia.</p>
      <ul style="margin:8px 0;padding-left:8px;list-style:none">${items.map((it, i) => {
        const [label, cls] = AI_KIND_LABEL[it.kind] || ['zmiana', 'ha'];
        return `<li style="${it.kind === 'removed' ? 'color:var(--err)' : ''};margin-bottom:8px">
          <label class="check" style="display:flex;gap:8px;align-items:flex-start">
            <input type="checkbox" data-ai-item="${i}"${selected.has(i) ? ' checked' : ''} style="margin-top:3px">
            <span><span class="tag ${cls}">${label}</span> <b>${h(it.label)}</b></span></label>
          ${it.details?.length ? `<ul style="margin:2px 0 0 28px">${it.details.map((d) => `<li>${h(d)}</li>`).join('')}</ul>` : ''}
        </li>`; }).join('')}</ul>`
    : (pv.changes || []).map((c) => `<p style="margin:4px 0;${c.startsWith('-') ? 'color:var(--err)' : ''}">${h(c)}</p>`).join('');
  const stale = projectHash(ctx.P()) !== pv.baseHash;
  return `<div class="card" style="background:var(--panel2);margin-top:12px;border:2px solid var(--accent)" id="ai-preview">
    <h3 style="margin-top:0">📋 Podgląd propozycji AI</h3>
    <p>${h(pv.summary || 'Propozycja gotowa.')}</p>
    ${stale ? '<p class="hint warn">⚠ Projekt zmienił się od czasu wygenerowania tej propozycji — nie da się jej zastosować bez nadpisania nowych zmian. Wygeneruj propozycję ponownie.</p>' : ''}
    ${body}
    <div class="row wrap" style="gap:8px;margin-top:12px">
      <button class="btn primary" data-act="ai-apply" ${stale ? 'disabled' : ''}>✓ Zastosuj wybrane zmiany</button>
      <button class="btn ghost" data-act="ai-cancel">✕ Odrzuć propozycję</button>
    </div>
    <p class="hint">Zastosowanie poprzedzi kopia zapasowa projektu; zmianę cofniesz przyciskiem „Cofnij”.</p></div>`;
}

function aiPanelHtml(ctx) {
  const { h } = ctx;
  const providers = D.aiStatus?.providers || {
    meta: { name: 'Meta (Muse Ember)' }, openai: { name: 'OpenAI' }, anthropic: { name: 'Anthropic' },
  };
  const selProv = D.aiStatus?.provider || ctx.P().settings?.ai?.provider || '';
  const options = `<option value="">Z opcji dodatku / wyłączony</option>`
    + Object.entries(providers).map(([k, v]) => `<option value="${h(k)}"${k === selProv ? ' selected' : ''}>${h(v.name || k)}</option>`).join('');
  return `<div class="ai-panel">
    <p class="hint">Opisz po polsku, co ma powstać albo co zmienić w obecnym projekcie. Najpierw zobaczysz podgląd konkretnych zmian (stara → nowa wartość) —
    nic nie zmieni się bez Twojej akceptacji. Pominięte przez AI pola i elementy zostają bez zmian; usunięcie propozycja pokazuje osobno.</p>
    ${aiStatusHtml(ctx)}
    <label class="f"><span>Dostawca AI</span><select id="ai-provider" data-set="ai.provider">${options}</select></label>
    <p class="hint" style="margin:8px 0 4px">Przykładowe polecenia (kliknij, aby wstawić):</p>
    <div class="row wrap" style="gap:6px;margin-bottom:10px">${AI_EXAMPLES.map((e, i) =>
      `<button class="btn small ghost" data-act="ai-example" data-i="${i}">💡 ${h(e.label)}</button>`).join('')}</div>
    <label class="f"><span>Opis / polecenie</span>
      <textarea id="ai-prompt" rows="3" placeholder="Np.: Dodaj rolety w salonie i kuchni oraz przyciski góra/dół przy drzwiach tarasowych.">${h(D.aiPrompt || '')}</textarea></label>
    <div style="margin-top:10px">${aiImageHtml(ctx)}</div>
    <div class="row wrap" style="gap:8px;margin-top:12px">
      <button class="btn primary" data-act="ai-edit-run">Zmodyfikuj obecny projekt</button>
      <button class="btn" data-act="ai-generate-run">Utwórz nowy projekt z opisu</button>
    </div>
    <div id="ai-result">${aiPreviewHtml(ctx)}</div></div>`;
}

export function vAi(ctx) {
  return `<h1>Asystent AI</h1><p class="lede">Opcjonalny asystent: tworzy projekt z opisu po polsku albo edytuje obecny — zawsze najpierw pokazuje podgląd zmian do zatwierdzenia.</p>
    <div class="card">${aiPanelHtml(ctx)}</div>`;
}

async function runAiGenerate(ctx, edit) {
  if (!server.on) return ctx.toast('Asystent AI działa tylko w dodatku do Home Assistant — w przeglądarce konfigurator działa bez niego'), true;
  const description = (document.getElementById('ai-prompt')?.value || D.aiPrompt || '').trim();
  if (!description) return ctx.toast('Wpisz najpierw opis lub polecenie'), true;
  D.aiPrompt = description;
  const provider = document.getElementById('ai-provider')?.value || undefined;
  const base = structuredClone(ctx.P());
  const busyBtn = document.querySelector(`[data-act="${edit ? 'ai-edit-run' : 'ai-generate-run'}"]`);
  const oldLabel = busyBtn?.innerHTML;
  if (busyBtn) { busyBtn.disabled = true; busyBtn.innerHTML = '<span class="spin"></span> Generuję…'; }
  const showError = (msg) => {
    const el = document.getElementById('ai-result');
    if (el) el.innerHTML = `<p class="hint err" style="margin-top:12px">${ctx.h(msg)}</p>`;
    ctx.toast(`Asystent AI: ${msg}`);
  };
  try {
    const r = await api.post('api/ai/generate', {
      description, edit, provider,
      project: edit ? base : undefined,
      image: D.aiImage?.dataUrl || undefined,
    });
    if (r.error) return showError(r.error);
    D.aiPreview = {
      project: r.project, items: r.change_items || [], changes: r.changes || [],
      summary: r.summary || '', base, baseHash: projectHash(base), edit,
    };
    D.aiSelected = new Set((r.change_items || []).map((it, i) => (it.kind === 'removed' ? null : i)).filter((x) => x !== null));
    ctx.render();
    document.getElementById('ai-preview')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) {
    showError(e.body || e.message || 'nie udało się połączyć z serwerem');
  } finally {
    if (busyBtn && document.contains(busyBtn)) { busyBtn.disabled = false; busyBtn.innerHTML = oldLabel || ''; }
  }
  return true;
}

// --- selective application of an AI preview ---
function aiEntityKey(collection, item, idx = 0) {
  if (!item || typeof item !== 'object') return null;
  if (collection === 'inputs') {
    return item.ctrl && item.ch ? `${item.ctrl}:${item.ch}` : (item.id ? String(item.id) : null);
  }
  if (collection === 'ruleIR') return item.id ? String(item.id) : `__idx${idx}`;
  return item.id ? String(item.id) : null;
}

function aiCleanStmts(stmts, delCircuits, delAreas, delFloors) {
  const out = [];
  for (const s of stmts || []) {
    if (!s || typeof s !== 'object') { out.push(s); continue; }
    if (delCircuits.has(s.circuit)) continue;
    const sc = s.scope;
    if (sc && ((sc.kind === 'area' && delAreas.has(sc.id)) || (sc.kind === 'floor' && delFloors.has(sc.id)))) continue;
    if (s.do === 'if') {
      const refsDeleted = (n) => !n || typeof n !== 'object' ? false
        : ('circuit' in n && delCircuits.has(n.circuit)) || Object.values(n).some(refsDeleted);
      if (refsDeleted(s.cond)) continue;
      const cleaned = { ...s, then: aiCleanStmts(s.then, delCircuits, delAreas, delFloors), else: aiCleanStmts(s.else, delCircuits, delAreas, delFloors) };
      if (cleaned.then.length || cleaned.else.length) out.push(cleaned);
      continue;
    }
    out.push(s);
  }
  return out;
}

function aiCleanupRefs(P, del) {
  // A deleted controller takes its circuits and inputs with it.
  if (del.controllers.size) {
    for (const c of P.circuits || []) if (del.controllers.has(c.ctrl) && c.id) del.circuits.add(String(c.id));
    for (const i of P.inputs || []) if (del.controllers.has(i.ctrl) && i.ctrl && i.ch) del.inputs.add(`${i.ctrl}:${i.ch}`);
    P.circuits = (P.circuits || []).filter((c) => !del.controllers.has(c.ctrl));
    P.inputs = (P.inputs || []).filter((i) => !del.controllers.has(i.ctrl));
  }
  if (del.circuits.size) {
    for (const inp of P.inputs || []) {
      for (const g of ['single', 'double', 'hold']) {
        const v = String(inp[g] || '');
        if (del.circuits.has(v.split(':')[1])) inp[g] = '';
      }
    }
  }
  if (del.areas.size) {
    for (const coll of ['circuits', 'inputs', 'controllers']) {
      for (const item of P[coll] || []) if (del.areas.has(item.area)) item.area = '';
    }
  }
  if (del.floors.size) for (const a of P.areas || []) if (del.floors.has(a.floor)) a.floor = '';
  if (del.circuits.size || del.areas.size || del.floors.size || del.inputs.size) {
    P.ruleIR = (P.ruleIR || []).filter((r) => {
      const tr = r.trigger || {};
      if (del.circuits.has(tr.circuit)) return false;
      if (tr.ctrl && tr.ch && del.inputs.has(`${tr.ctrl}:${tr.ch}`)) return false;
      if (Array.isArray(r.body) && r.body.length) {
        const cleaned = aiCleanStmts(r.body, del.circuits, del.areas, del.floors);
        if (!cleaned.length) return false;
        r.body = cleaned;
      }
      return true;
    });
  }
}

export function buildAiSelection(base, proposal, items, selected) {
  const result = structuredClone(base);
  const del = { floors: new Set(), areas: new Set(), controllers: new Set(), circuits: new Set(), inputs: new Set(), ruleIR: new Set() };
  const keyOf = (coll, item, idx) => aiEntityKey(coll, item, idx);
  const propByKey = (coll) => {
    const map = new Map();
    (proposal[coll] || []).forEach((item, idx) => { const k = keyOf(coll, item, idx); if (k && !map.has(k)) map.set(k, item); });
    return map;
  };
  const chosen = (items || []).map((it, i) => ({ it, i })).filter(({ i }) => selected.has(i));
  // Project-level fields (name / settings.*) and changed/added elements first…
  for (const { it } of chosen) {
    if (it.kind === 'removed') continue;
    if (it.collection === 'project') {
      if (it.key === 'name') result.name = proposal.name;
      else if (it.key.startsWith('settings.')) {
        const sub = it.key.slice('settings.'.length);
        result.settings ||= {};
        if (proposal.settings && sub in proposal.settings) result.settings[sub] = structuredClone(proposal.settings[sub]);
      }
      continue;
    }
    const coll = it.collection;
    result[coll] ||= [];
    const prop = propByKey(coll).get(it.key);
    if (!prop) continue;
    const idx = result[coll].findIndex((x, xi) => keyOf(coll, x, xi) === it.key);
    if (idx >= 0) result[coll][idx] = { ...structuredClone(result[coll][idx]), ...structuredClone(prop) };
    else result[coll].push(structuredClone(prop));
  }
  // …then removals, with reference cleanup so nothing dangles.
  for (const { it } of chosen) {
    if (it.kind !== 'removed' || !(it.collection in del)) continue;
    del[it.collection].add(it.key);
    result[it.collection] = (result[it.collection] || []).filter((x, xi) => keyOf(it.collection, x, xi) !== it.key);
  }
  aiCleanupRefs(result, del);
  return result;
}

async function applyAiPreview(ctx) {
  const pv = D.aiPreview;
  if (!pv) return ctx.toast('Brak propozycji do zastosowania'), true;
  if (projectHash(ctx.P()) !== pv.baseHash) {
    ctx.toast('Projekt zmienił się od czasu wygenerowania propozycji AI — nie nadpisuję go. Wygeneruj propozycję ponownie.');
    return true;
  }
  const boxes = document.querySelectorAll('[data-ai-item]');
  if (boxes.length) {
    D.aiSelected = new Set([...boxes].filter((b) => b.checked).map((b) => Number(b.dataset.aiItem)));
  }
  let result;
  if (!pv.edit && pv.items?.length) {
    // A brand-new project replaces the current one; only the selected
    // elements are kept, and invisible fields (keys, workspace, AI
    // provider) always stay with the current project.
    result = structuredClone(pv.project);
    result.keys = structuredClone(ctx.P().keys || {});
    result.workspace = structuredClone(ctx.P().workspace ?? null);
    if (ctx.P().settings?.ai) { result.settings ||= {}; result.settings.ai = structuredClone(ctx.P().settings.ai); }
    const indexByKey = new Map(pv.items.map((it, i) => [`${it.collection}:${it.key}`, i]));
    for (const coll of ['floors', 'areas', 'controllers', 'circuits', 'inputs', 'ruleIR']) {
      result[coll] = (result[coll] || []).filter((item, idx) => {
        const i = indexByKey.get(`${coll}:${aiEntityKey(coll, item, idx)}`);
        return i === undefined || D.aiSelected?.has(i);
      });
    }
  } else if (pv.items?.length) {
    result = buildAiSelection(pv.base, pv.project, pv.items, D.aiSelected || new Set());
  } else {
    result = structuredClone(pv.project);
    result.keys = structuredClone(ctx.P().keys || {});
    result.workspace = structuredClone(ctx.P().workspace ?? null);
    if (ctx.P().settings?.ai) { result.settings ||= {}; result.settings.ai = structuredClone(ctx.P().settings.ai); }
  }
  const errs = validate(result).filter((x) => x.level === 'error');
  if (errs.length) {
    ctx.ask(`<h2>Wybrane zmiany utworzyłyby niespójny projekt</h2><ul>${errs.map((x) => `<li>${ctx.h(x.msg)}</li>`).join('')}</ul>
      <p>Odznacz problematyczne zmiany powyżej albo popraw projekt i wygeneruj propozycję ponownie. Nic nie zastosowano.</p>`);
    return true;
  }
  const removals = (pv.items || []).filter((it, i) => it.kind === 'removed' && D.aiSelected?.has(i)).map((it) => it.label);
  ctx.ask(`<h2>Zastosować zmiany AI?</h2>
    <p>${ctx.h(pv.summary || 'Propozycja zostanie zastosowana do obecnego projektu.')}
    ${removals.length ? `<br><span class="hint warn">Usunięcia: ${removals.map((r) => ctx.h(r)).join(', ')}.</span>` : ''}</p>
    <p class="hint">Przed zastosowaniem powstanie kopia zapasowa projektu, a zmianę cofniesz przyciskiem „Cofnij”.</p>`).then(async (ok) => {
    if (ok && await backupBeforeReplace(ctx)) {
      ctx.setProject(result);
      D.aiPreview = null; D.aiSelected = null;
      ctx.toast('Zmiany AI zastosowane');
      if (ctx.view() === 'asystent') location.hash = '#sterowniki';
    }
  });
  return true;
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
      ${server.on ? `
        <div style="margin-top:16px;padding-top:16px;border-top:1px solid var(--border)">
          <div class="row wrap">${D.aiStatus?.available ? '<span class="tag local">AI dostępne</span>' : '<span class="meta">AI opcjonalne — konfigurator działa bez niego</span>'}
            <span class="grow"></span><a class="btn small" href="#asystent">🤖 Otwórz asystenta AI</a></div>
          ${D.aiStatus?.available ? '' : '<p class="hint">Aby włączyć: w opcjach dodatku ustaw <code>ai_provider</code> (meta, openai albo anthropic) i <code>ai_api_key</code> albo zmienne środowiskowe — dokładne instrukcje znajdziesz w zakładce „Asystent AI”.</p>'}
        </div>` : ''}
    </div>`;

  const guidedRooms = W.floors[0]?.rooms || [];
  const guidedCanGenerate = guidedRooms.some((r) => r.name)
    || W.controllers.length > 0 || foundUsable > 0
    || (D.esphomeFiles || []).some((f) => f.parsed?.node && (!D.selectedEsphomeFiles || D.selectedEsphomeFiles.has(f.path)))
    || (D.pastedImports || []).length > 0;
  const firstCount = (ri, k, label, roomName) => `<label class="first-count"><span>${label}</span><input type="number" min="0" max="20" data-w="0:${ri}:${k}" value="${h(guidedRooms[ri][k])}" aria-label="${h(roomName)}: ${label}"></label>`;
  const firstRoomsHtml = FIRST_ROOMS.map((preset) => {
    const ri = guidedRooms.findIndex((r) => r.name === preset.name);
    const picked = ri >= 0;
    return `<div class="first-room${picked ? ' picked' : ''}">
      <label class="check first-room-name"><input type="checkbox" data-first-room="${h(preset.name)}"${picked ? ' checked' : ''}> <b>${h(preset.name)}</b></label>
      ${picked ? `<div class="first-counts">${firstCount(ri, 'lights', 'Światła', preset.name)}${firstCount(ri, 'sockets', 'Gniazda', preset.name)}${firstCount(ri, 'covers', 'Rolety', preset.name)}${firstCount(ri, 'buttons', 'Przyciski', preset.name)}</div>` : ''}
    </div>`;
  }).join('');
  const guidedFoundHtml = foundUsable ? `<p class="hint">Znalezione w Home Assistant — kliknij „Użyj”, aby dodać sterownik do projektu:</p>${(W.found || []).filter((d) => profileFromDevice(d)?.profile && !W.controllers.some((c) => c.haEntry === d.entry_id)).map((d) => `<div class="wz-ctrl"><b>${h(d.name || d.title)}</b><span class="meta">${h(d.model || '?')} · ${h(d.host)}</span><button class="btn small" data-act="w-use" data-e="${h(d.entry_id)}">Użyj</button></div>`).join('')}` : '';
  const welcomeHtml = ctx.firstRun?.() ? `<div class="card highlight" id="first-start" style="margin-bottom:24px;border-left:4px solid var(--ok)">
      <h2 style="margin-top:0">Jak zacząć?</h2>
      <p class="lede" style="margin-bottom:12px">To jest pusty projekt — przykładowy dom nie jest tu wczytany jako Twój. Opisz swój dom w trzech krokach, a konfigurator przygotuje propozycję obwodów i przycisków. Nic nie wymyślamy bez Twojej wiedzy: propozycję najpierw zobaczysz w podglądzie.</p>
      <h3>1. Pokoje</h3>
      <p class="hint" style="margin-top:0">Zaznacz gotowe pokoje jednym kliknięciem i dopasuj liczby: ile świateł, gniazd, rolet i przycisków ma być w każdym pokoju. Własny pokój dodasz w kreatorze poniżej.</p>
      <div class="first-rooms">${firstRoomsHtml}</div>
      <h3>2. Sterownik</h3>
      ${guidedFoundHtml}
      <label class="f" style="max-width:420px"><span>Model sterownika</span>
        <select id="first-profile">${PROFILES.map((p) => `<option value="${h(p.id)}"${p.id === (D.firstProfile || 'boneio-gen1-v07') ? ' selected' : ''}>${h(p.label)}</option>`).join('')}</select></label>
      <p class="hint">Jeśli sterownik jest już dodany w Home Assistant, użyj przycisku „Użyj” powyżej — model wybierzesz tylko, gdy nie ma go w HA. Więcej sterowników dodasz w kreatorze poniżej.</p>
      <h3>3. Wygeneruj propozycję</h3>
      <button class="btn primary big" data-act="auto-setup"${guidedCanGenerate ? '' : ' disabled'}>Wygeneruj propozycję</button>
      <p class="hint">${guidedCanGenerate ? 'Powstanie propozycja z zaznaczonymi pokojami i wybranym sterownikiem — sprawdzisz ją przed zatwierdzeniem.' : 'Najpierw zaznacz co najmniej jeden pokój powyżej albo zaimportuj istniejącą konfigurację poniżej.'}</p>
      <details style="margin-top:8px"><summary><b>Masz już pliki ESPHome albo urządzenia w Home Assistant?</b></summary>
        <p class="hint" style="margin-top:8px">Zeskanuj katalog ESPHome albo wklej plik YAML w panelu „Szybka konfiguracja” poniżej — konfigurator zaimportuje prawdziwe obwody i przyciski z pliku, bez zgadywania. Urządzenia z Home Assistant możesz też dodać przyciskiem „Użyj” w kroku 2.</p>
        <div class="row wrap" style="gap:8px">
          <button class="btn" data-act="auto-scan">📁 Skanuj katalog ESPHome</button>
          <button class="btn" data-act="start-manual">✍️ Ręcznie (kreator poniżej)</button>
          <button class="btn ghost" data-act="start-sample">Zobacz przykładowy dom</button>
        </div></details>
    </div>` : '';

  const proposalHtml = renderProposalPreview(ctx);

  return `<h1>Start — opisz swój dom</h1>
  <p class="lede">Konfigurator automatycznie rozłoży obwody na sterowniki, podłączy przyciski i przygotuje wszystko dla ESPHome i Home Assistant.</p>
  ${welcomeHtml}
  <div class="card" style="margin-bottom:24px"><h2 style="margin-top:0">Szybki dostęp</h2>
    <div class="row wrap">
      <a class="btn" href="#ustawienia">Kopie zapasowe i przywracanie</a>
      <a class="btn" href="#ustawienia">Import pliku YAML</a>
      <a class="btn" href="#asystent">Asystent AI</a>
      <a class="btn" href="#przeglad">Mój dom</a>
    </div>
    <p class="hint" style="margin-bottom:0">Kopie projektu powstają też automatycznie przed większymi zmianami. Import YAML uzupełnia projekt o sterownik opisany w pliku ESPHome.</p></div>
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


// render() calls discover() on every Start render, and discover() used to
// end with an unconditional render() — once the caches above were filled that
// recursed render→discover→render synchronously until the stack overflowed,
// rebuilding the Start DOM thousands of times per interaction (every click or
// checkbox on Start took seconds). Guard re-entry with one in-flight run and
// render only when this run actually fetched something new.
let discoverRunning = null;
export function discover(ctx) {
  if (!server.on) return Promise.resolve();
  if (discoverRunning) return discoverRunning;
  discoverRunning = (async () => {
    let changed = false;
    try {
      if (W.found === null) {
        try { W.found = await api.get('api/ha/devices'); } catch { W.found = []; }
        changed = true;
      }
      if (D.haAreas === null && server.ha) {
        try { D.haAreas = await api.get('api/ha/areas'); } catch { D.haAreas = []; }
        changed = true;
      }
      if (D.haFloors === null && server.ha) {
        try { D.haFloors = await api.get('api/ha/floors'); } catch { D.haFloors = []; }
        changed = true;
      }
      if (D.esphomeFiles === null) { await scanEsphomeFiles(ctx); changed = true; }
      if (D.aiStatus === undefined) {
        try { D.aiStatus = await api.get('api/ai/status'); } catch { D.aiStatus = null; }
        changed = true;
      }
      if (changed && ctx.view() === 'start') ctx.render();
    } finally {
      discoverRunning = null;
    }
  })();
  return discoverRunning;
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
    ${D.results?.length ? `<div class="card"><h2>Wynik wdrożenia</h2><table class="tbl"><thead><tr><th>Sterownik</th><th>Etap</th><th>Wynik</th></tr></thead><tbody>
      ${D.results.map((r) => `<tr><td><b>${h(r.name)}</b><br><small class="meta">${h(r.node || '')}</small></td><td>${h(r.stage)}</td><td>${r.ok ? '<span class="tag local">OK</span>' : '<span class="tag err">nie powiodło się</span>'}</td></tr>`).join('')}
      </tbody></table>${server.ha ? '<p class="hint" style="margin-top:10px">Po wgraniu firmware synchronizacja z Home Assistant przypisuje urządzenia do pokoi i zapisuje automatyzacje — uruchom ją przyciskiem powyżej, jeśli jeszcze tego nie zrobiono.</p>' : ''}</div>` : ''}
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
  const p = ctx.P(); D.log = []; D.addErrors = []; D.results = [];
  const rec = (c, stage, ok) => D.results.push({ name: c?.name || 'Home Assistant', node: c?.node || '', stage, ok: !!ok });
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
  const warns = validate(p).filter((x) => x.level === 'warn');
  const summaryCtrls = p.controllers.length ? `<ul>${p.controllers.map((c) => {
    const f = pl.find((x) => x.path === `${c.node}.yaml`);
    return `<li><b>${ctx.h(c.name)}</b> (<code>${ctx.h(c.node)}</code>) — plik ${f ? (f.status === 'new' ? 'nowy, zostanie zapisany' : f.status === 'same' ? 'bez zmian' : 'do zapisania') : 'brak w planie'}; ${server.esphome ? 'zostanie sprawdzony i wgrany (sterownik się zrestartuje)' : 'wgrasz ręcznie w ESPHome Device Builder'}</li>`;
  }).join('')}</ul>` : '<p>Brak sterowników w projekcie.</p>';
  const confirmed = await ctx.ask(`<h2>Wdrożyć zmiany?</h2>
    <p><b>Pliki do zapisania:</b></p>${summaryFiles}
    <p><b>Sterowniki:</b></p>${summaryCtrls}
    ${warns.length ? `<p class="hint warn">Ostrzeżenia projektu:</p><ul>${warns.map((w) => `<li>${ctx.h(w.msg)}</li>`).join('')}</ul>` : ''}
    ${foreign.length ? `<p class="hint warn">Pliki pisane ręcznie (${foreign.map(ctx.h).join(', ')}) zostaną zastąpione; ich kopie trafią do <code>.konfigurator-kopie</code>.</p>` : ''}
    ${staleKs.length ? `<p class="hint warn">Automatyzacje ks_ w HA spoza tego projektu zostaną <b>usunięte</b>: ${staleKs.map(ctx.h).join(', ')}. Potwierdzenie poniżej usuwa też je — bez potwierdzenia ich nie usuwamy.</p>` : ''}
    <p><b>Kolejne kroki:</b></p><ul><li>${summarySteps}</li></ul>
    <p class="hint">Nic nie zostanie zapisane ani wgrane, dopóki nie potwierdzisz.</p>`);
  if (!confirmed) return say('Przerwano przed zapisem — nic nie zapisano ani nie wgrano');

  await step(ctx, 'Zapisuję pliki…', () => apply(ctx, foreign));

  if (server.esphome) {
    for (const c of p.controllers) {
      const okV = await step(ctx, `Sprawdzam ${c.name}…`, () => job(ctx, 'validate', c.node));
      rec(c, 'Sprawdzenie plików', okV);
      if (!okV) {
        partial.push(`nieudane sprawdzenie ${c.name}`);
        finishPartial();
        return say('Popraw błędy w projekcie i spróbuj ponownie');
      }
    }
    for (const c of p.controllers) {
      const okI = await step(ctx, `Wgrywam ${c.name}…`, () => job(ctx, 'install', c.node));
      rec(c, 'Wgranie firmware', okI);
      if (!okI) {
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
      rec(c, 'Dodanie do Home Assistant', ok);
      if (!ok) allAdded = false;
    } else rec(c, 'Dodanie do Home Assistant', true);
  }
  if (!allAdded || D.addErrors.length) partial.push(`nie dodano do HA: ${D.addErrors.length} sterowników`);
  const syncLog = await step(ctx, 'Synchronizuję HA…', () => sync(ctx, { confirmDeleteStale: staleKs.length > 0 }));
  const missingInHa = (syncLog || []).filter((x) => x.includes('nie ma jeszcze w HA'));
  rec(null, 'Synchronizacja z Home Assistant', !missingInHa.length);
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
      <option value="cover">Roleta: przyciski góra i dół (przytrzymaj, jak w kreatorze)</option>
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
  <div class="card"><h2>Asystent AI</h2>
    <p class="hint">Ten sam panel znajdziesz w zakładce <a href="#asystent">„Asystent AI”</a> — zawsze widocznej, także w trybie prostym.</p>
    ${aiPanelHtml(ctx)}</div>
  <div class="card"><h2>Projekt</h2><div class="row wrap"><button class="btn" data-act="s-download">Pobierz plik projektu</button><button class="btn" data-act="copy-json">Kopiuj projekt</button></div>
    <p class="hint">Plik projektu zawiera klucze API sterowników — traktuj go jak hasło.</p></div></div></div>`;
}

// Button templates (Settings): assign gestures to free buttons only.
// Successive buttons map to successive lights/covers (like buildFromWizard
// in model.js); cover buttons alternate up/down in pairs per cover.
export function applyButtonTemplate(p, template, scopeKind = '', scopeId = '') {
  let targetInputs = p.inputs.filter((i) => i.kind === 'button' || i.kind === 'unused');
  if (scopeKind === 'ctrl') targetInputs = targetInputs.filter((i) => i.ctrl === scopeId);
  else if (scopeKind === 'area') targetInputs = targetInputs.filter((i) => i.area === scopeId);
  const freeInputs = targetInputs.filter((i) => i.kind === 'unused' || (!i.single && !i.double && !i.hold));
  const groupOf = (inp) => inp.area || `ctrl:${inp.ctrl}`;
  const groupCounts = new Map();
  for (const inp of freeInputs) groupCounts.set(groupOf(inp), (groupCounts.get(groupOf(inp)) || 0) + 1);
  const btnIdx = new Map(); const coverIdx = new Map();
  const nextIdx = (map, key) => { const i = map.get(key) || 0; map.set(key, i + 1); return i; };
  const prepButton = (inp) => {
    if (inp.kind === 'unused') inp.kind = 'button';
    inp.name ||= String(inp.ch || '').replace('in_', 'IN ');
    inp.mode ||= 'local';
    if (inp.toHA === undefined) inp.toHA = true;
    inp.single ||= ''; inp.double ||= ''; inp.hold = '';
  };
  let assigned = 0;
  for (const inp of freeInputs) {
    const areaCircuits = inp.area ? p.circuits.filter((c) => c.area === inp.area) : p.circuits.filter((c) => c.ctrl === inp.ctrl);
    const lights = areaCircuits.filter((c) => c.type === 'light');
    const covers = areaCircuits.filter((c) => c.type === 'cover');
    const group = groupOf(inp);
    if (template === 'cover') {
      if (!covers.length) continue;
      const idx = nextIdx(coverIdx, group);
      const cover = covers[Math.floor(idx / 2)] || covers[0];
      const dir = idx % 2 === 0 ? 'up' : 'down';
      prepButton(inp);
      inp.single = `cover_${dir}_hold:${cover.id}`;
      assigned++;
    } else if (template === 'room') {
      if (!lights.length) continue;
      const idx = nextIdx(btnIdx, group);
      prepButton(inp);
      inp.single = `toggle:${(lights[idx] || lights[0]).id}`;
      const second = lights[idx + (groupCounts.get(group) || 1)];
      inp.double = second ? `toggle:${second.id}` : '';
      const area = p.areas.find((a) => a.id === inp.area);
      if (area) inp.hold = `scope:light:area:${area.id}`;
      assigned++;
    } else if (template === 'toggle') {
      if (!lights.length) continue;
      const idx = nextIdx(btnIdx, group);
      prepButton(inp);
      inp.single = `toggle:${(lights[idx] || lights[0]).id}`;
      assigned++;
    }
  }
  return assigned;
}

// ---------------------------------------------------------------- events
export function onChange(ctx, t) {
  const v = t.value;
  if (t.dataset.ioExpose !== undefined) {
    ctx.mutate(() => { ctx.P().settings ||= {}; ctx.P().settings.exposeUnusedInputs = !!t.checked; }, { render: false });
    ctx.toast(t.checked ? 'Wolne wejścia będą udostępnione w HA — wgraj firmware, aby zaczęły działać' : 'Wolne wejścia wrócą do encji wyłączonych');
    return true;
  }
  if (t.id === 'ai-prompt') { D.aiPrompt = v; return true; }
  if (t.dataset.aiItem !== undefined) {
    D.aiSelected ||= new Set();
    if (t.checked) D.aiSelected.add(Number(t.dataset.aiItem)); else D.aiSelected.delete(Number(t.dataset.aiItem));
    return true;
  }
  if (t.id === 'ai-image' && t.files?.[0]) {
    const file = t.files[0];
    if (!AI_IMAGE_TYPES.includes(file.type)) { ctx.toast('Dozwolony jest tylko obraz JPEG, PNG albo WebP'); t.value = ''; return true; }
    if (file.size > AI_IMAGE_MAX) { ctx.toast('Zdjęcie jest za duże — maksymalny rozmiar to 5 MB'); t.value = ''; return true; }
    const reader = new FileReader();
    reader.onload = () => { D.aiImage = { dataUrl: String(reader.result || ''), name: file.name, size: file.size }; ctx.render(); };
    reader.onerror = () => ctx.toast('Nie udało się wczytać zdjęcia');
    reader.readAsDataURL(file);
    return true;
  }
  if (t.dataset.set === 'ai.provider') {
    D.aiPrompt = document.getElementById('ai-prompt')?.value ?? D.aiPrompt;
    ctx.mutate(() => {
      const s = ctx.P().settings; s.ai ||= {}; s.ai.provider = v || undefined;
    }, { render: false });
    D.aiStatus = undefined;
    ctx.render();
    refreshAiStatus(ctx);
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
  if (t.dataset.firstRoom !== undefined) {
    applyFirstRoomChoice(W.floors, t.dataset.firstRoom, t.checked);
    markInitialized();
    return ctx.render(), true;
  }
  if (t.id === 'first-profile' || t.id === 'auto-profile') { D.firstProfile = v; return true; }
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
          const applied = D.autoProposal.project;
          ctx.setProject(applied);
          D.autoProposal = null;
          D.pastedImports = [];
          const nButtons = applied.inputs.filter((i) => i.kind === 'button').length;
          const summary = `${applied.areas.length} pokoi, ${applied.circuits.length} obwodów, ${nButtons} przycisków na ${applied.controllers.length} sterowniku`;
          ctx.setNotice?.(`<b>Propozycja zastosowana.</b> Utworzono: ${ctx.h(summary)}. Następny krok: sprawdź rozdzielnicę, dopisz brakujące obwody, a potem przejdź do zakładki <a href="#wdrozenie">Wdrożenie</a>, aby zapisać pliki i wgrać sterowniki.`);
          ctx.toast(`Gotowe: ${summary}`);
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
      let assigned = 0;
      ctx.mutate(() => { assigned = applyButtonTemplate(p, template, scopeKind, scopeId); });
      ctx.toast(assigned ? `Zastosowano szablon do ${assigned} przycisków` : 'Brak wolnych przycisków pasujących do szablonu w wybranym zakresie');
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
    case 's-restore-esphome-full': {
      const dirname = b.dataset.d; const projName = b.dataset.p;
      ctx.ask(`<h2>Przywrócić pliki ESPHome i projekt?</h2>
        <p>Jedna akcja przywróci spójny stan z czasu tego zapisu:</p>
        <ul><li>projekt z kopii <b>${ctx.h(projName)}</b> zastąpi obecny projekt (przedtem powstanie kopia obecnego stanu),</li>
        <li>pliki ESPHome z kopii <b>${ctx.h(dirname)}</b> zastąpią obecne w katalogu (pliki z tamtego zapisu zostaną odtworzone, obecne najpierw skopiowane).</li></ul>
        <p class="hint warn">Przywrócenie nie wgrywa firmware na sterowniki — aby sterownik działał z tymi plikami, wgraj je potem w zakładce „Wdrożenie”. Po przywróceniu strona ładuje się ponownie z przywróconym projektem.</p>`).then(async (ok) => {
        if (!ok) return;
        try {
          await api.post(`api/backups/projects/${projName}/restore`);
        } catch (e) {
          ctx.toast(`Nie udało się przywrócić projektu: ${e.body || e.message} — pliki ESPHome bez zmian`);
          return;
        }
        try {
          const r = await api.post(`api/backups/esphome/${dirname}/restore`);
          ctx.toast(`Przywrócono projekt i pliki (bez wgrywania firmware): ${r.restored?.join(', ') || ''}`);
        } catch (e) {
          ctx.toast(`Projekt przywrócono, ale plików ESPHome nie udało się przywrócić: ${e.body || e.message}`);
        }
        setTimeout(() => location.reload(), 600);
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
    case 'ai-example': {
      const ex = AI_EXAMPLES[Number(b.dataset.i)];
      if (ex) {
        D.aiPrompt = ex.prompt;
        const el = document.getElementById('ai-prompt');
        if (el) el.value = ex.prompt;
        el?.focus();
      }
      return true;
    }
    case 'ai-image-remove': D.aiImage = null; ctx.render(); return true;
    case 'ai-generate-run': runAiGenerate(ctx, false); return true;
    case 'ai-edit-run': runAiGenerate(ctx, true); return true;
    case 'ai-apply': applyAiPreview(ctx); return true;
    case 'ai-cancel': {
      D.aiPreview = null;
      D.aiSelected = null;
      ctx.render();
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
        <td><button class="btn small" data-act="s-restore-esphome" data-d="${ctx.h(b.dirname)}" data-p="${ctx.h(b.project_backup || '')}">Przywróć pliki</button>
        ${b.project_backup ? `<button class="btn small primary" data-act="s-restore-esphome-full" data-d="${ctx.h(b.dirname)}" data-p="${ctx.h(b.project_backup)}">Przywróć pliki i projekt</button>` : ''}</td></tr>`).join('')}
    </tbody></table>
    <p class="hint warn">Przywrócenie plików nie wgrywa firmware na sterownik. Przy kopii z powiązanym projektem przycisk „Przywróć pliki i projekt” robi jedno i drugie jedną świadomą akcją.</p>`;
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
  const nButtons = project.inputs.filter((i) => i.kind === 'button').length;
  ctx.setNotice?.(`<b>Projekt utworzony.</b> Utworzono: ${ctx.h(`${project.areas.length} pokoi, ${project.circuits.length} obwodów, ${nButtons} przycisków na ${project.controllers.length} sterowniku`)}. Następny krok: sprawdź rozdzielnicę, a potem przejdź do zakładki <a href="#wdrozenie">Wdrożenie</a>, aby zapisać pliki i wgrać sterowniki.`);
  ctx.toast(warnings.length ? `Projekt utworzony z uwagami: ${warnings.length}` : 'Projekt gotowy — sprawdź rozdzielnicę');
  if (warnings.length) ctx.ask(`<h2>Projekt utworzony, ale…</h2><ul>${warnings.map((w) => `<li>${ctx.h(w)}</li>`).join('')}</ul><p>Dodaj sterownik albo zmniejsz liczby i utwórz projekt ponownie.</p>`);
  location.hash = '#sterowniki';
}

export async function onDeployShown(ctx) { if (server.ha && D.haDevices === null) { D.haDevices = []; await haDevices(); ctx.render(); } }
