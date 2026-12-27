// Tests for automatic setup + ESPHome import (auto.js): node tools/test-auto.mjs
import assert from 'node:assert/strict';
import { emptyProject, sampleProject } from '../konfigurator/app/web/js/model.js';
import { genFiles, validate, profileFromDevice } from '../konfigurator/app/web/js/gen.js';
import {
  parseEsphomeYaml, generateAutoProposal, diffProjects, applyRoomTemplate,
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

console.log(`${n} testów auto OK`);
