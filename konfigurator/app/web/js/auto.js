// Automatic setup without AI and ESPHome YAML import (pure functions, no DOM):
// runs in the browser and in Node tests (tools/test-auto.mjs).
//
// generateAutoProposal starts from a deep copy of the existing project and
// preserves everything in it (ids, keys, ruleIR, settings, button actions).
// Controllers are matched only by a non-empty haEntry or node — never by
// "both undefined". Missing fields of a matched controller are filled from
// HA / wizard / imported files; user settings are never overwritten, device
// types are never guessed, and re-running on an applied proposal adds nothing.
import { profileOf, outputs, inputs, pairOf, pairMode, slug, validate } from './gen.js';
import { emptyProject } from './model.js';

const clone = (v) => structuredClone(v);
const SYSTEM_SWITCH_IDS = new Set(['local_control', 'buzzer', 'can_bus_switch', 'restart', 'safe_mode']);
const CONTACT_CLASSES = new Set(['opening', 'door', 'window', 'garage_door', 'motion', 'moisture', 'smoke',
  'vibration', 'tamper', 'connectivity', 'battery', 'cold', 'gas', 'problem']);
const CORE_KNOWN = new Set(['substitutions', 'esphome', 'esp32', 'ethernet', 'wifi', 'logger', 'api', 'ota',
  'web_server', 'packages', 'time', 'dashboard_import']);
const PROFILE_KNOWN = {
  'boneio-gen1-v07': new Set([...CORE_KNOWN, 'light', 'switch', 'cover', 'binary_sensor', 'event', 'output']),
  'boneio-gen1-v05': new Set([...CORE_KNOWN, 'light', 'switch', 'cover', 'binary_sensor', 'event', 'output']),
  'boneio-8x10a-gen2': new Set([...CORE_KNOWN, 'light', 'switch', 'cover', 'binary_sensor', 'event', 'output', 'i2c', 'uart', 'modbus', 'pcf8574', 'debug', 'sensor']),
  'boneio-input24-gen2': new Set([...CORE_KNOWN, 'light', 'switch', 'cover', 'binary_sensor', 'event', 'output', 'i2c', 'uart', 'modbus', 'pcf8574', 'sensor']),
  'generic-esp32': new Set([...CORE_KNOWN, 'light', 'switch', 'cover', 'binary_sensor', 'event', 'output']),
};

function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}
export function projectHash(P) {
  const s = stableStringify(P ?? null);
  let h1 = 0x811c9dc5; let h2 = 0;
  for (let i = 0; i < s.length; i++) { h1 = Math.imul(h1 ^ s.charCodeAt(i), 0x01000193); h2 = (h2 * 31 + s.charCodeAt(i)) | 0; }
  return `${(h1 >>> 0).toString(16)}_${(h2 >>> 0).toString(16)}_${s.length}`;
}
const pad2 = (n) => String(n).padStart(2, '0');
const isEmpty = (v) => v === undefined || v === null || v === '';

// ============================================================================
// YAML subset parser (client fallback when the server parser is unavailable)
// Handles the regular 2-space ESPHome style: maps, lists, flow collections,
// quoted/plain scalars, block scalars and ESPHome tags (!secret, !include,
// !lambda … become {__tag__, value} and are never resolved).
// ============================================================================
function indentOf(line) { const m = line.match(/^( *)/); return m ? m[1].length : 0; }
function stripComment(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i).replace(/\s+$/, '');
  }
  return s;
}
function unquote(s) {
  s = s.trim();
  if (s.startsWith('"')) { try { return JSON.parse(s); } catch { return s.slice(1, -1); } }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}
