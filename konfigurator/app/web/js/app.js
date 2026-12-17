// UI: cabinet view, circuit and button tables, rooms, block logic, export.
import { PROFILES, profileOf, outputs, inputs, pairOf, pairMode, circuitById, ctrlById, areaById, circuitLabel, allRules, previewRule,
  genESPHome, genHAAutomations, genHAPlan, genSecrets, genWiring, validate, slug, TYPE, CLICK } from './gen.js';
import { sampleProject, emptyProject } from './model.js';
import { defineBlocks, TOOLBOX, compileWorkspace, irToState, triggerText } from './blocks.js';
import { server, detect, api } from './api.js';
import * as W from './wdrozenie.js';

const KEY = 'konfigurator.project.v1';
const VIEWS = ['start', 'sterowniki', 'obwody', 'przyciski', 'logika', 'pokoje', 'wdrozenie', 'eksport', 'ustawienia'];
const MODE_KEY = 'konfigurator.mode';
const ui = { view: 'sterowniki', ctrl: null, sel: null, file: null, fCtrl: '', fArea: '', q: '', unused: false, rule: null };
let P; let ws = null; let loadingWs = false; let blockProblems = []; const hist = [];
const $ = (s) => document.querySelector(s);
const h = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const TCOL = { light: 'var(--light)', switch: 'var(--switch)', cover: 'var(--cover)', button: 'var(--btn)', contact: 'var(--contact)' };
const KIND = { button: 'przycisk', contact: 'czujnik', unused: 'nieużywane' };
const PLACE = { local: ['local', 'lokalnie'], ha: ['ha', 'przez HA'], ha_first: ['ha_first', 'HA, awaryjnie lokalnie'] };
const short = (ctrl) => ctrl?.name.split(' ').pop() || '';
const chLabel = (ch) => ch.replace('out_', 'OUT ').replace('in_', 'IN ');

