// Project model: sample house, wizard layout and small helpers. Plain data, serialisable to JSON.
import { outputs, inputs, profileOf, slug } from './gen.js';
export const SCHEMA = 1;

export function emptyProject() {
  return { schema: SCHEMA, name: 'Nowy dom', settings: { esphomeMin: '2026.11.0', timezone: 'Europe/Warsaw', timing: { click: 0.4, gap: 0.3, hold: 0.7 } },
    floors: [{ id: 'parter', name: 'Parter', level: 0 }], areas: [], controllers: [], circuits: [], inputs: [], ruleIR: [], workspace: null };
}

const L = (ctrl, n, name, area, extra = {}) => ({ id: `${ctrl}_o${String(n).padStart(2, '0')}`, ctrl, type: 'light', out: `out_${String(n).padStart(2, '0')}`, name, area, labels: ['oświetlenie'], ...extra });
const S = (ctrl, n, name, area, extra = {}) => ({ ...L(ctrl, n, name, area), type: 'switch', labels: ['gniazda'], ...extra });
const C = (ctrl, n, name, area, open_s, close_s, fuse) => ({ id: `${ctrl}_o${String(n).padStart(2, '0')}`, ctrl, type: 'cover', out: `out_${String(n).padStart(2, '0')}`,
  out2: `out_${String(n + 1).padStart(2, '0')}`, name, area, labels: ['rolety'], open_s, close_s, fuse });
const I = (ctrl, n, name, area, b = {}) => ({ ctrl, ch: `in_${String(n).padStart(2, '0')}`, kind: 'button', name, area, mode: 'local', toHA: true, single: '', double: '', hold: '', ...b });

