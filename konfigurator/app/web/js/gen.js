// Generator: project model -> ESPHome YAML per controller, HA plan, secrets, wiring sheet.
// Pure functions, no DOM: runs in the browser and in Node (tools/test-gen.mjs).
import { BONEIO_PROFILES } from './profiles-boneio.js';

export const GENERIC_PROFILE = {
  id: 'generic-esp32', label: 'Dowolne ESP32 (własne piny GPIO)', short: 'ESP32', vendor: 'ESPHome',
  generic: true, pairs: false, outputs: [], inputs: [], order: [], sections: {}, switchKeep: [], subs: {},
};
export const PROFILES = [...BONEIO_PROFILES, GENERIC_PROFILE];
export const profileOf = (ctrl) => PROFILES.find((p) => p.id === ctrl.profile) || GENERIC_PROFILE;

// ---------- helpers ----------
const PL = { ą: 'a', ć: 'c', ę: 'e', ł: 'l', ń: 'n', ó: 'o', ś: 's', ź: 'z', ż: 'z' };
export function slug(s) {
  return String(s || '').toLowerCase().replace(/[ąćęłńóśźż]/g, (c) => PL[c])
    .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'x';
}
const q = (s) => JSON.stringify(String(s ?? '').replace(/\$/g, ''));
const ind = (text, n) => text.split('\n').map((l) => (l ? ' '.repeat(n) + l : l)).join('\n');
const pad2 = (n) => String(n).padStart(2, '0');
const ms = (s) => `${Math.round(Number(s) * 1000)}ms`;
export const outputs = (ctrl) => {
  const p = profileOf(ctrl);
  return p.generic ? (ctrl.gpioOut || []).map((pin, i) => ({ id: `out_${pad2(i + 1)}`, label: `OUT ${pad2(i + 1)}`, pin })) : p.outputs;
};
export const inputs = (ctrl) => {
  const p = profileOf(ctrl);
  return p.generic ? (ctrl.gpioIn || []).map((pin, i) => ({ id: `in_${pad2(i + 1)}`, label: `IN ${pad2(i + 1)}`, pin })) : p.inputs;
};
export const pairOf = (outId) => Math.ceil(Number(outId.split('_')[1]) / 2);
export const pairMode = (ctrl, pair) => (profileOf(ctrl).pairs && ctrl.pairs?.[pair]) || 'output';
export const circuitById = (P, id) => P.circuits.find((c) => c.id === id);
export const ctrlById = (P, id) => P.controllers.find((c) => c.id === id);
export const areaById = (P, id) => P.areas.find((a) => a.id === id);
export const inputKey = (ctrlId, ch) => `${ctrlId}:${ch}`;
export const node = (ctrl) => ctrl.node;
const devId = (cid) => `dev_${cid}`;
const entId = (cid) => `c_${cid}`;
const areaEsp = (aid) => `a_${aid}`;
const haService = (ctrl, action) => `esphome.${ctrl.node.replace(/-/g, '_')}_${action}`;
export const circuitLabel = (P, c) => `${areaById(P, c.area)?.name || '—'} · ${c.name}`;

// Initial firmware (mobile recognition stage 1): expose every still-free output
// of one controller as a light named „Wyjście NN”, so each room's light can be
// switched from Home Assistant while the user walks the house with a phone.
// Existing circuits (ids, keys, settings, cover pairs) are never touched, no
// buttons are created, and new outputs always start off (ALWAYS_OFF). Outputs
// or whole pairs can be excluded (e.g. sockets/shutters already wired).
// New circuits carry `unassigned: true` until a label (name + room) is saved.
// Idempotent: a second run adds nothing. Returns the newly created circuits.
export function applyInitialFirmware(P, ctrlId, opts = {}) {
  const ctrl = ctrlById(P, ctrlId);
  if (!ctrl) return [];
  const prof = profileOf(ctrl);
  const used = new Set(P.circuits.filter((c) => c.ctrl === ctrl.id)
    .flatMap((c) => [c.out, c.out2].filter(Boolean)));
  const outNum = (v) => { const m = String(v ?? '').match(/\d+/); return m ? Number(m[0]) : NaN; };
  const exclOut = new Set((opts.excludeOutputs || []).map(outNum).filter((n) => !Number.isNaN(n)));
  const exclPair = new Set((opts.excludePairs || []).map(outNum).filter((n) => !Number.isNaN(n)));
  const added = [];
  for (const o of outputs(ctrl)) {
    if (used.has(o.id)) continue;
    const num = Number(o.id.split('_')[1]);
    if (exclOut.has(num)) continue;
    const pair = pairOf(o.id);
    if (exclPair.has(pair)) continue;
    // A pair switched to cover mode belongs to shutters: never put lights there
    // and never change the existing pair modes.
    if (prof.pairs && pairMode(ctrl, pair) === 'cover') continue;
    let id = `${ctrl.id}_o${pad2(num)}`;
    if (P.circuits.some((c) => c.id === id)) {
      let k = 2;
      while (P.circuits.some((c) => c.id === `${id}_${k}`)) k++;
      id = `${id}_${k}`;
    }
    const c = { id, ctrl: ctrl.id, type: 'light', out: o.id, name: `Wyjście ${pad2(num)}`, area: '',
      labels: ['oświetlenie'], restore: 'ALWAYS_OFF', unassigned: true };
    P.circuits.push(c);
    used.add(o.id);
    added.push(c);
  }
  return added;
}

// Scope = { kind: 'all'|'floor'|'area', id }
export function circuitsInScope(P, scope, domain) {
  return P.circuits.filter((c) => {
    if (domain === 'light' && c.type !== 'light') return false;
    if (domain === 'cover' && c.type !== 'cover') return false;
    if (scope.kind === 'all') return true;
    const a = areaById(P, c.area);
    return scope.kind === 'area' ? c.area === scope.id : a?.floor === scope.id;
  });
}
export function scopeName(P, scope) {
  if (scope.kind === 'all') return 'cały dom';
  if (scope.kind === 'floor') return P.floors.find((f) => f.id === scope.id)?.name || scope.id;
  return areaById(P, scope.id)?.name || scope.id;
}

