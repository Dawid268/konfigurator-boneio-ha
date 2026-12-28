// UI: cabinet view, circuit and button tables, rooms, block logic, export.
import { PROFILES, profileOf, outputs, inputs, pairOf, pairMode, circuitById, ctrlById, areaById, circuitLabel, allRules, previewRule,
  genESPHome, genHAAutomations, genHAPlan, genSecrets, genWiring, validate, slug, TYPE, CLICK } from './gen.js';
import { sampleProject, emptyProject, mergeProjectVersions, preserveServerLabels } from './model.js';
import { defineBlocks, TOOLBOX, compileWorkspace, irToState, triggerText } from './blocks.js';
import { server, detect, api } from './api.js';
import * as W from './wdrozenie.js';
import { icon, describe, linkMap, GESTURES, GESTURE_SHORT, openPicker, closePicker, pickerOpen, describeInputState } from './io.js';

const KEY = 'konfigurator.project.v1';
const VIEWS = ['start', 'asystent', 'przeglad', 'sterowniki', 'obwody', 'przyciski', 'logika', 'pokoje', 'wdrozenie', 'eksport', 'ustawienia', 'rozpoznawanie'];
const MODE_KEY = 'konfigurator.mode';
const ui = { pick: null, focus: null, view: 'sterowniki', ctrl: null, sel: null, file: null, fCtrl: '', fArea: '', q: '', unused: false, rule: null, haStatus: null, ovQ: '', ovErr: '', ovByCircuit: {}, ovByInput: {}, ovBusy: {}, notice: null, noticeView: null };
let ovTimer = null; let ovInFlight = false; let ovGen = 0; let ovPrevInputStates = {}; const ovLastPresses = [];
let P; let ws = null; let loadingWs = false; let blockProblems = []; const hist = [];
// Server project versioning: knownVersion/lastSynced describe the last state
// known to match the server. Every autosave carries P._version as its base;
// the server rejects stale bases (409) so phone labels survive laptop edits.
let knownVersion = 0; let lastSynced = null; let saveBusy = false; let saveQueued = false; let conflictRetries = 0;
const $ = (s) => document.querySelector(s);
const h = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const TCOL = { light: 'var(--light)', switch: 'var(--switch)', cover: 'var(--cover)', button: 'var(--btn)', contact: 'var(--contact)' };
const KIND = { button: 'przycisk', contact: 'czujnik', unused: 'nieużywane' };
const TYPE_NAME = { light: 'Światło', switch: 'Gniazdo / urządzenie', cover: 'Roleta' };
const PLACE = { local: ['local', 'lokalnie'], ha: ['ha', 'przez HA'], ha_first: ['ha_first', 'HA, awaryjnie lokalnie'] };
const short = (ctrl) => ctrl?.name.split(' ').pop() || '';
const chLabel = (ch) => ch.replace('out_', 'OUT ').replace('in_', 'IN ');

// ---------- state ----------
let firstRun = false;
async function load() {
  let fromServer = false;
  if (server.on) { try { const sp = await api.get('api/project'); if (sp?.controllers) { P = sp; fromServer = true; } } catch { /* fall back to local copy */ } }
  if (!P) try { const s = localStorage.getItem(KEY); if (s) P = JSON.parse(s); } catch { /* no storage */ }
  // First run: an empty project and the Start screen (auto / manual / import /
  // view example), never the sample house saved as a real project. Existing
  // saved projects (server or localStorage) are loaded unchanged above.
  if (!P || !P.controllers) { P = emptyProject(); firstRun = true; fromServer = false; }
  knownVersion = P._version || 0;
  lastSynced = fromServer ? JSON.parse(JSON.stringify(P)) : null;
  if (fromServer) { try { localStorage.setItem(KEY, JSON.stringify(P)); } catch { /* ignore */ } }
  normalise();
}
function normalise() {
  if (!Number.isInteger(P._version)) P._version = knownVersion; // the browser always sends a version
  P.keys ||= {}; P.settings ||= emptyProject().settings; P.ruleIR ||= [];
  if (!P.workspace) P.workspace = irToState(P.ruleIR);
  if (!ctrlById(P, ui.ctrl)) ui.ctrl = P.controllers[0]?.id || null;
}
let saveT;
function save() {
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    try { localStorage.setItem(KEY, JSON.stringify(P)); } catch { /* ignore */ }
    if (server.on) pushProject();
  }, 400);
}
async function pushProject() {
  if (saveBusy) { saveQueued = true; return; }
  saveBusy = true;
  // Remember the exact copy being sent: edits made while the request is in
  // flight must not be mistaken for saved state (lastSynced) afterwards.
  if (!Number.isInteger(P._version)) P._version = knownVersion;
  const sent = JSON.parse(JSON.stringify(P));
  try {
    const resp = await api.put('api/project', sent);
    conflictRetries = 0;
    if (resp?.version != null) { sent._version = resp.version; P._version = resp.version; knownVersion = resp.version; }
    lastSynced = sent;
  } catch (e) {
    if (e.status === 409 && conflictRetries < 2) {
      conflictRetries++;
      await refreshFromServer({ fromConflict: true });
    } else if (e.status === 409) {
      toast('Serwer ma nowszy projekt, niż ten w przeglądarce — odśwież stronę, aby zobaczyć aktualne dane (Twoje zmiany są tylko lokalnie)');
    } else {
      toast('Nie udało się zapisać projektu na serwerze');
    }
  } finally {
    saveBusy = false;
    if (saveQueued) { saveQueued = false; save(); }
  }
}
function stripVersion(p) { const c = JSON.parse(JSON.stringify(p || {})); delete c._version; return c; }
// Pull the current server project. Clean local state adopts it outright;
// unsaved local edits are merged three-way (server labels win on conflicts).
// Either way the pre-refresh state goes onto the undo stack. Returns success.
async function refreshFromServer({ fromConflict = false, quiet = false } = {}) {
  if (!server.on) return false;
  let remote;
  try { remote = await api.get('api/project'); } catch { return false; }
  if (!remote?.controllers) return true;
  const remoteVersion = remote._version || 0;
  if (!fromConflict && remoteVersion === knownVersion) return true;
  const localDirty = lastSynced ? stableStringify(stripVersion(P)) !== stableStringify(stripVersion(lastSynced)) : true;
  hist.push(JSON.stringify(P)); if (hist.length > 50) hist.shift();
  let msg = '';
  if (!localDirty && !fromConflict) {
    P = remote;
    msg = 'Pobrano aktualny projekt z serwera';
  } else {
    const m = mergeProjectVersions(lastSynced, P, remote);
    P = m.project;
    msg = m.tookLabels.length
      ? `Serwer miał nowsze dane (np. etykiety z telefonu: ${m.tookLabels.join(', ')}). Połączono je z Twoimi zmianami — „Cofnij” zachowa etykiety zapisane na serwerze`
      : 'Serwer miał nowsze dane projektu. Połączono je z Twoimi zmianami — „Cofnij” zachowa etykiety zapisane na serwerze';
    if (m.conflicts.length) msg += `. Uwaga: ${m.conflicts.join('; ')}`;
  }
  knownVersion = remoteVersion; P._version = remoteVersion;
  lastSynced = JSON.parse(JSON.stringify(remote));
  try { localStorage.setItem(KEY, JSON.stringify(P)); } catch { /* ignore */ }
  normalise(); stats();
  if (ws) loadWorkspace();
  render();
  if (!quiet) toast(msg);
  if (fromConflict && stableStringify(stripVersion(P)) !== stableStringify(stripVersion(remote))) save();
  return true;
}
function pollServerProject() {
  if (!server.on || document.hidden || saveBusy) return;
  const ae = document.activeElement;
  if (ae && /INPUT|TEXTAREA|SELECT/.test(ae.tagName)) return;
  refreshFromServer().catch(() => { /* next tick retries */ });
}
function mutate(fn, { render: r = true } = {}) {
  hist.push(JSON.stringify(P)); if (hist.length > 50) hist.shift();
  fn(); save(); stats();
  if (r) render();
}
function undo() {
  if (!hist.length) return toast('Nie ma czego cofnąć');
  const snapshot = JSON.parse(hist.pop());
  // A snapshot taken before a label arrived from the server (e.g. from a
  // phone) must not silently drop that label when it is restored on top of
  // the current server version.
  const { project, preserved } = preserveServerLabels(snapshot, P);
  P = project;
  P._version = knownVersion; // undo is a new write on top of the current server version
  normalise(); save(); stats();
  if (ws) loadWorkspace(); render();
  toast(preserved.length
    ? `Cofnięto ostatnią zmianę; zachowano etykiety zapisane na serwerze: ${preserved.join(', ')}`
    : 'Cofnięto ostatnią zmianę');
}
const keyFor = (node) => (P.keys[node] ||= btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))));

function ask(html) {
  return new Promise((resolve) => {
    const d = $('#dlg'); let ok = false;
    d.innerHTML = `<form method="dialog">${html}<div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" value="cancel" formnovalidate>Anuluj</button><button class="btn primary" value="ok">OK</button></div></form>`;
    d.querySelector('form').addEventListener('submit', (e) => { ok = e.submitter?.value === 'ok'; });
    d.addEventListener('close', () => resolve(ok), { once: true });
    d.showModal();
  });
}
function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}
function setProject(np) {
  // Keep the existing Blockly layout when the user's own (non-auto) rules are
  // unchanged — e.g. applying an auto-setup/import proposal built from the
  // current project. Auto-origin rules live outside the workspace by design.
  const oldBlockRules = stableStringify((P?.ruleIR || []).filter((r) => r.origin !== 'auto'));
  const newBlockRules = stableStringify((np.ruleIR || []).filter((r) => r.origin !== 'auto'));
  const keepWorkspace = oldBlockRules === newBlockRules;
  const oldWorkspace = P?.workspace || null;
  mutate(() => {
    P = np; ui.ctrl = null; ui.sel = null;
    P.workspace = keepWorkspace ? (oldWorkspace || P.workspace || null) : null;
    normalise();
  });
  if (ws) loadWorkspace();
}
const ctx = { P: () => P, h, mutate, render: () => render(), toast: (m) => toast(m), keyFor: (n) => keyFor(n), ask, setProject, view: () => ui.view, firstRun: () => firstRun,
  refreshProject: (opts) => refreshFromServer(opts),
  noteServerVersion: (v) => { if (v != null) { knownVersion = v; if (P) P._version = v; } },
  setNotice: (html, view = 'sterowniki') => { ui.notice = html; ui.noticeView = view; } };
function setMode(adv) {
  document.body.classList.toggle('simple', !adv);
  try { localStorage.setItem(MODE_KEY, adv ? 'adv' : 'simple'); } catch { /* ignore */ }
  const b = $('#mode'); if (b) { b.setAttribute('aria-pressed', String(adv)); b.textContent = adv ? 'Tryb: zaawansowany' : 'Tryb: prosty'; }
  // Same toggle in the Projekt menu — the only place it fits on a phone,
  // where the header hides #mode to stay compact.
  const m = $('.pm-mode'); if (m) { m.setAttribute('aria-pressed', String(adv)); m.textContent = adv ? 'Tryb zaawansowany — przełącz na prosty' : 'Tryb prosty — przełącz na zaawansowany'; }
  if (!adv && ['obwody', 'eksport'].includes(ui.view)) location.hash = '#sterowniki';
}
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('on');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('on'), 2200);
}
async function copy(text, what) {
  try { await navigator.clipboard.writeText(text); toast(`Skopiowano: ${what}`); } catch { toast('Schowek niedostępny — zaznacz tekst i skopiuj ręcznie'); }
}