function flowSplit(s) {
  const parts = []; let depth = 0; let q = null; let cur = '';
  for (const c of s) {
    if (q) { cur += c; if (c === q) q = null; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === '{' || c === '[') depth++;
    if (c === '}' || c === ']') depth--;
    if (c === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim() !== '') parts.push(cur);
  return parts;
}
function parseInline(s) {
  s = stripComment(String(s)).trim();
  if (s === '') return null;
  if (s.startsWith('!')) {
    const m = s.match(/^(![\w-]+)\s*(.*)$/s);
    return { __tag__: m[1], value: m[2] ? parseInline(m[2]) : null };
  }
  if (s.startsWith('&')) { const r = s.replace(/^&\S+\s*/, ''); return parseInline(r); }
  if (s.startsWith('*')) return s;
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim(); const o = {};
    if (inner) for (const part of flowSplit(inner)) {
      const i = part.indexOf(':');
      if (i < 0) o[unquote(part)] = null; else o[unquote(part.slice(0, i))] = parseInline(part.slice(i + 1));
    }
    return o;
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    return inner ? flowSplit(inner).map((p) => parseInline(p)) : [];
  }
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'") && s.length >= 2)) return unquote(s);
  const lower = s.toLowerCase();
  if (lower === 'true' || lower === 'yes') return true;
  if (lower === 'false' || lower === 'no') return false;
  if (lower === 'null' || s === '~') return null;
  if (/^-?0x[0-9a-f]+$/i.test(s)) return parseInt(s, 16);
  if (/^-?\d+$/.test(s)) return parseInt(s, 10);
  if (/^-?\d+\.\d+$/.test(s)) return parseFloat(s);
  return s;
}
const KEY_RE = /^((?:'[^']*')|(?:"(?:[^"\\]|\\.)*")|[^:\s][^:]*?)\s*:(?:\s+(.*))?$/;
function isMapEntry(content) { return KEY_RE.test(content) && !content.startsWith('"ON ') && !content.startsWith("'ON "); }

export function parseYamlSubset(text) {
  const lines = String(text).split(/\r?\n/);
  const isSkip = (i) => { const t = lines[i].trim(); return t === '' || t.startsWith('#') || t === '---'; };
  function skipBlank(i) { while (i < lines.length && isSkip(i)) i++; return i; }
  function blockScalar(i, parentIndent, folded) {
    const buf = []; let blockIndent = null;
    while (i < lines.length) {
      const raw = lines[i];
      if (raw.trim() === '') { buf.push(''); i++; continue; }
      const ind = indentOf(raw);
      if (ind <= parentIndent) break;
      if (blockIndent === null) blockIndent = ind;
      buf.push(raw.slice(blockIndent));
      i++;
    }
    while (buf.length && buf[buf.length - 1] === '') buf.pop();
    return [folded ? buf.join(' ') : buf.join('\n'), i];
  }
  function valueAfterKey(rest, i, keyIndent) {
    // i points to the line after the key line; rest is the inline remainder.
    const r = rest === undefined ? '' : stripComment(rest).trim();
    if (/^[|>][+-]?$/.test(r)) return blockScalar(i, keyIndent, r.startsWith('>'));
    if (r.startsWith('!')) {
      const m = r.match(/^(![\w-]+)\s*(.*)$/s);
      const tail = (m[2] || '').trim();
      if (/^[|>][+-]?$/.test(tail)) { const [v, ni] = blockScalar(i, keyIndent, tail.startsWith('>')); return [{ __tag__: m[1], value: v }, ni]; }
      if (tail === '') {
        const j0 = skipBlank(i);
        if (j0 < lines.length && indentOf(lines[j0]) > keyIndent) { const [v, ni] = parseBlock(i, indentOf(lines[j0])); return [{ __tag__: m[1], value: v }, ni]; }
        return [{ __tag__: m[1], value: null }, i];
      }
      return [{ __tag__: m[1], value: parseInline(tail) }, i];
    }
    if (r !== '') {
      // Possibly a multi-line flow collection.
      let acc = r; let ni = i;
      const open = (acc.match(/[\[{]/g) || []).length; const close = (acc.match(/[\]}]/g) || []).length;
      while (open !== close && ni < lines.length) { acc += ' ' + stripComment(lines[ni]).trim(); ni++; }
      return [parseInline(acc), ni];
    }
    const j = skipBlank(i);
    if (j < lines.length) {
      const ind = indentOf(lines[j]);
      const content = lines[j].slice(ind);
      if (ind > keyIndent) return parseBlock(i, ind);
      if (ind === keyIndent && (content.startsWith('- ') || content === '-')) return parseBlock(i, ind);
    }
    return [null, i];
  }
  function parseMap(i, indent) {
    const obj = {};
    for (;;) {
      i = skipBlank(i);
      if (i >= lines.length) break;
      const ind = indentOf(lines[i]);
      if (ind !== indent) break;
      const content = lines[i].slice(ind);
      if (content.startsWith('- ') || content === '-') break;
      const m = content.match(KEY_RE);
      if (!m) break;
      const key = unquote(m[1]);
      i++;
      const [v, ni] = valueAfterKey(m[2], i, indent);
      obj[key] = v; i = ni;
    }
    return [obj, i];
  }
  function parseList(i, indent) {
    const arr = [];
    for (;;) {
      i = skipBlank(i);
      if (i >= lines.length) break;
      const ind = indentOf(lines[i]);
      if (ind !== indent) break;
      const content = lines[i].slice(ind);
      if (!content.startsWith('- ') && content !== '-') break;
      const after = content === '-' ? '' : content.slice(2);
      const spaces = content.match(/^-\s*/)[0].length;
      const itemIndent = ind + spaces;
      const rest = after.replace(/^\s+/, '');
      if (rest.trim() === '') {
        i++;
        const j = skipBlank(i);
        if (j < lines.length && indentOf(lines[j]) > ind) { const [v, ni] = parseBlock(i, indentOf(lines[j])); arr.push(v); i = ni; }
        else arr.push(null);
        continue;
      }
      if (isMapEntry(rest)) {
        const saved = lines[i];
        lines[i] = ' '.repeat(itemIndent) + rest;
        const [v, ni] = parseMap(i, itemIndent);
        lines[i] = saved;
        arr.push(v); i = ni;
        continue;
      }
      if (/^[|>][+-]?$/.test(rest.trim()) || rest.trim().startsWith('!')) {
        const [v, ni] = valueAfterKey(rest.trim(), i + 1, ind);
        arr.push(v); i = ni;
        continue;
      }
      arr.push(parseInline(rest));
      i++;
    }
    return [arr, i];
  }
  function parseBlock(i, indent) {
    i = skipBlank(i);
    if (i >= lines.length) return [null, i];
    const ind = indentOf(lines[i]);
    if (ind < indent) return [null, i];
    const content = lines[i].slice(ind);
    if (content.startsWith('- ') || content === '-') return parseList(i, ind);
    if (isMapEntry(content)) return parseMap(i, ind);
    return [parseInline(content), i + 1];
  }
  const [v] = parseBlock(0, 0);
  return v;
}

const unwrap = (v) => {
  if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 2 && '__tag__' in v) return unwrap(v.value);
  if (Array.isArray(v)) return v.map(unwrap);
  if (v && typeof v === 'object') { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = unwrap(x); return o; }
  return v;
};
const tagOf = (v) => (v && typeof v === 'object' && !Array.isArray(v) && '__tag__' in v ? v.__tag__ : null);
function plainStr(v) {
  const u = unwrap(v);
  if (u === null || u === undefined || typeof u === 'object') return null;
  const s = String(u).trim();
  return s && s !== 'None' ? s : null;
}
function durationS(v) {
  const u = unwrap(v);
  if (typeof u === 'number') return Number.isInteger(u) ? u : u;
  if (typeof u === 'string') {
    const m = u.match(/^\s*(\d+(?:\.\d+)?)\s*(ms|s|m)?\s*$/);
    if (m) { let n = parseFloat(m[1]); if (m[2] === 'ms') n /= 1000; if (m[2] === 'm') n *= 60; return Number.isInteger(n) ? n : n; }
  }
  return null;
}
function collectRefs(v, acc) {
  const u = v;
  if (typeof u === 'string') { acc.push(u); return; }
  if (Array.isArray(u)) { u.forEach((x) => collectRefs(x, acc)); return; }
  if (u && typeof u === 'object') { if (tagOf(u)) { collectRefs(u.value, acc); return; } Object.values(u).forEach((x) => collectRefs(x, acc)); }
}
function dumpValue(v, indent) {
  const u = unwrap(v);
  const pad = ' '.repeat(indent);
  if (u === null || u === undefined) return 'null';
  if (Array.isArray(u)) {
    if (!u.length) return '[]';
    return '\n' + u.map((x) => `${pad}- ${typeof x === 'object' && x !== null ? dumpValue(x, indent + 2).trimStart() : dumpScalar(x)}`).join('\n');
  }
  if (typeof u === 'object') {
    const entries = Object.entries(u);
    if (!entries.length) return '{}';
    return '\n' + entries.map(([k, x]) => `${pad}${k}:${typeof x === 'object' && x !== null ? ' ' + dumpValue(x, indent + 2).trimStart() : ' ' + dumpScalar(x)}`).join('\n');
  }
  return dumpScalar(u);
}
function dumpScalar(u) {
  const s = String(u);
  return /[:#\n]|^\s|\s$/.test(s) && s !== '' ? JSON.stringify(s) : (s === '' ? '""' : s);
}
function dumpFragment(section, items) {
  const inner = items.map((it) => dumpValue(it, 2).trimStart());
  return `${section}:\n${inner.map((x) => (x.startsWith('-') ? `  ${x}` : `  - ${x}`)).join('\n')}`;
}

// ============================================================================
// Client-side ESPHome parser — same output shape as app/esphome_yaml.py
// ============================================================================
export function parseEsphomeYaml(text, extraPackageText = null, extraPackagePath = null) {
  const warnings = [];
  let data;
  try { data = parseYamlSubset(text); } catch (e) {
    return { error: `Błąd parsowania YAML: ${e.message}`, outputs: [], inputs: [], warnings, areas: [] };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { error: 'Plik YAML nie zawiera sekcji najwyższego poziomu', outputs: [], inputs: [], warnings, areas: [] };
  }
  const source = text.includes('wygenerowane przez Konfigurator') ? 'konfigurator'
    : /boneio/i.test(text) ? 'boneio-official' : 'unknown';
  const subs = (data.substitutions && typeof data.substitutions === 'object') ? data.substitutions : {};
  const esp = (data.esphome && typeof data.esphome === 'object') ? data.esphome : {};
  const espName = plainStr(esp.name);
  const node = plainStr(subs.name) || (espName && !espName.startsWith('$') ? espName : null);
  let friendly = plainStr(subs.friendly_name);
  if (!friendly) { const f2 = plainStr(esp.friendly_name); friendly = f2 && !f2.startsWith('$') ? f2 : null; }

  const project = (esp.project && typeof esp.project === 'object') ? esp.project : {};
  const projName = plainStr(project.name) || '';
  const version = plainStr(project.version) || '';
  const pairs = {};
  const pkgFiles = [];
  const internals = data.packages && typeof data.packages === 'object' ? data.packages.internals_packages : null;
  if (internals && typeof internals === 'object' && Array.isArray(internals.files)) {
    for (const f of internals.files) { const s = plainStr(f); if (s) pkgFiles.push(s); }
  }
  for (const f of pkgFiles) {
    const m = f.match(/boards\/(cover|output)\/out(\d+)_(\d+)\.yaml/);
    if (m) pairs[String((parseInt(m[2], 10) + 1) >> 1)] = m[1];
  }
  const joinedFiles = pkgFiles.join(' ');
  const hay = `${projName} ${version} ${text.slice(0, 6000)}`;
  let profile = null;
  if (hay.includes('input24')) profile = 'boneio-input24-gen2';
  else if (/8x10a/i.test(projName) || joinedFiles.includes('8x10a') || plainStr(subs.serial_prefix) === 'esp8') profile = 'boneio-8x10a-gen2';
  else if (projName.includes('32x10') || joinedFiles.includes('boards/') || hay.slice(0, 2000).includes('32x10')) {
    const old = /0\.[56]\b/.test(version) || hay.includes('v0_5') || hay.includes('v0_6') || joinedFiles.includes('devices_v0_5');
    profile = old ? 'boneio-gen1-v05' : 'boneio-gen1-v07';
  } else if (Array.isArray(data.output) && data.output.length && data.output.every((o) => o && unwrap(o).platform === 'gpio')) {
    profile = 'generic-esp32';
  }

  const areasOut = []; const areasByEsp = {}; const devices = {};
  for (const a of esp.areas || []) {
    if (a && typeof a === 'object') {
      const espId = plainStr(a.id) || ''; const name = plainStr(a.name) || '';
      const pid = espId.startsWith('a_') ? espId.slice(2) : espId;
      if (pid && name) { const rec = { id: pid, espId, name }; areasOut.push(rec); areasByEsp[espId] = rec; }
    }
  }
  for (const d of esp.devices || []) {
    if (d && typeof d === 'object') {
      const did = plainStr(d.id);
      if (did) devices[did] = { name: plainStr(d.name) || '', area_id: plainStr(d.area_id) || '' };
    }
  }
  function devInfo(item) {
    const devId = plainStr(item.device_id) || '';
    const info = devices[devId] || {};
    const aesp = info.area_id || '';
    const area = areasByEsp[aesp] ? areasByEsp[aesp].id : (aesp.startsWith('a_') ? aesp.slice(2) : aesp);
    return [info.name || null, area || ''];
  }

  const outputById = {}; const gpioOut = [];
  for (const o of data.output || []) {
    if (o && typeof o === 'object') {
      const oid = plainStr(o.id);
      const pinRaw = plainStr(o.pin) || (o.pin && typeof unwrap(o.pin) === 'object' ? plainStr(unwrap(o.pin).number) : null);
      if (oid) {
        outputById[oid] = /^out_\d+$/.test(oid) ? oid : oid;
        if (pinRaw) gpioOut.push(/^gpio/i.test(pinRaw) ? pinRaw.toUpperCase() : `GPIO${pinRaw}`);
      }
    }
  }
  function resolveOutput(item, fallbackId = '') {
    const raw = plainStr(item.output) || '';
    if (/^out_\d+$/.test(raw)) return raw;
    if (outputById[raw]) return outputById[raw];
    const m = (plainStr(item.id) || fallbackId).match(/(?:^|_)o_?(\d{1,2})$/) || (plainStr(item.id) || fallbackId).match(/out_?(\d{1,2})/i);
    return m ? `out_${pad2(parseInt(m[1], 10))}` : null;
  }

  const circuits = []; const entityToCircuit = {}; const unparsed = {};
  function addCircuit(section, item, type) {
    const eid = plainStr(item.id) || '';
    const [devName, area] = devInfo(item);
    const name = plainStr(item.name) || devName || '';
    const circ = { type, name, area, espId: eid };
    if (type === 'cover') {
      const ro = []; collectRefs(item.open_action, ro);
      const rc = []; collectRefs(item.close_action, rc);
      let pairMatch = null;
      for (const r of [...ro, ...rc]) { const pm = r.match(/^cover_(?:open|close)_(\d+)_out(\d+)$/); if (pm) { pairMatch = pm; break; } }
      const oo = ro.filter((r) => /^out_\d+$/.test(r)); const oc = rc.filter((r) => /^out_\d+$/.test(r));
      if (pairMatch) {
        const first = parseInt(pairMatch[2], 10);
        circ.out = `out_${pad2(first)}`; circ.out2 = `out_${pad2(first + 1)}`;
        pairs[String((first + 1) >> 1)] = 'cover';
      } else if (oo.length && oc.length) { circ.out = oo[0]; circ.out2 = oc[0]; }
      else {
        const out = resolveOutput(item, eid);
        if (out) { circ.out = out; circ.out2 = `out_${pad2(parseInt(out.split('_')[1], 10) + 1)}`; }
        else {
          (unparsed[section] ||= []).push(item);
          warnings.push(`Roleta "${name || eid}": nie można określić wyjść — fragment zachowano we własnym YAML`);
          return;
        }
      }
      const os = durationS(item.open_duration); if (os !== null) circ.open_s = os;
      const cs = durationS(item.close_duration); if (cs !== null) circ.close_s = cs;
      const dc = plainStr(item.device_class); if (dc) circ.deviceClass = dc;
    } else {
      const out = resolveOutput(item, eid);
      if (!out) {
        (unparsed[section] ||= []).push(item);
        warnings.push(`"${name || eid}": nie można określić numeru wyjścia — fragment zachowano we własnym YAML (typ urządzenia nie został zgadnięty)`);
        return;
      }
      circ.out = out;
      const restore = plainStr(item.restore_mode); if (restore) circ.restore = restore;
    }
    const m = eid.match(/^c_(.+)$/);
    circ.circuitId = m ? m[1] : null;
    circuits.push(circ);
    if (eid) entityToCircuit[eid] = circ.circuitId || eid;
  }
  for (const item of data.light || []) if (item && typeof item === 'object') addCircuit('light', item, 'light');
  for (const item of data.switch || []) {
    if (!item || typeof item !== 'object') continue;
    const sid = plainStr(item.id) || '';
    if (SYSTEM_SWITCH_IDS.has(sid)) continue;
    const platform = plainStr(item.platform);
    if (platform === 'output' || 'device_id' in item || platform === 'gpio' || (platform === 'template' && sid.startsWith('c_'))) {
      addCircuit('switch', item, 'switch');
    }
  }
  for (const item of data.cover || []) if (item && typeof item === 'object') addCircuit('cover', item, 'cover');

  function flatten(actions, acc, flags) {
    if (!actions) return;
    const list = Array.isArray(actions) ? actions : [actions];
    for (const act of list) {
      if (!act || typeof act !== 'object') continue;
      for (const [key, val] of Object.entries(act)) {
        if (key === 'if' && val && typeof val === 'object') {
          const condText = stableStringify(unwrap(val.condition));
          if (condText.includes('current_operation')) {
            const elseActs = []; flatten(val.else || [], elseActs, flags);
            for (const [v, cid] of elseActs) if (v === 'cover_up' || v === 'cover_down') acc.push([v, cid]);
            continue;
          }
          if (condText.includes('api.connected') && condText.includes('not')) flags.ha_first = true;
          const before = acc.length;
          flatten(val.then || [], acc, flags);
          if (acc.length === before) flatten(val.else || [], acc, flags);
          continue;
        }
        if (key === 'event.trigger') { flags.event_trigger = true; continue; }
        if (key === 'homeassistant.event') { flags.ha_event = true; continue; }
        const m = key.match(/^(light|switch|cover|output)\.(.+)$/);
        if (m) {
          const [, domain, verb] = m;
          if (domain === 'output') continue;
          const refs = []; collectRefs(val, refs);
          const target = refs[0] || '';
          if (/^cover_(open|close)_\d+_out\d+$/.test(target)) continue;
          const cid = entityToCircuit[target];
          if (!cid) {
            if (target && target !== 'local_control') warnings.push(`Pominięto akcję ${key}: ${target} (nieznany obwód)`);
            continue;
          }
          if (domain === 'cover') {
            if (verb === 'open') acc.push(['cover_up', cid]);
            else if (verb === 'close') acc.push(['cover_down', cid]);
            continue;
          }
          const mapped = { toggle: 'toggle', turn_on: 'on', turn_off: 'off' }[verb];
          if (mapped) acc.push([mapped, cid]);
        }
      }
    }
  }
  function bindingFrom(acts, inputName, clickLabel) {
    if (!acts.length) return '';
    if (acts.length === 1) return `${acts[0][0]}:${acts[0][1]}`;
    const verbs = new Set(acts.map(([v]) => v));
    const byId = {};
    for (const c of circuits) byId[c.circuitId || c.espId] = c;
    if ((verbs.has('off') || verbs.has('on')) && verbs.size === 1) {
      const verb = [...verbs][0];
      const targetSet = new Set(acts.map(([, c]) => c));
      const domain = acts.every(([, c]) => byId[c]?.type === 'light') ? 'light'
        : acts.every(([, c]) => byId[c]?.type === 'cover') ? 'cover' : null;
      if (domain) {
        const areas = new Set(acts.map(([, c]) => byId[c].area || ''));
        if (areas.size === 1) {
          const area = [...areas][0];
          const inArea = new Set(circuits.filter((c) => c.type === domain && (c.area || '') === area).map((c) => c.circuitId || c.espId));
          if (area && inArea.size === targetSet.size && [...inArea].every((x) => targetSet.has(x))) {
            warnings.push(`Przycisk "${inputName}": zakres akcji odtworzono jako cały pokój (plik nie zapisuje zakresu wprost) — sprawdź`);
            return `scope:${domain}:area:${area}`;
          }
        }
        const allInDomain = new Set(circuits.filter((c) => c.type === domain).map((c) => c.circuitId || c.espId));
        if (allInDomain.size === targetSet.size && [...allInDomain].every((x) => targetSet.has(x)) && targetSet.size >= 2) {
          warnings.push(`Przycisk "${inputName}": zakres akcji odtworzono jako wszystkie obwody z pliku (plik nie zapisuje zakresu wprost) — sprawdź, czy to nie piętro`);
          return `scope:${domain}:all:`;
        }
      }
      warnings.push(`Przycisk "${inputName}" (${clickLabel}): akcja steruje kilkoma obwodami — zachowano pierwszą`);
      return `${acts[0][0]}:${acts[0][1]}`;
    }
    warnings.push(`Przycisk "${inputName}" (${clickLabel}): złożona akcja — zachowano pierwszą`);
    return `${acts[0][0]}:${acts[0][1]}`;
  }
  function classifyClick(item) {
    const timing = Array.isArray(item.timing) ? item.timing.map((t) => String(unwrap(t))) : [];
    if (!timing.length) return null;
    if (timing[0].includes('at least')) return 'hold';
    if (timing.filter((t) => t.startsWith('ON ')).length >= 2) return 'double';
    return 'single';
  }

  const inputsOut = []; const gpioIn = [];
  for (const item of data.binary_sensor || []) {
    if (!item || typeof item !== 'object') continue;
    const iid = plainStr(item.id) || '';
    const pin = unwrap(item.pin);
    if (pin && typeof pin === 'object') {
      const n = plainStr(pin.number);
      if (n) gpioIn.push(/^gpio/i.test(n) ? n.toUpperCase() : `GPIO${n}`);
    }
    if (item.disabled_by_default === true) continue;
    if (!/^in_\d+$/.test(iid)) { warnings.push(`Wejście "${plainStr(item.name) || iid}": nietypowy identyfikator — pominięto`); continue; }
    let [devName, area] = devInfo(item);
    if (!devName && !area) {
      for (const [did, dinfo] of Object.entries(devices)) {
        if (did.endsWith(`_${iid}`)) {
          devName = dinfo.name || null;
          const aesp = dinfo.area_id || '';
          area = areasByEsp[aesp] ? areasByEsp[aesp].id : (aesp.startsWith('a_') ? aesp.slice(2) : aesp);
          break;
        }
      }
    }
    let name = plainStr(item.name) || devName || iid;
    if (/^IN \d+$/.test(name)) name = devName || name;
    const clickFlags = { single: {}, double: {}, hold: {} };
    const acts = { single: [], double: [], hold: [] };
    const hasOn = ['on_press', 'on_multi_click', 'on_release'].some((k) => k in item);
    if (item.on_press) flatten(item.on_press, acts.single, clickFlags.single);
    if (Array.isArray(item.on_multi_click)) {
      for (const sub of item.on_multi_click) {
        if (sub && typeof sub === 'object') {
          const click = classifyClick(sub);
          if (click) flatten(sub.then, acts[click], clickFlags[click]);
        }
      }
    }
    const flags = {};
    for (const cf of Object.values(clickFlags)) for (const [k, v] of Object.entries(cf)) flags[k] = flags[k] || v;
    if (item.on_release && acts.single.length === 1 && ['cover_up', 'cover_down'].includes(acts.single[0][0])) {
      acts.single = [[`${acts.single[0][0]}_hold`, acts.single[0][1]]];
    }
    const deviceClass = plainStr(item.device_class);
    let kind = 'button';
    if (!hasOn && deviceClass && CONTACT_CLASSES.has(deviceClass)) kind = 'contact';
    else if (!hasOn && deviceClass && deviceClass !== 'button') kind = 'contact';
    else if (!hasOn && item.internal !== true && !('device_id' in item) && !deviceClass && source !== 'konfigurator') {
      kind = 'button';
      warnings.push(`Wejście "${name}": brak akcji w pliku — przyjęto jako przycisk (sprawdź ręcznie)`);
    }
    const single = acts.single.length ? bindingFrom(acts.single, name, '1×') : '';
    const double = acts.double.length ? bindingFrom(acts.double, name, '2×') : '';
    const hold = acts.hold.length ? bindingFrom(acts.hold, name, 'przytrzymanie') : '';
    const clickLabel = { single: '1×', double: '2×', hold: 'przytrzymanie' };
    for (const click of ['single', 'double', 'hold']) {
      const bound = click === 'single' ? single : click === 'double' ? double : hold;
      if (clickFlags[click].ha_event && !bound) {
        warnings.push(`Przycisk "${name}" (${clickLabel[click]}): akcja idzie przez Home Assistant i nie da się jej odtworzyć z samego pliku ESPHome`);
      }
    }
    const rec = {
      id: iid, kind, name, area, single, double, hold,
      mode: flags.ha_first ? 'ha_first' : 'local',
      toHA: Boolean(flags.event_trigger || flags.ha_event),
    };
    if (kind === 'contact' && deviceClass) rec.deviceClass = deviceClass;
    inputsOut.push(rec);
  }

  let address = null;
  for (const sec of ['ethernet', 'wifi']) {
    const block = data[sec];
    if (block && typeof block === 'object') address = plainStr(block.use_address) || address;
  }
  const web = 'web_server' in data;

  let wlasneRef = null;
  const pkgs = data.packages && typeof data.packages === 'object' ? data.packages : {};
  for (const v of Object.values(pkgs)) {
    const check = (x) => { if (tagOf(x) === '!include') { const p = plainStr(unwrap(x)); if (p && p.includes('wlasne')) wlasneRef = p; } };
    check(v);
    if (v && typeof v === 'object' && !Array.isArray(v)) Object.values(v).forEach(check);
  }
  const extraParts = [];
  if (extraPackageText !== null && extraPackageText !== undefined) {
    if (String(extraPackageText).trim()) extraParts.push(String(extraPackageText).replace(/\s+$/, ''));
  } else if (wlasneRef) {
    warnings.push(`Plik dołącza własny YAML (${wlasneRef}), ale nie dołączono jego treści — odtwórz go z katalogu ESPHome (skan katalogu robi to automatycznie)`);
  }
  const known = PROFILE_KNOWN[profile] || new Set([...CORE_KNOWN, 'light', 'switch', 'cover', 'binary_sensor', 'event', 'output']);
  const rawSecs = {};
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z_][\w]*):/);
    if (m) { cur = m[1]; rawSecs[cur] = [line]; }
    else if (cur) rawSecs[cur].push(line);
  }
  for (const [sec, ls] of Object.entries(rawSecs)) {
    if (!known.has(sec)) extraParts.push(ls.join('\n').replace(/\s+$/, ''));
  }
  for (const [sec, items] of Object.entries(unparsed)) extraParts.push(dumpFragment(sec, items));
  const extraYaml = extraParts.filter((p) => p.trim()).join('\n\n');

  const result = {
    node, name: friendly, profile, source, address, web, pairs,
    areas: areasOut, outputs: circuits, inputs: inputsOut,
    extraYaml, warnings, extraPackagePath: extraPackagePath || null, error: null,
  };
  if (profile === 'generic-esp32') { result.gpioOut = gpioOut; result.gpioIn = gpioIn; }
  const ctrlAreaName = plainStr(esp.area);
  if (ctrlAreaName) result.ctrlAreaName = ctrlAreaName;
  if (!node && !circuits.length && !inputsOut.length) {
    result.error = 'Nie znaleziono rozpoznawalnych elementów ESPHome w pliku YAML. Upewnij się, że to plik boneIO lub wygenerowany przez konfigurator.';
  }
  return result;
}