// ---------- rules: input bindings + block rules -> one IR ----------
// Rule IR: { id, title, trigger, body: [stmt], origin }
//   trigger: {type:'button', ctrl, ch, click:'single'|'double'|'hold'} | {type:'hold_move', ctrl, ch}
//            | {type:'state', circuit, to:'on'|'off'} | {type:'time', h, m}
//   stmt:    {do:'toggle'|'on'|'off', circuit} | {do:'cover', circuit, cmd:'open'|'close'|'stop'|'up'|'down'}
//            | {do:'scope', scope, domain:'light'|'cover', cmd} | {do:'delay', s} | {do:'if', cond, then, else}
//   cond:    {type:'is', circuit, state:'on'|'off'} | {type:'ha'} | {type:'and'|'or', a, b} | {type:'not', a}
export function bindingRules(P) {
  const rules = [];
  for (const inp of P.inputs) {
    if (inp.kind !== 'button') continue;
    for (const click of ['single', 'double', 'hold']) {
      const v = inp[click];
      if (!v || v === 'ha') continue;
      const [kind, a, b, c] = v.split(':');
      let body;
      if (kind === 'toggle' || kind === 'on' || kind === 'off') body = [{ do: kind, circuit: a }];
      else if (kind === 'cover_up' || kind === 'cover_down') body = [{ do: 'cover', circuit: a, cmd: kind === 'cover_up' ? 'up' : 'down' }];
      else if (kind === 'cover_up_hold' || kind === 'cover_down_hold') {
        rules.push({ id: `b_${inp.ctrl}_${inp.ch}_hm`, origin: 'binding', title: `${inp.name}: trzymaj`,
          trigger: { type: 'hold_move', ctrl: inp.ctrl, ch: inp.ch, circuit: a, dir: kind === 'cover_up_hold' ? 'open' : 'close' }, body: [] });
        continue;
      } else if (kind === 'scope') body = [{ do: 'scope', domain: a, cmd: 'off', scope: { kind: b, id: c } }];
      else continue;
      rules.push({ id: `b_${inp.ctrl}_${inp.ch}_${click}`, origin: 'binding', title: `${inp.name} · ${CLICK[click]}`,
        trigger: { type: 'button', ctrl: inp.ctrl, ch: inp.ch, click }, body });
    }
  }
  return rules;
}
export const CLICK = { single: '1×', double: '2×', hold: 'przytrzymanie' };

function stmtCircuits(P, stmts, acc = new Set(), flags = { ha: false }) {
  for (const s of stmts || []) {
    if (s.circuit) acc.add(s.circuit);
    if (s.do === 'scope') circuitsInScope(P, s.scope, s.domain).forEach((c) => acc.add(c.id));
    if (s.do === 'if') { condCircuits(s.cond, acc, flags); stmtCircuits(P, s.then, acc, flags); stmtCircuits(P, s.else, acc, flags); }
  }
  return acc;
}
function condCircuits(c, acc, flags) {
  if (!c) return;
  if (c.type === 'is') acc.add(c.circuit);
  if (c.type === 'ha') flags.ha = true;
  if (c.a) condCircuits(c.a, acc, flags);
  if (c.b) condCircuits(c.b, acc, flags);
}
// Where does a rule run? local on one controller (works without HA) or in HA.
export function placeRule(P, r) {
  const flags = { ha: false };
  const cids = stmtCircuits(P, r.body, new Set(), flags);
  if (r.trigger.circuit) cids.add(r.trigger.circuit);
  const ctrls = new Set([...cids].map((id) => circuitById(P, id)?.ctrl).filter(Boolean));
  if (r.trigger.ctrl) ctrls.add(r.trigger.ctrl);
  if (r.trigger.type === 'state') ctrls.add(circuitById(P, r.trigger.circuit)?.ctrl);
  ctrls.delete(undefined);
  const inp = r.trigger.ctrl && P.inputs.find((i) => i.ctrl === r.trigger.ctrl && i.ch === r.trigger.ch);
  if (ctrls.size === 1) {
    const ctrl = [...ctrls][0];
    return { where: inp?.mode === 'ha_first' ? 'ha_first' : 'local', ctrl };
  }
  if (ctrls.size === 0) return { where: 'none' };
  return { where: 'ha', ctrl: r.trigger.ctrl || circuitById(P, r.trigger.circuit)?.ctrl };
}
export function allRules(P) {
  return [...bindingRules(P), ...(P.ruleIR || [])].map((r) => ({ ...r, place: placeRule(P, r) }));
}

// ---------- ESPHome action rendering ----------
function espStmts(P, stmts) {
  const out = [];
  for (const s of stmts) {
    const c = s.circuit && circuitById(P, s.circuit);
    if (s.do === 'toggle' || s.do === 'on' || s.do === 'off') {
      const dom = c.type === 'switch' ? 'switch' : 'light';
      out.push(`- ${dom}.${s.do === 'on' ? 'turn_on' : s.do === 'off' ? 'turn_off' : 'toggle'}: ${entId(c.id)}`);
    } else if (s.do === 'cover') {
      if (s.cmd === 'up' || s.cmd === 'down') {
        out.push(`- if:\n    condition:\n      lambda: 'return id(${entId(c.id)}).current_operation != esphome::cover::COVER_OPERATION_IDLE;'\n    then:\n      - cover.stop: ${entId(c.id)}\n    else:\n      - cover.${s.cmd === 'up' ? 'open' : 'close'}: ${entId(c.id)}`);
      } else out.push(`- cover.${s.cmd}: ${entId(c.id)}`);
    } else if (s.do === 'scope') {
      for (const t of circuitsInScope(P, s.scope, s.domain)) {
        if (t.type === 'cover') out.push(`- cover.${s.cmd === 'on' || s.cmd === 'open' ? 'open' : 'close'}: ${entId(t.id)}`);
        else out.push(`- light.turn_${s.cmd === 'on' ? 'on' : 'off'}: ${entId(t.id)}`);
      }
    } else if (s.do === 'delay') out.push(`- delay: ${ms(s.s)}`);
    else if (s.do === 'if') {
      let t = `- if:\n    condition:\n${ind(espCond(P, s.cond), 6)}\n    then:\n${ind(espStmts(P, s.then).join('\n') || '- logger.log: "-"', 6)}`;
      if (s.else?.length) t += `\n    else:\n${ind(espStmts(P, s.else).join('\n'), 6)}`;
      out.push(t);
    }
  }
  return out;
}
function espCond(P, c) {
  if (!c) return 'lambda: return true;';
  if (c.type === 'is') {
    const t = circuitById(P, c.circuit); const dom = t.type === 'switch' ? 'switch' : 'light';
    return `${dom}.is_${c.state === 'off' ? 'off' : 'on'}: ${entId(t.id)}`;
  }
  if (c.type === 'ha') return 'api.connected:\n  state_subscription_only: true';
  if (c.type === 'not') return `not:\n${ind(espCond(P, c.a), 2)}`;
  return `${c.type}:\n  - ${ind(espCond(P, c.a), 4).trimStart()}\n  - ${ind(espCond(P, c.b), 4).trimStart()}`;
}
const gated = (lines) => (lines.length ? [`- if:\n    condition:\n      switch.is_on: local_control\n    then:\n${ind(lines.join('\n'), 6)}`] : []);

