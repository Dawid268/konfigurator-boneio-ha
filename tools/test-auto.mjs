// Tests for automatic setup + ESPHome import (auto.js): node tools/test-auto.mjs
import assert from 'node:assert/strict';
import { emptyProject, sampleProject } from '../konfigurator/app/web/js/model.js';
import { genFiles, genHAAutomations, validate, profileFromDevice } from '../konfigurator/app/web/js/gen.js';
import {
  parseEsphomeYaml, parseYamlSubset, generateAutoProposal, diffProjects, applyRoomTemplate,
  buildSuggestedRules, applySuggestedRules, projectHash,
} from '../konfigurator/app/web/js/auto.js';
import { irToState } from '../konfigurator/app/web/js/blocks.js';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok  auto: ${name}`); };
const dev = (o) => ({ manufacturer: 'boneio', ...o });

t('dwa sterowniki bez haEntry nie znikają', () => {
  const P = emptyProject();
  P.controllers = [
    { id: 'r1', node: 'boneio-r1', name: 'R1', profile: 'boneio-gen1-v07', pairs: {} },
    { id: 'r2', node: 'boneio-r2', name: 'R2', profile: 'boneio-8x10a-gen2', pairs: {} },
  ];
  P.circuits = [
    { id: 'r1_o01', ctrl: 'r1', type: 'light', out: 'out_01', name: 'Sufit', area: '', labels: ['oświetlenie'] },
    { id: 'r2_o01', ctrl: 'r2', type: 'light', out: 'out_01', name: 'Sufit', area: '', labels: ['oświetlenie'] },
  ];
  const found = [
    dev({ name: 'R1', title: 'R1', host: 'boneio-r1.local', model: '32x10-lights' }),
    dev({ name: 'R2', title: 'R2', host: 'boneio-r2.local', model: '8x10a-gen2' }),
  ];
  const r = generateAutoProposal({ project: P, found, profileFromDeviceFn: profileFromDevice });
  assert.equal(r.project.controllers.length, 2);
  assert.equal(r.project.circuits.length, 2);
});

t('dopasowanie po haEntry lub node, bez mieszania sterowników bez kluczy', () => {
  const P = emptyProject();
  P.controllers = [
    { id: 'a', node: 'boneio-r1', name: 'Moja R1', profile: 'boneio-gen1-v07', pairs: { 1: 'output' }, address: '' },
    { id: 'b', node: 'boneio-r2', name: 'Moja R2', profile: 'boneio-gen1-v07', pairs: {} },
  ];
  const found = [
    dev({ name: 'HA R2', title: 'HA R2', host: 'boneio-r2.local', entry_id: 'e2', model: '32x10-cover-mix-lights' }),
    dev({ name: 'Nowy', title: 'Nowy', host: 'boneio-r9.local', entry_id: 'e9', model: '8x10a-gen2' }),
  ];
  const r = generateAutoProposal({ project: P, found, profileFromDeviceFn: profileFromDevice });
  const byId = Object.fromEntries(r.project.controllers.map((c) => [c.id, c]));
  assert.equal(byId.b.haEntry, 'e2'); // matched
  assert.equal(byId.b.name, 'Moja R2'); // user name kept
  assert.equal(byId.b.pairs[1], 'cover'); // missing pair filled from HA cover-mix
  assert.equal(byId.a.haEntry, undefined); // untouched, not merged with the other one
  assert.equal(byId.a.pairs[1], 'output'); // user pair kept
  assert.equal(r.project.controllers.length, 3); // new HA device added
  assert.ok(r.project.controllers.some((c) => c.node === 'boneio-r9' && c.haEntry === 'e9'));
});

t('zachowuje akcje, klucze, ruleIR, extraYaml i ID', () => {
  const P = sampleProject();
  P.keys = { 'boneio-r1': 'STARYKLUCZ' };
  P.controllers[0].extraYaml = 'sensor:\n  - platform: x';
  const snapshot = JSON.stringify({ inputs: P.inputs, ruleIR: P.ruleIR, keys: P.keys });
  const r = generateAutoProposal({
    project: P,
    found: [dev({ name: 'Inna nazwa', title: 'Inna', host: 'boneio-r1.local', entry_id: 'e1', model: '32x10-lights' })],
    profileFromDeviceFn: profileFromDevice,
    haKeys: { e1: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' },
  });
  assert.equal(JSON.stringify({ inputs: r.project.inputs, ruleIR: r.project.ruleIR, keys: r.project.keys }), snapshot);
  assert.equal(r.project.controllers[0].id, 'r1');
  assert.equal(r.project.controllers[0].extraYaml, 'sensor:\n  - platform: x');
  assert.equal(r.project.controllers[0].haEntry, 'e1'); // only the missing field filled
});

t('import wygenerowanego YAML: wszystkie typy, pokoje, akcje, pary, własny YAML', () => {
  const P = sampleProject();
  P.controllers[0].extraYaml = 'sensor:\n  - platform: dallas_temp\n    name: Temp1';
  P.controllers[0].address = '192.168.1.50';
  const files = genFiles(P);
  const parsed = files.filter((f) => f.path.endsWith('.yaml') && !f.path.startsWith('konfigurator')).map((f) => {
    const extra = files.find((x) => x.path === `konfigurator/${f.path.replace('.yaml', '_wlasne.yaml')}`)?.content.split('\n').slice(1).join('\n');
    return parseEsphomeYaml(f.content, extra || null);
  });
  const r1 = parsed.find((x) => x.node === 'boneio-r1');
  assert.equal(r1.profile, 'boneio-gen1-v07');
  assert.equal(r1.address, '192.168.1.50');
  assert.equal(r1.pairs[13], 'cover'); assert.equal(r1.pairs[1], 'output');
  assert.equal(r1.outputs.find((o) => o.type === 'switch')?.name, 'Gniazdo tarasowe');
  assert.equal(r1.outputs.find((o) => o.type === 'cover')?.out2, 'out_26');
  assert.equal(r1.areas.find((a) => a.id === 'salon')?.name, 'Salon');
  const in01 = r1.inputs.find((i) => i.id === 'in_01');
  assert.deepEqual([in01.single, in01.double], ['toggle:r1_o01', 'toggle:r1_o02']);
  assert.equal(r1.inputs.find((i) => i.id === 'in_25').single, 'cover_up_hold:r1_o25');
  assert.equal(r1.inputs.find((i) => i.id === 'in_32').kind, 'contact');
  assert.match(r1.extraYaml, /dallas_temp/);

  const merged = generateAutoProposal({ project: emptyProject(), imports: parsed, profileFromDeviceFn: profileFromDevice });
  assert.equal(merged.project.circuits.length, P.circuits.length);
  assert.equal(merged.project.inputs.length, P.inputs.length);
  assert.equal(merged.project.controllers.find((c) => c.node === 'boneio-r1').extraYaml, P.controllers[0].extraYaml);
  assert.equal(merged.project.circuits.find((c) => c.type === 'switch')?.type, 'switch');
  assert.deepEqual(validate(merged.project).filter((x) => x.level === 'error'), []);
  // Re-importing into the result changes nothing.
  const again = generateAutoProposal({ project: merged.project, imports: parsed, profileFromDeviceFn: profileFromDevice });
  const d = diffProjects(merged.project, again.project);
  assert.deepEqual([d.circuits, d.inputs, d.controllers].map((x) => x.added.length + x.changed.length + x.removed.length), [0, 0, 0]);
});

t('nowy dom z dwoma sterownikami z kreatora', () => {
  const wizard = {
    name: 'Dom',
    floors: [{ name: 'Parter', rooms: [
      { name: 'Salon', lights: 3, sockets: 1, covers: 1, buttons: 1 },
      { name: 'Kuchnia', lights: 2, sockets: 0, covers: 0, buttons: 1 },
    ] }],
    controllers: [
      { profile: 'boneio-gen1-v07', name: 'R1', node: 'boneio-r1', address: '' },
      { profile: 'boneio-8x10a-gen2', name: 'R2', node: 'boneio-r2', address: '' },
    ],
  };
  const r = generateAutoProposal({ project: emptyProject(), wizard, profileFromDeviceFn: profileFromDevice });
  assert.deepEqual(r.warnings, []);
  assert.equal(r.project.controllers.length, 2);
  assert.equal(r.project.circuits.filter((c) => c.type === 'cover').length, 1);
  assert.equal(r.project.circuits.filter((c) => c.type === 'switch').length, 1);
  assert.equal(r.project.circuits.filter((c) => c.type === 'light').length, 5);
  assert.deepEqual(validate(r.project).filter((x) => x.level === 'error'), []);
  const cover = r.project.circuits.find((c) => c.type === 'cover');
  assert.ok(r.project.inputs.some((i) => i.single === `cover_up_hold:${cover.id}`));
  assert.ok(r.project.inputs.some((i) => i.single === `cover_down_hold:${cover.id}`));
});

t('brak pojemności: ostrzeżenia i bez fikcyjnego sterownika', () => {
  const wizard = {
    floors: [{ name: 'P', rooms: [{ name: 'A', lights: 40, sockets: 0, covers: 0, buttons: 2 }] }],
    controllers: [{ profile: 'boneio-8x10a-gen2', name: 'R', node: 'boneio-r1' }],
  };
  const r = generateAutoProposal({ project: emptyProject(), wizard, profileFromDeviceFn: profileFromDevice });
  assert.equal(r.project.controllers.length, 1);
  assert.equal(r.project.circuits.length, 8);
  assert.ok(r.warnings.some((w) => w.includes('zabrakło wyjść')));
  assert.ok(r.warnings.some((w) => w.includes('dodaj kolejny sterownik')));
});

t('idempotencja: ponowny run i proponowane reguły nie duplikują', () => {
  const wizard = {
    floors: [{ name: 'P', rooms: [{ name: 'A', lights: 2, sockets: 0, covers: 1, buttons: 1 }] }],
    controllers: [{ profile: 'boneio-gen1-v07', name: 'R', node: 'boneio-r1' }],
  };
  const first = generateAutoProposal({ project: emptyProject(), wizard, profileFromDeviceFn: profileFromDevice });
  assert.ok(first.suggestedRules.length >= 2);
  const applied = structuredClone(first.project);
  assert.equal(applySuggestedRules(applied, first.suggestedRules), first.suggestedRules.length);
  assert.equal(applySuggestedRules(applied, first.suggestedRules), 0);
  const second = generateAutoProposal({ project: applied, wizard, profileFromDeviceFn: profileFromDevice });
  const d = diffProjects(applied, second.project);
  assert.deepEqual([d.circuits, d.inputs, d.controllers, d.areas, d.rules].map((x) => x.added.length + x.removed.length + x.changed.length), [0, 0, 0, 0, 0]);
  assert.deepEqual(second.suggestedRules, []);
});

t('pokoje z HA: prawdziwe piętra, same pokoje, szablon na żądanie', () => {
  const r = generateAutoProposal({
    project: emptyProject(),
    found: [dev({ name: 'R1', title: 'R1', host: 'boneio-r1.local', entry_id: 'e1', model: '32x10-lights' })],
    haFloors: [{ floor_id: 'f1', name: 'Piętro', level: 1 }],
    haAreas: [
      { area_id: 'a1', name: 'Sypialnia', floor_id: 'f1', floor_name: 'Piętro' },
      { area_id: 'a2', name: 'Łazienka', floor_id: 'f1', floor_name: 'Piętro' },
    ],
    profileFromDeviceFn: profileFromDevice,
  });
  assert.ok(r.project.floors.some((f) => f.name === 'Piętro'));
  assert.equal(r.project.circuits.length, 0); // no invented circuits for HA rooms
  const warnings = applyRoomTemplate(r.project, ['sypialnia']);
  assert.deepEqual(warnings, []);
  assert.equal(r.project.circuits.filter((c) => c.area === 'sypialnia').length, 1);
  assert.equal(r.project.inputs.filter((i) => i.area === 'sypialnia').length, 1);
  assert.equal(r.project.circuits.filter((c) => c.area === 'lazienka').length, 0);
});

t('brak sterowników: model tylko za zgodą (defaultProfile)', () => {
  const wizard = { floors: [{ name: 'P', rooms: [{ name: 'A', lights: 1, sockets: 0, covers: 0, buttons: 1 }] }], controllers: [] };
  const noCtrl = generateAutoProposal({ project: emptyProject(), wizard, profileFromDeviceFn: profileFromDevice });
  assert.equal(noCtrl.project.controllers.length, 0);
  assert.ok(noCtrl.warnings.some((w) => w.includes('Brak sterowników')));
  const withCtrl = generateAutoProposal({ project: emptyProject(), wizard, defaultProfile: 'generic-esp32', profileFromDeviceFn: profileFromDevice });
  assert.equal(withCtrl.project.controllers.length, 1);
  assert.equal(withCtrl.project.controllers[0].profile, 'generic-esp32');
  assert.ok(withCtrl.project.controllers[0].gpioOut.length > 0);
  assert.equal(withCtrl.project.circuits.length, 1); // generic GPIO respected
});

t('import nigdy nie zmienia typu istniejącego obwodu', () => {
  const P = emptyProject();
  P.controllers = [{ id: 'r1', node: 'boneio-r1', name: 'R1', profile: 'boneio-gen1-v07', pairs: {} }];
  P.circuits = [{ id: 'r1_o01', ctrl: 'r1', type: 'switch', out: 'out_01', name: 'Gniazdo', area: '', labels: ['gniazda'] }];
  const parsed = {
    node: 'boneio-r1', profile: 'boneio-gen1-v07', pairs: {}, areas: [], warnings: [], error: null,
    outputs: [{ type: 'light', out: 'out_01', name: 'Sufit', area: '', espId: 'c_r1_o01', circuitId: 'r1_o01' }],
    inputs: [],
  };
  const r = generateAutoProposal({ project: P, imports: [parsed], profileFromDeviceFn: profileFromDevice });
  assert.equal(r.project.circuits[0].type, 'switch');
  assert.ok(r.warnings.some((w) => w.includes('zachowano typ z projektu')));
});

t('parser official: rozpoznaje rolety/czujniki, nie zgaduje nieznanych wyjść', () => {
  const yaml = `