// ---------- shared bits ----------
function areaOptions(sel, empty = '— bez pokoju —') {
  return `<option value="">${empty}</option>` + P.floors.map((f) => `<optgroup label="${h(f.name)}">${P.areas.filter((a) => a.floor === f.id)
    .map((a) => `<option value="${h(a.id)}"${a.id === sel ? ' selected' : ''}>${h(a.name)}</option>`).join('')}</optgroup>`).join('');
}
const rulesCache = () => allRules(P);
function placeTag(rules, inp, click) {
  if (!inp?.[click]) return '';
  if (inp[click] === 'ha') return '<span class="tag ha">tylko HA</span>';
  const r = rules.find((x) => x.id === `b_${inp.ctrl}_${inp.ch}_${click}` || x.id === `b_${inp.ctrl}_${inp.ch}_hm`);
  const p = r && PLACE[r.place.where]; return p ? `<span class="tag ${p[0]}">${p[1]}</span>` : '';
}
function problems() {
  const v = validate(P);
  for (const b of blockProblems) v.push({ level: 'warn', msg: `Logika: ${b.msg}` });
  return v;
}
function stats() {
  const rules = rulesCache(); const pr = problems();
  const err = pr.filter((x) => x.level === 'error').length; const warn = pr.filter((x) => x.level === 'warn').length;
  const local = rules.filter((r) => r.place.where === 'local').length;
  $('#stats').innerHTML = `<span class="chip"><b>${P.controllers.length}</b> sterowniki</span><span class="chip"><b>${P.circuits.length}</b> obwodów</span>
    <span class="chip"><b>${P.inputs.filter((i) => i.kind !== 'unused').length}</b> wejść</span><span class="chip"><b>${local}</b> z ${rules.length} reguł lokalnie</span>
    ${err ? `<a class="chip err" href="#eksport"><b>${err}</b> błędy</a>` : ''}${warn ? `<a class="chip warn" href="#eksport"><b>${warn}</b> uwagi</a>` : ''}`;
  const pn = $('#pname'); if (document.activeElement !== pn) pn.value = P.name;
  renderSteps();
}

// ---------- views ----------
const STEP_OF = { start: '#start', sterowniki: '#sterowniki', obwody: '#sterowniki', przyciski: '#sterowniki',
  pokoje: '#sterowniki', logika: '#logika', wdrozenie: '#wdrozenie', eksport: '#wdrozenie', przeglad: '#przeglad', rozpoznawanie: '#wdrozenie' };
function renderSteps() {
  const el = $('#stepbar'); if (!el) return;
  const errors = validate(P).filter((x) => x.level === 'error').length;
  const anyOnline = Object.values(ui.ovCtrlEntries || {}).some((e) => e.status === 'online' || e.online === true);
  const steps = [
    { name: 'Start', href: '#start', done: P.areas.length > 0 },
    { name: 'Pokoje i urządzenia', href: '#sterowniki', done: P.controllers.length > 0 && P.circuits.length > 0 },
    { name: 'Automatyzacje', href: '#logika', done: P.inputs.some((i) => i.kind === 'button' && (i.single || i.double || i.hold)) || (P.ruleIR || []).length > 0 },
    { name: 'Wdrożenie', href: '#wdrozenie', done: false, ready: P.controllers.length > 0 && !errors },
    { name: 'Mój dom', href: '#przeglad', done: anyOnline },
  ];
  const next = steps.find((s) => !s.done);
  const curIdx = steps.findIndex((s) => s.href === STEP_OF[ui.view]);
  const dots = steps.map((s, i) => `<span class="step-dot${s.done ? ' done' : ''}${i === curIdx ? ' current' : ''}"></span>`).join('');
  el.innerHTML = `<span class="step-label">Krok ${curIdx >= 0 ? curIdx + 1 : 1} z ${steps.length}</span>`
    + `<span class="step-dots" aria-hidden="true">${dots}</span>`
    + (next ? `<span class="step-next">Dalej: <a href="${next.href}">${h(next.name)}</a></span>` : '<span class="step-next">Wszystko gotowe.</span>');
}
function render() {
  document.body.classList.toggle('mob-active', ui.view === 'rozpoznawanie');
  document.querySelectorAll('#tabs a').forEach((a) => {
    const inSub = !!a.closest('.nav-sub');
    const cur = inSub ? a.hash === `#${ui.view}` : a.hash === STEP_OF[ui.view];
    a.setAttribute('aria-current', cur ? 'page' : 'false');
  });
  renderSteps();
  if (ui.noticeView && ui.view !== ui.noticeView) { ui.notice = null; ui.noticeView = null; }
  const logic = ui.view === 'logika';
  $('#logic').hidden = !logic;
  const m = $('#main'); m.classList.toggle('tight', logic);
  const viewHtml = { start: () => W.vStart(ctx), asystent: () => W.vAi(ctx), przeglad: vOverview, sterowniki: vCabinet, obwody: vCircuits, przyciski: vInputs, logika: vLogicHead, pokoje: vRooms,
    wdrozenie: () => W.vDeploy(ctx), eksport: vExport, ustawienia: () => W.vSettings(ctx), rozpoznawanie: () => W.vMobile(ctx) }[ui.view]();
  m.innerHTML = (ui.notice ? `<div class="card applied-notice" role="status"><span>${ui.notice}</span><button class="btn small ghost" data-act="notice-close">Zamknij</button></div>` : '') + viewHtml;
  if (logic) showLogic();
  if (ui.view === 'start') W.discover(ctx);
  if (ui.view === 'asystent' || ui.view === 'ustawienia') W.ensureAiStatus(ctx);
  if (ui.view === 'wdrozenie') W.onDeployShown(ctx);
  if (ui.view === 'przeglad') startOverviewPoll(); else stopOverviewPoll();
  renderDrawer();
  if (ui.focus) { const f = document.querySelector(ui.focus); ui.focus = null; f?.focus(); f?.select?.(); }
}

// ---------- Home overview ("Mój dom"): exact HA bindings, in-place refresh ----------
// States come from GET api/ha/bindings (stage 3): the backend resolves every
// circuit/input to its exact HA entity through the registries. Refreshing
// polls that endpoint while the view is open and updates only the live bits
// of the DOM — the view itself is never re-rendered, so focus, scroll and
// the search box survive, and leaving the view stops the polling.
const OV_POLL_MS = 5000;
const OV_STATE_PL = { on: 'włączone', off: 'wyłączone', open: 'otwarte', closed: 'zamknięte',
  opening: 'otwiera się', closing: 'zamyka się', unavailable: 'niedostępne', unknown: 'nieznane' };