// ---------- state ----------
let firstRun = false;
async function load() {
  if (server.on) { try { const sp = await api.get('api/project'); if (sp?.controllers) P = sp; } catch { /* fall back to local copy */ } }
  if (!P) try { const s = localStorage.getItem(KEY); if (s) P = JSON.parse(s); } catch { /* no storage */ }
  if (!P || !P.controllers) { P = sampleProject(); firstRun = true; }
  normalise();
}
function normalise() {
  P.keys ||= {}; P.settings ||= emptyProject().settings; P.ruleIR ||= [];
  if (!P.workspace) P.workspace = irToState(P.ruleIR);
  if (!ctrlById(P, ui.ctrl)) ui.ctrl = P.controllers[0]?.id || null;
}
let saveT;
function save() {
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    try { localStorage.setItem(KEY, JSON.stringify(P)); } catch { /* ignore */ }
    if (server.on) api.put('api/project', P).catch(() => toast('Nie udało się zapisać projektu na serwerze'));
  }, 400);
}
function mutate(fn, { render: r = true } = {}) {
  hist.push(JSON.stringify(P)); if (hist.length > 50) hist.shift();
  fn(); save(); stats();
  if (r) render();
}
function undo() {
  if (!hist.length) return toast('Nie ma czego cofnąć');
  P = JSON.parse(hist.pop()); normalise(); save(); stats();
  if (ws) loadWorkspace(); render(); toast('Cofnięto ostatnią zmianę');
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
function setProject(np) { mutate(() => { P = np; ui.ctrl = null; ui.sel = null; P.workspace = null; normalise(); }); if (ws) loadWorkspace(); }
const ctx = { P: () => P, h, mutate, render: () => render(), toast: (m) => toast(m), keyFor: (n) => keyFor(n), ask, setProject, view: () => ui.view };
function setMode(adv) {
  document.body.classList.toggle('simple', !adv);
  try { localStorage.setItem(MODE_KEY, adv ? 'adv' : 'simple'); } catch { /* ignore */ }
  const b = $('#mode'); if (b) { b.setAttribute('aria-pressed', String(adv)); b.textContent = adv ? 'Tryb: zaawansowany' : 'Tryb: prosty'; }
  if (!adv && ['obwody', 'logika', 'eksport', 'ustawienia'].includes(ui.view)) location.hash = '#sterowniki';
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
function actionOptions(inp, click, sel) {
  const o = (v, label) => `<option value="${h(v)}"${v === sel ? ' selected' : ''}>${h(label)}</option>`;
  const other = (c) => (c.ctrl !== inp.ctrl ? ` · ${short(ctrlById(P, c.ctrl))}` : '');
  const sw = P.circuits.filter((c) => c.type !== 'cover'); const cv = P.circuits.filter((c) => c.type === 'cover');
  let s = o('', '— nic —') + o('ha', 'Tylko zdarzenie do HA');
  s += `<optgroup label="Przełącz">${sw.map((c) => o(`toggle:${c.id}`, `${circuitLabel(P, c)}${other(c)}`)).join('')}</optgroup>`;
  s += `<optgroup label="Rolety">${cv.map((c) => o(`cover_up:${c.id}`, `▲ ${circuitLabel(P, c)}${other(c)}`) + o(`cover_down:${c.id}`, `▼ ${circuitLabel(P, c)}${other(c)}`)
    + (click === 'single' ? o(`cover_up_hold:${c.id}`, `▲ trzymaj: ${circuitLabel(P, c)}`) + o(`cover_down_hold:${c.id}`, `▼ trzymaj: ${circuitLabel(P, c)}`) : '')).join('')}</optgroup>`;
  s += `<optgroup label="Wyłącz światła">${o('scope:light:all:', 'Cały dom')}${P.floors.map((f) => o(`scope:light:floor:${f.id}`, `Piętro: ${f.name}`)).join('')}${P.areas.map((a) => o(`scope:light:area:${a.id}`, `Pokój: ${a.name}`)).join('')}</optgroup>`;
  if (sel && !s.includes(`value="${h(sel)}" selected`)) s += o(sel, `(nieznane: ${sel})`);
  return s;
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
}

// ---------- views ----------
function render() {
  document.querySelectorAll('#tabs a').forEach((a) => a.setAttribute('aria-current', a.hash === `#${ui.view}` ? 'page' : 'false'));
  const logic = ui.view === 'logika';
  $('#logic').hidden = !logic;
  const m = $('#main'); m.classList.toggle('tight', logic);
  m.innerHTML = { start: () => W.vStart(ctx), sterowniki: vCabinet, obwody: vCircuits, przyciski: vInputs, logika: vLogicHead, pokoje: vRooms,
    wdrozenie: () => W.vDeploy(ctx), eksport: vExport, ustawienia: () => W.vSettings(ctx) }[ui.view]();
  if (logic) showLogic();
  if (ui.view === 'start') W.discover(ctx);
  if (ui.view === 'wdrozenie') W.onDeployShown(ctx);
  renderDrawer();
}

function vCabinet() {
  const ctrl = ctrlById(P, ui.ctrl);
  const list = P.controllers.map((c) => `<button class="ctrl-card" data-act="pick-ctrl" data-id="${h(c.id)}" aria-pressed="${c.id === ui.ctrl}">
    <b>${h(c.name)}</b><span>${h(profileOf(c).short)} · ${h(c.node)}<br>${P.circuits.filter((x) => x.ctrl === c.id).length} obwodów · ${P.inputs.filter((x) => x.ctrl === c.id && x.kind !== 'unused').length} wejść</span></button>`).join('');
  const head = `<h1>Rozdzielnica</h1><p class="lede">Kliknij zacisk, żeby przypisać obwód albo przycisk. Każda zmiana od razu trafia do plików ESPHome i planu dla Home Assistant w zakładce Eksport.</p>`;
  if (!ctrl) return `${head}<div class="card"><p>Brak sterowników w projekcie.</p><button class="btn primary" data-act="dlg-ctrl">Dodaj sterownik</button></div>`;
  return `${head}<div class="cab"><div class="ctrl-list">${list}<button class="btn" data-act="dlg-ctrl">+ Dodaj sterownik</button></div><div>${module(ctrl)}</div></div>`;
}
function module(ctrl) {
  const prof = profileOf(ctrl); const outs = outputs(ctrl); const sel = ui.sel;
  const term = (kind, id, cls, col, no, nm, ar, g = '') => `<button class="term ${cls}" style="--c:${col}" data-act="sel" data-kind="${kind}" data-id="${id}" aria-pressed="${sel?.kind === kind && sel.id === id}">
    <span class="no">${h(no)}</span><span class="nm">${h(nm)}</span><span class="ar">${h(ar)}</span>${g}</button>`;
  let outHtml = '';
  for (let i = 0; i < outs.length; i++) {
    const o = outs[i];
    const c = P.circuits.find((x) => x.ctrl === ctrl.id && (x.out === o.id || x.out2 === o.id));
    if (prof.pairs && pairMode(ctrl, pairOf(o.id)) === 'cover') {
      if (i % 2) continue;
      outHtml += term('out', o.id, `span2${c ? '' : ' free'}`, c ? TCOL.cover : '', `${o.label} + ${outs[i + 1].label} · roleta`, c ? c.name : 'wolna roleta', c ? areaById(P, c.area)?.name || '—' : '');
      continue;
    }
    if (c && c.out2 === o.id) { outHtml += term('out', c.out, '', TCOL.cover, `${o.label} · ▼`, c.name, areaById(P, c.area)?.name || '—'); continue; }
    outHtml += term('out', o.id, c ? '' : 'free', c ? TCOL[c.type] : '', `${o.label}${c?.type === 'cover' ? ' · ▲' : ''}`, c ? c.name : 'wolne', c ? areaById(P, c.area)?.name || '—' : '');
  }
  const pairs = prof.pairs ? `<div class="pairbar" role="group" aria-label="Pary wyjść w trybie rolety"><span class="rail-label" style="margin:6px 6px 0 0">Pary w trybie rolety:</span>${
    Array.from({ length: 16 }, (_, k) => k + 1).map((p) => `<button data-act="pair" data-p="${p}" aria-pressed="${pairMode(ctrl, p) === 'cover'}" title="OUT ${2 * p - 1} + ${2 * p}">${2 * p - 1}+${2 * p}</button>`).join('')}</div>` : '';
  const ins = inputs(ctrl).map((io) => {
    const inp = P.inputs.find((x) => x.ctrl === ctrl.id && x.ch === io.id);
    if (!inp || inp.kind === 'unused') return term('in', io.id, 'free', '', io.label, 'wolne', '');
    const g = inp.kind === 'button' ? `<span class="g">${['single', 'double', 'hold'].filter((k) => inp[k]).map((k) => `<i>${k === 'hold' ? '⏵' : CLICK[k]}</i>`).join('')}</span>` : '<span class="g"><i>czujnik</i></span>';
    return term('in', io.id, '', TCOL[inp.kind], io.label, inp.name, areaById(P, inp.area)?.name || '—', g);
  }).join('');
  return `<div class="module"><div class="mod-head"><h2>${h(ctrl.name)}</h2><span class="meta">${h(prof.label)} · węzeł ${h(ctrl.node)}</span>
    <span class="grow"></span><button class="btn small" data-act="sel" data-kind="ctrl" data-id="${h(ctrl.id)}">Ustawienia</button></div>
    <div class="rail-label">WYJŚCIA</div>${outs.length ? `<div class="terms">${outHtml}${pairs}</div>` : '<p class="meta">Ta płyta nie ma wyjść przekaźnikowych.</p>'}
    <div class="rail-label">WEJŚCIA</div><div class="terms">${ins}</div>
    <div class="legend"><span style="--c:var(--light)">światło</span><span style="--c:var(--switch)">gniazdo</span><span style="--c:var(--cover)">roleta</span><span style="--c:var(--btn)">przycisk</span><span style="--c:var(--contact)">czujnik</span><span>1× 2× ⏵ = kliknięcie, podwójne, przytrzymanie</span></div></div>`;
}

function renderDrawer() {
  const d = $('#drawer'); const s = ui.sel;
  if (!s || ui.view !== 'sterowniki') { d.hidden = true; return; }
  const ctrl = ctrlById(P, ui.ctrl); if (!ctrl) { d.hidden = true; return; }
  d.hidden = false;
  const close = '<button class="btn small x" data-act="close">Zamknij</button>';
  if (s.kind === 'ctrl') {
    const prof = profileOf(ctrl);
    d.innerHTML = `<h2>Ustawienia sterownika ${close}</h2>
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
    const c = P.circuits.find((x) => x.ctrl === ctrl.id && (x.out === s.id || x.out2 === s.id));
    const coverPair = prof.pairs && pairMode(ctrl, pairOf(s.id)) === 'cover';
    if (!c) {
      d.innerHTML = `<h2>${h(o?.label || s.id)} ${close}</h2><p class="hint">${coverPair ? 'Para wyjść w trybie rolety — bez przypisanej rolety.' : 'Wolne wyjście.'}</p>
        <button class="btn primary" data-act="new-circuit">${coverPair ? 'Dodaj roletę' : 'Dodaj obwód'}</button>`;
      return;
    }
    const types = coverPair ? ['cover'] : prof.pairs ? ['light', 'switch'] : ['light', 'switch', 'cover'];
    const free = outputs(ctrl).filter((x) => x.id !== c.out && !P.circuits.some((y) => y.ctrl === ctrl.id && y.id !== c.id && (y.out === x.id || y.out2 === x.id)));
    d.innerHTML = `<h2><span class="dot" style="--c:${TCOL[c.type]}"></span>${h(c.name)} ${close}</h2>
      <p class="hint">${h(ctrl.name)} · ${h(chLabel(c.out))}${c.type === 'cover' ? ` + ${h(chLabel(c.out2 || ''))}` : ''} · identyfikator ${h(c.id)}</p>
      <div class="f"><span>Rodzaj</span><div class="seg">${types.map((t) => `<button data-act="ctype" data-t="${t}" aria-pressed="${c.type === t}">${TYPE[t]}</button>`).join('')}</div></div>
      <label class="f"><span>Nazwa (bez nazwy pokoju)</span><input type="text" data-c="name" value="${h(c.name)}"></label>
      <label class="f"><span>Pomieszczenie</span><select data-c="area">${areaOptions(c.area)}</select></label>
      <div class="f2"><label class="f"><span>Etykiety</span><input type="text" data-c="labels" value="${h((c.labels || []).join(', '))}"></label>
      <label class="f"><span>Zabezpieczenie</span><input type="text" data-c="fuse" value="${h(c.fuse || '')}" placeholder="np. F12"></label></div>
      ${c.type === 'cover' ? `<div class="f2"><label class="f"><span>Czas otwierania (s)</span><input type="number" min="1" step="0.5" data-c="open_s" value="${h(c.open_s || '')}"></label>
        <label class="f"><span>Czas zamykania (s)</span><input type="number" min="1" step="0.5" data-c="close_s" value="${h(c.close_s || '')}"></label></div>
        <label class="f"><span>Rodzaj osłony</span><select data-c="deviceClass">${[['shutter', 'roleta zewnętrzna'], ['blind', 'żaluzja'], ['curtain', 'zasłona'], ['awning', 'markiza'], ['garage', 'brama garażowa'], ['gate', 'brama wjazdowa']].map(([v, l]) => `<option value="${v}"${(c.deviceClass || 'shutter') === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        ${prof.pairs ? '' : `<label class="f"><span>Wyjście „w dół”</span><select data-c="out2"><option value="">—</option>${free.map((x) => `<option value="${x.id}"${x.id === c.out2 ? ' selected' : ''}>${x.label}</option>`).join('')}</select></label>`}`
    : `<label class="f"><span>Po restarcie sterownika</span><select data-c="restore">${[['RESTORE_DEFAULT_OFF', 'ostatni stan (domyślnie wył.)'], ['ALWAYS_OFF', 'zawsze wyłączone'], ['RESTORE_DEFAULT_ON', 'ostatni stan (domyślnie wł.)']].map(([v, l]) => `<option value="${v}"${(c.restore || 'RESTORE_DEFAULT_OFF') === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>`}
      <p class="hint">Sterowany z: ${h(P.inputs.filter((i) => ['single', 'double', 'hold'].some((k) => (i[k] || '').split(':')[1] === c.id)).map((i) => `${i.name} (${short(ctrlById(P, i.ctrl))} ${chLabel(i.ch)})`).join(', ') || 'żaden przycisk')}</p>
      <button class="btn danger" data-act="del-circuit">Usuń obwód</button>`;
    return;
  }
  const io = inputs(ctrl).find((x) => x.id === s.id);
  const inp = P.inputs.find((x) => x.ctrl === ctrl.id && x.ch === s.id) || { ctrl: ctrl.id, ch: s.id, kind: 'unused' };
  const rules = rulesCache();
  d.innerHTML = `<h2>${h(io?.label || s.id)} ${close}</h2>
    <div class="f"><span>Co jest podłączone</span><div class="seg">${['button', 'contact', 'unused'].map((k) => `<button data-act="ikind" data-k="${k}" aria-pressed="${inp.kind === k}">${KIND[k]}</button>`).join('')}</div></div>
    ${inp.kind === 'unused' ? '<p class="hint">Wejście pojawi się w HA jako wyłączona encja diagnostyczna.</p>' : `
    <label class="f"><span>Nazwa</span><input type="text" data-i="name" value="${h(inp.name || '')}"></label>
    <label class="f"><span>Pomieszczenie</span><select data-i="area">${areaOptions(inp.area)}</select></label>
    ${inp.kind === 'contact' ? `<label class="f"><span>Rodzaj czujnika</span><select data-i="deviceClass">${[['opening', 'otwarcie'], ['door', 'drzwi'], ['window', 'okno'], ['garage_door', 'brama garażowa'], ['motion', 'ruch'], ['moisture', 'zalanie'], ['smoke', 'dym']].map(([v, l]) => `<option value="${v}"${(inp.deviceClass || 'opening') === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>` : `
    ${['single', 'double', 'hold'].map((k) => `<label class="f"><span>${k === 'single' ? 'Kliknięcie' : k === 'double' ? 'Podwójne kliknięcie' : 'Przytrzymanie'} ${placeTag(rules, inp, k)}</span><select data-i="${k}">${actionOptions(inp, k, inp[k] || '')}</select></label>`).join('')}
    <div class="f"><span>Gdy Home Assistant działa</span><div class="seg"><button data-act="imode" data-m="local" aria-pressed="${inp.mode !== 'ha_first'}">sterownik działa sam</button><button data-act="imode" data-m="ha_first" aria-pressed="${inp.mode === 'ha_first'}">decyduje HA</button></div></div>
    <p class="hint">„Decyduje HA”: przycisk wysyła zdarzenie, a sterownik przełącza wyjście sam tylko wtedy, gdy HA jest niedostępny.</p>
    <label class="check"><input type="checkbox" data-i="toHA"${inp.toHA !== false ? ' checked' : ''}> Wysyłaj kliknięcia do HA jako encję zdarzeń</label>`}`}`;
}

function vCircuits() {
  const rows = P.circuits.filter((c) => (!ui.fCtrl || c.ctrl === ui.fCtrl) && (!ui.fArea || c.area === ui.fArea)
    && (!ui.q || `${c.name} ${areaById(P, c.area)?.name} ${(c.labels || []).join(' ')} ${c.fuse}`.toLowerCase().includes(ui.q.toLowerCase())));
  return `<h1>Obwody</h1><p class="lede">Jeden wiersz to jeden obwód w rozdzielnicy. Nazwę piszesz bez pokoju — pokój przypisuje go do obszaru w Home Assistant.</p>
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
  const sel = (r, k) => (r.inp.kind === 'button' ? `<select data-iid="${h(r.ctrl.id)}:${h(r.io.id)}" data-k="${k}">${actionOptions(r.inp, k, r.inp[k] || '')}</select>${placeTag(rules, r.inp, k)}` : '');
  return `<h1>Przyciski i wejścia</h1><p class="lede">Macierz: które wejście co robi przy kliknięciu, podwójnym kliknięciu i przytrzymaniu. Zielone reguły działają na sterowniku bez Home Assistant; żółte obejmują kilka sterowników i idą przez HA.</p>
  <div class="filters"><select data-ui="fCtrl"><option value="">Wszystkie sterowniki</option>${P.controllers.map((c) => `<option value="${h(c.id)}"${ui.fCtrl === c.id ? ' selected' : ''}>${h(c.name)}</option>`).join('')}</select>
  <label class="check"><input type="checkbox" data-ui="unused"${ui.unused ? ' checked' : ''}> pokaż wolne wejścia</label></div>
  <div class="card scroll"><table class="stack"><thead><tr><th>Wejście</th><th>Nazwa</th><th>Pokój</th><th>Rodzaj</th><th>Kliknięcie</th><th>Podwójne</th><th>Przytrzymanie</th><th>Gdy HA działa</th></tr></thead><tbody>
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
  return `<h1>Piętra i pokoje</h1><p class="lede">Z tej listy powstają piętra i obszary w Home Assistant, a w ESPHome każdy obwód dostaje swój pokój. Ustal je przed pierwszą adopcją sterowników — HA przyjmuje pokój z firmware tylko przy pierwszym dodaniu.</p>
  <div class="floors">${P.floors.map((f) => `<div class="card"><div class="fl-head"><input type="text" data-floor="${h(f.id)}" data-k="name" value="${h(f.name)}" aria-label="Nazwa piętra" style="font-weight:700">
    <input type="number" data-floor="${h(f.id)}" data-k="level" value="${h(f.level ?? 0)}" aria-label="Poziom" style="max-width:76px"></div>
    ${P.areas.filter((a) => a.floor === f.id).map((a) => `<div class="area"><input type="text" data-area="${h(a.id)}" data-k="name" value="${h(a.name)}" aria-label="Nazwa pokoju"><span class="cnt">${count(a.id)}</span>
      <button class="btn small ghost" data-act="del-area" data-id="${h(a.id)}" aria-label="Usuń ${h(a.name)}">Usuń</button></div>`).join('')}
    <form class="row" data-form="add-area" data-floor="${h(f.id)}" style="margin-top:10px"><input type="text" name="n" placeholder="Nowy pokój" class="grow"><button class="btn small">Dodaj</button></form>
    ${P.areas.some((a) => a.floor === f.id) ? '' : `<button class="btn small danger" data-act="del-floor" data-id="${h(f.id)}" style="margin-top:8px">Usuń piętro</button>`}</div>`).join('')}
  <form class="card" data-form="add-floor"><h2>Nowe piętro</h2><div class="row"><input type="text" name="n" placeholder="np. Poddasze" class="grow"><button class="btn">Dodaj</button></div></form></div>`;
}

function vLogicHead() {
  return `<h1>Logika z klocków</h1><p class="lede" style="margin-bottom:0">Ułóż regułę z klocków „Kiedy” i akcji. Narzędzie samo decyduje, gdzie ją uruchomić: na sterowniku (działa bez HA), gdy wszystko jest na jednym sterowniku, albo w Home Assistant, gdy reguła obejmuje kilka sterowników. Proste przypisania przycisków ustawiasz w zakładce Przyciski.</p>`;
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
  return `<h1>Eksport</h1><p class="lede">Gotowe pliki do skopiowania. Każdy sterownik ma jeden plik ESPHome z obszarami, urządzeniami podrzędnymi, zdarzeniami przycisków i lokalną logiką; reguły obejmujące kilka sterowników trafiają do automatyzacji HA.</p>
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
  P.ruleIR = r.rules; P.workspace = Blockly.serialization.workspaces.save(ws); blockProblems = r.problems;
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
    <p class="hint">Oprócz reguł z klocków: ${bind.length} przypisań z tabeli Przyciski (${bind.filter((r) => r.place.where === 'local').length} lokalnie).</p>${prev}`;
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
  const v = location.hash.slice(1); ui.view = VIEWS.includes(v) ? v : (firstRun ? 'start' : 'sterowniki');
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
function onClick(e) {
  const b = e.target.closest('[data-act]'); if (!b) return;
  const a = b.dataset.act; const ctrl = ctrlById(P, ui.ctrl);
  if (W.onClick(ctx, b)) return;
  switch (a) {
    case 'mode': return setMode(document.body.classList.contains('simple'));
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
      const coverPair = profileOf(ctrl).pairs && pairMode(ctrl, pairOf(ui.sel.id)) === 'cover';
      newCircuit(ctrl, ui.sel.id, coverPair ? 'cover' : 'light');
    });
    case 'ctype': return mutate(() => {
      const c = P.circuits.find((x) => x.ctrl === ctrl.id && (x.out === ui.sel.id || x.out2 === ui.sel.id));
      c.type = b.dataset.t; if (c.type === 'cover') { c.open_s ||= 20; c.close_s ||= 20; } else delete c.out2;
    });
    case 'del-circuit': return mutate(() => { P.circuits = P.circuits.filter((x) => !(x.ctrl === ctrl.id && (x.out === ui.sel.id || x.out2 === ui.sel.id))); ui.sel = null; toast('Usunięto obwód — „Cofnij” przywróci'); });
    case 'ikind': return mutate(() => { inputRec(`${ui.ctrl}:${ui.sel.id}`).kind = b.dataset.k; });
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
    case 'rule': { ui.rule = b.dataset.id; const blk = ws?.getBlockById(b.dataset.block); if (blk) { blk.select(); ws.centerOnBlock(blk.id); } return renderRules(); }
    case 'dlg-import': return dialog(`<h2>Wczytaj projekt</h2><p class="hint">Wklej JSON skopiowany przyciskiem „Kopiuj projekt”.</p><textarea name="j" required></textarea>`, (fd) => {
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
  document.querySelector('.menu').insertAdjacentHTML('afterbegin', `<button class="btn ghost" id="mode" data-act="mode" aria-pressed="false"></button><button class="btn ghost" data-act="undo" title="Ctrl+Z">Cofnij</button>`);
  let adv = false; try { adv = localStorage.getItem(MODE_KEY) === 'adv'; } catch { /* ignore */ }
  setMode(adv);
  if (server.on) document.body.classList.add('server');
  document.addEventListener('click', onClick);
  document.addEventListener('change', onChange);
  document.addEventListener('submit', onSubmit);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.target.closest('input,textarea,#bk')) { e.preventDefault(); undo(); }
    if (e.key === 'Escape' && ui.sel && !$('#dlg').open) { ui.sel = null; render(); }
  });
  window.addEventListener('hashchange', route);
  window.addEventListener('resize', () => { if (ws && ui.view === 'logika') Blockly.svgResize(ws); });
  stats(); route();
})();