// ---------- safe round-trip metadata (comment block, no keys/secrets) ----------
// ESPHome files cannot express cross-controller (HA) button actions, scope
// kinds (floor vs all) or block rules, so each generated file carries a JSON
// comment with the exact project data needed to rebuild it on import. The
// parsers (gen.js consumers in auto.js and app/esphome_yaml.py) read it back
// and warn when the YAML body no longer matches the metadata.
export const META_BEGIN = '# --- KONFIGURATOR META BEGIN ---';
export const META_END = '# --- KONFIGURATOR META END ---';
const OWN_YAML_HEADER_RE = /^#\s*Własny YAML dla .*dołączany jako pakiet\.?\s*$/;
export function stripOwnYamlHeader(text) {
  let s = String(text ?? '').trim();
  for (;;) {
    const nl = s.indexOf('\n');
    const first = nl < 0 ? s : s.slice(0, nl);
    if (!OWN_YAML_HEADER_RE.test(first.trim())) break;
    s = (nl < 0 ? '' : s.slice(nl + 1)).trim();
  }
  return s;
}
function metaPick(obj, fields) {
  const o = {};
  for (const k of fields) {
    if (obj && Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== undefined) {
      o[k] = JSON.parse(JSON.stringify(obj[k]));
    }
  }
  return o;
}
export function genMetadata(P, ctrl) {
  const metaCtrl = metaPick(ctrl, ['id', 'node', 'name', 'profile', 'area', 'address', 'web', 'pairs', 'gpioOut', 'gpioIn', 'board']);
  metaCtrl.node = ctrl.node; metaCtrl.name = ctrl.name; metaCtrl.profile = ctrl.profile;
  if (ctrl.id && !metaCtrl.id) metaCtrl.id = ctrl.id;
  return {
    v: 1,
    projectName: P.name || null,
    settings: metaPick(P.settings || {}, ['esphomeMin', 'timezone', 'timing']),
    floors: JSON.parse(JSON.stringify(P.floors || [])),
    areas: JSON.parse(JSON.stringify(P.areas || [])),
    ctrl: metaCtrl,
    circuits: P.circuits.filter((c) => c.ctrl === ctrl.id)
      .map((c) => metaPick(c, ['id', 'type', 'out', 'out2', 'name', 'area', 'labels', 'fuse', 'open_s', 'close_s', 'deviceClass', 'restore', 'unassigned'])),
    inputs: P.inputs.filter((i) => i.ctrl === ctrl.id && (i.kind === 'button' || i.kind === 'contact'))
      .map((i) => metaPick(i, ['ch', 'kind', 'name', 'area', 'mode', 'toHA', 'single', 'double', 'hold', 'deviceClass'])),
    ruleIR: JSON.parse(JSON.stringify(P.ruleIR || [])),
  };
}
export function metaComment(P, ctrl) {
  const points = [...JSON.stringify(genMetadata(P, ctrl))];
  const chunks = [];
  for (let i = 0; i < points.length; i += 100) chunks.push(points.slice(i, i + 100).join(''));
  return [META_BEGIN, ...chunks.map((c) => `# ${c}`), META_END].join('\n');
}