const ovHaOn = () => !!(server.on && server.ha);
const ovBindingOf = (c) => ui.ovByCircuit[c.id] || null;
function ovStateInfo(b) {
  if (!b) return { text: 'brak danych z HA', cls: 'unknown', ok: false };
  if (!b.entity_id) return { text: 'brak encji w HA', cls: 'unknown', ok: false };
  if (!b.available || b.state === 'unavailable') return { text: 'niedostępna', cls: 'unavailable', ok: false };
  if (b.state == null || b.state === '') return { text: 'nieznane', cls: 'unknown', ok: false };
  return { text: OV_STATE_PL[b.state] || String(b.state), cls: 'known', ok: true };
}
function ovInputStateInfo(inp, b) {
  return describeInputState(inp, b);
}
function ovCtrlInfo(entry) {
  if (!entry) return { text: 'brak danych z HA', cls: '' };
  if (entry.status === 'online' || entry.online === true) return { text: 'online', cls: 'online' };
  if (entry.status === 'offline' || entry.online === false) return { text: 'offline', cls: 'offline' };
  return { text: 'nieznany', cls: '' };
}
function ovPressesHtml() {
  if (!ovLastPresses.length) {
    return ovHaOn()
      ? '<p class="hint" style="margin:0">Brak wykrytych naciśnięć — naciśnij przycisk.</p>'
      : '<p class="hint" style="margin:0">Połącz Home Assistant, aby zobaczyć naciśnięcia.</p>';
  }
  return `<ul class="ov-presses">${ovLastPresses.map((pr) => `<li>${icon('button')}<span><b>${h(pr.name)}</b><small>${h(pr.detail)}${pr.at ? ` · ${h(pr.at)}` : ''}</small></span></li>`).join('')}</ul>`;
}
function ovPressEntry(b, inp) {
  const label = describeInputState(inp, b).text;
  if (!label.includes('naciśnię')) return null;
  const sep = label.indexOf(' · ');
  return { input_id: b.input_id, name: b.name || inp?.name || b.input_id,
    detail: sep > 0 ? label.slice(0, sep) : label,
    at: sep > 0 ? label.slice(sep + 3) : '', ts: Date.parse(b.state) || 0 };
}
function ovControlButtons(c) {
  const b = ovBindingOf(c); const info = ovStateInfo(b);
  const dis = !info.ok || ui.ovBusy[c.id] ? ' disabled' : '';
  const why = !b?.entity_id ? 'Ten obwód nie ma encji w Home Assistant' : !info.ok ? 'Encja jest niedostępna (sterownik offline?)' : '';
  const title = why ? ` title="${h(why)}"` : '';
  if (c.type === 'cover') return `<span class="ov-actions">
    <button class="btn small" data-act="ov-out" data-c="${h(c.id)}" data-a="on" aria-label="Otwórz roletę ${h(c.name)}"${dis}${title}>Otwórz</button>
    <button class="btn small" data-act="ov-out" data-c="${h(c.id)}" data-a="off" aria-label="Zamknij roletę ${h(c.name)}"${dis}${title}>Zamknij</button></span>`;
  const label = c.type === 'switch' ? 'gniazdo' : 'światło';
  return `<span class="ov-actions">
    <button class="btn small" data-act="ov-out" data-c="${h(c.id)}" data-a="on" aria-label="Włącz ${label} ${h(c.name)}"${dis}${title}>Włącz</button>
    <button class="btn small" data-act="ov-out" data-c="${h(c.id)}" data-a="off" aria-label="Wyłącz ${label} ${h(c.name)}"${dis}${title}>Wyłącz</button></span>`;
}
function ovCircuitRow(c) {
  const b = ovBindingOf(c); const info = ovStateInfo(b);
  return `<div class="ov-circuit" data-ov-circuit="${h(c.id)}">${icon(c.type)}
    <span class="ov-name" title="${h(c.name)}">${h(c.name)}</span>
    <span class="ov-state ov-st-${info.cls}" data-ov-state role="status">${h(info.text)}</span>
    ${ovHaOn() ? ovControlButtons(c) : ''}</div>`;
}
function ovInputRow(inp) {
  const key = `${inp.ctrl}:${inp.ch}`; const b = ui.ovByInput[key] || null; const info = ovInputStateInfo(inp, b);
  return `<div class="ov-circuit ov-input" data-ov-input="${h(key)}">${icon(inp.kind)}
    <span class="ov-name" title="${h(inp.name || inp.ch)}">${h(inp.name || inp.ch)}</span>
    <span class="ov-state ov-st-${info.cls}" data-ov-input-state role="status">${h(info.text)}</span></div>`;
}
function ovListHtml() {
  const q = (ui.ovQ || '').toLowerCase();
  const match = (...texts) => !q || texts.join(' ').toLowerCase().includes(q);
  const floors = P.floors.map((f) => {
    const areaCards = P.areas.filter((a) => a.floor === f.id).map((a) => {
      const circuits = P.circuits.filter((c) => c.area === a.id && match(c.name, a.name, f.name));
      const inputs = P.inputs.filter((i) => i.area === a.id && i.kind !== 'unused' && match(i.name, i.ch, a.name));
      if (q && !circuits.length && !inputs.length) return '';
      const lights = P.circuits.filter((c) => c.area === a.id && c.type === 'light');
      const offBtn = ovHaOn() && lights.length
        ? `<button class="btn small ghost" data-act="ov-area-off" data-area="${h(a.id)}"${lights.some((c) => !ovStateInfo(ovBindingOf(c)).ok) ? '' : ''}>Wyłącz wszystkie światła</button>` : '';
      return `<section class="ov-area card" aria-label="Pokój ${h(a.name)}">
        <div class="ov-area-head"><h3>${h(a.name)}</h3>${offBtn}</div>
        <div class="ov-circuits">${circuits.map(ovCircuitRow).join('') || '<p class="hint" style="margin:0">Brak urządzeń</p>'}</div>
        ${inputs.length ? `<div class="ov-circuits ov-inputs">${inputs.map(ovInputRow).join('')}</div>` : ''}
      </section>`;
    }).filter(Boolean).join('');
    return areaCards ? `<section class="ov-floor"><h2>${h(f.name)}</h2><div class="ov-areas">${areaCards}</div></section>` : '';
  }).join('');
  const orphanCircuits = P.circuits.filter((c) => !areaById(P, c.area) && match(c.name));
  const orphanInputs = P.inputs.filter((i) => !areaById(P, i.area) && i.kind !== 'unused' && match(i.name, i.ch));
  const orphan = (orphanCircuits.length || orphanInputs.length) ? `<section class="ov-floor"><h2>Bez pokoju</h2>
    <div class="ov-areas"><section class="ov-area card"><div class="ov-circuits">${orphanCircuits.map(ovCircuitRow).join('')}${orphanInputs.map(ovInputRow).join('')}</div></section></div></section>` : '';
  return (floors + orphan) || (q ? '<p class="hint">Nic nie pasuje do wyszukiwania.</p>' : '<p class="hint">Brak pięter i pokoi. Opisz dom w zakładce Start.</p>');
}
function ovCounts() {
  let on = 0; let unavailable = 0;
  for (const c of P.circuits) {
    const b = ovBindingOf(c); if (!b?.entity_id) continue;
    if (!b.available || b.state === 'unavailable') unavailable++;
    else if (c.type === 'light' && b.state === 'on') on++;
  }
  return { on, unavailable };
}
function ovSummaryHtml() {
  const { on, unavailable } = ovCounts();
  const ha = ovHaOn() && ui.haStatus;
  return `<div class="ov-sum-row"><span>Obwodów</span><b>${P.circuits.length}</b></div>
    <div class="ov-sum-row"><span>Pokoi</span><b>${P.areas.length}</b></div>
    <div class="ov-sum-row"><span>Sterowników</span><b>${P.controllers.length}</b></div>
    ${ha ? `<div class="ov-sum-row"><span>Świateł włączonych</span><b data-ov-on>${on}</b></div>
    <div class="ov-sum-row"><span>Encji niedostępnych</span><b data-ov-unavail>${unavailable}</b></div>` : ''}`;
}
function vOverview() {
  const ha = ovHaOn();
  const ctrlCards = P.controllers.map((c) => {
    const entry = (ui.haStatus?.controllers || []).find((x) => x.id === c.id) || null;
    const info = ha ? ovCtrlInfo(entry) : { text: 'brak połączenia z HA', cls: '' };
    const circuitCount = P.circuits.filter((x) => x.ctrl === c.id).length;
    const inputCount = P.inputs.filter((x) => x.ctrl === c.id && x.kind !== 'unused').length;
    const prof = profileOf(c);
    return `<div class="ov-ctrl card" data-ov-ctrl="${h(c.id)}">
      <div class="ov-ctrl-head"><span class="ov-ctrl-status ${info.cls}" data-ov-dot aria-hidden="true"></span>
        <b>${h(c.name)}</b><span class="ov-ctrl-state" data-ov-ctrl-state>${h(info.text)}</span></div>
      <div class="meta">${h(prof.short)} · ${h(c.node)}</div>
      <div class="ov-ctrl-stats"><span>${circuitCount}/${outputs(c).length} wyjść</span><span>${inputCount}/${inputs(c).length} wejść</span></div>
      ${c.address ? `<div class="meta"><a href="http://${h(c.address || c.node + '.local')}" target="_blank" rel="noopener">Panel WWW sterownika</a></div>` : ''}
    </div>`;
  }).join('');
  const banner = ha
    ? `<p class="ov-banner" id="ov-status" role="status">${ui.ovErr ? `Błąd pobierania stanu z Home Assistant: ${h(ui.ovErr)}` : ui.haStatus ? 'Połączono z Home Assistant.' : 'Łączenie z Home Assistant…'}</p>`
    : `<p class="ov-banner warn" id="ov-status" role="status">Brak połączenia z Home Assistant — pokazuję tylko projekt. Otwórz tę stronę w dodatku do HA, aby sterować.</p>`;
  return `<h1>Mój dom</h1>
    <p class="lede">Urządzenia według pokoi. Stany i sterowanie działają przez Home Assistant.</p>
    ${banner}
    <div class="row ov-tools">
      <label class="ov-search"><span class="vh">Szukaj urządzeń i pokoi</span>
        <input type="search" id="ov-q" data-ov-q placeholder="Szukaj urządzenia lub pokoju…" value="${h(ui.ovQ)}" aria-label="Szukaj urządzeń i pokoi"></label>
      ${ha ? `<button class="btn small" data-act="ov-refresh">Odśwież status</button><span class="meta" id="ov-updated" aria-live="polite"></span>` : ''}
    </div>
    <div class="ov-grid">
      <div class="ov-main" id="ov-list">${ovListHtml()}</div>
      <aside class="ov-side">
        <h2>Sterowniki</h2>
        ${ctrlCards || '<p class="hint">Brak sterowników</p>'}
        <div class="ov-summary card"><h3>Podsumowanie</h3><div data-ov-summary>${ovSummaryHtml()}</div></div>
        <div class="card"><h3>Ostatnie naciśnięcia przycisków</h3><div id="ov-presses">${ovPressesHtml()}</div></div>
      </aside>
    </div>`;
}
function stopOverviewPoll() {
  if (ovTimer) { clearInterval(ovTimer); ovTimer = null; }
  ovGen++;
}
function startOverviewPoll() {
  stopOverviewPoll();
  if (!ovHaOn()) return;
  fetchHaStatus();
  ovTimer = setInterval(() => fetchHaStatus(), OV_POLL_MS);
}
async function fetchHaStatus() {
  if (!ovHaOn() || ui.view !== 'przeglad' || ovInFlight) return;
  const gen = ovGen;
  ovInFlight = true;
  try {
    const bindings = await api.get('api/ha/bindings');
    if (gen !== ovGen || ui.view !== 'przeglad') return;
    if (!bindings || !Array.isArray(bindings.controllers)) throw new Error('nieprawidłowa odpowiedź Home Assistant');
    ui.haStatus = bindings; ui.ovErr = '';
    ui.ovByCircuit = {}; ui.ovByInput = {}; ui.ovCtrlEntries = {};
    for (const entry of bindings.controllers) {
      ui.ovCtrlEntries[entry.id] = entry;
      for (const b of entry.circuits || []) if (b.circuit_id) ui.ovByCircuit[b.circuit_id] = b;
      for (const b of entry.inputs || []) if (b.input_id) ui.ovByInput[b.input_id] = b;
    }
    // Presses list: seed it with the last known press of every button on the
    // first poll (so the panel never contradicts the labelled rows), then add
    // an entry whenever a button state changes between polls.
    let pressesTouched = false;
    for (const entry of bindings.controllers) {
      for (const b of entry.inputs || []) {
        if (!b.input_id || b.kind === 'unused') continue;
        const prev = ovPrevInputStates[b.input_id];
        const cur = b.state ?? null;
        const inp = P.inputs.find((i) => `${i.ctrl}:${i.ch}` === b.input_id) || { kind: b.kind };
        const isButton = (inp.kind || b.kind) === 'button';
        if (isButton && cur !== null && cur !== prev && cur !== 'unavailable' && b.available) {
          const pr = ovPressEntry({ ...b, state: cur }, inp);
          if (pr && !ovLastPresses.some((x) => x.input_id === pr.input_id && x.detail === pr.detail && x.at === pr.at)) {
            ovLastPresses.unshift(pr); pressesTouched = true;
          }
        }
        ovPrevInputStates[b.input_id] = cur;
      }
    }
    if (pressesTouched) {
      ovLastPresses.sort((a, b2) => (b2.ts || 0) - (a.ts || 0));
      if (ovLastPresses.length > 10) ovLastPresses.length = 10;
    }
    updateOverviewLive();
  } catch (e) {
    if (gen !== ovGen || ui.view !== 'przeglad') return;
    ui.ovErr = e.body || e.message || 'nie udało się pobrać stanu';
    updateOverviewLive();
  } finally {
    ovInFlight = false;
  }
}
function updateOverviewLive() {
  if (ui.view !== 'przeglad') return;
  const banner = document.getElementById('ov-status');
  if (banner && ovHaOn()) {
    banner.className = `ov-banner${ui.ovErr ? ' warn' : ''}`;
    banner.textContent = ui.ovErr
      ? `Błąd pobierania stanu z Home Assistant: ${ui.ovErr} — ponawiam automatycznie.`
      : 'Połączono z Home Assistant.';
  }
  const upd = document.getElementById('ov-updated');
  if (upd) upd.textContent = ui.haStatus && !ui.ovErr ? `zaktualizowano ${new Date().toLocaleTimeString('pl-PL')}` : '';
  for (const c of P.circuits) {
    const row = document.querySelector(`[data-ov-circuit="${CSS.escape(c.id)}"]`);
    if (!row) continue;
    const info = ovStateInfo(ovBindingOf(c));
    const st = row.querySelector('[data-ov-state]');
    if (st) { st.textContent = info.text; st.className = `ov-state ov-st-${info.cls}`; }
    for (const btn of row.querySelectorAll('[data-act=ov-out]')) btn.disabled = !info.ok || !!ui.ovBusy[c.id];
  }
  for (const inp of P.inputs) {
    if (inp.kind === 'unused') continue;
    const key = `${inp.ctrl}:${inp.ch}`;
    const row = document.querySelector(`[data-ov-input="${CSS.escape(key)}"]`);
    if (!row) continue;
    const info = ovInputStateInfo(inp, ui.ovByInput[key] || null);
    const st = row.querySelector('[data-ov-input-state]');
    if (st) { st.textContent = info.text; st.className = `ov-state ov-st-${info.cls}`; }
  }
  for (const c of P.controllers) {
    const card = document.querySelector(`[data-ov-ctrl="${CSS.escape(c.id)}"]`);
    if (!card) continue;
    const info = ovCtrlInfo(ui.ovCtrlEntries?.[c.id] || null);
    const dot = card.querySelector('[data-ov-dot]');
    if (dot) dot.className = `ov-ctrl-status ${info.cls}`;
    const tx = card.querySelector('[data-ov-ctrl-state]');
    if (tx) tx.textContent = info.text;
  }
  const sum = document.querySelector('[data-ov-summary]');
  if (sum) sum.innerHTML = ovSummaryHtml();
  const presses = document.getElementById('ov-presses');
  if (presses) presses.innerHTML = ovPressesHtml();
}
async function ovSendOutput(circuitId, action) {
  const circuit = circuitById(P, circuitId);
  const ctrl = circuit && ctrlById(P, circuit.ctrl);
  if (!circuit || !ctrl) return { ok: false, msg: 'Nie znaleziono obwodu w projekcie' };
  try {
    const r = await api.post(`api/esphome/test/${ctrl.node}/output/${circuit.out}`, { circuit_id: circuit.id, action, project: P });
    return { ok: true, msg: r?.message || 'Wykonano' };
  } catch (e) {
    return { ok: false, msg: e.body || e.message || 'Błąd sterowania' };
  }
}