export function sampleProject() {
  return {
    schema: SCHEMA, name: 'Dom pod Lipą', settings: { esphomeMin: '2026.11.0', timezone: 'Europe/Warsaw', timing: { click: 0.4, gap: 0.3, hold: 0.7 } },
    floors: [{ id: 'parter', name: 'Parter', level: 0 }, { id: 'poddasze', name: 'Poddasze', level: 1 }],
    areas: [
      { id: 'hol', name: 'Hol', floor: 'parter' }, { id: 'salon', name: 'Salon', floor: 'parter' },
      { id: 'kuchnia', name: 'Kuchnia', floor: 'parter' }, { id: 'gabinet', name: 'Gabinet', floor: 'parter' },
      { id: 'garaz', name: 'Garaż', floor: 'parter' }, { id: 'rozdzielnia', name: 'Rozdzielnia', floor: 'parter' },
      { id: 'sypialnia', name: 'Sypialnia', floor: 'poddasze' }, { id: 'pokoj_dziecka', name: 'Pokój dziecka', floor: 'poddasze' },
      { id: 'lazienka', name: 'Łazienka', floor: 'poddasze' }, { id: 'korytarz', name: 'Korytarz', floor: 'poddasze' },
    ],
    controllers: [
      { id: 'r1', node: 'boneio-r1', name: 'Rozdzielnica R1', profile: 'boneio-gen1-v07', area: 'rozdzielnia', web: true, address: '',
        pairs: { 13: 'cover', 14: 'cover', 15: 'cover', 16: 'cover' } },
      { id: 'r2', node: 'boneio-r2', name: 'Rozdzielnica R2', profile: 'boneio-8x10a-gen2', area: 'rozdzielnia', web: true, address: '' },
    ],
    circuits: [
      L('r1', 1, 'Sufit', 'hol', { fuse: 'F11' }), L('r1', 2, 'Kinkiety', 'hol', { fuse: 'F11' }),
      L('r1', 3, 'Sufit', 'salon', { fuse: 'F12' }), L('r1', 4, 'Listwa LED', 'salon', { fuse: 'F12' }), L('r1', 5, 'Lampa nad stołem', 'salon', { fuse: 'F12' }),
      L('r1', 6, 'Sufit', 'kuchnia', { fuse: 'F13' }), L('r1', 7, 'Blat', 'kuchnia', { fuse: 'F13' }),
      L('r1', 8, 'Sufit', 'gabinet', { fuse: 'F14' }), L('r1', 9, 'Sufit', 'garaz', { fuse: 'F15' }),
      L('r1', 10, 'Elewacja', 'hol', { fuse: 'F16', labels: ['oświetlenie', 'zewnętrzne'] }),
      S('r1', 11, 'Gniazdo tarasowe', 'salon', { fuse: 'F17' }),
      C('r1', 25, 'Okno tarasowe', 'salon', 32, 30, 'F20'), C('r1', 27, 'Okno boczne', 'salon', 24, 22, 'F20'),
      C('r1', 29, 'Okno', 'kuchnia', 24, 22, 'F20'), C('r1', 31, 'Okno', 'gabinet', 24, 22, 'F20'),
      L('r2', 1, 'Sufit', 'sypialnia', { fuse: 'F31' }), L('r2', 2, 'Kinkiety', 'sypialnia', { fuse: 'F31' }),
      L('r2', 3, 'Sufit', 'pokoj_dziecka', { fuse: 'F32' }), L('r2', 4, 'Sufit', 'lazienka', { fuse: 'F33' }),
      L('r2', 5, 'Lustro', 'lazienka', { fuse: 'F33' }), S('r2', 6, 'Wentylator', 'lazienka', { fuse: 'F33', labels: ['wentylacja'] }),
      L('r2', 7, 'Sufit', 'korytarz', { fuse: 'F34' }),
    ],
    inputs: [
      I('r1', 1, 'Hol przy drzwiach', 'hol', { single: 'toggle:r1_o01', double: 'toggle:r1_o02', hold: 'scope:light:all:' }),
      I('r1', 2, 'Salon wejście', 'salon', { single: 'toggle:r1_o03', double: 'toggle:r1_o04', hold: 'scope:light:area:salon' }),
      I('r1', 3, 'Salon stół', 'salon', { single: 'toggle:r1_o05' }),
      I('r1', 4, 'Kuchnia', 'kuchnia', { single: 'toggle:r1_o06', double: 'toggle:r1_o07' }),
      I('r1', 5, 'Gabinet', 'gabinet', { single: 'toggle:r1_o08', mode: 'ha_first' }),
      I('r1', 6, 'Garaż', 'garaz', { single: 'toggle:r1_o09' }),
      I('r1', 7, 'Schody dół', 'hol', { single: 'toggle:r2_o07' }),
      I('r1', 8, 'Wyjście z domu', 'hol', { single: '', hold: 'scope:light:all:', toHA: true }),
      I('r1', 25, 'Okno tarasowe ▲', 'salon', { single: 'cover_up_hold:r1_o25' }),
      I('r1', 26, 'Okno tarasowe ▼', 'salon', { single: 'cover_down_hold:r1_o25' }),
      I('r1', 27, 'Okno boczne', 'salon', { single: 'cover_up:r1_o27', double: 'cover_down:r1_o27' }),
      I('r1', 29, 'Okno kuchnia', 'kuchnia', { single: 'cover_up:r1_o29', double: 'cover_down:r1_o29' }),
      { ctrl: 'r1', ch: 'in_32', kind: 'contact', name: 'Brama garażowa', area: 'garaz', deviceClass: 'garage_door' },
      I('r2', 1, 'Sypialnia drzwi', 'sypialnia', { single: 'toggle:r2_o01', double: 'toggle:r2_o02', hold: 'scope:light:floor:poddasze' }),
      I('r2', 2, 'Sypialnia łóżko', 'sypialnia', { single: 'toggle:r2_o02', double: 'scope:light:all:' }),
      I('r2', 3, 'Pokój dziecka', 'pokoj_dziecka', { single: 'toggle:r2_o03' }),
      I('r2', 4, 'Łazienka', 'lazienka', { single: 'toggle:r2_o04', double: 'toggle:r2_o05' }),
      I('r2', 5, 'Korytarz', 'korytarz', { single: 'toggle:r2_o07' }),
    ],
    ruleIR: [
      { id: 'r_wentylacja_on', title: 'Wentylator rusza ze światłem w łazience', trigger: { type: 'state', circuit: 'r2_o04', to: 'on' },
        body: [{ do: 'on', circuit: 'r2_o06' }] },
      { id: 'r_wentylacja_off', title: 'Wentylator chodzi jeszcze 2 minuty', trigger: { type: 'state', circuit: 'r2_o04', to: 'off' },
        body: [{ do: 'delay', s: 120 }, { do: 'if', cond: { type: 'is', circuit: 'r2_o04', state: 'off' }, then: [{ do: 'off', circuit: 'r2_o06' }], else: [] }] },
      { id: 'r_wieczor', title: 'Wieczorem rolety w dół', trigger: { type: 'time', h: 22, m: 30 },
        body: [{ do: 'scope', domain: 'cover', cmd: 'close', scope: { kind: 'floor', id: 'parter' } }] },
      { id: 'r_noc', title: 'Dobranoc z sypialni', trigger: { type: 'button', ctrl: 'r2', ch: 'in_02', click: 'hold' },
        body: [{ do: 'scope', domain: 'light', cmd: 'off', scope: { kind: 'floor', id: 'parter' } }, { do: 'off', circuit: 'r2_o07' }] },
    ],
    workspace: null,
  };
}