// ---------- ESPHome per controller ----------
export function genESPHome(P, ctrl) {
  const prof = profileOf(ctrl);
  const rules = allRules(P);
  const circuits = P.circuits.filter((c) => c.ctrl === ctrl.id);
  const myInputs = P.inputs.filter((i) => i.ctrl === ctrl.id);
  const usedAreas = new Set([...circuits.map((c) => c.area), ...myInputs.filter((i) => i.kind !== 'unused').map((i) => i.area)].filter(Boolean));
  const lines = [];
  const S = (k, body) => lines.push(`${k}:\n${body}`);
  lines.push(`# ${ctrl.name} — wygenerowane przez Konfigurator instalacji. Nie edytuj ręcznie:\n# zmiany wprowadzaj w projekcie, a ten plik wygeneruj ponownie.\n# Płyta: ${prof.label}${prof.source ? ` (na bazie boneIO-eu/esphome/${prof.source})` : ''}`);
  lines.push(metaComment(P, ctrl));
  S('substitutions', ind([`name: ${ctrl.node}`, `friendly_name: ${q(ctrl.name)}`,
    ...Object.entries(prof.subs || {}).map(([k, v]) => `${k}: ${q(v)}`)].join('\n'), 2));

  // esphome: core + areas + sub-devices
  const devs = [];
  for (const c of circuits) devs.push({ id: devId(c.id), name: c.name, area: c.area });
  for (const i of myInputs) if (i.kind === 'button' || i.kind === 'contact') devs.push({ id: devId(`${ctrl.id}_${i.ch}`), name: i.name, area: i.area });
  let core = prof.sections.esphome
    ? prof.sections.esphome.split('\n').slice(1).join('\n').replace(/name_add_mac_suffix: true/, 'name_add_mac_suffix: false')
    : `  name: \${name}\n  friendly_name: \${friendly_name}`;
  core += `\n  min_version: ${P.settings?.esphomeMin || '2026.11.0'}`;
  if (ctrl.area) core += `\n  area: ${q(areaById(P, ctrl.area)?.name || ctrl.area)}`;
  if (usedAreas.size) core += `\n  areas:\n${[...usedAreas].map((a) => `    - id: ${areaEsp(a)}\n      name: ${q(areaById(P, a)?.name || a)}`).join('\n')}`;
  if (devs.length) core += `\n  devices:\n${devs.map((d) => `    - id: ${d.id}\n      name: ${q(d.name)}\n      relation: child${d.area ? `\n      area_id: ${areaEsp(d.area)}` : ''}`).join('\n')}`;
  S('esphome', core);

  // hardware sections (verbatim from the official profile)
  const hasTime = !!prof.sections.time;
  const timeRules = rules.filter((r) => r.trigger.type === 'time' && r.place.where === 'local' && r.place.ctrl === ctrl.id);
  if (prof.generic) {
    S('esp32', `  board: ${ctrl.board || 'esp32dev'}\n  framework:\n    type: esp-idf`);
    S('wifi', `  ssid: !secret wifi_ssid\n  password: !secret wifi_password${ctrl.address ? `\n  use_address: ${ctrl.address}` : ''}`);
    S('logger', '');
  }
  for (const k of prof.order) {
    if (['substitutions', 'esphome', 'light', 'binary_sensor', 'cover', 'switch', 'api', 'ota'].includes(k)) continue;
    let body = prof.sections[k]; if (!body) continue;
    if (k === 'web_server' && ctrl.web === false) continue;
    if (k === 'ethernet' && ctrl.address) body += `\n  use_address: ${ctrl.address}`;
    if (k === 'packages' && prof.pairs) {
      const files = [...prof.pkgCommon];
      for (let p = 1; p <= 16; p++) files.push(`packages/boards/${pairMode(ctrl, p) === 'cover' ? 'cover' : 'output'}/out${pad2(2 * p - 1)}_${pad2(2 * p)}.yaml`);
      body = `packages:\n  internals_packages:\n    url: ${prof.pkgUrl}\n    ref: ${prof.pkgRef}\n    files:\n${files.map((f) => `      - ${f}`).join('\n')}`;
    }
    if (k === 'packages' && extraYaml(ctrl)) body += `\n  wlasne: !include ${extraPath(ctrl)}`;
    if (k === 'time' && timeRules.length) body += '\n' + ind(timeItem(P, timeRules), 2);
    lines.push(body);
    if (k === 'logger') {
      lines.push(apiSection(P, ctrl, rules));
      lines.push(OTA);
    }
  }
  if (prof.generic) { lines.push(apiSection(P, ctrl, rules)); lines.push(OTA); if (extraYaml(ctrl)) S('packages', `  wlasne: !include ${extraPath(ctrl)}`); }
  if (!hasTime && timeRules.length) S('time', ind(timeItem(P, timeRules), 2));

  if (prof.generic && outputs(ctrl).length) {
    S('output', outputs(ctrl).map((o) => `  - platform: gpio\n    id: ${o.id}\n    pin: ${o.pin}`).join('\n'));
  }

  // entities
  const stateHooks = (c) => {
    const parts = [];
    for (const to of ['on', 'off']) {
      const rs = rules.filter((r) => r.trigger.type === 'state' && r.trigger.circuit === c.id && r.trigger.to === to);
      const act = [];
      for (const r of rs) {
        if (r.place.where === 'local') act.push(...espStmts(P, r.body));
        else act.push(`- homeassistant.event:\n    event: esphome.ks_state\n    data:\n      node: ${ctrl.node}\n      circuit: ${c.id}\n      state: "${to}"`);
      }
      if (act.length) parts.push(`on_turn_${to}:\n${ind([...new Set(act)].join('\n'), 2)}`);
    }
    return parts.length ? '\n' + ind(parts.join('\n'), 4) : '';
  };
  const lightC = circuits.filter((c) => c.type === 'light');
  const switchC = circuits.filter((c) => c.type === 'switch');
  const coverC = circuits.filter((c) => c.type === 'cover');
  const restore = (c) => `\n    restore_mode: ${c.restore || 'RESTORE_DEFAULT_OFF'}`;
  if (lightC.length) S('light', lightC.map((c) => `  - platform: binary\n    id: ${entId(c.id)}\n    name: None\n    device_id: ${devId(c.id)}\n    output: ${c.out}${restore(c)}${stateHooks(c)}`).join('\n'));
  const sw = [...(prof.switchKeep || [])];
  sw.push('  # Wejścia przełączają wyjścia lokalnie, gdy ten przełącznik jest włączony.\n  - platform: template\n    id: local_control\n    name: Local control\n    icon: mdi:gesture-tap-button\n    entity_category: config\n    optimistic: true\n    restore_mode: RESTORE_DEFAULT_ON');
  for (const c of switchC) sw.push(`  - platform: output\n    id: ${entId(c.id)}\n    name: None\n    device_id: ${devId(c.id)}\n    output: ${c.out}${restore(c)}${stateHooks(c)}`);
  const coverRelays = (c) => {
    if (prof.pairs && pairMode(ctrl, pairOf(c.out)) === 'cover') {
      const p = pairOf(c.out); const a = 2 * p - 1;
      return [`cover_open_${pad2(p)}_out${pad2(a)}`, `cover_close_${pad2(p)}_out${pad2(a + 1)}`];
    }
    return null; // plain outputs: interlock by action order (other direction off, short pause, then on)
  };
  S('switch', sw.join('\n'));
  if (coverC.length) S('cover', coverC.map((c) => {
    const rel = coverRelays(c);
    const [open, close, stop] = rel
      ? [[`- switch.turn_on: ${rel[0]}`], [`- switch.turn_on: ${rel[1]}`], [`- switch.turn_off: ${rel[0]}`, `- switch.turn_off: ${rel[1]}`]]
      : [[`- output.turn_off: ${c.out2}`, '- delay: 50ms', `- output.turn_on: ${c.out}`], [`- output.turn_off: ${c.out}`, '- delay: 50ms', `- output.turn_on: ${c.out2}`],
        [`- output.turn_off: ${c.out}`, `- output.turn_off: ${c.out2}`]];
    return `  - platform: time_based\n    id: ${entId(c.id)}\n    name: None\n    device_id: ${devId(c.id)}\n    device_class: ${c.deviceClass || 'shutter'}\n    open_action:\n${ind(open.join('\n'), 6)}\n    open_duration: ${c.open_s || 20}s\n    close_action:\n${ind(close.join('\n'), 6)}\n    close_duration: ${c.close_s || 20}s\n    stop_action:\n${ind(stop.join('\n'), 6)}`;
  }).join('\n'));

  // inputs
  const bs = []; const ev = [];
  for (const io of inputs(ctrl)) {
    const inp = myInputs.find((i) => i.ch === io.id);
    const pin = prof.generic
      ? `    pin:\n      number: ${io.pin}\n      mode:\n        input: true\n        pullup: true\n      inverted: true`
      : `    pin:\n      pcf8574: ${io.expander}\n      number: ${io.number}\n      mode:\n        input: true\n      inverted: true`;
    if (!inp || inp.kind === 'unused') {
      // Opt-in (settings.exposeUnusedInputs): expose free inputs as enabled diagnostic
      // binary_sensors so physical buttons can be recognised by listening in HA.
      const disabled = P.settings?.exposeUnusedInputs === true ? '' : '    disabled_by_default: true\n';
      bs.push(`  - platform: gpio\n    id: ${io.id}\n    name: ${q(io.label)}\n${disabled}    entity_category: diagnostic\n${pin}`);
      continue;
    }
    const dev = devId(`${ctrl.id}_${io.id}`);
    if (inp.kind === 'contact') {
      bs.push(`  - platform: gpio\n    id: ${io.id}\n    name: None\n    device_id: ${dev}\n    device_class: ${inp.deviceClass || 'opening'}\n${pin}\n    filters:\n      - delayed_on_off: 50ms`);
      continue;
    }
    bs.push(inputBlock(P, ctrl, inp, io, pin, rules, dev, ev));
  }
  if (bs.length) S('binary_sensor', bs.join('\n'));
  if (ev.length) S('event', ev.join('\n'));
  return lines.join('\n\n') + '\n';
}