function vCabinet() {
  const ctrl = ctrlById(P, ui.ctrl);
  const list = P.controllers.map((c) => `<button class="ctrl-card" data-act="pick-ctrl" data-id="${h(c.id)}" aria-pressed="${c.id === ui.ctrl}">
    <b>${h(c.name)}</b><span>${h(profileOf(c).short)} · ${h(c.node)}</span><span class="cc-n">${P.circuits.filter((x) => x.ctrl === c.id).length} obwodów · ${P.inputs.filter((x) => x.ctrl === c.id && x.kind !== 'unused').length} wejść</span></button>`).join('');
  const head = `<div class="vhead"><div><h1>Rozdzielnica</h1><p class="lede">Kliknij zacisk, aby go opisać. Przyciski łączysz ze wskazanymi wyjściami.</p></div></div>`;
  if (!ctrl) return `${head}<div class="blank card">${icon('button', 'big')}<h2>Nie ma jeszcze sterowników</h2><p>Opisz dom w zakładce Start albo dodaj sterownik ręcznie.</p><div class="row"><a class="btn primary" href="#start">Przejdź do Start</a><button class="btn" data-act="dlg-ctrl">Dodaj sterownik</button></div></div>`;
  return `${head}<div class="cab"><div class="ctrl-list">${list}<button class="btn ghost add" data-act="dlg-ctrl">${icon('plus')}Dodaj sterownik</button></div><div>${pickBar()}${module(ctrl)}</div></div>`;
}
const circAt = (ctrl, outId) => P.circuits.find((x) => x.ctrl === ctrl.id && (x.out === outId || x.out2 === outId));
function pickBar() {
  const pk = ui.pick; if (!pk) return '';
  let text; let choices = '';
  if (pk.want === 'out') {
    const inp = inputRec(pk.key, false);
    if (pk.cover) {
      const c = circuitById(P, pk.cover);
      text = `Co ma robić roleta <b>${h(c.name)}</b>?`;
      const opts = pk.gesture === 'single' ? ['cover_up_hold', 'cover_down_hold', 'cover_up', 'cover_down'] : ['cover_up', 'cover_down'];
      choices = `<div class="pk-choices">${opts.map((k) => { const d = describe(P, `${k}:${c.id}`); return `<button class="btn small" data-act="pick-cover" data-v="${k}:${h(c.id)}">${icon(d.dir)}${h(d.text.split(': ')[1])}</button>`; }).join('')}</div>`;
    } else text = `Kliknij wyjście, które ma reagować na <b>${h(GESTURES.find((g) => g[0] === pk.gesture)[1].toLowerCase())}</b> przycisku <b>${h(inp?.name || pk.key)}</b>. Wyjście może być też na innym sterowniku.`;
  } else {
    const d = describe(P, pk.value);
    text = `Kliknij wejście, do którego podłączony jest przycisk dla <b>${h(d.text)}</b>. Wolne wejście stanie się nowym przyciskiem.`;
  }
  return `<div class="pickbar" role="status">${icon('point')}<span class="pk-t">${text}</span>${choices}<button class="btn small ghost" data-act="pick-cancel">Anuluj <kbd>Esc</kbd></button></div>`;
}
function module(ctrl) {
  const prof = profileOf(ctrl); const outs = outputs(ctrl); const sel = ui.sel; const pk = ui.pick;
  const L = linkMap(P);
  const add = (m, k, g) => m.set(k, [...(m.get(k) || []), g]);
  const hiOut = new Map(); const hiIn = new Map();
  if (!pk && sel?.kind === 'in') for (const l of L.links[`${ctrl.id}:${sel.id}`] || []) add(hiOut, l.cid, l.gesture);
  if (!pk && sel?.kind === 'out') { const c = circAt(ctrl, sel.id); for (const l of (c && L.back[c.id]) || []) add(hiIn, l.key, l.gesture); }
  const want = pk?.cover ? null : pk?.want;
  const badge = (gs) => (gs?.length ? `<span class="lk" title="połączone">${gs.map((g) => icon(g)).join('')}</span>` : '');
  const term = ({ kind, id, cls = '', type = '', no, nm, ar = '', extra = '', cid = '', ikey = '', links = '', hi }) => {
    const target = want && want === kind; const dim = pk && !target;
    return `<button class="term ${cls}${hi ? ' linked' : ''}${target ? ' target' : ''}${dim ? ' dim' : ''}" data-type="${type}" data-act="${pk ? 'pick-target' : 'sel'}" data-kind="${kind}" data-id="${id}"
      ${cid ? `data-cid="${h(cid)}"` : ''} ${ikey ? `data-ikey="${h(ikey)}"` : ''} ${links ? `data-links="${h(links)}"` : ''} aria-pressed="${!pk && sel?.kind === kind && sel.id === id}"${dim ? ' tabindex="-1" aria-disabled="true"' : ''}>
      <span class="no"><i class="wire"></i>${h(no)}${badge(hi)}</span><span class="nm">${h(nm)}</span><span class="ar">${h(ar)}</span>${extra}</button>`;
  };
  const outLinks = (c) => (c ? (L.back[c.id] || []).map((l) => l.key).join(' ') : '');
  let outHtml = '';
  for (let i = 0; i < outs.length; i++) {
    const o = outs[i]; const c = circAt(ctrl, o.id);
    const common = { kind: 'out', id: c ? c.out : o.id, cid: c?.id, links: outLinks(c), hi: c && hiOut.get(c.id), ar: c ? areaById(P, c.area)?.name || 'bez pokoju' : '' };
    if (prof.pairs && pairMode(ctrl, pairOf(o.id)) === 'cover') {
      if (i % 2) continue;
      outHtml += term({ ...common, id: o.id, cls: `span2${c ? '' : ' free'}`, type: c ? 'cover' : '', no: `${o.label} + ${outs[i + 1].label}`, nm: c ? c.name : 'wolna para na roletę', extra: c ? `<span class="tp">${icon('cover')}${icon('up', 'dir')}${icon('down', 'dir')}</span>` : '' });
      continue;
    }
    if (c && c.out2 === o.id) { outHtml += term({ ...common, type: 'cover', no: o.label, nm: c.name, extra: `<span class="tp">${icon('cover')}${icon('down', 'dir')}</span>` }); continue; }
    outHtml += term({ ...common, id: o.id, cls: c ? '' : 'free', type: c?.type || '', no: o.label, nm: c ? c.name : 'wolne', extra: c ? `<span class="tp">${icon(c.type)}${c.type === 'cover' ? icon('up', 'dir') : ''}</span>` : '' });
  }
  const pairs = prof.pairs ? `<div class="pairbar" role="group" aria-label="Pary wyjść w trybie rolety"><span class="rail-label">Pary na rolety</span>${
    Array.from({ length: 16 }, (_, k) => k + 1).map((p) => `<button data-act="pair" data-p="${p}" aria-pressed="${pairMode(ctrl, p) === 'cover'}" title="OUT ${2 * p - 1} + ${2 * p}: ${pairMode(ctrl, p) === 'cover' ? 'roleta' : 'dwa osobne wyjścia'}">${2 * p - 1}+${2 * p}</button>`).join('')}</div>` : '';
  const ins = inputs(ctrl).map((io) => {
    const inp = P.inputs.find((x) => x.ctrl === ctrl.id && x.ch === io.id); const key = `${ctrl.id}:${io.id}`;
    const base = { kind: 'in', id: io.id, no: io.label, ikey: key, hi: hiIn.get(key) };
    if (!inp || inp.kind === 'unused') return term({ ...base, cls: 'free', nm: 'wolne' });
    const g = inp.kind === 'button' ? `<span class="g">${GESTURES.filter(([k]) => inp[k]).map(([k]) => `<i title="${h(describe(P, inp[k]).text)}">${icon(k)}</i>`).join('')}</span>` : `<span class="g"><i>${icon('contact')}</i></span>`;
    return term({ ...base, type: inp.kind, nm: inp.name, ar: areaById(P, inp.area)?.name || 'bez pokoju', extra: g, links: (L.links[key] || []).map((l) => l.cid).join(' ') });
  }).join('');
  return `<div class="module${pk ? ' picking' : ''}"><div class="mod-head"><h2>${h(ctrl.name)}</h2><span class="meta">${h(prof.label)} · ${h(ctrl.node)}</span>
    <span class="grow"></span><button class="btn small" data-act="sel" data-kind="ctrl" data-id="${h(ctrl.id)}">Ustawienia sterownika</button></div>
    <div class="rail-label">Wyjścia</div>${outs.length ? `<div class="terms">${outHtml}</div>${pairs}` : '<p class="meta">Ta płyta nie ma wyjść przekaźnikowych.</p>'}
    <div class="rail-label">Wejścia</div><div class="terms">${ins}</div>
    <div class="legend"><span data-type="light">${icon('light')}światło</span><span data-type="switch">${icon('switch')}gniazdo</span><span data-type="cover">${icon('cover')}roleta</span><span data-type="button">${icon('button')}przycisk</span><span data-type="contact">${icon('contact')}czujnik</span>
      <span class="lg-g">${icon('single')}klik ${icon('double')}2× klik ${icon('hold')}przytrzymanie</span></div></div>`;
}