// ============================================================================
// Terminal allocator (shared by wizard counts and room templates)
// ============================================================================
function usedOuts(P, ctrlId) {
  const s = new Set();
  for (const c of P.circuits.filter((x) => x.ctrl === ctrlId)) { s.add(c.out); if (c.out2) s.add(c.out2); }
  return s;
}
function takeCover(P) {
  const boards = P.controllers.filter((c) => profileOf(c).pairs);
  const others = P.controllers.filter((c) => !profileOf(c).pairs);
  for (const c of boards) {
    const used = usedOuts(P, c.id);
    const order = Array.from({ length: 16 }, (_, k) => 16 - k)
      .sort((x, y) => ((c.pairs?.[y] === 'cover') ? 1 : 0) - ((c.pairs?.[x] === 'cover') ? 1 : 0));
    for (const p of order) {
      const a = `out_${pad2(2 * p - 1)}`; const b = `out_${pad2(2 * p)}`;
      if (used.has(a) || used.has(b)) continue;
      c.pairs = { ...(c.pairs || {}), [p]: 'cover' };
      return [c, a, b];
    }
  }
  for (const c of others) {
    const outs = outputs(c).map((o) => o.id);
    const used = usedOuts(P, c.id);
    for (let i = 0; i + 1 < outs.length; i += 2) {
      if (!used.has(outs[i]) && !used.has(outs[i + 1])) return [c, outs[i], outs[i + 1]];
    }
    // Neighbouring pair broken by earlier allocations: any two free adjacent outputs.
    for (let i = 0; i + 1 < outs.length; i++) {
      if (!used.has(outs[i]) && !used.has(outs[i + 1])) return [c, outs[i], outs[i + 1]];
    }
  }
  return null;
}
function takeOut(P, preferCtrlId = null) {
  const order = [preferCtrlId, ...P.controllers.map((c) => c.id)].filter(Boolean).filter((id, i, a) => a.indexOf(id) === i);
  const ctrls = order.map((id) => P.controllers.find((c) => c.id === id)).filter(Boolean);
  for (const c of ctrls) {
    const arc = profileOf(c);
    const used = usedOuts(P, c.id);
    for (const o of outputs(c)) {
      if (used.has(o.id)) continue;
      if (arc.pairs && pairMode(c, pairOf(o.id)) === 'cover') continue;
      return [c, o.id];
    }
  }
  for (const c of P.controllers.filter((x) => profileOf(x).pairs)) {
    const used = usedOuts(P, c.id);
    for (let p = 1; p <= 16; p++) {
      if (pairMode(c, p) === 'cover' && !used.has(`out_${pad2(2 * p - 1)}`) && !used.has(`out_${pad2(2 * p)}`)) {
        c.pairs[p] = 'output';
        return takeOut(P, preferCtrlId);
      }
    }
  }
  return null;
}
function takeIn(P, preferCtrlId = null) {
  const order = [preferCtrlId, ...P.controllers.map((c) => c.id)].filter(Boolean).filter((id, i, a) => a.indexOf(id) === i);
  for (const id of order) {
    const c = P.controllers.find((x) => x.id === id);
    if (!c) continue;
    const used = new Set(P.inputs.filter((i) => i.ctrl === id && i.kind !== 'unused').map((i) => i.ch));
    for (const io of inputs(c)) if (!used.has(io.id)) return [c, io.id];
  }
  return null;
}
function freshCircuitId(P, ctrlId, out) {
  const base = `${ctrlId}_o${out.split('_')[1]}`;
  if (!P.circuits.some((c) => c.id === base)) return base;
  let n = 2; let id = `${base}_${n}`;
  while (P.circuits.some((c) => c.id === id)) id = `${base}_${++n}`;
  return id;
}
const isCoverButton = (inp) => ['single', 'double', 'hold'].some((k) => String(inp[k] || '').startsWith('cover_'));