const OTA = 'ota:\n  - platform: esphome\n    encryption: {}  # ten sam klucz co api';

function timeItem(P, rs) {
  return `- platform: sntp\n  id: ks_time\n  timezone: ${P.settings?.timezone || 'Europe/Warsaw'}\n  on_time:\n${rs.map((r) => `    - hours: ${r.trigger.h}\n      minutes: ${r.trigger.m}\n      seconds: 0\n      then:\n${ind(espStmts(P, r.body).join('\n'), 8)}`).join('\n')}`;
}

function apiSection(P, ctrl, rules) {
  // HA-routed actions that target this controller become API actions (deterministic names, no entity_id guessing).
  const acts = haTargets(P, rules).filter((t) => t.ctrl === ctrl.id);
  let s = `api:\n  reboot_timeout: 0s\n  encryption:\n    key: !secret ${ctrl.node.replace(/-/g, '_')}_api_key`;
  if (acts.length) s += `\n  actions:\n${acts.map((t) => `    - action: ${t.action}\n      then:\n${ind(espStmts(P, [t.stmt]).join('\n'), 8)}`).join('\n')}`;
  return s;
}

function inputBlock(P, ctrl, inp, io, pin, rules, dev, ev) {
  const mine = rules.filter((r) => r.trigger.ctrl === ctrl.id && r.trigger.ch === io.id);
  const hm = mine.find((r) => r.trigger.type === 'hold_move');
  let b = `  - platform: gpio\n    id: ${io.id}\n    internal: true\n${pin}\n    filters:\n      - delayed_on_off: 20ms`;
  const evTypes = new Set();
  if (hm) {
    const c = entId(hm.trigger.circuit);
    const pressActs = [];
    if (P.settings?.exposeUnusedInputs === true) {
      pressActs.push(`- event.trigger:\n    id: ev_${ctrl.id}_${io.id}\n    event_type: single`);
      ev.push(`  - platform: template\n    id: ev_${ctrl.id}_${io.id}\n    name: None\n    device_id: ${dev}\n    device_class: button\n    event_types:\n      - single`);
    }
    pressActs.push(...gated([`- cover.${hm.trigger.dir}: ${c}`]));
    b += `\n    on_press:\n${ind(pressActs.join('\n'), 6)}\n    on_release:\n${ind(gated([`- cover.stop: ${c}`]).join('\n'), 6)}`;
    return b;
  }
  const byClick = {};
  for (const click of ['single', 'double', 'hold']) {
    const rs = mine.filter((r) => r.trigger.type === 'button' && r.trigger.click === click);
    if (!rs.length && inp[click] !== 'ha' && !(click === 'single' && inp.toHA !== false)) continue;
    const local = []; let needsHA = false;
    for (const r of rs) {
      if (r.place.where === 'local') local.push(...espStmts(P, r.body));
      else if (r.place.where === 'ha_first') { needsHA = true; local.push(...espStmts(P, r.body)); }
      else needsHA = true;
    }
    const haFirst = rs.some((r) => r.place.where === 'ha_first');
    const acts = [];
    if (inp.toHA !== false) { evTypes.add(click); acts.push(`- event.trigger:\n    id: ev_${ctrl.id}_${io.id}\n    event_type: ${click}`); }
    if (needsHA) acts.push(`- homeassistant.event:\n    event: esphome.ks_button\n    data:\n      node: ${ctrl.node}\n      input: ${io.id}\n      click: ${click}`);
    if (haFirst) acts.push(`- if:\n    condition:\n      not:\n        api.connected:\n          state_subscription_only: true\n    then:\n${ind(gated(local).join('\n'), 6)}`);
    else acts.push(...gated(local));
    if (acts.length) byClick[click] = acts;
  }
  const clicks = Object.keys(byClick);
  if (clicks.length === 1 && clicks[0] === 'single') {
    b += `\n    on_press:\n${ind(byClick.single.join('\n'), 6)}`;
  } else if (clicks.length) {
    const t = P.settings?.timing || { click: 0.4, gap: 0.3, hold: 0.7 };
    const seq = [];
    if (byClick.double) seq.push([`- ON for at most ${ms(t.click)}`, `- OFF for at most ${ms(t.gap)}`, `- ON for at most ${ms(t.click)}`, '- OFF for at least 50ms'], byClick.double);
    if (byClick.hold) seq.push([`- ON for at least ${ms(t.hold)}`], byClick.hold);
    if (byClick.single) seq.push([`- ON for at most ${ms(byClick.hold ? t.hold : t.click * 2)}`, `- OFF for at least ${byClick.double ? ms(t.gap) : '50ms'}`], byClick.single);
    const items = [];
    for (let i = 0; i < seq.length; i += 2) items.push(`- timing:\n${ind(seq[i].join('\n'), 4)}\n  then:\n${ind(seq[i + 1].join('\n'), 4)}`);
    b += `\n    on_multi_click:\n${ind(items.join('\n'), 6)}`;
  }
  if (evTypes.size) ev.push(`  - platform: template\n    id: ev_${ctrl.id}_${io.id}\n    name: None\n    device_id: ${dev}\n    device_class: button\n    event_types:\n${[...evTypes].map((e) => `      - ${e}`).join('\n')}`);
  return b;
}

