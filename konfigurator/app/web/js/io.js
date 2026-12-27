// Input/output programming helpers: icons, action descriptions, links between terminals and the action picker.
import { circuitById, areaById, ctrlById } from './gen.js';

// One stroke family (24px grid, 1.75 stroke, round caps) so every icon reads as the same set.
const P_ = {
  light: '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2V16h5v-.1c0-.8.4-1.5 1-2A6 6 0 0 0 12 3Z"/>',
  switch: '<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M10 10v3M14 10v3"/>',
  cover: '<path d="M4 4h16M5 4v14M19 4v14M5 8h14M5 12h14M5 16h14"/><path d="M12 16v4"/>',
  button: '<rect x="5" y="5" width="14" height="14" rx="3"/><circle cx="12" cy="12" r="2.5"/>',
  contact: '<path d="M4 12h5M15 12h5"/><path d="m9 12 5-4"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/>',
  up: '<path d="m6 15 6-6 6 6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  single: '<circle cx="12" cy="12" r="3.5"/>',
  double: '<circle cx="8" cy="12" r="3"/><circle cx="16" cy="12" r="3"/>',
  hold: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/>',
  point: '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
  off: '<path d="M12 3v8"/><path d="M6.6 6.6a8 8 0 1 0 10.8 0"/>',
  ha: '<path d="M4 11.5 12 4l8 7.5V20H4z"/><path d="M10 20v-5h4v5"/>',
  none: '<circle cx="12" cy="12" r="8"/><path d="m6.5 17.5 11-11"/>',
  x: '<path d="m6 6 12 12M18 6 6 18"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7L12 6.3"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  menu: '<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>',
};
export const icon = (name, cls = '') => `<svg class="i${cls ? ` ${cls}` : ''}" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${P_[name] || ''}</svg>`;

export const GESTURES = [['single', 'Kliknięcie'], ['double', 'Podwójne kliknięcie'], ['hold', 'Przytrzymanie']];
export const GESTURE_SHORT = { single: 'klik', double: '2× klik', hold: 'trzymaj' };

// ---------------------------------------------------------------- readable HA input states (home overview)
// HA event entities report the last press as a raw timestamp and binary
// sensors as on/off. The overview must show Polish labels, never the raw
// value: buttons -> press kind (when the entity reports it) + local time,
// opening sensors -> otwarte/zamknięte, other contacts -> aktywny/nieaktywny.
export const CLICK_PL = { single: 'pojedyncze', double: 'podwójne', hold: 'przytrzymanie' };
const OPENING_CLASSES = new Set(['opening', 'door', 'window', 'garage_door']);

