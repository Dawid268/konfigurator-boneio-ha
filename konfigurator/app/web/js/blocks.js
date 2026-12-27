// Blockly blocks for house logic: definitions, toolbox, workspace -> rule IR, rule IR -> workspace.
import { circuitLabel, inputKey, CLICK } from './gen.js';

const B = () => window.Blockly;
export const COLORS = { trigger: '#c2410c', action: '#1d4ed8', cover: '#0f766e', logic: '#4b5563', time: '#7c3aed' };
let getP = () => null;
const NONE = [['— wybierz —', '']];

const circuitOpts = (types) => () => {
  const P = getP();
  const o = (P?.circuits || []).filter((c) => types.includes(c.type)).map((c) => [circuitLabel(P, c), c.id]);
  return o.length ? o : NONE;
};
const inputOpts = () => {
  const P = getP();
  const o = (P?.inputs || []).filter((i) => i.kind === 'button').map((i) => {
    const ctrl = P.controllers.find((c) => c.id === i.ctrl);
    return [`${i.name} (${ctrl?.name.split(' ').pop()} ${i.ch.replace('in_', 'IN ')})`, inputKey(i.ctrl, i.ch)];
  });
  return o.length ? o : NONE;
};
const scopeOpts = () => {
  const P = getP();
  return [['cały dom', 'all:'], ...(P?.floors || []).map((f) => [`piętro: ${f.name}`, `floor:${f.id}`]),
    ...(P?.areas || []).map((a) => [`pokój: ${a.name}`, `area:${a.id}`])];
};

export function defineBlocks(projectGetter) {
  getP = projectGetter;
  const Bl = B();
  const dd = (opts) => new Bl.FieldDropdown(opts);
  const hat = (b, colour) => {
    b.appendDummyInput().appendField(new Bl.FieldTextInput('Nowa reguła'), 'TITLE');
    b.setColour(colour); b.hat = 'cap';
  };
  Bl.Blocks.ks_on_button = { init() {
    hat(this, COLORS.trigger);
    this.appendDummyInput().appendField('gdy przycisk').appendField(dd(inputOpts), 'INPUT')
      .appendField(dd([['kliknięty 1×', 'single'], ['kliknięty 2×', 'double'], ['przytrzymany', 'hold']]), 'CLICK');
    this.appendStatementInput('DO').appendField('wykonaj');
    this.setTooltip('Reguła uruchamiana przyciskiem. Działa lokalnie na sterowniku, jeśli wszystko, czym steruje, jest na tym samym sterowniku.');
  } };
  Bl.Blocks.ks_on_state = { init() {
    hat(this, COLORS.trigger);
    this.appendDummyInput().appendField('gdy').appendField(dd(circuitOpts(['light', 'switch'])), 'CIRCUIT')
      .appendField('zostanie').appendField(dd([['włączone', 'on'], ['wyłączone', 'off']]), 'TO');
    this.appendStatementInput('DO').appendField('wykonaj');
  } };
  Bl.Blocks.ks_on_time = { init() {
    hat(this, COLORS.time);
    this.appendDummyInput().appendField('codziennie o').appendField(new Bl.FieldNumber(22, 0, 23, 1), 'H')
      .appendField(':').appendField(new Bl.FieldNumber(0, 0, 59, 1), 'M');
    this.appendStatementInput('DO').appendField('wykonaj');
  } };
  const stmt = (b, colour) => { b.setPreviousStatement(true); b.setNextStatement(true); b.setColour(colour); };
  Bl.Blocks.ks_switch = { init() {
    this.appendDummyInput().appendField(dd([['przełącz', 'toggle'], ['włącz', 'on'], ['wyłącz', 'off']]), 'CMD')
      .appendField(dd(circuitOpts(['light', 'switch'])), 'CIRCUIT');
    stmt(this, COLORS.action);
  } };
  Bl.Blocks.ks_cover = { init() {
    this.appendDummyInput().appendField('roleta').appendField(dd(circuitOpts(['cover'])), 'CIRCUIT')
      .appendField(dd([['otwórz', 'open'], ['zamknij', 'close'], ['zatrzymaj', 'stop']]), 'CMD');
    stmt(this, COLORS.cover);
  } };
  Bl.Blocks.ks_scope_light = { init() {
    this.appendDummyInput().appendField(dd([['wyłącz', 'off'], ['włącz', 'on']]), 'CMD').appendField('światła:')
      .appendField(dd(scopeOpts), 'SCOPE');
    stmt(this, COLORS.action);
  } };
  Bl.Blocks.ks_scope_cover = { init() {
    this.appendDummyInput().appendField(dd([['zamknij', 'close'], ['otwórz', 'open']]), 'CMD').appendField('rolety:')
      .appendField(dd(scopeOpts), 'SCOPE');
    stmt(this, COLORS.cover);
  } };
  Bl.Blocks.ks_delay = { init() {
    this.appendDummyInput().appendField('czekaj').appendField(new Bl.FieldNumber(30, 0.1, 86400, 0.1), 'S').appendField('s');
    stmt(this, COLORS.logic);
  } };
  Bl.Blocks.ks_is = { init() {
    this.appendDummyInput().appendField(dd(circuitOpts(['light', 'switch'])), 'CIRCUIT').appendField('jest')
      .appendField(dd([['włączone', 'on'], ['wyłączone', 'off']]), 'STATE');
    this.setOutput(true, 'Boolean'); this.setColour(COLORS.logic);
  } };
  Bl.Blocks.ks_ha = { init() {
    this.appendDummyInput().appendField('Home Assistant jest połączony');
    this.setOutput(true, 'Boolean'); this.setColour(COLORS.logic);
  } };
}