// Three-way merge of a browser project with the newer server project (e.g.
// labels saved from a phone while the laptop edited). `base` is the last
// version both sides shared. Local unsaved changes win generally, but fields
// that carry a saved label (circuit name/room/labelSync) take the server
// value on a double change — a stale laptop autosave must never overwrite a
// label already saved on the server. Returns { project, tookLabels, conflicts }.
export function mergeProjectVersions(base, local, remote) {
  const B = base || {}; const R = remote || {};
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const eq = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
    || (a === undefined && b === undefined);
  const conflicts = []; const tookLabels = [];
  const labelFields = ['name', 'area', 'labelSync', 'unassigned', 'ha_device_id'];

  function mergeRecord(b, l, r, fields, isLabelRecord, labelOf) {
    const m = { ...clone(l) };
    for (const f of new Set([...Object.keys(b || {}), ...Object.keys(l), ...Object.keys(r || {})])) {
      if (!r || eq(r[f], b?.[f])) continue; // server did not change it
      if (eq(l[f], b?.[f])) { // only the server changed it
        if (r[f] === undefined) delete m[f]; else m[f] = clone(r[f]);
        if (isLabelRecord && fields.includes(f)) tookLabels.push(labelOf(r));
        continue;
      }
      if (eq(l[f], r[f])) continue; // both made the same change
      if (fields.includes(f)) { // both changed a label-carrying field: server wins
        if (r[f] === undefined) delete m[f]; else m[f] = clone(r[f]);
        conflicts.push(`„${labelOf(l) || l.id || '?'}”: zmieniono ${f} i tu, i na serwerze — zachowano wartość z serwera`);
        if (isLabelRecord) tookLabels.push(labelOf(r));
      }
      // otherwise keep the local unsaved change
    }
    return m;
  }

  const merged = clone(local) || {};
  const byId = (arr) => new Map((arr || []).filter((x) => x && x.id).map((x) => [x.id, x]));

  // Circuits: label fields merge field-wise; remote additions are taken.
  const bCirc = byId(B.circuits); const rCirc = byId(R.circuits);
  const circuits = [];
  for (const lc of local?.circuits || []) {
    const rc = rCirc.get(lc.id); const bc = bCirc.get(lc.id);
    if (!rc) {
      if (!bc || !eq(lc, bc)) circuits.push(clone(lc)); // locally added, or changed where server deleted
      continue; // unchanged locally and deleted on server -> drop
    }
    circuits.push(mergeRecord(bc, lc, rc, labelFields, true, (c) => c.name));
  }
  for (const rc of R.circuits || []) {
    if (!(local?.circuits || []).some((c) => c.id === rc.id) && !bCirc.has(rc.id)) {
      circuits.push(clone(rc));
      tookLabels.push(rc.name);
    }
  }
  merged.circuits = circuits;

  // Floors/areas: same record merge (name/floor/ha_id follow the server on conflict).
  for (const key of ['floors', 'areas']) {
    const bMap = byId(B[key]); const rMap = byId(R[key]);
    const rows = [];
    for (const l of local?.[key] || []) {
      const r = rMap.get(l.id); const b = bMap.get(l.id);
      if (!r) { if (!b || !eq(l, b)) rows.push(clone(l)); continue; }
      rows.push(mergeRecord(b, l, r, ['name', 'floor', 'ha_id'], false, () => l.name));
    }
    for (const r of R[key] || []) if (!bMap.has(r.id) && !(local?.[key] || []).some((x) => x.id === r.id)) rows.push(clone(r));
    merged[key] = rows;
  }

  // Everything else: take the server value only when untouched locally.
  for (const key of ['name', 'settings', 'controllers', 'inputs', 'ruleIR', 'keys', 'workspace']) {
    if (eq(R[key], B[key]) || eq(R[key], local?.[key])) continue;
    if (eq(local?.[key], B[key])) merged[key] = clone(R[key]);
    else conflicts.push(`Sekcja „${key}” zmieniła się i tu, i na serwerze — zachowano niezapisane zmiany`);
  }
  merged._version = R._version ?? local?._version ?? 0;
  return { project: merged, tookLabels: [...new Set(tookLabels.filter(Boolean))], conflicts };
}