export function formatLocalDateTime(state) {
  const d = new Date(state);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString('pl-PL', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function pressKindOf(b) {
  const fromEntities = (b.entities || []).find((e) => e.entity_id === b.entity_id);
  const raw = b.event_type || b.attributes?.event_type || fromEntities?.event_type
    || fromEntities?.attributes?.event_type || null;
  if (raw && CLICK_PL[raw]) return raw;
  return CLICK_PL[b.state] ? b.state : null;
}

/** Polish, readable state of one HA input binding. inp: {kind, deviceClass}; b: binding or null. */
export function describeInputState(inp, b) {
  if (!b) return { text: 'brak danych z HA', cls: 'unknown' };
  if (!b.entity_id) return { text: 'brak encji w HA', cls: 'unknown' };
  if (!b.available || b.state === 'unavailable') return { text: 'niedostępna', cls: 'unavailable' };
  if (b.state == null || b.state === '') return { text: '—', cls: 'unknown' };
  const st = String(b.state);
  if (inp?.kind === 'contact') {
    if (OPENING_CLASSES.has(inp.deviceClass || 'opening')) {
      if (st === 'on') return { text: 'otwarte', cls: 'known' };
      if (st === 'off') return { text: 'zamknięte', cls: 'known' };
    } else {
      if (st === 'on') return { text: 'aktywny', cls: 'known' };
      if (st === 'off') return { text: 'nieaktywny', cls: 'known' };
    }
    return { text: st, cls: 'known' };
  }
  if (inp?.kind === 'button') {
    const at = formatLocalDateTime(st);
    const kind = pressKindOf(b);
    if (kind) return { text: `${CLICK_PL[kind]} naciśnięcie${at ? ` · ${at}` : ''}`, cls: 'known' };
    if (at) return { text: `naciśnięcie · ${at}`, cls: 'known' };
    if (st === 'on') return { text: 'naciśnięty', cls: 'known' };
    if (st === 'off') return { text: 'nie naciśnięty', cls: 'known' };
    return { text: st, cls: 'known' };
  }
  return { text: st, cls: 'known' };
}

// Human description of an action value ("toggle:r1_o03", "cover_up_hold:...", "scope:light:area:salon", "ha", "").
export function describe(P, v) {
  if (!v) return { icon: 'none', text: 'Nic', sub: '' };
  if (v === 'ha') return { icon: 'ha', text: 'Tylko zdarzenie w HA', sub: 'automatyzacja w Home Assistant' };
  const [kind, a, b, c] = v.split(':');
  if (kind === 'scope') {
    const where = b === 'all' ? 'cały dom' : b === 'floor' ? `piętro ${P.floors.find((f) => f.id === c)?.name || c}` : `pokój ${areaById(P, c)?.name || c}`;
    return { icon: 'off', text: `Zgaś: ${where}`, sub: 'wszystkie światła' };
  }
  const circ = circuitById(P, a);
  if (!circ) return { icon: 'none', text: 'Nieznany obwód', sub: v };
  const room = areaById(P, circ.area)?.name || 'bez pokoju';
  const ctrl = ctrlById(P, circ.ctrl);
  const sub = `${room} · ${ctrl?.name.split(' ').pop() || ''}`;
  const verb = { toggle: '', cover_up: 'otwórz', cover_down: 'zamknij', cover_up_hold: 'w górę, póki trzymasz', cover_down_hold: 'w dół, póki trzymasz' }[kind] ?? '';
  return { icon: circ.type, dir: kind.startsWith('cover_up') ? 'up' : kind.startsWith('cover_down') ? 'down' : '', text: verb ? `${circ.name}: ${verb}` : circ.name, sub };
}

// Circuit id an action points at (null for scopes / HA / nothing).
export const targetOf = (v) => (v && /^(toggle|cover_)/.test(v) ? v.split(':')[1] : null);

// links[inputKey] = [{cid, gesture}], back[cid] = [{key, gesture}]
export function linkMap(P) {
  const links = {}; const back = {};
  for (const i of P.inputs) {
    if (i.kind !== 'button') continue;
    const key = `${i.ctrl}:${i.ch}`;
    for (const [g] of GESTURES) {
      const cid = targetOf(i[g]); if (!cid) continue;
      (links[key] ||= []).push({ cid, gesture: g });
      (back[cid] ||= []).push({ key, gesture: g });
    }
  }
  return { links, back };
}

// ---------------------------------------------------------------- action picker (popover with search)
let open = null;
export function closePicker() { if (open) { open.el.remove(); document.removeEventListener('pointerdown', open.outside, true); open.anchor?.focus(); open = null; } }
export const pickerOpen = () => !!open;

/** options: { P, inp, gesture, current, canPoint, onPick(value), onPoint() } */
export function openPicker(anchor, o) {
  closePicker();
  const { P, inp, gesture } = o; const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const room = inp.area; const floor = areaById(P, room)?.floor;
  const items = [];
  const add = (group, value, d, extra = '') => items.push({ group, value, d, search: `${d.text} ${d.sub} ${extra}`.toLowerCase() });
  add('Szybko', '', describe(P, ''));
  if (room) add('Szybko', `scope:light:area:${room}`, describe(P, `scope:light:area:${room}`));
  if (floor) add('Szybko', `scope:light:floor:${floor}`, describe(P, `scope:light:floor:${floor}`));
  add('Szybko', 'scope:light:all:', describe(P, 'scope:light:all:'));
  add('Szybko', 'ha', describe(P, 'ha'));
  const areas = [...P.areas].sort((x, y) => (y.id === room) - (x.id === room) || (areaById(P, y.id)?.floor === floor) - (areaById(P, x.id)?.floor === floor));
  const groups = [...areas.map((a) => [a.id, a.name]), ['', 'Bez pokoju']];
  for (const [aid, aname] of groups) {
    for (const c of P.circuits.filter((x) => (x.area || '') === aid)) {
      if (c.type === 'cover') {
        const opts = gesture === 'single' ? ['cover_up_hold', 'cover_down_hold', 'cover_up', 'cover_down'] : ['cover_up', 'cover_down'];
        for (const k of opts) add(aname, `${k}:${c.id}`, describe(P, `${k}:${c.id}`), aname);
      } else add(aname, `toggle:${c.id}`, describe(P, `toggle:${c.id}`), aname);
    }
  }
  const el = document.createElement('div');
  el.className = 'picker'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', 'Wybierz akcję');
  el.innerHTML = `<div class="pk-head">${icon('search')}<input type="text" placeholder="Szukaj obwodu lub pokoju…" aria-label="Szukaj" aria-controls="pk-list" aria-autocomplete="list" role="combobox" aria-expanded="true"></div>
    ${o.canPoint ? `<button class="pk-point" type="button">${icon('point')}<span><b>Wskaż na rozdzielnicy</b><small>kliknij zacisk wyjścia</small></span></button>` : ''}
    <div class="pk-list" id="pk-list" role="listbox"></div>`;
  document.body.append(el);
  const input = el.querySelector('input'); const list = el.querySelector('.pk-list');
  let shown = []; let active = 0;
  const render = () => {
    const q = input.value.trim().toLowerCase();
    shown = items.filter((it) => !q || q.split(/\s+/).every((w) => it.search.includes(w)));
    active = Math.max(0, shown.findIndex((it) => it.value === (o.current || ''))); if (q) active = 0;
    let last = null; let html = '';
    shown.forEach((it, i) => {
      if (it.group !== last) { html += `<div class="pk-group" role="presentation">${esc(it.group)}</div>`; last = it.group; }
      html += `<div class="pk-opt${it.value === (o.current || '') ? ' cur' : ''}" role="option" id="pk-${i}" data-i="${i}" aria-selected="${i === active}">
        <span class="pk-ic t-${it.d.icon}">${icon(it.d.icon)}${it.d.dir ? icon(it.d.dir, 'dir') : ''}</span><span class="pk-tx"><b>${esc(it.d.text)}</b>${it.d.sub ? `<small>${esc(it.d.sub)}</small>` : ''}</span></div>`;
    });
    list.innerHTML = html || '<p class="pk-empty">Nic nie pasuje. Obwody dodasz, klikając wolne wyjście na rozdzielnicy.</p>';
    sync();
  };
  const sync = () => {
    list.querySelectorAll('.pk-opt').forEach((n) => n.setAttribute('aria-selected', String(Number(n.dataset.i) === active)));
    input.setAttribute('aria-activedescendant', shown.length ? `pk-${active}` : '');
    list.querySelector(`#pk-${active}`)?.scrollIntoView({ block: 'nearest' });
  };
  const pick = (i) => { const it = shown[i]; if (!it) return; closePicker(); o.onPick(it.value); };
  input.addEventListener('input', render);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(shown.length - 1, active + 1); sync(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(0, active - 1); sync(); }
    else if (e.key === 'Enter') { e.preventDefault(); pick(active); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePicker(); }
    else if (e.key === 'Tab') closePicker();
  });
  list.addEventListener('click', (e) => { const n = e.target.closest('.pk-opt'); if (n) pick(Number(n.dataset.i)); });
  list.addEventListener('pointermove', (e) => { const n = e.target.closest('.pk-opt'); if (n && Number(n.dataset.i) !== active) { active = Number(n.dataset.i); sync(); } });
  el.querySelector('.pk-point')?.addEventListener('click', () => { closePicker(); o.onPoint(); });
  // place under the anchor, flip up when there is no room, stay inside the viewport
  const r = anchor.getBoundingClientRect(); const w = Math.min(400, innerWidth - 16);
  el.style.width = `${w}px`; el.style.left = `${Math.max(8, Math.min(r.left, innerWidth - w - 8))}px`;
  const below = innerHeight - r.bottom - 12; const above = r.top - 12;
  const h = Math.min(460, Math.max(below, above));
  el.style.maxHeight = `${h}px`;
  if (below >= Math.min(320, above)) el.style.top = `${r.bottom + 6}px`; else el.style.bottom = `${innerHeight - r.top + 6}px`;
  const outside = (e) => { if (!el.contains(e.target) && !anchor.contains(e.target)) closePicker(); };
  document.addEventListener('pointerdown', outside, true);
  open = { el, anchor, outside };
  render(); input.focus();
}