export const TOOLBOX = { kind: 'categoryToolbox', contents: [
  { kind: 'category', name: 'Kiedy', colour: COLORS.trigger, contents: [
    { kind: 'block', type: 'ks_on_button' }, { kind: 'block', type: 'ks_on_state' }, { kind: 'block', type: 'ks_on_time' }] },
  { kind: 'category', name: 'Światła i gniazda', colour: COLORS.action, contents: [
    { kind: 'block', type: 'ks_switch' }, { kind: 'block', type: 'ks_scope_light' }] },
  { kind: 'category', name: 'Rolety', colour: COLORS.cover, contents: [
    { kind: 'block', type: 'ks_cover' }, { kind: 'block', type: 'ks_scope_cover' }] },
  { kind: 'category', name: 'Warunki i czas', colour: COLORS.logic, contents: [
    { kind: 'block', type: 'controls_if' }, { kind: 'block', type: 'controls_if', extraState: { hasElse: true } },
    { kind: 'block', type: 'ks_is' }, { kind: 'block', type: 'ks_ha' }, { kind: 'block', type: 'logic_operation' },
    { kind: 'block', type: 'logic_negate' }, { kind: 'block', type: 'ks_delay' }] },
] };

// ---------- workspace -> IR ----------
const scopeOf = (v) => { const [kind, id] = String(v || 'all:').split(':'); return { kind, id }; };
export function compileWorkspace(ws) {
  const rules = []; const problems = [];
  const need = (b, v, msg) => { if (!v) problems.push({ blockId: b.id, msg }); return v; };
  function cond(b) {
    if (!b) return null;
    switch (b.type) {
      case 'ks_is': return { type: 'is', circuit: need(b, b.getFieldValue('CIRCUIT'), 'Warunek: wybierz obwód'), state: b.getFieldValue('STATE') };
      case 'ks_ha': return { type: 'ha' };
      case 'logic_negate': return { type: 'not', a: cond(b.getInputTargetBlock('BOOL')) };
      case 'logic_operation': return { type: b.getFieldValue('OP') === 'OR' ? 'or' : 'and', a: cond(b.getInputTargetBlock('A')), b: cond(b.getInputTargetBlock('B')) };
      default: return null;
    }
  }
  function stmts(b) {
    const out = [];
    for (; b; b = b.getNextBlock()) {
      if (!b.isEnabled()) continue;
      switch (b.type) {
        case 'ks_switch': out.push({ do: b.getFieldValue('CMD'), circuit: need(b, b.getFieldValue('CIRCUIT'), 'Wybierz obwód') }); break;
        case 'ks_cover': out.push({ do: 'cover', circuit: need(b, b.getFieldValue('CIRCUIT'), 'Wybierz roletę'), cmd: b.getFieldValue('CMD') }); break;
        case 'ks_scope_light': out.push({ do: 'scope', domain: 'light', cmd: b.getFieldValue('CMD'), scope: scopeOf(b.getFieldValue('SCOPE')) }); break;
        case 'ks_scope_cover': out.push({ do: 'scope', domain: 'cover', cmd: b.getFieldValue('CMD'), scope: scopeOf(b.getFieldValue('SCOPE')) }); break;
        case 'ks_delay': out.push({ do: 'delay', s: Number(b.getFieldValue('S')) }); break;
        case 'controls_if': {
          // else-if chains become nested ifs
          let n = 0; while (b.getInput(`IF${n}`)) n++;
          let elseBody = b.getInput('ELSE') ? stmts(b.getInputTargetBlock('ELSE')) : [];
          for (let i = n - 1; i >= 0; i--) {
            const c = cond(b.getInputTargetBlock(`IF${i}`));
            if (!c) problems.push({ blockId: b.id, msg: 'Blok „jeśli” bez warunku' });
            elseBody = [{ do: 'if', cond: c || { type: 'ha' }, then: stmts(b.getInputTargetBlock(`DO${i}`)), else: elseBody }];
          }
          out.push(...elseBody); break;
        }
        default: break;
      }
    }
    return out;
  }
  for (const b of ws.getTopBlocks(true)) {
    if (!b.isEnabled() || !b.type.startsWith('ks_on_')) continue;
    const title = b.getFieldValue('TITLE') || 'Reguła';
    let trigger;
    if (b.type === 'ks_on_button') {
      const [ctrl, ch] = String(need(b, b.getFieldValue('INPUT'), 'Wybierz przycisk') || ':').split(':');
      trigger = { type: 'button', ctrl, ch, click: b.getFieldValue('CLICK') };
    } else if (b.type === 'ks_on_state') trigger = { type: 'state', circuit: need(b, b.getFieldValue('CIRCUIT'), 'Wybierz obwód'), to: b.getFieldValue('TO') };
    else trigger = { type: 'time', h: Number(b.getFieldValue('H')), m: Number(b.getFieldValue('M')) };
    const body = stmts(b.getInputTargetBlock('DO'));
    if (!body.length) problems.push({ blockId: b.id, msg: `„${title}”: brak akcji` });
    rules.push({ id: `blk_${b.id.replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`, blockId: b.id, origin: 'blocks', title, trigger, body });
  }
  const ok = rules.filter((r) => !problems.some((p) => p.blockId === r.blockId) && (r.trigger.type !== 'button' || r.trigger.ch));
  return { rules: ok, all: rules, problems };
}