esphome:
  name: boneio-r1
esp32:
  board: nodemcu-32s
light:
  - platform: binary
    id: salon_sufit
    name: "Salon sufit"
    output: out_01
switch:
  - platform: gpio
    id: dziwny
    name: "Dziwny"
    pin: GPIO5
cover:
  - platform: template
    id: roleta_salon
    name: "Roleta salon"
    open_action:
      - output.turn_on: out_02
    close_action:
      - output.turn_on: out_03
binary_sensor:
  - platform: gpio
    id: in_01
    name: "Czujnik ruchu"
    device_class: motion
    pin:
      number: GPIO21
`;
  const parsed = parseEsphomeYaml(yaml);
  assert.equal(parsed.outputs.find((o) => o.type === 'light')?.out, 'out_01');
  const cover = parsed.outputs.find((o) => o.type === 'cover');
  assert.deepEqual([cover?.out, cover?.out2], ['out_02', 'out_03']);
  assert.equal(parsed.inputs[0]?.kind, 'contact');
  assert.ok(parsed.warnings.some((w) => w.includes('nie można określić numeru wyjścia')));
  assert.match(parsed.extraYaml, /switch:/);
  assert.ok(!parsed.outputs.some((o) => o.name === 'Dziwny'));
});

t('reguły auto nie są klockami Blockly (irToState ich nie gubi)', () => {
  const P = sampleProject();
  const auto = buildSuggestedRules(P);
  assert.ok(auto.length >= 1);
  assert.equal(auto[0].trigger.type, 'time');
  assert.equal(auto[0].body[0].do, 'scope');
  const state = irToState(auto);
  assert.deepEqual(state.blocks.blocks, []);
  assert.ok(projectHash(P) !== projectHash(emptyProject()));
});

// --- Stage 2b: exact round-trip through generated ESPHome files -----------
const mainFilesOf = (files) => files.filter((f) => f.path.endsWith('.yaml') && !f.path.startsWith('konfigurator'));
const parsedFromFiles = (files, transform = (c) => c) => mainFilesOf(files).map((f) => {
  const extra = files.find((x) => x.path === `konfigurator/${f.path.replace('.yaml', '_wlasne.yaml')}`)?.content ?? null;
  return parseEsphomeYaml(transform(f.content), extra);
});
const stripMeta = (text) => {
  const out = []; let inside = false;
  for (const line of text.split('\n')) {
    if (line.trim() === '# --- KONFIGURATOR META BEGIN ---') { inside = true; continue; }
    if (line.trim() === '# --- KONFIGURATOR META END ---') { inside = false; continue; }
    if (!inside) out.push(line);
  }
  return out.join('\n');
};
const normInput = (i) => [i.ctrl, i.ch, i.kind, i.name, i.area || '', i.single || '', i.double || '', i.hold || '', i.mode || null, i.toHA ?? null, i.deviceClass || null];
const normCircuit = (c) => [c.id, c.ctrl, c.type, c.out, c.out2 || '', c.name, c.area || '', [...(c.labels || [])], c.fuse || '', c.open_s || null, c.close_s || null];

t('pełny cykl sample -> genFiles (metadane) -> pusty projekt odtwarza wszystko', () => {
  const P = sampleProject();
  P.controllers[0].extraYaml = 'sensor: []';
  const parsed = parsedFromFiles(genFiles(P));
  assert.deepEqual(parsed.flatMap((p) => p.warnings), []); // metadata: no HA/guessed-scope warnings
  const r = generateAutoProposal({ project: emptyProject(), imports: parsed, profileFromDeviceFn: profileFromDevice });
  const Q = r.project;
  assert.equal(Q.name, P.name);
  assert.deepEqual(Q.floors, P.floors);
  assert.deepEqual(Q.areas, P.areas);
  assert.deepEqual(Q.ruleIR, P.ruleIR);
  const normCtrl = (c) => [c.id, c.node, c.name, c.profile, c.pairs || null, c.address || '', c.web ?? null, c.area || '', c.extraYaml || ''];
  assert.deepEqual(Q.controllers.map(normCtrl), P.controllers.map(normCtrl));
  assert.deepEqual(Q.circuits.map(normCircuit), P.circuits.map(normCircuit));
  assert.deepEqual(Q.inputs.map(normInput), P.inputs.map(normInput));
  const inp = (ctrl, ch) => Q.inputs.find((i) => i.ctrl === ctrl && i.ch === ch);
  assert.equal(inp('r1', 'in_07').single, 'toggle:r2_o07'); // cross-controller (HA) action
  assert.equal(inp('r1', 'in_01').hold, 'scope:light:all:'); // HA scope action
  assert.equal(inp('r1', 'in_08').hold, 'scope:light:all:');
  assert.equal(inp('r2', 'in_01').hold, 'scope:light:floor:poddasze'); // floor scope, not whole house
  assert.equal(inp('r2', 'in_02').double, 'scope:light:all:');
  assert.equal(Q.circuits.find((c) => c.id === 'r1_o01').fuse, 'F11');
  // re-import into the result changes nothing
  const again = generateAutoProposal({ project: Q, imports: parsed, profileFromDeviceFn: profileFromDevice });
  const d = diffProjects(Q, again.project);
  assert.deepEqual([d.circuits, d.inputs, d.controllers, d.rules].map((x) => x.added.length + x.changed.length + x.removed.length), [0, 0, 0, 0]);
});

t('import do istniejącego sampleProject nie zmienia jego danych ani workspace', () => {
  const P = sampleProject();
  P.controllers[0].extraYaml = 'sensor: []';
  P.workspace = { blocks: { languageVersion: 0, blocks: [{ type: 'ks_on_time', id: 'custom-block' }] } };
  const parsed = parsedFromFiles(genFiles(P));
  const r = generateAutoProposal({ project: P, imports: parsed, profileFromDeviceFn: profileFromDevice });
  assert.equal(JSON.stringify(r.project.controllers), JSON.stringify(P.controllers));
  assert.equal(JSON.stringify(r.project.circuits), JSON.stringify(P.circuits));
  assert.equal(JSON.stringify(r.project.inputs), JSON.stringify(P.inputs));
  assert.equal(JSON.stringify(r.project.areas), JSON.stringify(P.areas));
  assert.equal(JSON.stringify(r.project.floors), JSON.stringify(P.floors));
  assert.equal(JSON.stringify(r.project.ruleIR), JSON.stringify(P.ruleIR));
  assert.deepEqual(r.project.workspace, P.workspace); // Blockly layout kept (rules unchanged)
  assert.ok(!r.warnings.some((w) => w.includes('własny YAML z pliku różni się')));
});

t('niestandardowe ID sterownika i obwodu zachowane przy imporcie (nie fresh)', () => {
  const P = emptyProject();
  P.name = 'Custom';
  P.areas = [{ id: 'salon', name: 'Salon', floor: 'parter' }];
  P.controllers = [{ id: 'hall', node: 'boneio-hall', name: 'Hall', profile: 'boneio-8x10a-gen2', address: '', web: true }];
  P.circuits = [{ id: 'hall_main_light', ctrl: 'hall', type: 'light', out: 'out_01', name: 'Sufit', area: 'salon', labels: ['oświetlenie'] }];
  P.inputs = [{ ctrl: 'hall', ch: 'in_01', kind: 'button', name: 'Salon przycisk', area: 'salon', mode: 'local', toHA: true, single: 'toggle:hall_main_light', double: '', hold: '' }];
  const parsed = parsedFromFiles(genFiles(P));
  assert.equal(parsed[0].ctrlId, 'hall');
  const r = generateAutoProposal({ project: emptyProject(), imports: parsed, profileFromDeviceFn: profileFromDevice });
  assert.equal(r.project.controllers[0].id, 'hall');
  assert.equal(r.project.circuits[0].id, 'hall_main_light');
  assert.equal(r.project.inputs[0].single, 'toggle:hall_main_light');
});

t('genFiles nie duplikuje nagłówka własnego YAML', () => {
  const P = sampleProject();
  P.controllers[0].extraYaml = '# Własny YAML dla Rozdzielnica R1 — dołączany jako pakiet.\nsensor: []';
  const own = genFiles(P).find((f) => f.path === 'konfigurator/boneio-r1_wlasne.yaml');
  assert.equal(own.content.split('Własny YAML').length - 1, 1);
  assert.match(own.content, /^# Własny YAML dla Rozdzielnica R1 — dołączany jako pakiet\.\nsensor: \[\]\n$/);
});

t('kolizja ID obwodu: nowe ID i przepisane odwołanie akcji', () => {
  const P = emptyProject();
  P.controllers = [{ id: 'x', node: 'boneio-x', name: 'X', profile: 'boneio-gen1-v07', pairs: {} }];
  P.circuits = [{ id: 'r1_o01', ctrl: 'x', type: 'light', out: 'out_02', name: 'Zajęty', area: '', labels: ['oświetlenie'] }];
  const parsed = {
    node: 'boneio-r1', profile: 'boneio-gen1-v07', pairs: {}, areas: [], warnings: [], error: null,
    outputs: [{ type: 'light', out: 'out_01', name: 'Sufit', area: '', espId: 'c_r1_o01', circuitId: 'r1_o01' }],
    inputs: [{ id: 'in_01', kind: 'button', name: 'Przycisk', area: '', single: 'toggle:r1_o01', double: '', hold: '', mode: 'local', toHA: true }],
  };
  const r = generateAutoProposal({ project: P, imports: [parsed], profileFromDeviceFn: profileFromDevice });
  const imported = r.project.circuits.find((c) => c.name === 'Sufit');
  assert.ok(imported && imported.id !== 'r1_o01');
  assert.equal(r.project.inputs.find((i) => i.ch === 'in_01').single, `toggle:${imported.id}`);
});

t('starsze pliki bez metadanych: akcje odtworzone z automatyzacji HA ks_', () => {
  const P = sampleProject();
  P.controllers[0].extraYaml = 'sensor: []';
  const files = genFiles(P);
  const legacy = parsedFromFiles(files, stripMeta);
  assert.ok(legacy.flatMap((p) => p.warnings).some((w) => w.includes('Home Assistant'))); // sanity: old files lack the data
  const haAutomations = parseYamlSubset(genHAAutomations(P));
  haAutomations.push({
    id: 'ks_b_r1_in_99_single', alias: '[Konfigurator] Duch',
    triggers: [{ trigger: 'event', event_type: 'esphome.ks_button', event_data: { node: 'boneio-r1', input: 'in_99', click: 'single' } }],
    actions: [{ action: 'esphome.boneio_r1_ks_r1_o01_toggle' }],
  });
  const r = generateAutoProposal({ project: emptyProject(), imports: legacy, haAutomations, profileFromDeviceFn: profileFromDevice });
  const inp = (ctrl, ch) => r.project.inputs.find((i) => i.ctrl === ctrl && i.ch === ch);
  assert.equal(inp('r1', 'in_07').single, 'toggle:r2_o07');
  assert.equal(inp('r1', 'in_01').hold, 'scope:light:all:');
  assert.equal(inp('r1', 'in_08').hold, 'scope:light:all:');
  assert.equal(inp('r2', 'in_02').double, 'scope:light:all:');
  const noc = r.project.ruleIR.find((x) => x.id === 'r_noc');
  assert.ok(noc && noc.origin === 'auto');
  assert.deepEqual(noc.trigger, { type: 'button', ctrl: 'r2', ch: 'in_02', click: 'hold' });
  assert.deepEqual(noc.body[0], { do: 'scope', domain: 'light', cmd: 'off', scope: { kind: 'floor', id: 'parter' } });
  assert.deepEqual(noc.body[1], { do: 'off', circuit: 'r2_o07' });
  assert.ok(r.warnings.some((w) => w.includes('ks_b_r1_in_99_single') && w.includes('nie udało się odtworzyć')));
});

t('metadane niezgodne z ręcznie zmienionym YAML: ostrzeżenie i wygrywa YAML', () => {
  const P = sampleProject();
  const files = genFiles(P);
  const r1 = files.find((f) => f.path === 'boneio-r1.yaml');
  const changed = r1.content.replace('name: "Sufit"', 'name: "Sufit zmieniony"');
  const parsed = parseEsphomeYaml(changed, null);
  assert.ok(parsed.warnings.some((w) => w.includes('nie odpowiadają YAML')));
  assert.equal(parsed.outputs.find((o) => o.out === 'out_01').name, 'Sufit zmieniony');
  assert.equal(parsed.inputs.find((i) => i.id === 'in_01').hold, 'scope:light:all:'); // metadata bindings still applied
});

console.log(`${n} testów auto OK`);