export function ensureCoverButtons(P, areaIds, warnings = []) {
  const wanted = new Set(areaIds);
  for (const cv of P.circuits.filter((c) => c.type === 'cover' && wanted.has(c.area))) {
    const area = P.areas.find((a) => a.id === cv.area);
    for (const dir of ['up', 'down']) {
      const verb = dir === 'up' ? 'cover_up_hold' : 'cover_down_hold';
      const alt = dir === 'up' ? 'cover_up' : 'cover_down';
      const exists = P.inputs.some((i) => i.single === `${verb}:${cv.id}` || i.single === `${alt}:${cv.id}`);
      if (exists) continue;
      const got = takeIn(P, cv.ctrl);
      if (!got) { warnings.push(`${area?.name || cv.area}: zabrakło wejść na przycisk rolety ${cv.name}`); continue; }
      const [c, ch] = got;
      P.inputs.push({
        ctrl: c.id, ch, kind: 'button',
        name: `${area?.name || ''} ${cv.name.toLowerCase()} ${dir === 'up' ? '▲' : '▼'}`.trim(),
        area: cv.area, mode: 'local', toHA: true, single: `${verb}:${cv.id}`, double: '', hold: '',
      });
    }
  }
  return warnings;
}

/** Allocate missing wizard/template counts per area into P (mutates P; pass a clone). */
export function allocateRooms(P, specs, warnings = []) {
  const areaName = (id) => P.areas.find((a) => a.id === id)?.name || id;
  let capacityWarned = false;
  const capWarn = (msg) => {
    warnings.push(msg);
    if (!capacityWarned) {
      capacityWarned = true;
      warnings.push('Zabrakło miejsca na sterownikach — dodaj kolejny sterownik (przycisk „+ Sterownik” w kreatorze albo w Rozdzielnicy), konfigurator nie dodaje sprzętu bez Twojej zgody');
    }
  };
  // Covers first (pair boards take them from the top pair down, like buildFromWizard).
  for (const spec of specs) {
    const have = P.circuits.filter((c) => c.area === spec.areaId && c.type === 'cover').length;
    const missing = Math.max(0, (spec.counts.covers || 0) - have);
    for (let k = 0; k < missing; k++) {
      const t = takeCover(P);
      if (!t) { capWarn(`${areaName(spec.areaId)}: zabrakło wyjść na roletę`); continue; }
      const [c, o1, o2] = t;
      const idx = P.circuits.filter((x) => x.area === spec.areaId && x.type === 'cover').length;
      P.circuits.push({
        id: freshCircuitId(P, c.id, o1), ctrl: c.id, type: 'cover', out: o1, out2: o2,
        name: (spec.counts.covers > 1 ? `Roleta ${idx + 1}` : 'Roleta'), area: spec.areaId,
        labels: ['rolety'], open_s: 20, close_s: 20,
      });
    }
  }
  // Lights and sockets.
  for (const spec of specs) {
    const kinds = [];
    const haveLight = P.circuits.filter((c) => c.area === spec.areaId && c.type === 'light').length;
    const haveSwitch = P.circuits.filter((c) => c.area === spec.areaId && c.type === 'switch').length;
    for (let k = haveLight; k < (spec.counts.lights || 0); k++) kinds.push('light');
    for (let k = haveSwitch; k < (spec.counts.sockets || 0); k++) kinds.push('switch');
    const lc = { light: haveLight, switch: haveSwitch };
    for (const t of kinds) {
      const got = takeOut(P);
      if (!got) { capWarn(`${areaName(spec.areaId)}: zabrakło wyjść (${t === 'light' ? 'światło' : 'gniazdo'})`); continue; }
      const [c, o] = got;
      lc[t]++;
      const total = t === 'light' ? spec.counts.lights : spec.counts.sockets;
      const name = t === 'light'
        ? (total > 1 ? (lc.light === 1 ? 'Sufit' : `Światło ${lc.light}`) : 'Sufit')
        : (total > 1 ? `Gniazdo ${lc.switch}` : 'Gniazdo');
      P.circuits.push({
        id: freshCircuitId(P, c.id, o), ctrl: c.id, type: t, out: o, name,
        area: spec.areaId, labels: [t === 'light' ? 'oświetlenie' : 'gniazda'],
      });
    }
  }
  // Room buttons.
  for (const spec of specs) {
    const nb = spec.counts.buttons || 0;
    if (!nb) continue;
    const lights = P.circuits.filter((c) => c.area === spec.areaId && c.type === 'light');
    const haveButtons = P.inputs.filter((i) => i.area === spec.areaId && i.kind === 'button' && !isCoverButton(i)).length;
    for (let k = haveButtons; k < nb; k++) {
      const target = lights[k] || lights[0];
      const got = takeIn(P, target?.ctrl || null);
      if (!got) { capWarn(`${areaName(spec.areaId)}: zabrakło wejść na przycisk ${k + 1}`); continue; }
      const [c, ch] = got;
      const second = lights[k + nb];
      P.inputs.push({
        ctrl: c.id, ch, kind: 'button', name: nb > 1 ? `${areaName(spec.areaId)} ${k + 1}` : areaName(spec.areaId),
        area: spec.areaId, mode: 'local', toHA: true,
        single: target ? `toggle:${target.id}` : 'ha',
        double: second ? `toggle:${second.id}` : '',
        hold: lights.length ? `scope:light:area:${spec.areaId}` : '',
      });
    }
  }
  ensureCoverButtons(P, specs.map((s) => s.areaId), warnings);
  return warnings;
}