// ---------- IR -> workspace state (used for the sample project) ----------
export function irToState(ir) {
  const chain = (list) => {
    let head = null; let cur = null;
    for (const s of list) {
      const blk = stmtBlock(s); if (!blk) continue;
      if (!head) head = blk; else cur.next = { block: blk };
      cur = blk;
    }
    return head;
  };
  const condBlock = (c) => {
    if (!c) return null;
    if (c.type === 'is') return { type: 'ks_is', fields: { CIRCUIT: c.circuit, STATE: c.state } };
    if (c.type === 'ha') return { type: 'ks_ha' };
    if (c.type === 'not') return { type: 'logic_negate', inputs: { BOOL: { block: condBlock(c.a) } } };
    return { type: 'logic_operation', fields: { OP: c.type === 'or' ? 'OR' : 'AND' }, inputs: { A: { block: condBlock(c.a) }, B: { block: condBlock(c.b) } } };
  };
  function stmtBlock(s) {
    if (['toggle', 'on', 'off'].includes(s.do)) return { type: 'ks_switch', fields: { CMD: s.do, CIRCUIT: s.circuit } };
    if (s.do === 'cover') return { type: 'ks_cover', fields: { CIRCUIT: s.circuit, CMD: s.cmd } };
    if (s.do === 'scope') return { type: s.domain === 'cover' ? 'ks_scope_cover' : 'ks_scope_light', fields: { CMD: s.cmd, SCOPE: `${s.scope.kind}:${s.scope.id || ''}` } };
    if (s.do === 'delay') return { type: 'ks_delay', fields: { S: s.s } };
    if (s.do === 'if') {
      const blk = { type: 'controls_if', extraState: s.else?.length ? { hasElse: true } : undefined, inputs: { IF0: { block: condBlock(s.cond) } } };
      const t = chain(s.then); if (t) blk.inputs.DO0 = { block: t };
      const e = chain(s.else || []); if (e) blk.inputs.ELSE = { block: e };
      return blk;
    }
    return null;
  }
  const size = (list) => (list || []).reduce((n, s) => n + 1 + (s.do === 'if' ? 0.6 + size(s.then) + size(s.else) : 0), 0);
  const colY = [24, 24];
  // Rules that did not come from Blockly (origin 'auto', e.g. proposed by
  // automatic setup) stay out of the workspace so compiling the workspace
  // can never silently drop them; app.js preserves them in ruleIR.
  // Rules with triggers Blockly cannot express are skipped the same way.
  const representable = (ir || []).filter((r) => r.origin !== 'auto'
    && ['button', 'state', 'time'].includes(r.trigger?.type)
    && (r.trigger.type !== 'button' || (r.trigger.ctrl && r.trigger.ch)));
  const blocks = representable.map((r, i) => {
    const tr = r.trigger; let type; const fields = { TITLE: r.title };
    if (tr.type === 'button') { type = 'ks_on_button'; fields.INPUT = inputKey(tr.ctrl, tr.ch); fields.CLICK = tr.click; }
    else if (tr.type === 'state') { type = 'ks_on_state'; fields.CIRCUIT = tr.circuit; fields.TO = tr.to; }
    else { type = 'ks_on_time'; fields.H = tr.h; fields.M = tr.m; }
    const body = chain(r.body);
    const col = colY[0] <= colY[1] ? 0 : 1; const y = colY[col]; colY[col] += 150 + 62 * size(r.body);
    return { type, id: r.id, x: 24 + col * 560, y, fields, inputs: body ? { DO: { block: body } } : {} };
  });
  return { blocks: { languageVersion: 0, blocks } };
}
export const triggerText = (P, r) => {
  const t = r.trigger;
  if (t.type === 'button' || t.type === 'hold_move') {
    const i = P.inputs.find((x) => x.ctrl === t.ctrl && x.ch === t.ch);
    return `${i?.name || t.ch} · ${t.type === 'hold_move' ? 'trzymaj' : CLICK[t.click]}`;
  }
  if (t.type === 'state') { const c = P.circuits.find((x) => x.id === t.circuit); return `${c ? circuitLabel(P, c) : '?'} ${t.to === 'on' ? 'włączone' : 'wyłączone'}`; }
  return `codziennie ${String(t.h).padStart(2, '0')}:${String(t.m).padStart(2, '0')}`;
};