// ---------- Home Assistant ----------
// Each HA-routed statement on a circuit becomes an API action on the controller that owns the circuit.
export function haTargets(P, rules) {
  const seen = new Map();
  const walk = (stmts) => {
    for (const s of stmts || []) {
      const ids = s.do === 'scope' ? [] : s.circuit ? [s.circuit] : [];
      for (const id of ids) {
        const c = circuitById(P, id); if (!c) continue;
        const cmd = s.do === 'cover' ? s.cmd : s.do;
        const action = `ks_${c.id}_${cmd}`;
        if (!seen.has(action)) seen.set(action, { ctrl: c.ctrl, action, stmt: { ...s, circuit: id }, circuit: c });
      }
      if (s.do === 'if') { walk(s.then); walk(s.else); }
    }
  };
  for (const r of rules) if (r.place.where === 'ha' || r.place.where === 'ha_first') walk(r.body);
  return [...seen.values()];
}

function haStmts(P, stmts) {
  const out = [];
  for (const s of stmts) {
    if (s.do === 'scope') {
      const svc = s.domain === 'cover' ? `cover.${s.cmd === 'open' || s.cmd === 'on' ? 'open' : 'close'}_cover` : `light.turn_${s.cmd === 'on' ? 'on' : 'off'}`;
      const tgt = s.scope.kind === 'all' ? `entity_id: all` : `${s.scope.kind}_id: ${slug(s.scope.kind === 'floor' ? P.floors.find((f) => f.id === s.scope.id)?.name : areaById(P, s.scope.id)?.name)}`;
      out.push(`- action: ${svc}\n  target:\n    ${tgt}`);
    } else if (s.do === 'delay') out.push(`- delay:\n    milliseconds: ${Math.round(s.s * 1000)}`);
    else if (s.do === 'if') {
      let t = `- if:\n${ind(haCond(P, s.cond), 4)}\n  then:\n${ind(haStmts(P, s.then).join('\n'), 4)}`;
      if (s.else?.length) t += `\n  else:\n${ind(haStmts(P, s.else).join('\n'), 4)}`;
      out.push(t);
    } else {
      const c = circuitById(P, s.circuit); const ctrl = ctrlById(P, c.ctrl);
      const cmd = s.do === 'cover' ? s.cmd : s.do;
      out.push(`- action: ${haService(ctrl, `ks_${c.id}_${cmd}`)}  # ${circuitLabel(P, c)}`);
    }
  }
  return out;
}
export function predictedEntity(P, c) {
  const dom = c.type === 'switch' ? 'switch' : c.type === 'cover' ? 'cover' : 'light';
  return `${dom}.${slug(`${areaById(P, c.area)?.name || ''} ${c.name}`)}`;
}
function haCond(P, c) {
  if (c.type === 'is') { const t = circuitById(P, c.circuit); return `- condition: state\n  entity_id: ${predictedEntity(P, t)}  # przewidywany identyfikator\n  state: "${c.state}"`; }
  if (c.type === 'ha') return '- condition: template\n  value_template: "{{ true }}"';
  if (c.type === 'not') return `- condition: not\n  conditions:\n${ind(haCond(P, c.a), 4)}`;
  return `- condition: ${c.type}\n  conditions:\n${ind(haCond(P, c.a), 4)}\n${ind(haCond(P, c.b), 4)}`;
}
export function genHAAutomations(P) {
  const rules = allRules(P).filter((r) => r.place.where === 'ha' || r.place.where === 'ha_first');
  if (!rules.length) return '# Brak reguł wymagających Home Assistant — wszystko działa lokalnie na sterownikach.\n';
  const items = rules.map((r) => haAutomation(P, r));
  return `# Wklej do automations.yaml (albo do pakietu, np. packages/konfigurator.yaml pod kluczem automation:).\n${items.join('\n')}\n`;
}
export function haAutomation(P, r) {
  const tr = r.trigger; let trig = '';
  if (tr.type === 'button') trig = `- trigger: event\n  event_type: esphome.ks_button\n  event_data:\n    node: ${ctrlById(P, tr.ctrl)?.node}\n    input: ${tr.ch}\n    click: ${tr.click}`;
  else if (tr.type === 'state') trig = `- trigger: event\n  event_type: esphome.ks_state\n  event_data:\n    circuit: ${tr.circuit}\n    state: "${tr.to}"`;
  else if (tr.type === 'time') trig = `- trigger: time\n  at: "${pad2(tr.h)}:${pad2(tr.m)}:00"`;
  return `- id: ks_${r.id}\n  alias: ${q(`[Konfigurator] ${r.title}`)}\n  description: Wygenerowane przez Konfigurator instalacji — zmieniaj w projekcie.\n  mode: queued\n  triggers:\n${ind(trig, 4)}\n  actions:\n${ind(haStmts(P, r.body).join('\n'), 4)}`;
}
// Short preview of what a rule becomes, for the logic panel.
export function previewRule(P, r) {
  if (r.place.where === 'ha') return { where: 'Home Assistant (automations.yaml)', text: haAutomation(P, r) };
  if (r.trigger.type === 'hold_move') return { where: 'ESPHome', text: `# ${r.title}\non_press: cover.${r.trigger.dir}\non_release: cover.stop` };
  const head = r.trigger.type === 'time' ? `# ${r.title} — time: on_time ${pad2(r.trigger.h)}:${pad2(r.trigger.m)}`
    : r.trigger.type === 'state' ? `# ${r.title} — on_turn_${r.trigger.to}` : `# ${r.title} — ${CLICK[r.trigger.click]}`;
  return { where: `ESPHome · ${ctrlById(P, r.place.ctrl)?.node}${r.place.where === 'ha_first' ? ' (gdy HA niedostępny) + HA' : ''}`, text: `${head}\n${espStmts(P, r.body).join('\n')}` };
}
export function genHAPlan(P) {
  const msgs = [];
  for (const f of P.floors) msgs.push({ type: 'config/floor_registry/create', name: f.name, level: f.level ?? 0 });
  for (const a of P.areas) msgs.push({ type: 'config/area_registry/create', name: a.name, floor_id: slug(P.floors.find((f) => f.id === a.floor)?.name) || null });
  const labels = [...new Set(P.circuits.flatMap((c) => c.labels || []))];
  for (const l of labels) msgs.push({ type: 'config/label_registry/create', name: l });
  return msgs;
}
export function genSecrets(P, keyFor) {
  const lines = ['# Dopisz do secrets.yaml w katalogu ESPHome (Device Builder → Secrets). Klucze są losowe i zapisane w projekcie.'];
  for (const c of P.controllers) lines.push(`${c.node.replace(/-/g, '_')}_api_key: "${keyFor(c.node)}"`);
  if (P.controllers.some((c) => profileOf(c).generic)) lines.push('wifi_ssid: "MojaSiec"', 'wifi_password: "haslo-wifi"');
  return lines.join('\n') + '\n';
}
export function genWiring(P) {
  const rows = ['| Sterownik | Zacisk | Obwód | Typ | Pomieszczenie | Zabezpieczenie | Sterowany z |', '|---|---|---|---|---|---|---|'];
  for (const c of P.circuits) {
    const ctrl = ctrlById(P, c.ctrl);
    const from = P.inputs.filter((i) => ['single', 'double', 'hold'].some((k) => (i[k] || '').split(':')[1] === c.id))
      .map((i) => `${ctrlById(P, i.ctrl)?.name.split(' ').pop()} ${i.ch.toUpperCase().replace('_', ' ')} (${i.name})`).join(', ');
    rows.push(`| ${ctrl?.name} | ${c.out.toUpperCase().replace('_', ' ')}${c.type === 'cover' ? ` + ${c.out2 ? c.out2.toUpperCase().replace('_', ' ') : 'para'}` : ''} | ${c.name} | ${TYPE[c.type]} | ${areaById(P, c.area)?.name || '—'} | ${c.fuse || '—'} | ${from || '—'} |`);
  }
  return `# Zestawienie obwodów — ${P.name}\n\n${rows.join('\n')}\n`;
}
export const TYPE = { light: 'światło', switch: 'gniazdo / przekaźnik', cover: 'roleta' };