export function applyRoomTemplate(P, areaIds, counts = { lights: 1, sockets: 0, covers: 0, buttons: 1 }) {
  const specs = (areaIds || [])
    .map((id) => P.areas.find((a) => a.id === id || a.name === id)).filter(Boolean)
    .map((a) => ({ areaId: a.id, counts }));
  return allocateRooms(P, specs, []);
}

// ============================================================================
// Suggested automations (ruleIR) — presented for the user to choose, applied
// only via applySuggestedRules. origin 'auto' keeps Blockly from deleting them.
// ============================================================================
export function buildSuggestedRules(P) {
  const rules = [];
  if (P.circuits.some((c) => c.type === 'light')) {
    rules.push({
      id: 'auto_wieczorem_swiatla', origin: 'auto', title: 'Wieczorem wyłącz wszystkie światła',
      trigger: { type: 'time', h: 22, m: 0 },
      body: [{ do: 'scope', domain: 'light', cmd: 'off', scope: { kind: 'all', id: '' } }],
    });
  }
  if (P.circuits.some((c) => c.type === 'cover')) {
    rules.push({
      id: 'auto_wieczorem_rolety', origin: 'auto', title: 'Wieczorem zamknij wszystkie rolety',
      trigger: { type: 'time', h: 22, m: 30 },
      body: [{ do: 'scope', domain: 'cover', cmd: 'close', scope: { kind: 'all', id: '' } }],
    });
    rules.push({
      id: 'auto_rano_rolety', origin: 'auto', title: 'Rano otwórz wszystkie rolety',
      trigger: { type: 'time', h: 7, m: 0 },
      body: [{ do: 'scope', domain: 'cover', cmd: 'open', scope: { kind: 'all', id: '' } }],
    });
  }
  return rules;
}
export function applySuggestedRules(P, rules) {
  P.ruleIR ||= [];
  let added = 0;
  for (const r of rules || []) {
    if (P.ruleIR.some((x) => x.id === r.id)) continue;
    P.ruleIR.push({ ...clone(r), origin: r.origin || 'auto' });
    added++;
  }
  return added;
}