function renderDrawer() {
  const d = $('#drawer'); const s = ui.sel;
  document.body.classList.toggle('has-drawer', !!(s && ui.view === 'sterowniki'));
  document.body.classList.toggle('picking', !!ui.pick);
  if (!s || ui.view !== 'sterowniki') { d.hidden = true; return; }
  const ctrl = ctrlById(P, ui.ctrl); if (!ctrl) { d.hidden = true; document.body.classList.remove('has-drawer'); return; }
  d.hidden = false;
  const close = `<button class="btn icon ghost x" data-act="close" aria-label="Zamknij panel" title="Zamknij (Esc)">${icon('x')}</button>`;
  if (s.kind === 'ctrl') {
    const prof = profileOf(ctrl);
    d.innerHTML = `<header class="dh"><h2>Ustawienia sterownika</h2>${close}</header>
      <label class="f"><span>Nazwa</span><input type="text" data-ctrl="name" value="${h(ctrl.name)}"></label>
      <label class="f"><span>Nazwa węzła (sieć, ESPHome)</span><input type="text" data-ctrl="node" value="${h(ctrl.node)}"></label>
      <label class="f"><span>Płyta</span><input type="text" value="${h(prof.label)}" disabled></label>
      <label class="f"><span>Pomieszczenie sterownika</span><select data-ctrl="area">${areaOptions(ctrl.area)}</select></label>
      <label class="f"><span>Adres do pierwszego wgrania (opcjonalnie)</span><input type="text" data-ctrl="address" value="${h(ctrl.address || '')}" placeholder="np. 192.168.1.50 albo boneio-32-l-07-abc123.local"></label>
      <p class="hint">Potrzebny, gdy sterownik ma dziś w sieci inną nazwę (np. fabryczną). Po pierwszym wgraniu wyczyść pole.</p>
      <label class="check"><input type="checkbox" data-ctrl="web"${ctrl.web !== false ? ' checked' : ''}> Panel WWW na sterowniku (port 80)</label>
      ${prof.generic ? `<label class="f"><span>Płytka ESP32</span><input type="text" data-ctrl="board" value="${h(ctrl.board || 'esp32dev')}"></label>
      <label class="f"><span>Piny wyjść (po przecinku)</span><input type="text" data-ctrl="gpioOut" value="${h((ctrl.gpioOut || []).join(', '))}"></label>
      <label class="f"><span>Piny wejść (po przecinku)</span><input type="text" data-ctrl="gpioIn" value="${h((ctrl.gpioIn || []).join(', '))}"></label>` : ''}
      <button class="btn danger" data-act="del-ctrl">Usuń sterownik z projektu</button>`;
    return;
  }
  if (s.kind === 'out') {
    const prof = profileOf(ctrl); const o = outputs(ctrl).find((x) => x.id === s.id);
    const c = circAt(ctrl, s.id);
    const coverPair = prof.pairs && pairMode(ctrl, pairOf(s.id)) === 'cover';
    if (!c) {
      const types = coverPair ? ['cover'] : prof.pairs ? ['light', 'switch'] : ['light', 'switch', 'cover'];
      const desc = { light: 'oświetlenie', switch: 'gniazdo, wentylator, pompa…', cover: coverPair ? 'dwa wyjścia: góra i dół' : 'wybierzesz drugie wyjście' };
      d.innerHTML = `<header class="dh"><h2>${h(coverPair ? `${o?.label} + OUT ${String(Number(s.id.split('_')[1]) + 1).padStart(2, '0')}` : o?.label || s.id)}</h2>${close}</header>
        <p class="dsub">Wolne wyjście. Co jest do niego podłączone?</p>
        <div class="choose">${types.map((t) => `<button data-act="new-circuit" data-t="${t}" data-type="${t}">${icon(t)}<b>${TYPE_NAME[t]}</b><small>${desc[t]}</small></button>`).join('')}</div>
        ${prof.pairs && !coverPair ? '<p class="hint">Roletę dodasz, włączając parę wyjść w trybie rolety pod zaciskami.</p>' : ''}`;
      return;
    }
    const types = coverPair ? ['cover'] : prof.pairs ? ['light', 'switch'] : ['light', 'switch', 'cover'];
    const free = outputs(ctrl).filter((x) => x.id !== c.out && !P.circuits.some((y) => y.ctrl === ctrl.id && y.id !== c.id && (y.out === x.id || y.out2 === x.id)));
    const L = linkMap(P); const by = L.back[c.id] || [];
    const ctlRows = by.map((l) => { const i = inputRec(l.key, false); const ic = ctrlById(P, i.ctrl);
      return `<li><button class="lnk" data-act="goto-in" data-key="${h(l.key)}">${icon('button')}<span><b>${h(i.name)}</b><small>${h(GESTURE_SHORT[l.gesture])} · ${h(short(ic))} ${h(chLabel(i.ch))}${ic.id !== c.ctrl ? ' · inny sterownik, przez HA' : ''}</small></span></button>
        <button class="btn icon ghost" data-act="unlink" data-key="${h(l.key)}" data-g="${l.gesture}" aria-label="Odłącz ${h(i.name)}" title="Odłącz">${icon('x')}</button></li>`; }).join('');
    const addBtns = c.type === 'cover'
      ? `<button class="btn small" data-act="pick-in" data-v="cover_up_hold:${h(c.id)}">${icon('plus')}Przycisk ${icon('up')}</button><button class="btn small" data-act="pick-in" data-v="cover_down_hold:${h(c.id)}">${icon('plus')}Przycisk ${icon('down')}</button>`
      : `<button class="btn small" data-act="pick-in" data-v="toggle:${h(c.id)}">${icon('plus')}Przypisz przycisk</button>`;
    d.innerHTML = `<header class="dh"><span class="dico" data-type="${c.type}">${icon(c.type)}</span><h2>${h(c.name)}</h2>${close}</header>
      <p class="dsub">${h(ctrl.name)} · ${h(chLabel(c.out))}${c.type === 'cover' ? ` + ${h(chLabel(c.out2 || '—'))}` : ''}</p>
      <div class="f2"><label class="f"><span>Nazwa</span><input type="text" data-c="name" value="${h(c.name)}" placeholder="np. Sufit"></label>
      <label class="f"><span>Pokój</span><select data-c="area">${areaOptions(c.area)}</select></label></div>
      ${types.length > 1 ? `<div class="f"><span>Rodzaj</span><div class="seg">${types.map((t) => `<button data-act="ctype" data-t="${t}" aria-pressed="${c.type === t}">${icon(t)}${TYPE_NAME[t]}</button>`).join('')}</div></div>` : ''}
      <section class="dsec"><h3>Sterowanie z przycisków</h3>
        ${by.length ? `<ul class="lnks">${ctlRows}</ul>` : '<p class="hint">Żaden przycisk jeszcze tym nie steruje.</p>'}
        <div class="row">${addBtns}</div></section>
      <details class="dsec"><summary>Szczegóły instalacji</summary>
      <div class="f2"><label class="f"><span>Etykiety</span><input type="text" data-c="labels" value="${h((c.labels || []).join(', '))}"></label>
      <label class="f"><span>Zabezpieczenie</span><input type="text" data-c="fuse" value="${h(c.fuse || '')}" placeholder="np. F12"></label></div>
      ${c.type === 'cover' ? `<div class="f2"><label class="f"><span>Czas otwierania (s)</span><input type="number" min="1" step="0.5" data-c="open_s" value="${h(c.open_s || '')}"></label>
        <label class="f"><span>Czas zamykania (s)</span><input type="number" min="1" step="0.5" data-c="close_s" value="${h(c.close_s || '')}"></label></div>
        <label class="f"><span>Rodzaj osłony</span><select data-c="deviceClass">${[['shutter', 'roleta zewnętrzna'], ['blind', 'żaluzja'], ['curtain', 'zasłona'], ['awning', 'markiza'], ['garage', 'brama garażowa'], ['gate', 'brama wjazdowa']].map(([v, l]) => `<option value="${v}"${(c.deviceClass || 'shutter') === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        ${prof.pairs ? '' : `<label class="f"><span>Wyjście „w dół”</span><select data-c="out2"><option value="">—</option>${free.map((x) => `<option value="${x.id}"${x.id === c.out2 ? ' selected' : ''}>${x.label}</option>`).join('')}</select></label>`}`
    : `<label class="f"><span>Po restarcie sterownika</span><select data-c="restore">${[['RESTORE_DEFAULT_OFF', 'ostatni stan (domyślnie wył.)'], ['ALWAYS_OFF', 'zawsze wyłączone'], ['RESTORE_DEFAULT_ON', 'ostatni stan (domyślnie wł.)']].map(([v, l]) => `<option value="${v}"${(c.restore || 'RESTORE_DEFAULT_OFF') === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>`}
      <p class="hint">Identyfikator w ESPHome: <code>${h(c.id)}</code></p>
      <button class="btn danger small" data-act="del-circuit">Usuń obwód</button></details>`;
    return;
  }
  const io = inputs(ctrl).find((x) => x.id === s.id);
  const inp = P.inputs.find((x) => x.ctrl === ctrl.id && x.ch === s.id) || { ctrl: ctrl.id, ch: s.id, kind: 'unused' };
  const key = `${ctrl.id}:${s.id}`;
  if (inp.kind === 'unused') {
    d.innerHTML = `<header class="dh"><h2>${h(io?.label || s.id)}</h2>${close}</header><p class="dsub">${h(ctrl.name)} · wolne wejście. Co jest do niego podłączone?</p>
      <div class="choose"><button data-act="ikind" data-k="button" data-type="button">${icon('button')}<b>Przycisk</b><small>łącznik w ścianie, klawisz</small></button>
      <button data-act="ikind" data-k="contact" data-type="contact">${icon('contact')}<b>Czujnik</b><small>kontaktron, ruch, zalanie</small></button></div>
      <p class="hint">Nieużywane wejście trafia do HA jako wyłączona encja diagnostyczna — albo włączona, gdy w ustawieniach włączysz „Udostępniaj nieużywane wejścia” (wtedy nasłuch rozpozna tu podłączony przycisk).</p>`;
    return;
  }
  const rules = rulesCache();
  const gest = inp.kind === 'button' ? `<section class="dsec"><h3>Co robi przycisk</h3><div class="gests">${GESTURES.map(([g, label]) => { const v = inp[g] || ''; const dd = describe(P, v);
    return `<div class="gest"><div class="gl">${icon(g)}<span>${label}</span>${placeTag(rules, inp, g)}</div>
      <div class="gv"><button class="act${v ? '' : ' empty'}" data-act="pick-action" data-key="${h(key)}" data-g="${g}" aria-haspopup="dialog" aria-label="${label}: ${h(dd.text)}. Zmień">
        <span class="pk-ic" data-type="${dd.icon}">${icon(dd.icon)}${dd.dir ? icon(dd.dir, 'dir') : ''}</span><span class="pk-tx"><b>${h(v ? dd.text : 'Nic — wybierz akcję')}</b>${v && dd.sub ? `<small>${h(dd.sub)}</small>` : ''}</span>${icon('chevron', 'chev')}</button>
      <button class="btn icon" data-act="pick-point" data-key="${h(key)}" data-g="${g}" title="Wskaż wyjście na rozdzielnicy" aria-label="${label}: wskaż wyjście na rozdzielnicy">${icon('point')}</button></div></div>`; }).join('')}</div></section>
    <details class="dsec"><summary>Gdy Home Assistant działa</summary>
      <div class="seg"><button data-act="imode" data-m="local" aria-pressed="${inp.mode !== 'ha_first'}">sterownik działa sam</button><button data-act="imode" data-m="ha_first" aria-pressed="${inp.mode === 'ha_first'}">decyduje HA</button></div>
      <p class="hint">„Decyduje HA”: przycisk wysyła zdarzenie, a sterownik przełącza wyjście sam tylko wtedy, gdy HA jest niedostępny.</p>
      <label class="check"><input type="checkbox" data-i="toHA"${inp.toHA !== false ? ' checked' : ''}> Wysyłaj kliknięcia do HA jako encję zdarzeń</label></details>` : '';
  d.innerHTML = `<header class="dh"><span class="dico" data-type="${inp.kind}">${icon(inp.kind)}</span><h2>${h(inp.name || io?.label)}</h2>${close}</header>
    <p class="dsub">${h(ctrl.name)} · ${h(io?.label || s.id)}</p>
    <div class="f2"><label class="f"><span>Nazwa</span><input type="text" data-i="name" value="${h(inp.name || '')}"></label>
    <label class="f"><span>Pokój</span><select data-i="area">${areaOptions(inp.area)}</select></label></div>
    ${inp.kind === 'contact' ? `<label class="f"><span>Rodzaj czujnika</span><select data-i="deviceClass">${[['opening', 'otwarcie'], ['door', 'drzwi'], ['window', 'okno'], ['garage_door', 'brama garażowa'], ['motion', 'ruch'], ['moisture', 'zalanie'], ['smoke', 'dym']].map(([v, l]) => `<option value="${v}"${(inp.deviceClass || 'opening') === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>` : ''}
    ${gest}
    <details class="dsec"><summary>Rodzaj wejścia</summary><div class="seg">${['button', 'contact', 'unused'].map((k) => `<button data-act="ikind" data-k="${k}" aria-pressed="${inp.kind === k}">${KIND[k]}</button>`).join('')}</div></details>`;
}

function vCircuits() {
  const rows = P.circuits.filter((c) => (!ui.fCtrl || c.ctrl === ui.fCtrl) && (!ui.fArea || c.area === ui.fArea)
    && (!ui.q || `${c.name} ${areaById(P, c.area)?.name} ${(c.labels || []).join(' ')} ${c.fuse}`.toLowerCase().includes(ui.q.toLowerCase())));
  return `<h1>Obwody</h1><p class="lede">Jeden wiersz to jeden obwód. Pokój wybierz w kolumnie „Pokój”.</p>
  <div class="filters"><select data-ui="fCtrl"><option value="">Wszystkie sterowniki</option>${P.controllers.map((c) => `<option value="${h(c.id)}"${ui.fCtrl === c.id ? ' selected' : ''}>${h(c.name)}</option>`).join('')}</select>
  <select data-ui="fArea">${areaOptions(ui.fArea, 'Wszystkie pokoje')}</select><input type="text" data-ui="q" placeholder="Szukaj…" value="${h(ui.q)}">
  <span class="grow"></span><button class="btn" data-act="dlg-circuit">+ Dodaj obwód</button></div>
  <div class="card scroll"><table class="stack"><thead><tr><th>Zacisk</th><th>Rodzaj</th><th>Nazwa</th><th>Pokój</th><th>Etykiety</th><th>Zabezp.</th><th>Czasy rolety (s)</th><th></th></tr></thead><tbody>
  ${rows.map((c) => `<tr><td><span class="dot" style="--c:${TCOL[c.type]}"></span>${h(short(ctrlById(P, c.ctrl)))} · ${h(chLabel(c.out))}</td>
    <td>${h(TYPE[c.type])}</td><td><input type="text" data-cid="${h(c.id)}" data-k="name" value="${h(c.name)}"></td>
    <td><select data-cid="${h(c.id)}" data-k="area">${areaOptions(c.area)}</select></td>
    <td><input type="text" data-cid="${h(c.id)}" data-k="labels" value="${h((c.labels || []).join(', '))}"></td>
    <td><input type="text" data-cid="${h(c.id)}" data-k="fuse" value="${h(c.fuse || '')}" style="max-width:90px"></td>
    <td>${c.type === 'cover' ? `<div class="row" style="flex-wrap:nowrap"><input type="number" data-cid="${h(c.id)}" data-k="open_s" value="${h(c.open_s || '')}" style="max-width:76px" aria-label="otwieranie"><input type="number" data-cid="${h(c.id)}" data-k="close_s" value="${h(c.close_s || '')}" style="max-width:76px" aria-label="zamykanie"></div>` : ''}</td>
    <td><button class="btn small" data-act="goto-out" data-ctrl="${h(c.ctrl)}" data-id="${h(c.out)}">Pokaż</button></td></tr>`).join('')}
  </tbody></table>${rows.length ? '' : '<p class="hint">Brak obwodów dla tych filtrów.</p>'}</div>`;
}

function vInputs() {
  const rules = rulesCache(); const rows = [];
  for (const ctrl of P.controllers) {
    if (ui.fCtrl && ctrl.id !== ui.fCtrl) continue;
    for (const io of inputs(ctrl)) {
      const inp = P.inputs.find((x) => x.ctrl === ctrl.id && x.ch === io.id);
      if ((!inp || inp.kind === 'unused') && !ui.unused) continue;
      rows.push({ ctrl, io, inp: inp || { ctrl: ctrl.id, ch: io.id, kind: 'unused' } });
    }
  }
  const sel = (r, k) => { if (r.inp.kind !== 'button') return ''; const v = r.inp[k] || ''; const dd = describe(P, v);
    if (!v) return `<button class="act sm empty" data-act="pick-action" data-key="${h(r.ctrl.id)}:${h(r.io.id)}" data-g="${k}" aria-haspopup="dialog" aria-label="${h(GESTURES.find((g) => g[0] === k)[1])}: nic. Dodaj akcję">${icon('plus')}<span>dodaj</span></button>`;
    return `<button class="act sm${v ? '' : ' empty'}" data-act="pick-action" data-key="${h(r.ctrl.id)}:${h(r.io.id)}" data-g="${k}" aria-haspopup="dialog" aria-label="${h(GESTURES.find((g) => g[0] === k)[1])}: ${h(dd.text)}. Zmień">
      <span class="pk-ic" data-type="${dd.icon}">${icon(dd.icon)}${dd.dir ? icon(dd.dir, 'dir') : ''}</span><span class="pk-tx"><b>${h(v ? dd.text : 'nic')}</b>${v && dd.sub ? `<small>${h(dd.sub)}</small>` : ''}</span></button>${placeTag(rules, r.inp, k)}`; };
  return `<h1>Przyciski i wejścia</h1><p class="lede">Co robi każde wejście po kliknięciu, podwójnym kliknięciu i przytrzymaniu.</p>
  <div class="filters"><select data-ui="fCtrl"><option value="">Wszystkie sterowniki</option>${P.controllers.map((c) => `<option value="${h(c.id)}"${ui.fCtrl === c.id ? ' selected' : ''}>${h(c.name)}</option>`).join('')}</select>
  <label class="check"><input type="checkbox" data-ui="unused"${ui.unused ? ' checked' : ''}> pokaż wolne wejścia</label></div>
  <div class="card scroll"><table class="stack"><thead><tr><th>Wejście</th><th>Nazwa</th><th>Pokój</th><th>Rodzaj</th><th>${icon('single')} Kliknięcie</th><th>${icon('double')} Podwójne</th><th>${icon('hold')} Przytrzymanie</th><th>Gdy HA działa</th></tr></thead><tbody>
  ${rows.map((r) => `<tr><td style="white-space:nowrap"><span class="dot" style="--c:${TCOL[r.inp.kind] || 'var(--line)'}"></span>${h(short(r.ctrl))} · ${h(r.io.label)}</td>
    <td><input type="text" data-iid="${h(r.ctrl.id)}:${h(r.io.id)}" data-k="name" value="${h(r.inp.name || '')}" placeholder="${h(r.io.label)}"></td>
    <td><select data-iid="${h(r.ctrl.id)}:${h(r.io.id)}" data-k="area">${areaOptions(r.inp.area)}</select></td>
    <td><select data-iid="${h(r.ctrl.id)}:${h(r.io.id)}" data-k="kind">${Object.entries(KIND).map(([k, l]) => `<option value="${k}"${r.inp.kind === k ? ' selected' : ''}>${l}</option>`).join('')}</select></td>
    <td>${sel(r, 'single')}</td><td>${sel(r, 'double')}</td><td>${sel(r, 'hold')}</td>
    <td>${r.inp.kind === 'button' ? `<select data-iid="${h(r.ctrl.id)}:${h(r.io.id)}" data-k="mode"><option value="local"${r.inp.mode !== 'ha_first' ? ' selected' : ''}>sterownik sam</option><option value="ha_first"${r.inp.mode === 'ha_first' ? ' selected' : ''}>decyduje HA</option></select>` : ''}</td></tr>`).join('')}
  </tbody></table></div>`;
}

function vRooms() {
  const count = (aid) => `${P.circuits.filter((c) => c.area === aid).length} obw. · ${P.inputs.filter((i) => i.area === aid && i.kind !== 'unused').length} wej.`;
  return `<h1>Piętra i pokoje</h1><p class="lede">Piętra i pokoje z tej listy trafiają do Home Assistant.</p>
  <details style="margin-bottom:14px"><summary><b>Uwaga przy pierwszym wgraniu</b></summary><p class="hint">Ustal pokoje przed pierwszym dodaniem sterownika w HA — HA przyjmuje je z firmware tylko przy pierwszym dodaniu.</p></details>
  <div class="floors">${P.floors.map((f) => `<div class="card"><div class="fl-head"><input type="text" data-floor="${h(f.id)}" data-k="name" value="${h(f.name)}" aria-label="Nazwa piętra" style="font-weight:700">
    <input type="number" data-floor="${h(f.id)}" data-k="level" value="${h(f.level ?? 0)}" aria-label="Poziom" style="max-width:76px"></div>
    ${P.areas.filter((a) => a.floor === f.id).map((a) => `<div class="area"><input type="text" data-area="${h(a.id)}" data-k="name" value="${h(a.name)}" aria-label="Nazwa pokoju"><span class="cnt">${count(a.id)}</span>
      <button class="btn small ghost" data-act="del-area" data-id="${h(a.id)}" aria-label="Usuń ${h(a.name)}">Usuń</button></div>`).join('')}
    <form class="row" data-form="add-area" data-floor="${h(f.id)}" style="margin-top:10px"><input type="text" name="n" placeholder="Nowy pokój" class="grow"><button class="btn small">Dodaj</button></form>
    ${P.areas.some((a) => a.floor === f.id) ? '' : `<button class="btn small danger" data-act="del-floor" data-id="${h(f.id)}" style="margin-top:8px">Usuń piętro</button>`}</div>`).join('')}
  <form class="card" data-form="add-floor"><h2>Nowe piętro</h2><div class="row"><input type="text" name="n" placeholder="np. Poddasze" class="grow"><button class="btn">Dodaj</button></div></form></div>`;
}

function vLogicHead() {
  return `<h1>Automatyzacje</h1><p class="lede" style="margin-bottom:0">Ułóż regułę z klocków. Miejsce uruchomienia dobieramy automatycznie.</p>`;
}

const FILES = () => [
  ...P.controllers.map((c) => ({ id: `esp:${c.id}`, name: `${c.node}.yaml`, sub: 'ESPHome', get: () => genESPHome(P, c) })),
  { id: 'secrets', name: 'secrets.yaml', sub: 'ESPHome', get: () => genSecrets(P, keyFor) },
  { id: 'auto', name: 'automations.yaml', sub: 'Home Assistant', get: () => genHAAutomations(P) },
  { id: 'plan', name: 'plan-ha.json', sub: 'piętra, pokoje, etykiety', get: () => `${JSON.stringify(genHAPlan(P), null, 2)}\n` },
  { id: 'wiring', name: 'zestawienie.md', sub: 'dla elektryka', get: () => genWiring(P) },
  { id: 'project', name: 'projekt.json', sub: 'kopia projektu', get: () => `${JSON.stringify(P, null, 1)}\n` },
];
function hl(text) {
  return h(text).split('\n').map((l) => {
    const m = l.match(/^(\s*)(#.*)$/); if (m) return `${m[1]}<span class="c">${m[2]}</span>`;
    return l.replace(/^(\s*-?\s*)([A-Za-z_][\w.]*)(:)/, '$1<span class="k">$2</span>$3').replace(/(&quot;[^&]*&quot;)/g, '<span class="s">$1</span>').replace(/(\s#\s.*)$/, '<span class="c">$1</span>');
  }).join('\n');
}
function vExport() {
  const files = FILES(); const f = files.find((x) => x.id === ui.file) || files[0]; ui.file = f.id;
  let text = ''; let err = '';
  try { text = f.get(); } catch (e) { err = String(e.message || e); }
  const pr = problems(); const col = { error: 'var(--err)', warn: 'var(--warn)', info: 'var(--switch)' };
  return `<h1>Eksport</h1><p class="lede">Gotowe pliki do skopiowania — po jednym na sterownik.</p>
  ${pr.length ? `<div class="problems">${pr.map((p) => `<div class="problem" style="--c:${col[p.level]}">${h(p.msg)}</div>`).join('')}</div>` : ''}
  <div class="exp"><div><div class="files">${files.map((x) => `<button data-act="file" data-id="${h(x.id)}" aria-pressed="${x.id === f.id}"><span>${h(x.name)}</span><small>${h(x.sub)}</small></button>`).join('')}</div>
  <div class="card" style="margin-top:12px"><h2>Wdrożenie ręczne</h2><p class="hint">Z dodatkiem do HA wszystko to robi przycisk w zakładce <a href="#wdrozenie">Wdrożenie</a>.</p><ol class="steps"><li>Dopisz <b>secrets.yaml</b> w ESPHome Device Builder (Secrets).</li><li>Dla każdego sterownika wklej jego plik w Device Builder i wybierz Install → Wirelessly. Przy pierwszym wgraniu podaj stary adres w ustawieniach sterownika.</li><li>Dodaj sterowniki w HA (Ustawienia → Urządzenia → ESPHome) — obwody pojawią się jako osobne urządzenia we właściwych pokojach.</li><li>Wklej <b>automations.yaml</b> (tylko reguły międzysterownikowe).</li><li>Wydrukuj <b>zestawienie.md</b> do rozdzielnicy.</li></ol></div></div>
  <div><div class="row" style="margin-bottom:8px"><b>${h(f.name)}</b><small class="hint" style="margin:0">${text.split('\n').length - 1} linii</small><span class="grow"></span><button class="btn small" data-act="copy-file">Kopiuj</button></div>
  ${err ? `<div class="problem" style="--c:var(--err)">Nie udało się wygenerować pliku: ${h(err)}</div>` : `<pre class="code">${hl(text)}</pre>`}</div></div>`;
}

// ---------- logic (Blockly) ----------
function theme() {
  const dark = document.documentElement.dataset.theme === 'dark' || (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches);
  return Blockly.Theme.defineTheme(dark ? 'ks-dark' : 'ks-light', { base: Blockly.Themes.Classic, name: dark ? 'ks-dark' : 'ks-light',
    componentStyles: dark ? { workspaceBackgroundColour: '#16191c', toolboxBackgroundColour: '#1a1d20', toolboxForegroundColour: '#e7e9eb', flyoutBackgroundColour: '#202428', flyoutForegroundColour: '#e7e9eb', scrollbarColour: '#3a4148', insertionMarkerColour: '#fff' }
      : { workspaceBackgroundColour: '#f5f6f3', toolboxBackgroundColour: '#ffffff', toolboxForegroundColour: '#1a1e22', flyoutBackgroundColour: '#e9ebe7', flyoutForegroundColour: '#1a1e22', scrollbarColour: '#c5c9c2' },
    fontStyle: { family: 'Barlow Semi Condensed, Barlow, sans-serif', weight: '600', size: 13 } });
}
function initLogic() {
  if (!window.Blockly) { $('#bk').innerHTML = '<p class="loading">Nie udało się wczytać edytora klocków.</p>'; return; }
  defineBlocks(() => P);
  ws = Blockly.inject('bk', { toolbox: TOOLBOX, media: 'vendor/blockly/media/', renderer: 'zelos', theme: theme(), trashcan: true, sounds: false,
    grid: { spacing: 24, length: 2, colour: '#c9ccc5', snap: true }, zoom: { controls: true, wheel: true, startScale: 0.72, maxScale: 1.6, minScale: 0.4 }, move: { scrollbars: true, drag: true, wheel: false } });
  let t;
  ws.addChangeListener((e) => {
    if (e.isUiEvent || loadingWs) return;
    clearTimeout(t); t = setTimeout(syncLogic, 250);
  });
  loadWorkspace();
}
function loadWorkspace() {
  loadingWs = true;
  try { Blockly.serialization.workspaces.load(P.workspace || { blocks: { languageVersion: 0, blocks: [] } }, ws); } catch (e) { toast('Nie udało się wczytać reguł'); }
  loadingWs = false;
  const r = compileWorkspace(ws); blockProblems = r.problems; markProblems(r);
}
function markProblems(r) {
  for (const b of ws.getAllBlocks(false)) b.setWarningText(null);
  for (const p of r.problems) ws.getBlockById(p.blockId)?.setWarningText(p.msg);
}
function syncLogic() {
  const r = compileWorkspace(ws);
  hist.push(JSON.stringify(P)); if (hist.length > 50) hist.shift();
  // Keep rules that never lived in Blockly (origin 'auto' from automatic
  // setup): compiling the workspace must not delete them.
  const nonBlock = (P.ruleIR || []).filter((x) => x.origin === 'auto' && !r.rules.some((c) => c.id === x.id));
  P.ruleIR = [...r.rules, ...nonBlock]; P.workspace = Blockly.serialization.workspaces.save(ws); blockProblems = r.problems;
  markProblems(r); save(); stats(); renderRules();
}
function showLogic() {
  if (!ws) initLogic(); else loadWorkspace();
  requestAnimationFrame(() => { if (ws) Blockly.svgResize(ws); });
  renderRules();
}
function renderRules() {
  const rules = rulesCache(); const block = rules.filter((r) => r.origin === 'blocks'); const bind = rules.filter((r) => r.origin === 'binding');
  const sel = block.find((r) => r.id === ui.rule) || block[0];
  let prev = '';
  if (sel) { const p = previewRule(P, sel); prev = `<div class="card"><h2>${h(sel.title)}</h2><p class="hint">Uruchamiane w: ${h(p.where)}</p><pre class="code" style="max-height:40vh">${hl(p.text)}</pre></div>`; }
  $('#rules').innerHTML = `${block.map((r) => { const p = PLACE[r.place.where] || ['ha', '—'];
    return `<button class="rule" data-act="rule" data-id="${h(r.id)}" data-block="${h(r.blockId)}" aria-pressed="${sel?.id === r.id}" style="text-align:left"><b>${h(r.title)}</b><small>${h(triggerText(P, r))}</small> <span class="tag ${p[0]}">${p[1]}</span></button>`; }).join('')
    || '<p class="hint">Przeciągnij klocek z kategorii „Kiedy”, żeby utworzyć regułę.</p>'}
    ${blockProblems.map((p) => `<div class="problem" style="--c:var(--warn)">${h(p.msg)}</div>`).join('')}
    <p class="hint">Ponadto: ${bind.length} przypisań przycisków${rules.some((r) => r.origin === 'auto') ? ` i ${rules.filter((r) => r.origin === 'auto').length} automatyczne` : ''}.</p>${prev}`;
}

// ---------- dialogs ----------
function dialog(html, onSubmit) {
  const d = $('#dlg'); d.innerHTML = `<form method="dialog">${html}<div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" value="cancel" formnovalidate>Anuluj</button><button class="btn primary" value="ok">OK</button></div></form>`;
  d.querySelector('form').addEventListener('submit', (e) => {
    if (e.submitter?.value !== 'ok') return;
    const err = onSubmit(new FormData(e.target));
    if (err) { e.preventDefault(); toast(err); }
  });
  d.showModal();
}
function freeOutput(ctrl, cover) {
  const prof = profileOf(ctrl);
  return outputs(ctrl).find((o) => !P.circuits.some((c) => c.ctrl === ctrl.id && (c.out === o.id || c.out2 === o.id))
    && (!prof.pairs || (pairMode(ctrl, pairOf(o.id)) === 'cover') === !!cover) && (!cover || !prof.pairs || Number(o.id.split('_')[1]) % 2 === 1));
}
function newCircuit(ctrl, outId, type = 'light') {
  const prof = profileOf(ctrl); const isCover = type === 'cover';
  const n = outId.split('_')[1];
  const c = { id: `${ctrl.id}_o${n}`, ctrl: ctrl.id, type, out: outId, name: isCover ? 'Roleta' : `Obwód ${chLabel(outId)}`, area: '', labels: [isCover ? 'rolety' : 'oświetlenie'] };
  if (isCover) { c.open_s = 20; c.close_s = 20; if (prof.pairs) c.out2 = `out_${String(Number(n) + 1).padStart(2, '0')}`; }
  P.circuits.push(c); return c;
}

// ---------- events ----------
function route() {
  const v = VIEWS.includes(location.hash.slice(1)) ? location.hash.slice(1) : (firstRun ? 'start' : 'sterowniki');
  if (ui.view === 'rozpoznawanie' && v !== 'rozpoznawanie') W.leaveMobile?.(ctx);
  ui.view = v;
  render();
}
function setCircuit(c, k, v) {
  if (k === 'labels') c.labels = v.split(',').map((x) => x.trim()).filter(Boolean);
  else if (k === 'open_s' || k === 'close_s') c[k] = Number(v) || '';
  else c[k] = v;
}
function inputRec(key, create = true) {
  const [ctrl, ch] = key.split(':');
  let i = P.inputs.find((x) => x.ctrl === ctrl && x.ch === ch);
  if (!i && create) { i = { ctrl, ch, kind: 'button', name: chLabel(ch), area: '', mode: 'local', toHA: true, single: '', double: '', hold: '' }; P.inputs.push(i); }
  return i;
}
function onChange(e) {
  const t = e.target; const v = t.type === 'checkbox' ? t.checked : t.value;
  if (W.onChange(ctx, t)) return;
  if (t.name === 'jf' && t.files?.[0]) { t.files[0].text().then((txt) => { t.form.querySelector('textarea[name=j]').value = txt; }); return; }
  if (t.id === 'pname') return mutate(() => { P.name = v || 'Projekt'; }, { render: false });
  if (t.dataset.ui) { ui[t.dataset.ui] = v; return render(); }
  const ctrl = ctrlById(P, ui.ctrl);
  if (t.dataset.ctrl) return mutate(() => {
    const k = t.dataset.ctrl;
    if (k === 'node') {
      const old = ctrl.node; ctrl.node = slug(v).replace(/_/g, '-').slice(0, 31);
      if (P.keys[old]) { P.keys[ctrl.node] = P.keys[old]; delete P.keys[old]; }
    } else if (k === 'gpioOut' || k === 'gpioIn') ctrl[k] = v.split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
    else ctrl[k] = v;
  });
  if (t.dataset.c) { const c = P.circuits.find((x) => x.ctrl === ui.ctrl && (x.out === ui.sel.id || x.out2 === ui.sel.id)); return mutate(() => setCircuit(c, t.dataset.c, v)); }
  if (t.dataset.cid) return mutate(() => setCircuit(circuitById(P, t.dataset.cid), t.dataset.k, v), { render: t.tagName === 'SELECT' });
  if (t.dataset.i) return mutate(() => { inputRec(`${ui.ctrl}:${ui.sel.id}`)[t.dataset.i] = v; });
  if (t.dataset.iid) return mutate(() => { inputRec(t.dataset.iid)[t.dataset.k] = v; }, { render: t.tagName === 'SELECT' });
  if (t.dataset.floor) return mutate(() => { const f = P.floors.find((x) => x.id === t.dataset.floor); f[t.dataset.k] = t.dataset.k === 'level' ? Number(v) : v; });
  if (t.dataset.area) return mutate(() => { areaById(P, t.dataset.area).name = v; });
}
// ---------- pointing at terminals ----------
function startPick(pk) {
  pk.origin = { ctrl: ui.ctrl, sel: ui.sel }; ui.pick = pk;
  if (ui.view !== 'sterowniki') location.hash = '#sterowniki'; else render();
  requestAnimationFrame(() => document.querySelector('.term.target')?.focus());
}
function endPick(msg) {
  const o = ui.pick?.origin; ui.pick = null;
  if (o) { ui.ctrl = o.ctrl; ui.sel = o.sel; }
  render(); if (msg) toast(msg);
  requestAnimationFrame(() => document.querySelector('.term[aria-pressed=true]')?.focus());
}
function finishPickOut(v) {
  const { key, gesture } = ui.pick;
  mutate(() => { inputRec(key)[gesture] = v; }, { render: false });
  endPick(`Połączono: ${inputRec(key, false).name} → ${describe(P, v).text}`);
}
function pickTarget(b) {
  const pk = ui.pick; const ctrl = ctrlById(P, ui.ctrl);
  if (pk.want === 'out' && b.dataset.kind === 'out') {
    let c = circAt(ctrl, b.dataset.id);
    if (!c) { // a free output becomes a new light right away, named after the button's room
      const inp = inputRec(pk.key, false);
      if (profileOf(ctrl).pairs && pairMode(ctrl, pairOf(b.dataset.id)) === 'cover') return toast('To wolna para na roletę — najpierw dodaj roletę');
      mutate(() => { c = newCircuit(ctrl, b.dataset.id, 'light'); c.name = 'Światło'; c.area = inp?.area || ''; }, { render: false });
    }
    if (c.type === 'cover') { pk.cover = c.id; return render(); }
    return finishPickOut(`toggle:${c.id}`);
  }
  if (pk.want === 'in' && b.dataset.kind === 'in') {
    const key = `${ctrl.id}:${b.dataset.id}`; const target = circuitById(P, pk.value.split(':')[1]);
    const ex = inputRec(key, false);
    if (ex?.kind === 'contact') return toast('To wejście to czujnik — wybierz przycisk albo wolne wejście');
    let slot = null;
    mutate(() => {
      const i = inputRec(key);
      if (i.kind !== 'button' || !ex) { i.kind = 'button'; i.name = pk.value.startsWith('cover') ? `${target.name} ${pk.value.startsWith('cover_up') ? 'góra' : 'dół'}` : target.name; i.area = target.area; }
      slot = ['single', 'double', 'hold'].find((g) => !i[g] || i[g] === pk.value);
      if (slot) i[slot] = pk.value;
    }, { render: false });
    if (!slot) return endPick('Ten przycisk ma już zajęte kliknięcie, podwójne i przytrzymanie');
    return endPick(`Połączono: ${inputRec(key, false).name} (${GESTURE_SHORT[slot]}) → ${describe(P, pk.value).text}`);
  }
}
function moveFocus(from, key) {
  const all = [...document.querySelectorAll('.term:not([aria-disabled=true])')]; const r = from.getBoundingClientRect();
  const cx = r.left + r.width / 2; const cy = r.top + r.height / 2;
  let best = null; let bd = Infinity;
  for (const t of all) {
    if (t === from) continue; const q = t.getBoundingClientRect(); const dx = q.left + q.width / 2 - cx; const dy = q.top + q.height / 2 - cy;
    const ok = { ArrowRight: dx > 4 && Math.abs(dy) < r.height / 2, ArrowLeft: dx < -4 && Math.abs(dy) < r.height / 2, ArrowDown: dy > 4, ArrowUp: dy < -4 }[key];
    if (!ok) continue; const dist = key.startsWith('ArrowUp') || key.startsWith('ArrowDown') ? Math.abs(dy) * 1000 + Math.abs(dx) : Math.abs(dx);
    if (dist < bd) { bd = dist; best = t; }
  }
  best?.focus();
}
function peers(t, on) {
  document.querySelectorAll('.term.peer').forEach((x) => x.classList.remove('peer'));
  if (!on || !t?.dataset.links) return;
  for (const id of t.dataset.links.split(' ')) document.querySelectorAll(`.term[data-cid="${CSS.escape(id)}"],.term[data-ikey="${CSS.escape(id)}"]`).forEach((x) => x.classList.add('peer'));
}

function onClick(e) {
  const b = e.target.closest('[data-act]'); if (!b) return;
  const a = b.dataset.act; const ctrl = ctrlById(P, ui.ctrl);
  if (W.onClick(ctx, b)) return;
  switch (a) {
    case 'mode': return setMode(document.body.classList.contains('simple'));
    case 'notice-close': ui.notice = null; ui.noticeView = null; return render();
    case 'pick-ctrl': ui.ctrl = b.dataset.id; ui.sel = null; return render();
    case 'sel': ui.sel = { kind: b.dataset.kind, id: b.dataset.id }; return render();
    case 'close': ui.sel = null; return render();
    case 'pair': return mutate(() => {
      const p = Number(b.dataset.p); const now = pairMode(ctrl, p) === 'cover';
      const used = P.circuits.filter((c) => c.ctrl === ctrl.id && pairOf(c.out) === p);
      if (used.length && !now && used.some((c) => c.type !== 'cover')) { P.circuits = P.circuits.filter((c) => !used.includes(c)); toast(`Usunięto ${used.length} obwody z pary ${2 * p - 1}+${2 * p} — „Cofnij” przywróci`); }
      if (used.length && now) { P.circuits = P.circuits.filter((c) => !used.includes(c)); toast('Usunięto roletę z tej pary — „Cofnij” przywróci'); }
      ctrl.pairs = { ...(ctrl.pairs || {}), [p]: now ? 'output' : 'cover' };
    });
    case 'new-circuit': return mutate(() => {
      const t = b.dataset.t || 'light'; const c = newCircuit(ctrl, ui.sel.id, t);
      c.name = { light: 'Światło', switch: 'Gniazdo', cover: 'Roleta' }[t]; c.area = ctrl.area || '';
      ui.sel = { kind: 'out', id: c.out }; ui.focus = '[data-c=name]';
    });
    case 'pick-action': {
      const key = b.dataset.key; const g = b.dataset.g; const inp = inputRec(key, false) || { area: '' };
      return openPicker(b, { P, inp, gesture: g, current: inp[g] || '', canPoint: ui.view === 'sterowniki',
        onPick: (v) => { mutate(() => { inputRec(key)[g] = v; }); toast(v ? `Ustawiono: ${describe(P, v).text}` : 'Usunięto akcję'); },
        onPoint: () => startPick({ want: 'out', key, gesture: g }) });
    }
    case 'pick-point': return startPick({ want: 'out', key: b.dataset.key, gesture: b.dataset.g });
    case 'pick-in': return startPick({ want: 'in', value: b.dataset.v });
    case 'pick-cancel': return endPick();
    case 'pick-cover': return finishPickOut(b.dataset.v);
    case 'pick-target': return pickTarget(b);
    case 'unlink': return mutate(() => { inputRec(b.dataset.key)[b.dataset.g] = ''; toast('Odłączono — „Cofnij” przywróci'); });
    case 'goto-in': { const [c, ch] = b.dataset.key.split(':'); ui.ctrl = c; ui.sel = { kind: 'in', id: ch }; return render(); }
    case 'ctype': return mutate(() => {
      const c = P.circuits.find((x) => x.ctrl === ctrl.id && (x.out === ui.sel.id || x.out2 === ui.sel.id));
      c.type = b.dataset.t; if (c.type === 'cover') { c.open_s ||= 20; c.close_s ||= 20; } else delete c.out2;
    });
    case 'del-circuit': return mutate(() => { P.circuits = P.circuits.filter((x) => !(x.ctrl === ctrl.id && (x.out === ui.sel.id || x.out2 === ui.sel.id))); ui.sel = null; toast('Usunięto obwód — „Cofnij” przywróci'); });
    case 'ikind': return mutate(() => { const i = inputRec(`${ui.ctrl}:${ui.sel.id}`); if (i.kind === 'unused' || !i.name || /^IN \d+$/.test(i.name)) ui.focus = '[data-i=name]'; i.kind = b.dataset.k; });
    case 'imode': return mutate(() => { inputRec(`${ui.ctrl}:${ui.sel.id}`).mode = b.dataset.m; });
    case 'del-ctrl': return dialog(`<h2>Usunąć ${h(ctrl.name)}?</h2><p>Znikną też jego obwody i wejścia. Możesz to cofnąć.</p>`, () => {
      mutate(() => { P.circuits = P.circuits.filter((c) => c.ctrl !== ctrl.id); P.inputs = P.inputs.filter((i) => i.ctrl !== ctrl.id); P.controllers = P.controllers.filter((c) => c.id !== ctrl.id); ui.ctrl = P.controllers[0]?.id; ui.sel = null; });
    });
    case 'goto-out': ui.ctrl = b.dataset.ctrl; ui.sel = { kind: 'out', id: b.dataset.id }; location.hash = '#sterowniki'; return;
    case 'del-area': return mutate(() => { const id = b.dataset.id; P.areas = P.areas.filter((x) => x.id !== id); P.circuits.forEach((c) => { if (c.area === id) c.area = ''; }); P.inputs.forEach((i) => { if (i.area === id) i.area = ''; }); });
    case 'del-floor': return mutate(() => { P.floors = P.floors.filter((x) => x.id !== b.dataset.id); });
    case 'file': ui.file = b.dataset.id; return render();
    case 'copy-file': { const f = FILES().find((x) => x.id === ui.file); return copy(f.get(), f.name); }
    case 'copy-json': return copy(JSON.stringify(P, null, 1), 'projekt (JSON)');
    case 'undo': return undo();
    case 'refresh-status':
    case 'ov-refresh': return fetchHaStatus();
    case 'ov-out': {
      const id = b.dataset.c; const act = b.dataset.a;
      if (ui.ovBusy[id]) return;
      ui.ovBusy[id] = true; updateOverviewLive();
      const circuit = circuitById(P, id);
      ovSendOutput(id, act).then(async (r) => {
        delete ui.ovBusy[id];
        toast(r.ok ? `${circuit?.name || 'Obwód'}: wykonano` : `Nie udało się sterować (${circuit?.name || id}): ${r.msg}`);
        await fetchHaStatus();
      });
      return;
    }
    case 'ov-area-off': {
      const area = areaById(P, b.dataset.area);
      const lights = P.circuits.filter((c) => c.area === area?.id && c.type === 'light' && ovStateInfo(ovBindingOf(c)).ok);
      if (!area || !lights.length) return toast('W tym pokoju nie ma świateł z dostępną encją w Home Assistant');
      ask(`<h2>Wyłączyć wszystkie światła?</h2><p>W pokoju <b>${h(area.name)}</b> wyłączę ${lights.length} ${lights.length === 1 ? 'światło' : 'świateł'} przez Home Assistant: ${lights.map((c) => h(c.name)).join(', ')}.</p>
        <p class="hint">Światła bez dostępnej encji zostaną pominięte.</p>`).then(async (ok) => {
        if (!ok) return;
        let done = 0; const fails = [];
        for (const c of lights) { const r = await ovSendOutput(c.id, 'off'); if (r.ok) done++; else fails.push(`${c.name}: ${r.msg}`); }
        toast(`Wyłączono świateł: ${done}${fails.length ? ` — błędy: ${fails.join('; ')}` : ''}`);
        await fetchHaStatus();
      });
      return;
    }
    case 'rule': { ui.rule = b.dataset.id; const blk = ws?.getBlockById(b.dataset.block); if (blk) { blk.select(); ws.centerOnBlock(blk.id); } return renderRules(); }
    case 'dlg-import': return dialog(`<h2>Wczytaj projekt</h2><label class="f"><span>Plik projektu (.json)</span><input type="file" name="jf" accept=".json,application/json"></label><p class="hint">albo wklej tekst skopiowany przyciskiem „Kopiuj projekt”:</p><textarea name="j" required></textarea>`, (fd) => {
      try { const np = JSON.parse(fd.get('j')); if (!Array.isArray(np.controllers)) throw new Error(); mutate(() => { P = np; normalise(); }); if (ws) loadWorkspace(); toast('Wczytano projekt'); } catch { return 'To nie jest prawidłowy projekt'; }
    });
    case 'dlg-new': return dialog(`<h2>Nowy projekt</h2><label class="check"><input type="radio" name="t" value="sample" checked> Przykładowy dom (2 sterowniki boneIO)</label><label class="check"><input type="radio" name="t" value="empty"> Pusty projekt</label><p class="hint">Obecny projekt możesz przywrócić przyciskiem „Cofnij”.</p>`, (fd) => {
      mutate(() => { P = fd.get('t') === 'empty' ? emptyProject() : sampleProject(); ui.ctrl = null; ui.sel = null; normalise(); }); if (ws) loadWorkspace();
    });
    case 'dlg-ctrl': return dialog(`<h2>Dodaj sterownik</h2><label class="f"><span>Płyta</span><select name="p">${PROFILES.map((p) => `<option value="${p.id}">${h(p.label)}</option>`).join('')}</select></label>
      <label class="f"><span>Nazwa</span><input type="text" name="n" value="Rozdzielnica R${P.controllers.length + 1}" required></label>
      <label class="f"><span>Nazwa węzła</span><input type="text" name="node" value="boneio-r${P.controllers.length + 1}" required></label>`, (fd) => {
      const node = slug(fd.get('node')).replace(/_/g, '-');
      if (P.controllers.some((c) => c.node === node)) return 'Taka nazwa węzła już jest';
      let id = `r${P.controllers.length + 1}`; while (ctrlById(P, id)) id += 'x';
      mutate(() => { P.controllers.push({ id, node, name: fd.get('n'), profile: fd.get('p'), area: '', web: true, address: '', pairs: {}, ...(fd.get('p') === 'generic-esp32' ? { gpioOut: ['GPIO16', 'GPIO17', 'GPIO18', 'GPIO19'], gpioIn: ['GPIO25', 'GPIO26', 'GPIO27', 'GPIO32'] } : {}) }); ui.ctrl = id; ui.sel = null; });
    });
    case 'dlg-circuit': return dialog(`<h2>Dodaj obwód</h2><label class="f"><span>Sterownik</span><select name="c">${P.controllers.map((c) => `<option value="${h(c.id)}">${h(c.name)}</option>`).join('')}</select></label>
      <label class="f"><span>Rodzaj</span><select name="t"><option value="light">światło</option><option value="switch">gniazdo / przekaźnik</option><option value="cover">roleta</option></select></label>
      <label class="f"><span>Nazwa</span><input type="text" name="n" required></label><label class="f"><span>Pokój</span><select name="a">${areaOptions('')}</select></label>`, (fd) => {
      const c = ctrlById(P, fd.get('c')); const type = fd.get('t'); const o = freeOutput(c, type === 'cover');
      if (!o) return type === 'cover' && profileOf(c).pairs ? 'Brak wolnej pary w trybie rolety — włącz go na widoku rozdzielnicy' : 'Brak wolnego wyjścia na tym sterowniku';
      mutate(() => { const n = newCircuit(c, o.id, type); n.name = fd.get('n'); n.area = fd.get('a'); });
      toast(`Dodano na ${c.name}, ${chLabel(o.id)}`);
    });
    default: break;
  }
}
function onSubmit(e) {
  const f = e.target.closest('[data-form]'); if (!f) return;
  e.preventDefault(); const n = new FormData(f).get('n')?.trim(); if (!n) return;
  if (f.dataset.form === 'add-area') mutate(() => { let id = slug(n); while (areaById(P, id)) id += '_2'; P.areas.push({ id, name: n, floor: f.dataset.floor }); });
  if (f.dataset.form === 'add-floor') mutate(() => { let id = slug(n); while (P.floors.some((x) => x.id === id)) id += '_2'; P.floors.push({ id, name: n, level: P.floors.length }); });
}

(async () => {
  await detect();
  await load();
  document.querySelector('.menu').insertAdjacentHTML('afterbegin', `<button class="btn ghost" data-act="undo" title="Cofnij (Ctrl+Z)">${icon('undo')}Cofnij</button><button class="btn ghost" id="mode" data-act="mode" aria-pressed="false"></button>`);
  document.addEventListener('click', (e) => { const m = document.querySelector('.pmenu[open]'); if (m && (!m.contains(e.target) || e.target.closest('[role=menuitem]'))) m.open = false; });
  let adv = false; try { adv = localStorage.getItem(MODE_KEY) === 'adv'; } catch { /* ignore */ }
  setMode(adv);
  if (server.on) document.body.classList.add('server');
  document.addEventListener('click', onClick);
  document.addEventListener('change', onChange);
  document.addEventListener('input', (e) => {
    if (e.target.id?.startsWith('mob-') && W.onMobileInput?.(ctx, e.target)) return;
    if (e.target.id !== 'ov-q') return;
    ui.ovQ = e.target.value;
    const list = document.getElementById('ov-list');
    if (list) list.innerHTML = ovListHtml();
  });
  document.addEventListener('submit', onSubmit);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.target.closest('input,textarea,#bk')) { e.preventDefault(); undo(); }
    if (e.key === 'Escape' && pickerOpen()) { closePicker(); return; }
    if (e.key === 'Escape' && ui.pick) { endPick(); return; }
    if (e.key === 'Escape' && ui.sel && !$('#dlg').open) { const was = ui.sel; ui.sel = null; render(); document.querySelector(`.term[data-kind="${was.kind}"][data-id="${was.id}"]`)?.focus(); }
    if (e.target.classList?.contains('term') && e.key.startsWith('Arrow')) { e.preventDefault(); moveFocus(e.target, e.key); }
  });
  window.addEventListener('hashchange', route);
  // Pick up labels/changes saved meanwhile on the server (phone) when the
  // user comes back to this tab, and periodically even while it stays open.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) pollServerProject(); });
  window.addEventListener('focus', pollServerProject);
  setInterval(pollServerProject, 30000);
  document.addEventListener('pointerover', (e) => { const t = e.target.closest('.term'); if (t) peers(t, true); });
  document.addEventListener('pointerout', (e) => { const t = e.target.closest('.term'); if (t && !t.contains(e.relatedTarget)) peers(t, false); });
  document.addEventListener('focusin', (e) => { if (e.target.classList?.contains('term')) peers(e.target, true); });
  window.addEventListener('resize', () => { if (ws && ui.view === 'logika') Blockly.svgResize(ws); });
  stats(); route();
})();