// ---------- validation ----------
export function validate(P) {
  const out = [];
  const w = (level, msg) => out.push({ level, msg });
  const nodes = new Set();
  for (const ctrl of P.controllers) {
    if (!/^[a-z0-9-]{1,31}$/.test(ctrl.node || '')) w('error', `${ctrl.name}: nazwa węzła „${ctrl.node}” — tylko małe litery, cyfry i myślniki (maks. 31 znaków).`);
    if (nodes.has(ctrl.node)) w('error', `Dwa sterowniki mają tę samą nazwę węzła „${ctrl.node}”.`);
    nodes.add(ctrl.node);
    const used = new Map();
    for (const c of P.circuits.filter((x) => x.ctrl === ctrl.id)) {
      for (const o of [c.out, c.type === 'cover' && !profileOf(ctrl).pairs ? c.out2 : null].filter(Boolean)) {
        if (used.has(o)) w('error', `${ctrl.name}: wyjście ${o.toUpperCase()} jest przypisane do „${used.get(o)}” i „${c.name}”.`);
        used.set(o, c.name);
      }
      if (profileOf(ctrl).pairs) {
        const m = pairMode(ctrl, pairOf(c.out));
        if (c.type === 'cover' && m !== 'cover') w('error', `${c.name}: roleta wymaga pary wyjść w trybie „roleta” (para ${pairOf(c.out)}).`);
        if (c.type !== 'cover' && m === 'cover') w('error', `${c.name}: wyjście ${c.out.toUpperCase()} należy do pary w trybie „roleta”.`);
      } else if (c.type === 'cover' && !c.out2) w('error', `${c.name}: roleta potrzebuje drugiego wyjścia (w dół).`);
      if (!c.area) w('warn', `${c.name}: brak pomieszczenia — w HA trafi do obszaru sterownika.`);
      if (c.type === 'cover' && (!c.open_s || !c.close_s)) w('warn', `${c.name}: brak skalibrowanych czasów przejazdu.`);
    }
  }
  for (const i of P.inputs) {
    for (const k of ['single', 'double', 'hold']) {
      const t = (i[k] || '').split(':')[1];
      if (t && !['light', 'cover', 'all', 'area', 'floor'].includes(t) && !circuitById(P, t)) w('error', `${i.name}: ${CLICK[k]} wskazuje nieistniejący obwód.`);
    }
    const hm = ['single', 'double', 'hold'].some((k) => /_hold:/.test(i[k] || ''));
    if (hm && (i.double || i.hold)) w('warn', `${i.name}: tryb „trzymaj” rolety obsługuje tylko pojedyncze wejście — 2× i przytrzymanie zostaną pominięte.`);
  }
  const rules = allRules(P);
  const ha = rules.filter((r) => r.place.where === 'ha');
  if (ha.length) w('info', `${ha.length} reguł obejmuje kilka sterowników albo cały dom i działa przez Home Assistant.`);
  return out;
}