// Undo helper: overlay onto a restored snapshot the circuit labels that the
// current project carries from the server (e.g. saved from a phone after the
// snapshot was taken). A server-saved label carries a labelSync stamp that a
// purely local rename leaves untouched, so a differing stamp identifies
// those labels; undoing a local edit (same stamp in snapshot and current
// project) is unaffected. Returns { project, preserved } with label names.
export function preserveServerLabels(restored, current) {
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const eq = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
    || (a === undefined && b === undefined);
  const labelFields = ['name', 'area', 'labelSync', 'unassigned', 'ha_device_id'];
  const project = clone(restored) || {};
  const preserved = [];
  const currentById = new Map((current?.circuits || []).filter((x) => x && x.id).map((x) => [x.id, x]));
  for (const circ of project.circuits || []) {
    const cur = currentById.get(circ.id);
    if (!cur || !cur.labelSync || typeof cur.labelSync !== 'object') continue;
    if (eq(cur.labelSync, circ.labelSync)) continue;
    for (const f of labelFields) {
      if (cur[f] === undefined) delete circ[f]; else circ[f] = clone(cur[f]);
    }
    preserved.push(cur.name || circ.name);
    if (cur.area) {
      const area = (current.areas || []).find((a) => a && a.id === cur.area);
      if (area) {
        project.areas ||= [];
        const i = project.areas.findIndex((a) => a && a.id === area.id);
        if (i >= 0) project.areas[i] = clone(area); else project.areas.push(clone(area));
        if (area.floor && !(project.floors || []).some((f) => f && f.id === area.floor)) {
          const fl = (current.floors || []).find((f) => f && f.id === area.floor);
          if (fl) (project.floors ||= []).push(clone(fl));
        }
      }
    }
  }
  return { project, preserved: [...new Set(preserved.filter(Boolean))] };
}

export const ROOM_PRESETS = {
  Parter: ['Hol', 'Salon', 'Kuchnia', 'Jadalnia', 'Gabinet', 'Łazienka', 'Pralnia', 'Garaż', 'Taras'],
  Piętro: ['Korytarz', 'Sypialnia', 'Pokój dziecka', 'Pokój gościnny', 'Łazienka', 'Garderoba'],
};