// ============================================================================
// Automatic proposal
// ============================================================================
function findCtrl(P, { haEntry, node }) {
  if (haEntry) { const hit = P.controllers.find((c) => c.haEntry === haEntry); if (hit) return hit; }
  if (node) { const hit = P.controllers.find((c) => c.node === node); if (hit) return hit; }
  return null;
}
function freshCtrlId(P) {
  const used = new Set(P.controllers.map((c) => c.id));
  let n = 1;
  while (used.has(`r${n}`)) n++;
  return `r${n}`;
}
function mergeCtrlFields(existing, incoming) {
  for (const k of ['name', 'profile', 'address', 'haEntry', 'gpioOut', 'gpioIn', 'board', 'area']) {
    if (isEmpty(existing[k]) && !isEmpty(incoming[k])) existing[k] = clone(incoming[k]);
  }
  if (existing.web === undefined && incoming.web !== undefined) existing.web = incoming.web;
  if (incoming.pairs) {
    existing.pairs = { ...(existing.pairs || {}) };
    for (const [k, v] of Object.entries(incoming.pairs)) if (existing.pairs[k] === undefined) existing.pairs[k] = v;
  }
  if (isEmpty(existing.extraYaml) && incoming.extraYaml) existing.extraYaml = incoming.extraYaml;
}
function addCtrl(P, incoming) {
  const c = clone(incoming);
  if (!c.id || P.controllers.some((x) => x.id === c.id)) c.id = freshCtrlId(P);
  c.pairs = { ...(c.pairs || {}) };
  P.controllers.push(c);
  return c;
}
function freshSlugId(items, base) {
  let id = slug(base);
  if (!items.some((x) => x.id === id)) return id;
  let n = 2;
  while (items.some((x) => x.id === `${slug(base)}_${n}`)) n++;
  return `${slug(base)}_${n}`;
}
function ensureFloor(P, name, level) {
  const hit = P.floors.find((f) => f.name.toLowerCase() === String(name).toLowerCase() || f.id === slug(name));
  if (hit) return hit;
  const f = { id: freshSlugId(P.floors, name), name, level: level ?? P.floors.length };
  P.floors.push(f);
  return f;
}
function ensureArea(P, name, floorId, preferredId = null) {
  const byName = P.areas.find((a) => a.name.toLowerCase() === String(name).toLowerCase());
  if (byName) {
    if (!byName.floor && floorId) byName.floor = floorId;
    return byName;
  }
  if (preferredId && !P.areas.some((a) => a.id === preferredId)) {
    const a = { id: preferredId, name, floor: floorId };
    P.areas.push(a);
    return a;
  }
  const a = { id: freshSlugId(P.areas, name), name, floor: floorId };
  P.areas.push(a);
  return a;
}
export function generateAutoProposal(opts = {}) {
  const {
    project: existingProject = null, found = [], haAreas = [], haFloors = [],
    wizard = null, imports = [], haKeys = {}, templateRooms = [],
    templateCounts = { lights: 1, sockets: 0, covers: 0, buttons: 1 },
    defaultProfile = null, profileFromDeviceFn = null,
  } = opts;
  const warnings = [];
  const P = clone(existingProject) || emptyProject();
  P.keys ||= {}; P.settings ||= clone(emptyProject().settings);
  P.floors ||= []; P.areas ||= []; P.controllers ||= []; P.circuits ||= []; P.inputs ||= []; P.ruleIR ||= [];
  if (!P.floors.length) P.floors.push({ id: 'parter', name: 'Parter', level: 0 });
  const baseHash = projectHash(existingProject || P);

  // --- Floors and areas from HA (real floor names; rooms only, no invented circuits)
  const floorByHaId = new Map((haFloors || []).map((f) => [f.floor_id, f]));
  for (const a of haAreas || []) {
    if (!a?.name) continue;
    const haFloor = a.floor_id ? floorByHaId.get(a.floor_id) : null;
    const floorName = a.floor_name || haFloor?.name || null;
    const floor = floorName ? ensureFloor(P, floorName, haFloor?.level) : (P.floors[0] || ensureFloor(P, 'Parter', 0));
    ensureArea(P, a.name, floor.id, slug(a.name));
  }

  // --- Controllers discovered in HA
  if (profileFromDeviceFn) {
    for (const d of found || []) {
      const g = profileFromDeviceFn(d);
      if (!g?.profile) continue;
      const node = /\.local$/.test(d.host || '') ? d.host.replace(/\.local$/, '')
        : slug(d.title || d.name || 'boneio').replace(/_/g, '-');
      const incoming = {
        name: d.name || d.title || 'Sterownik', node: node.slice(0, 31), profile: g.profile,
        pairs: g.pairs || {}, address: d.host || '', haEntry: d.entry_id || undefined, web: true,
      };
      const hit = findCtrl(P, incoming);
      if (hit) mergeCtrlFields(hit, incoming);
      else addCtrl(P, incoming);
    }
  }

  // --- Controllers added in the wizard
  for (const wc of wizard?.controllers || []) {
    if (!wc?.profile) continue;
    const hit = findCtrl(P, wc);
    if (hit) mergeCtrlFields(hit, wc);
    else addCtrl(P, wc);
  }

  // --- Imported ESPHome files
  for (const parsed of imports || []) {
    if (!parsed || parsed.error) { if (parsed?.error) warnings.push(String(parsed.error)); continue; }
    for (const w of parsed.warnings || []) warnings.push(`${parsed.node || 'plik'}: ${w}`);
    const areaMap = {};
    for (const a of parsed.areas || []) {
      const rec = ensureArea(P, a.name, P.floors[0]?.id, a.id || null);
      if (a.id) areaMap[a.id] = rec.id;
      areaMap[a.name] = rec.id;
    }
    const resolveArea = (areaId) => {
      if (!areaId) return '';
      if (areaMap[areaId]) return areaMap[areaId];
      const byId = P.areas.find((a) => a.id === areaId);
      if (byId) return byId.id;
      const rec = { id: areaId, name: areaId, floor: P.floors[0]?.id || 'parter' };
      P.areas.push(rec);
      areaMap[areaId] = rec.id;
      return rec.id;
    };
    let ctrl = parsed.node ? findCtrl(P, { node: parsed.node }) : null;
    const incoming = {
      name: parsed.name || parsed.node || 'Sterownik', node: parsed.node || undefined,
      profile: parsed.profile || undefined, pairs: parsed.pairs || {},
      address: parsed.address || '', web: parsed.web !== false,
      extraYaml: parsed.extraYaml || '',
    };
    if (parsed.gpioOut) incoming.gpioOut = parsed.gpioOut;
    if (parsed.gpioIn) incoming.gpioIn = parsed.gpioIn;
    if (ctrl) {
      const hadExtra = !isEmpty(ctrl.extraYaml);
      mergeCtrlFields(ctrl, incoming);
      if (parsed.extraYaml && hadExtra && ctrl.extraYaml !== parsed.extraYaml) {
        warnings.push(`${parsed.node}: własny YAML z pliku różni się od zapisanego w projekcie — zachowano projektowy`);
      }
    } else if (parsed.node) {
      if (!incoming.profile) incoming.profile = defaultProfile || 'boneio-gen1-v07';
      ctrl = addCtrl(P, incoming);
    }
    if (!ctrl) {
      warnings.push('Plik bez nazwy węzła — pominięto sterownik (nie zgaduję tożsamości)');
      continue;
    }
    if (parsed.ctrlAreaName && isEmpty(ctrl.area)) {
      const rec = ensureArea(P, parsed.ctrlAreaName, P.floors[0]?.id, null);
      ctrl.area = rec.id;
    }
    const circuitMap = {};
    for (const out of parsed.outputs || []) {
      const area = resolveArea(out.area || '');
      const existing = P.circuits.find((c) => c.ctrl === ctrl.id && (c.out === out.out || (out.out2 && c.out2 === out.out2)));
      if (existing) {
        if (out.type && existing.type !== out.type) {
          warnings.push(`${ctrl.name}: wyjście ${out.out} jest ${existing.type}, a w pliku ${out.type} („${out.name}”) — zachowano typ z projektu`);
        }
        if (isEmpty(existing.name) && out.name) existing.name = out.name;
        if (isEmpty(existing.area) && area) existing.area = area;
        if (!existing.labels?.length) existing.labels = [out.type === 'cover' ? 'rolety' : out.type === 'switch' ? 'gniazda' : 'oświetlenie'];
        if (out.type === 'cover') {
          if (isEmpty(existing.open_s) && out.open_s) existing.open_s = out.open_s;
          if (isEmpty(existing.close_s) && out.close_s) existing.close_s = out.close_s;
          if (profileOf(ctrl).pairs) { ctrl.pairs = { ...(ctrl.pairs || {}), [pairOf(out.out)]: 'cover' }; }
        }
        if (isEmpty(existing.deviceClass) && out.deviceClass) existing.deviceClass = out.deviceClass;
        if (isEmpty(existing.restore) && out.restore) existing.restore = out.restore;
        if (out.circuitId) circuitMap[out.circuitId] = existing.id;
        if (out.espId) circuitMap[out.espId] = existing.id;
        continue;
      }
      const overlap = out.out2 && P.circuits.some((c) => c.ctrl === ctrl.id && (c.out === out.out2 || c.out2 === out.out2));
      if (overlap) {
        warnings.push(`${ctrl.name}: wyjście ${out.out2} (roleta „${out.name}”) jest zajęte — pominięto obwód z pliku`);
        continue;
      }
      const nc = {
        id: freshCircuitId(P, ctrl.id, out.out), ctrl: ctrl.id, type: out.type || 'light',
        out: out.out, name: out.name || out.out, area,
        labels: out.labels?.length ? [...out.labels] : [out.type === 'cover' ? 'rolety' : out.type === 'switch' ? 'gniazda' : 'oświetlenie'],
      };
      if (out.type === 'cover') {
        nc.out2 = out.out2 || `out_${pad2(parseInt(out.out.split('_')[1], 10) + 1)}`;
        nc.open_s = out.open_s || 20; nc.close_s = out.close_s || 20;
        if (profileOf(ctrl).pairs) { ctrl.pairs = { ...(ctrl.pairs || {}), [pairOf(out.out)]: 'cover' }; }
      }
      if (out.deviceClass) nc.deviceClass = out.deviceClass;
      if (out.restore) nc.restore = out.restore;
      if (out.fuse) nc.fuse = out.fuse;
      P.circuits.push(nc);
      if (out.circuitId) circuitMap[out.circuitId] = nc.id;
      if (out.espId) circuitMap[out.espId] = nc.id;
    }
    const remapBinding = (v, inputName) => {
      if (!v) return '';
      if (v === 'ha') return 'ha';
      const parts = String(v).split(':');
      if (parts[0] === 'scope') {
        const [, domain, kind, id] = parts;
        if (kind === 'area') {
          const mapped = areaMap[id] || resolveArea(id);
          return mapped ? `scope:${domain}:area:${mapped}` : '';
        }
        if (kind === 'floor') {
          if (P.floors.some((f) => f.id === id)) return v;
          warnings.push(`Przycisk „${inputName}”: akcja zakresu piętra „${id}” nieznana w projekcie — pominięto`);
          return '';
        }
        if (kind === 'all') return `scope:${domain}:all:`;
        return '';
      }
      const target = circuitMap[parts[1]];
      if (target) return `${parts[0]}:${target}`;
      warnings.push(`Przycisk „${inputName}”: akcja „${v}” wskazuje obwód spoza zaimportowanych plików — pominięto`);
      return '';
    };
    for (const inp of parsed.inputs || []) {
      const area = resolveArea(inp.area || '');
      const existing = P.inputs.find((i) => i.ctrl === ctrl.id && i.ch === inp.id);
      const fillActions = (target) => {
        for (const g of ['single', 'double', 'hold']) {
          if (!isEmpty(target[g])) continue;
          target[g] = remapBinding(inp[g] || '', inp.name || inp.id);
        }
      };
      if (existing) {
        if (existing.kind === 'unused' && inp.kind) {
          existing.kind = inp.kind;
          if (inp.name) existing.name = inp.name;
          if (area) existing.area = area;
        }
        if (isEmpty(existing.name) || /^IN \d+$/.test(existing.name || '')) { if (inp.name) existing.name = inp.name; }
        if (isEmpty(existing.area) && area) existing.area = area;
        if (isEmpty(existing.deviceClass) && inp.deviceClass) existing.deviceClass = inp.deviceClass;
        if (isEmpty(existing.mode) && inp.mode) existing.mode = inp.mode;
        if (inp.toHA !== undefined && existing.toHA === undefined) existing.toHA = inp.toHA;
        fillActions(existing);
      } else {
        const ni = {
          ctrl: ctrl.id, ch: inp.id, kind: inp.kind || 'button', name: inp.name || inp.id, area,
          mode: inp.mode || 'local', toHA: inp.toHA !== false, single: '', double: '', hold: '',
        };
        if (inp.deviceClass) ni.deviceClass = inp.deviceClass;
        fillActions(ni);
        P.inputs.push(ni);
      }
    }
  }

  // --- No controller anywhere: only with an explicitly chosen model (panel consent)
  if (!P.controllers.length && defaultProfile) {
    addCtrl(P, {
      name: 'Rozdzielnica R1', node: 'boneio-r1', profile: defaultProfile,
      pairs: {}, address: '', web: true,
      ...(defaultProfile === 'generic-esp32' ? { gpioOut: ['GPIO16', 'GPIO17', 'GPIO18', 'GPIO19'], gpioIn: ['GPIO25', 'GPIO26', 'GPIO27', 'GPIO32'] } : {}),
    });
  }

  // --- Wizard rooms (counts): merge floors/areas by name, allocate missing only
  const wizardSpecs = [];
  for (const [fi, wf] of (wizard?.floors || []).entries()) {
    const floor = ensureFloor(P, wf.name || `Piętro ${fi + 1}`, fi);
    for (const r of wf.rooms || []) {
      if (!r?.name) continue;
      const area = ensureArea(P, r.name, floor.id, slug(r.name));
      wizardSpecs.push({
        areaId: area.id,
        counts: {
          lights: Math.max(0, Math.floor(Number(r.lights) || 0)),
          sockets: Math.max(0, Math.floor(Number(r.sockets) || 0)),
          covers: Math.max(0, Math.floor(Number(r.covers) || 0)),
          buttons: Math.max(0, Math.floor(Number(r.buttons) || 0)),
        },
      });
    }
  }
  if (wizardSpecs.length) allocateRooms(P, wizardSpecs, warnings);

  // --- HA room template (only for explicitly selected rooms)
  const templateSpecs = [];
  for (const sel of templateRooms || []) {
    const area = P.areas.find((a) => a.id === sel || a.name === sel);
    if (area) templateSpecs.push({ areaId: area.id, counts: templateCounts });
  }
  if (templateSpecs.length) allocateRooms(P, templateSpecs, warnings);

  if (!P.controllers.length) {
    warnings.push('Brak sterowników — dodaj sterownik w kreatorze powyżej albo wybierz jego model w panelu automatycznym');
  }

  // --- Existing HA keys for controllers that have none in the project
  for (const c of P.controllers) {
    const key = c.haEntry ? haKeys?.[c.haEntry] : null;
    if (!key || P.keys[c.node]) continue;
    let ok = false;
    try { ok = atob(key).length === 32; } catch { ok = /^[A-Za-z0-9+/]{43}=$/.test(key); }
    if (ok) P.keys[c.node] = key;
  }

  // --- Suggested automations not already present
  const existingRuleKeys = new Set((P.ruleIR || []).map((r) => `${r.id}|${stableStringify(r.trigger)}|${stableStringify(r.body)}`));
  const suggestedRules = buildSuggestedRules(P).filter((r) => !existingRuleKeys.has(`${r.id}|${stableStringify(r.trigger)}|${stableStringify(r.body)}`)
    && !(P.ruleIR || []).some((x) => x.id === r.id));

  for (const v of validate(P)) {
    if (v.level === 'error') warnings.push(`Walidacja: ${v.msg}`);
    else if (v.level === 'warn') warnings.push(v.msg);
  }
  return { project: P, warnings: [...new Set(warnings)], suggestedRules, baseHash };
}