// ---------- files, HA sync payload, detection, CSV ----------
export const extraYaml = (ctrl) => stripOwnYamlHeader(ctrl.extraYaml || '');
export const extraPath = (ctrl) => `konfigurator/${ctrl.node}_wlasne.yaml`;
// All files that go into the ESPHome config directory (paths relative to it). Secrets are merged separately.
export function genFiles(P) {
  const files = [];
  for (const c of P.controllers) {
    files.push({ path: `${c.node}.yaml`, content: genESPHome(P, c), ctrl: c.id });
    if (extraYaml(c)) files.push({ path: extraPath(c), content: `# Własny YAML dla ${c.name} — dołączany jako pakiet.\n${extraYaml(c)}\n`, ctrl: c.id });
  }
  return files;
}
export const secretsMap = (P, keyFor) => Object.fromEntries(P.controllers.map((c) => [`${c.node.replace(/-/g, '_')}_api_key`, keyFor(c.node)]));
// What the backend needs to bring Home Assistant in line with the project (idempotent).
export function genHASync(P) {
  const floorName = (id) => P.floors.find((f) => f.id === id)?.name;
  const floorHaId = (id) => P.floors.find((f) => f.id === id)?.ha_id || null;
  const areaName = (id) => areaById(P, id)?.name || null;
  return {
    floors: P.floors.map((f) => ({ id: f.id, name: f.name, level: f.level ?? 0, ha_id: f.ha_id || null })),
    areas: P.areas.map((a) => ({ id: a.id, name: a.name, floor: floorName(a.floor) || null, floor_ref: a.floor || null, floor_ha_id: floorHaId(a.floor), ha_id: a.ha_id || null })),
    labels: [...new Set(P.circuits.flatMap((c) => c.labels || []))],
    controllers: P.controllers.map((c) => ({
      node: c.node, name: c.name, entry: c.haEntry || null, area: areaName(c.area), address: c.address || `${c.node}.local`,
      id: c.id,
      children: [
        ...P.circuits.filter((x) => x.ctrl === c.id).map((x) => ({
          name: x.name, area: areaName(x.area), labels: x.labels || [],
          circuit_id: x.id, ha_device_id: x.ha_device_id || null, esphome_device_id: devId(x.id),
          // Pending phone label (saved locally, not yet confirmed in HA): a full
          // sync must push this name/area to HA instead of leaving the old one.
          label_sync: x.labelSync?.status && x.labelSync.status !== 'synced' ? x.labelSync.status : null,
        })),
        ...P.inputs.filter((i) => i.ctrl === c.id && (i.kind === 'button' || i.kind === 'contact')).map((i) => ({
          name: i.name, area: areaName(i.area), labels: [],
          input_id: `${i.ctrl}:${i.ch}`, ha_device_id: i.ha_device_id || null, esphome_device_id: devId(`${i.ctrl}_${i.ch}`),
        })),
      ],
    })),
    automations: genHAAutomations(P),
  };
}
// Apply the ids returned by POST /api/ha/sync to the project (device, floor
// and area mappings). Returns how many entries changed; the caller saves the
// project (mutate/autosave) so a later autosave cannot drop the mappings.
export function applyHASyncMappings(P, resp) {
  let changed = 0;
  for (const m of resp?.mappings || []) {
    if (!m?.ha_device_id) continue;
    if (m.circuit_id) for (const c of P.circuits || []) {
      if (c.id === m.circuit_id && c.ha_device_id !== m.ha_device_id) { c.ha_device_id = m.ha_device_id; changed++; }
      if (c.id === m.circuit_id && m.label_synced && c.labelSync?.status !== 'synced') {
        c.labelSync = { ...c.labelSync, status: 'synced' }; changed++;
      }
    }
    if (m.input_id) for (const i of P.inputs || []) {
      const [ctrl, ch] = String(m.input_id).split(':');
      if (i.ctrl === ctrl && i.ch === ch && i.ha_device_id !== m.ha_device_id) { i.ha_device_id = m.ha_device_id; changed++; }
    }
  }
  for (const m of resp?.floor_mappings || []) {
    if (!m?.floor_id || !m?.ha_id) continue;
    for (const f of P.floors || []) {
      if (f.id === m.floor_id && f.ha_id !== m.ha_id) { f.ha_id = m.ha_id; changed++; }
    }
  }
  for (const m of resp?.area_mappings || []) {
    if (!m?.area_id || !m?.ha_id) continue;
    for (const a of P.areas || []) {
      if (a.id === m.area_id && a.ha_id !== m.ha_id) { a.ha_id = m.ha_id; changed++; }
    }
  }
  return changed;
}
// HA device registry entry of an ESPHome device -> profile guess. ESPHome reports project "boneio.<model>" as manufacturer/model.
export function profileFromDevice(d) {
  const man = String(d.manufacturer || '').toLowerCase(); const model = String(d.model || '').toLowerCase();
  if (!man.includes('boneio') && !model.includes('boneio')) return null;
  const old = /v0_5|v0_6/.test(model) || /^0\.[56]/.test(String(d.sw_version || ''));
  if (model.includes('32x10')) {
    const pairs = {};
    if (model.includes('cover-mix')) for (let p = 1; p <= 8; p++) pairs[p] = 'cover';
    else if (model.includes('cover')) for (let p = 1; p <= 16; p++) pairs[p] = 'cover';
    return { profile: old ? 'boneio-gen1-v05' : 'boneio-gen1-v07', pairs, type: model.includes('switches') ? 'switch' : 'light' };
  }
  if (model.includes('8x10a')) return { profile: 'boneio-8x10a-gen2', pairs: {}, type: model.includes('switches') ? 'switch' : 'light' };
  if (model.includes('input24')) return { profile: 'boneio-input24-gen2', pairs: {} };
  return { profile: null, unsupported: model };
}
// Spreadsheet paste: "sterownik;wyjście;rodzaj;nazwa;pokój;etykiety;zabezpieczenie;otwieranie;zamykanie" (tab, ; or , separated).
export function parseCircuitsCSV(P, text) {
  const out = []; const errors = [];
  const typeOf = (t) => ({ światło: 'light', swiatlo: 'light', light: 'light', gniazdo: 'switch', przekaźnik: 'switch', switch: 'switch', roleta: 'cover', cover: 'cover' }[String(t).trim().toLowerCase()]);
  text.split(/\r?\n/).forEach((line, n) => {
    if (!line.trim() || /^sterownik/i.test(line)) return;
    const f = line.split(/\t|;/).map((x) => x.trim());
    const ctrl = P.controllers.find((c) => [c.id, c.node, c.name, c.name.split(' ').pop()].map((x) => x.toLowerCase()).includes((f[0] || '').toLowerCase()));
    const num = Number(String(f[1] || '').replace(/\D/g, ''));
    const type = typeOf(f[2] || 'światło');
    const area = P.areas.find((a) => a.name.toLowerCase() === (f[4] || '').toLowerCase());
    if (!ctrl) return errors.push(`Wiersz ${n + 1}: nieznany sterownik „${f[0]}”`);
    if (!num) return errors.push(`Wiersz ${n + 1}: brak numeru wyjścia`);
    if (!type) return errors.push(`Wiersz ${n + 1}: nieznany rodzaj „${f[2]}”`);
    if (f[4] && !area) errors.push(`Wiersz ${n + 1}: nieznany pokój „${f[4]}” — obwód bez pokoju`);
    const out1 = `out_${pad2(num)}`;
    const c = { id: `${ctrl.id}_o${pad2(num)}`, ctrl: ctrl.id, type, out: out1, name: f[3] || `Obwód ${num}`, area: area?.id || '',
      labels: (f[5] || '').split(',').map((x) => x.trim()).filter(Boolean), fuse: f[6] || '' };
    if (type === 'cover') { c.out2 = `out_${pad2(num + 1)}`; c.open_s = Number(f[7]) || 20; c.close_s = Number(f[8]) || Number(f[7]) || 20; }
    out.push(c);
  });
  return { circuits: out, errors };
}