// Non-technical wizard: rooms with counts -> complete project with outputs, inputs and bindings assigned automatically.
// spec = { name, floors: [{ name, rooms: [{ name, lights, sockets, covers, buttons }] }], controllers: [{ profile, name, node, address, pairs, type }] }
export function buildFromWizard(spec) {
  const P = emptyProject(); P.name = spec.name || 'Mój dom'; P.floors = []; const warnings = [];
  const uniq = (base, taken) => { let id = slug(base); while (taken(id)) id += '_2'; return id; };
  spec.floors.forEach((f, i) => {
    const fid = uniq(f.name, (x) => P.floors.some((y) => y.id === x));
    P.floors.push({ id: fid, name: f.name, level: i });
    for (const r of f.rooms) {
      const name = P.areas.some((a) => a.name === r.name) ? `${r.name} (${f.name})` : r.name;
      P.areas.push({ id: uniq(name, (x) => P.areas.some((y) => y.id === x)), name, floor: fid, _spec: r });
    }
  });
  P.controllers = spec.controllers.map((c, i) => ({ id: `r${i + 1}`, node: c.node || `boneio-r${i + 1}`, name: c.name || `Rozdzielnica R${i + 1}`,
    profile: c.profile, area: '', web: true, address: c.address || '', pairs: { ...(c.pairs || {}) }, haEntry: c.haEntry, gpioOut: c.gpioOut, gpioIn: c.gpioIn }));
  const usedOut = new Set(); const usedIn = new Set();
  const key = (c, o) => `${c.id}:${o}`;
  const prefersCover = (c) => profileOf(c).pairs;
  // covers first: gen1 boards from the top pair down, others take two neighbouring outputs
  function takeCover() {
    for (const c of P.controllers.filter(prefersCover)) {
      // pairs already in cover mode first (e.g. a board that came from HA as cover-mix), then from the top pair down
      const order = Array.from({ length: 16 }, (_, k) => 16 - k).sort((x, y) => (c.pairs[y] === 'cover') - (c.pairs[x] === 'cover'));
      for (const p of order) {
        const a = `out_${String(2 * p - 1).padStart(2, '0')}`; const b = `out_${String(2 * p).padStart(2, '0')}`;
        if (hasOutputsInPair(c, p)) continue;
        c.pairs[p] = 'cover'; usedOut.add(key(c, a)); usedOut.add(key(c, b)); return [c, a, b];
      }
    }
    for (const c of P.controllers.filter((x) => !prefersCover(x))) {
      const outs = outputs(c).map((o) => o.id);
      for (let i = 0; i + 1 < outs.length; i += 2) if (!usedOut.has(key(c, outs[i])) && !usedOut.has(key(c, outs[i + 1]))) { usedOut.add(key(c, outs[i])); usedOut.add(key(c, outs[i + 1])); return [c, outs[i], outs[i + 1]]; }
    }
    return null;
  }
  const hasOutputsInPair = (c, p) => [2 * p - 1, 2 * p].some((n) => usedOut.has(key(c, `out_${String(n).padStart(2, '0')}`)));
  function takeOut() {
    for (const c of P.controllers) for (const o of outputs(c)) {
      if (usedOut.has(key(c, o.id))) continue;
      if (profileOf(c).pairs && c.pairs[Math.ceil(Number(o.id.split('_')[1]) / 2)] === 'cover') continue;
      usedOut.add(key(c, o.id)); return [c, o.id];
    }
    // out of plain outputs: give back a cover-mode pair nobody uses
    for (const c of P.controllers.filter(prefersCover)) {
      for (let p = 1; p <= 16; p++) if (c.pairs[p] === 'cover' && !hasOutputsInPair(c, p)) { c.pairs[p] = 'output'; return takeOut(); }
    }
    return null;
  }
  function takeIn(prefer) {
    const order = [prefer, ...P.controllers.filter((c) => c !== prefer)].filter(Boolean);
    for (const c of order) for (const io of inputs(c)) if (!usedIn.has(key(c, io.id))) { usedIn.add(key(c, io.id)); return [c, io.id]; }
    return null;
  }
  const covers = []; const lights = [];
  for (const a of P.areas) {
    const r = a._spec;
    for (let k = 0; k < (r.covers || 0); k++) {
      const t = takeCover(); if (!t) { warnings.push(`${a.name}: zabrakło wyjść na roletę ${k + 1}`); continue; }
      const [c, o1, o2] = t; const n = r.covers > 1 ? `Roleta ${k + 1}` : 'Roleta';
      const circ = { id: `${c.id}_o${o1.split('_')[1]}`, ctrl: c.id, type: 'cover', out: o1, out2: o2, name: n, area: a.id, labels: ['rolety'], open_s: 20, close_s: 20 };
      P.circuits.push(circ); covers.push(circ);
    }
  }
  // pairs still in cover mode but without a cover (e.g. a cover-mix board from HA) go back to plain outputs
  for (const c of P.controllers.filter(prefersCover)) for (let p = 1; p <= 16; p++) if (c.pairs[p] === 'cover' && !hasOutputsInPair(c, p)) c.pairs[p] = 'output';
  for (const a of P.areas) {
    const r = a._spec;
    const kinds = [...Array(r.lights || 0).fill('light'), ...Array(r.sockets || 0).fill('switch')];
    const lc = { light: 0, switch: 0 };
    for (const t of kinds) {
      const got = takeOut(); if (!got) { warnings.push(`${a.name}: zabrakło wyjść (${t === 'light' ? 'światło' : 'gniazdo'})`); continue; }
      const [c, o] = got; lc[t]++;
      const total = t === 'light' ? r.lights : r.sockets;
      const name = t === 'light' ? (total > 1 ? (lc.light === 1 ? 'Sufit' : `Światło ${lc.light}`) : 'Sufit') : (total > 1 ? `Gniazdo ${lc.switch}` : 'Gniazdo');
      const circ = { id: `${c.id}_o${o.split('_')[1]}`, ctrl: c.id, type: t, out: o, name, area: a.id, labels: [t === 'light' ? 'oświetlenie' : 'gniazda'] };
      P.circuits.push(circ); if (t === 'light') lights.push(circ);
    }
  }
  // buttons: button k toggles light k, double click toggles light k+buttons, hold switches off the whole room
  for (const a of P.areas) {
    const r = a._spec; const roomLights = lights.filter((l) => l.area === a.id); const nb = r.buttons || 0;
    for (let k = 0; k < nb; k++) {
      const target = roomLights[k] || roomLights[0];
      const got = takeIn(target ? P.controllers.find((c) => c.id === target.ctrl) : null);
      if (!got) { warnings.push(`${a.name}: zabrakło wejść na przycisk ${k + 1}`); continue; }
      const [c, ch] = got; const second = roomLights[k + nb];
      P.inputs.push({ ctrl: c.id, ch, kind: 'button', name: nb > 1 ? `${a.name} ${k + 1}` : a.name, area: a.id, mode: 'local', toHA: true,
        single: target ? `toggle:${target.id}` : 'ha', double: second ? `toggle:${second.id}` : '', hold: roomLights.length ? `scope:light:area:${a.id}` : '' });
    }
    for (const cv of covers.filter((x) => x.area === a.id)) {
      for (const dir of ['up', 'down']) {
        const got = takeIn(P.controllers.find((c) => c.id === cv.ctrl));
        if (!got) { warnings.push(`${a.name}: zabrakło wejść na przycisk rolety`); continue; }
        const [c, ch] = got;
        P.inputs.push({ ctrl: c.id, ch, kind: 'button', name: `${a.name} ${cv.name.toLowerCase()} ${dir === 'up' ? '▲' : '▼'}`, area: a.id, mode: 'local', toHA: true,
          single: `cover_${dir}_hold:${cv.id}`, double: '', hold: '' });
      }
    }
  }
  P.areas.forEach((a) => delete a._spec);
  return { project: P, warnings };
}