// ============================================================================
// Diff between the current project and a proposal (for the preview)
// ============================================================================
export function diffProjects(base, proposal) {
  const diffList = (baseArr, propArr, keyFn, labelFn) => {
    const baseMap = new Map((baseArr || []).map((x) => [keyFn(x), x]));
    const propMap = new Map((propArr || []).map((x) => [keyFn(x), x]));
    const added = []; const removed = []; const changed = [];
    for (const [k, item] of propMap) {
      if (!baseMap.has(k)) added.push({ key: k, label: labelFn(item, proposal) });
      else if (stableStringify(baseMap.get(k)) !== stableStringify(item)) {
        changed.push({ key: k, label: labelFn(item, proposal), before: labelFn(baseMap.get(k), base) });
      }
    }
    for (const [k, item] of baseMap) if (!propMap.has(k)) removed.push({ key: k, label: labelFn(item, base) });
    return { added, removed, changed };
  };
  const ctrlName = (P, id) => P.controllers.find((c) => c.id === id)?.name || id;
  const areaName = (P, id) => P.areas.find((a) => a.id === id)?.name || '—';
  return {
    controllers: diffList(base.controllers, proposal.controllers, (c) => c.id,
      (c, P) => `${c.name} (${c.node}, ${profileOf(c).short})`),
    floors: diffList(base.floors, proposal.floors, (f) => f.id, (f) => f.name),
    areas: diffList(base.areas, proposal.areas, (a) => a.id, (a) => a.name),
    circuits: diffList(base.circuits, proposal.circuits, (c) => c.id, (c, P) =>
      `${ctrlName(P, c.ctrl)} · ${String(c.out).toUpperCase().replace('_', ' ')}${c.out2 ? ' + ' + String(c.out2).toUpperCase().replace('_', ' ') : ''} · ${c.name} (${c.type}, ${areaName(P, c.area)})`),
    inputs: diffList(base.inputs, proposal.inputs, (i) => `${i.ctrl}:${i.ch}`, (i, P) =>
      `${ctrlName(P, i.ctrl)} · ${String(i.ch).toUpperCase().replace('_', ' ')} · ${i.name || i.ch} (${i.kind})`),
    rules: diffList(base.ruleIR, proposal.ruleIR, (r) => r.id, (r) => r.title || r.id),
  };
}
