// Fast checks of the pure generator functions (no ESPHome needed): node tools/unit.mjs
// Automatic-setup / import tests live in test-auto.mjs and run here too (CI runs this file).
import './test-auto.mjs';
import assert from 'node:assert/strict';
import { sampleProject, buildFromWizard, emptyProject, mergeProjectVersions, preserveServerLabels } from '../konfigurator/app/web/js/model.js';
import { parseCircuitsCSV, profileFromDevice, genHASync, genESPHome, applyHASyncMappings, genFiles, secretsMap, validate, slug, applyInitialFirmware, pairOf, pairMode } from '../konfigurator/app/web/js/gen.js';
import { generateAutoProposal } from '../konfigurator/app/web/js/auto.js';
import { buildAiSelection, applyButtonTemplate, FIRST_ROOMS, applyFirstRoomChoice } from '../konfigurator/app/web/js/wdrozenie.js';
import { describeInputState } from '../konfigurator/app/web/js/io.js';
import { parseDictation, speechSupport, createSerialQueue, sessionCircuits, initialFirmwarePreview, isUnassigned } from '../konfigurator/app/web/js/mobile.js';

let n = 0; const t = (name, fn) => { fn(); n++; console.log(`ok  ${name}`); };
t('przykładowy projekt bez błędów', () => assert.deepEqual(validate(sampleProject()).filter((x) => x.level === 'error'), []));
t('slug zamienia polskie znaki', () => assert.equal(slug('Łazienka Żółta'), 'lazienka_zolta'));
t('wykrywanie płyty z HA', () => {
  assert.equal(profileFromDevice({ manufacturer: 'boneio', model: '32x10-cover-mix-lights' }).pairs[8], 'cover');
  assert.equal(profileFromDevice({ manufacturer: 'boneio', model: '32x10-lights_v0_5-v0_6' }).profile, 'boneio-gen1-v05');
  assert.equal(profileFromDevice({ manufacturer: 'boneio', model: '8x10a-gen2' }).profile, 'boneio-8x10a-gen2');
  assert.equal(profileFromDevice({ manufacturer: 'Shelly', model: 'x' }), null);
});
t('import CSV', () => {
  const P = sampleProject();
  const { circuits, errors } = parseCircuitsCSV(P, 'sterownik;wyjście;rodzaj\nR1;5;światło;Kinkiet;Salon;oświetlenie\nR1;7;roleta;Okno;Salon;;F3;22;20\nXX;1;światło');
  assert.equal(circuits.length, 2); assert.equal(circuits[1].out2, 'out_08'); assert.equal(circuits[1].close_s, 20);
  assert.equal(errors.length, 1);
});
t('kreator mieści się na jednym 32x10', () => {
  const { project, warnings } = buildFromWizard({ floors: [{ name: 'Parter', rooms: [{ name: 'Salon', lights: 4, sockets: 2, covers: 3, buttons: 2 }] }], controllers: [{ profile: 'boneio-gen1-v07' }] });
  assert.deepEqual(warnings, []); assert.equal(project.circuits.length, 9);
  assert.equal(project.inputs.length, 2 + 6);
  assert.equal(Object.values(project.controllers[0].pairs).filter((x) => x === 'cover').length, 3);
});
t('kreator zwalnia nieużywane pary rolet', () => {
  const pairs = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [i + 1, 'cover']));
  const { warnings, project } = buildFromWizard({ floors: [{ name: 'P', rooms: [{ name: 'A', lights: 30, sockets: 0, covers: 1, buttons: 0 }] }], controllers: [{ profile: 'boneio-gen1-v07', pairs }] });
  assert.deepEqual(warnings, []); assert.equal(project.circuits.length, 31);
});
t('kreator ostrzega przy braku miejsca', () => {
  const { warnings } = buildFromWizard({ floors: [{ name: 'P', rooms: [{ name: 'A', lights: 40, sockets: 0, covers: 0, buttons: 0 }] }], controllers: [{ profile: 'boneio-8x10a-gen2' }] });
  assert.equal(warnings.length, 32);
});
t('pakiet synchronizacji HA', () => {
  const s = genHASync(sampleProject());
  assert.ok(s.floors.length && s.areas.every((a) => a.floor)); assert.ok(s.controllers[0].children.length > 5);
  assert.match(s.automations, /id: ks_/);
});
t('pliki i sekrety', () => {
  const P = sampleProject(); P.controllers[0].extraYaml = 'sensor: []';
  const f = genFiles(P).map((x) => x.path);
  assert.deepEqual(f, ['boneio-r1.yaml', 'konfigurator/boneio-r1_wlasne.yaml', 'boneio-r2.yaml']);
  assert.match(genFiles(P)[0].content, /wlasne: !include konfigurator\/boneio-r1_wlasne\.yaml/);
  assert.deepEqual(Object.keys(secretsMap(P, () => 'k')), ['boneio_r1_api_key', 'boneio_r2_api_key']);
});
t('pakiet synchronizacji HA niesie identyfikatory ESPHome i HA pięter', () => {
  const P = sampleProject();
  P.floors[0].ha_id = 'ha-parter';
  const s = genHASync(P);
  assert.equal(s.floors[0].ha_id, 'ha-parter');
  assert.equal(s.floors[0].id, 'parter');
  const circ = s.controllers[0].children.find((x) => x.circuit_id === 'r1_o01');
  assert.equal(circ.esphome_device_id, 'dev_r1_o01');
  const inp = s.controllers[0].children.find((x) => x.input_id === 'r1:in_01');
  assert.equal(inp.esphome_device_id, 'dev_r1_in_01');
  assert.equal(s.areas[0].floor_ha_id, 'ha-parter');
});
t('applyHASyncMappings zapisuje mapowania urządzeń, pięter i pokoi', () => {
  const P = sampleProject();
  const changed = applyHASyncMappings(P, {
    mappings: [
      { circuit_id: 'r1_o01', ha_device_id: 'ha-dev-1' },
      { input_id: 'r1:in_01', ha_device_id: 'ha-dev-2' },
    ],
    floor_mappings: [{ floor_id: 'parter', ha_id: 'ha-f1' }],
    area_mappings: [{ area_id: 'salon', ha_id: 'ha-a1' }],
  });
  assert.equal(changed, 4);
  assert.equal(P.circuits.find((c) => c.id === 'r1_o01').ha_device_id, 'ha-dev-1');
  assert.equal(P.inputs.find((i) => i.ctrl === 'r1' && i.ch === 'in_01').ha_device_id, 'ha-dev-2');
  assert.equal(P.floors.find((f) => f.id === 'parter').ha_id, 'ha-f1');
  assert.equal(P.areas.find((a) => a.id === 'salon').ha_id, 'ha-a1');
  assert.equal(applyHASyncMappings(P, { mappings: [{ circuit_id: 'r1_o01', ha_device_id: 'ha-dev-1' }] }), 0);
});
t('udostępnianie nieużywanych wejść zmienia firmware rozpoznawalnie', () => {
  const P = sampleProject();
  const ctrl = P.controllers[0];
  const off = genESPHome(P, ctrl);
  assert.match(off, /disabled_by_default: true/);
  assert.doesNotMatch(off, /id: ev_r1_in_25/);
  P.settings.exposeUnusedInputs = true;
  const on = genESPHome(P, ctrl);
  assert.doesNotMatch(on, /disabled_by_default/);
  assert.match(on, /id: ev_r1_in_25/); // hold-move cover button gets an event entity
  assert.match(on, /event\.trigger:/);
});
t('import z HA zapisuje ha_id piętra i nie duplikuje go przy ponownym imporcie', () => {
  const args = {
    project: emptyProject(),
    haFloors: [{ floor_id: 'hf1', name: 'Piętro', level: 1 }],
    haAreas: [{ area_id: 'ha1', name: 'Sypialnia', floor_id: 'hf1', floor_name: 'Piętro' }],
    profileFromDeviceFn: profileFromDevice,
  };
  const first = generateAutoProposal(args);
  const floor = first.project.floors.find((f) => f.name === 'Piętro');
  assert.equal(floor.ha_id, 'hf1');
  assert.equal(first.project.areas.find((a) => a.name === 'Sypialnia').ha_id, 'ha1');
  const second = generateAutoProposal({ ...args, project: first.project });
  assert.equal(second.project.floors.filter((f) => f.name === 'Piętro').length, 1);
  assert.equal(second.project.areas.filter((a) => a.name === 'Sypialnia').length, 1);
});
t('AI: zastosowanie wybranych zmian usuwa obwód i czyści odwołania przycisków', () => {
  const base = sampleProject();
  const proposal = structuredClone(base);
  proposal.circuits = proposal.circuits.filter((c) => c.id !== 'r1_o01');
  for (const inp of proposal.inputs) for (const g of ['single', 'double', 'hold']) {
    if (String(inp[g] || '').split(':')[1] === 'r1_o01') inp[g] = '';
  }
  proposal.circuits[0].name = 'Zmieniona nazwa';
  const items = [
    { collection: 'circuits', key: 'r1_o01', kind: 'removed', label: 'Obwód' },
    { collection: 'circuits', key: proposal.circuits[0].id, kind: 'changed', label: 'Obwód' },
    { collection: 'inputs', key: 'r1:in_01', kind: 'changed', label: 'Wejście' },
  ];
  // Usunięcie obwodu wybrane, zmiana wejścia NIE — odwołanie i tak musi zniknąć.
  const sel = buildAiSelection(base, proposal, items, new Set([0, 1]));
  assert.equal(sel.circuits.some((c) => c.id === 'r1_o01'), false);
  assert.equal(sel.inputs.find((i) => i.ctrl === 'r1' && i.ch === 'in_01').single, '');
  assert.equal(sel.circuits[0].name, 'Zmieniona nazwa');
  assert.deepEqual(validate(sel).filter((x) => x.level === 'error'), []);
  // Bez wybrania usunięcia obwód zostaje.
  const kept = buildAiSelection(base, proposal, items, new Set([1]));
  assert.equal(kept.circuits.some((c) => c.id === 'r1_o01'), true);
});
t('szablon przycisków: kolejne przyciski biorą kolejne światła, przytrzymanie gasi pokój', () => {
  const P = sampleProject();
  P.inputs.push({ ctrl: 'r1', ch: 'in_20', kind: 'button', name: 'Wolny A', area: 'salon', mode: 'local', toHA: true, single: '', double: '', hold: '' });
  P.inputs.push({ ctrl: 'r1', ch: 'in_21', kind: 'unused', area: 'salon' });
  const before = P.inputs.find((i) => i.ch === 'in_01').single;
  assert.equal(applyButtonTemplate(P, 'room', 'area', 'salon'), 2);
  const a = P.inputs.find((i) => i.ch === 'in_20'); const b = P.inputs.find((i) => i.ch === 'in_21');
  const salonLights = P.circuits.filter((c) => c.area === 'salon' && c.type === 'light').map((c) => c.id);
  assert.equal(a.single, `toggle:${salonLights[0]}`);
  assert.equal(b.single, `toggle:${salonLights[1]}`);
  assert.equal(b.kind, 'button');
  assert.equal(a.hold, 'scope:light:area:salon');
  assert.equal(b.double, ''); // salon ma 3 światła: indeks 1+2 wykracza poza listę
  assert.equal(P.inputs.find((i) => i.ch === 'in_01').single, before); // zajęte przyciski bez zmian
  assert.deepEqual(validate(P).filter((x) => x.level === 'error'), []);
});
t('szablon przycisków rolety: para góra/dół zamiast dwóch razy w górę', () => {
  const P = sampleProject();
  P.inputs.push({ ctrl: 'r1', ch: 'in_22', kind: 'button', name: 'Roleta A', area: 'salon', mode: 'local', toHA: true, single: '', double: '', hold: '' });
  P.inputs.push({ ctrl: 'r1', ch: 'in_23', kind: 'button', name: 'Roleta B', area: 'salon', mode: 'local', toHA: true, single: '', double: '', hold: '' });
  assert.equal(applyButtonTemplate(P, 'cover', 'area', 'salon'), 2);
  const a = P.inputs.find((i) => i.ch === 'in_22'); const b = P.inputs.find((i) => i.ch === 'in_23');
  assert.match(a.single, /^cover_up_hold:/);
  assert.match(b.single, /^cover_down_hold:/);
  assert.equal(a.single.split(':')[1], b.single.split(':')[1]); // ta sama roleta
  assert.deepEqual(validate(P).filter((x) => x.level === 'error'), []);
});
t('przegląd domu: czujnik drzwi pokazuje otwarte/zamknięte, nie off', () => {
  const inp = { kind: 'contact', deviceClass: 'door' };
  const b = (state) => ({ entity_id: 'binary_sensor.czujnik_drzwi', state, available: true, entities: [] });
  assert.equal(describeInputState(inp, b('off')).text, 'zamknięte');
  assert.equal(describeInputState(inp, b('on')).text, 'otwarte');
  const motion = { kind: 'contact', deviceClass: 'motion' };
  assert.equal(describeInputState(motion, b('on')).text, 'aktywny');
  assert.equal(describeInputState(motion, b('off')).text, 'nieaktywny');
});
t('przegląd domu: przycisk pokazuje rodzaj naciśnięcia i lokalny czas, nie surowy znacznik', () => {
  const inp = { kind: 'button' };
  const withType = { entity_id: 'event.salon_wejscie', state: '2026-01-01T10:05:00+00:00', available: true, event_type: 'single', entities: [] };
  const txt = describeInputState(inp, withType).text;
  assert.match(txt, /^pojedyncze naciśnięcie · \d{2}\.\d{2}\.\d{4}/);
  assert.doesNotMatch(txt, /T10:05|\+00:00/);
  const noType = { entity_id: 'event.salon_wejscie', state: '2026-01-01T10:05:00+00:00', available: true, entities: [] };
  assert.match(describeInputState(inp, noType).text, /^naciśnięcie · \d{2}\.\d{2}\.\d{4}/);
  assert.equal(describeInputState(inp, { entity_id: 'event.x', state: 'hold', available: true, entities: [] }).text, 'przytrzymanie naciśnięcie');
  assert.equal(describeInputState(inp, null).text, 'brak danych z HA');
  assert.equal(describeInputState(inp, { entity_id: 'event.x', state: 'unavailable', available: false }).text, 'niedostępna');
});
t('pierwszy start: gotowe pokoje zaznaczają się jednym kliknięciem, odznaczenie usuwa', () => {
  assert.deepEqual(FIRST_ROOMS.map((r) => r.name), ['Salon', 'Kuchnia', 'Sypialnia', 'Łazienka', 'Hol']);
  const floors = [{ name: 'Parter', rooms: [] }];
  applyFirstRoomChoice(floors, 'Salon', true);
  applyFirstRoomChoice(floors, 'Salon', true); // ponowne zaznaczenie nie dubluje
  assert.equal(floors[0].rooms.length, 1);
  assert.deepEqual(
    [floors[0].rooms[0].lights, floors[0].rooms[0].sockets, floors[0].rooms[0].covers, floors[0].rooms[0].buttons],
    [2, 2, 1, 1]);
  floors[0].rooms[0].lights = 5; // edytowana liczba przetrwa ponowny render/check
  applyFirstRoomChoice(floors, 'Salon', true);
  assert.equal(floors[0].rooms[0].lights, 5);
  applyFirstRoomChoice(floors, 'Salon', false);
  assert.equal(floors[0].rooms.length, 0);
});
t('firmware początkowy boneIO: wolne wyjścia jako światła Wyjście NN, bez przycisków, idempotentne', () => {
  const P = sampleProject();
  const beforeCircuits = structuredClone(P.circuits);
  const beforeInputs = structuredClone(P.inputs);
  const beforePairs = structuredClone(P.controllers[0].pairs);
  const beforeKeys = structuredClone(P.keys);
  const added = applyInitialFirmware(P, 'r1');
  assert.equal(added.length, 13); // out_12..out_24; 01-11 zajęte, pary 13-16 to rolety
  assert.equal(P.inputs.length, beforeInputs.length); // żadnych przycisków
  assert.deepEqual(P.circuits.slice(0, beforeCircuits.length), beforeCircuits); // istniejące bez zmian
  assert.deepEqual(P.controllers[0].pairs, beforePairs); // pary rolet bez zmian
  assert.deepEqual(P.keys, beforeKeys);
  for (const c of added) {
    assert.match(c.name, /^Wyjście \d{2}$/);
    assert.equal(c.type, 'light');
    assert.equal(c.restore, 'ALWAYS_OFF'); // po uruchomieniu sterownika wyłączone
    assert.equal(c.unassigned, true);
    assert.equal(c.area, '');
    assert.equal(pairMode(P.controllers[0], pairOf(c.out)), 'output');
  }
  assert.equal(added.some((c) => ['out_25', 'out_26', 'out_31', 'out_32'].includes(c.out)), false);
  // Firmware: nazwy urządzeń, ALWAYS_OFF i oznaczenie w metadanych.
  const yaml = genESPHome(P, P.controllers[0]);
  assert.match(yaml, /name: "Wyjście 12"/);
  assert.match(yaml, /restore_mode: ALWAYS_OFF/);
  assert.match(yaml, /"unassigned":true/);
  // Idempotentnie: drugie wywołanie nic nie dodaje.
  assert.deepEqual(applyInitialFirmware(P, 'r1'), []);
  assert.equal(P.circuits.length, beforeCircuits.length + 13);
});
t('firmware początkowy: wykluczenie pojedynczych wyjść i całych par', () => {
  const P = sampleProject();
  const added = applyInitialFirmware(P, 'r1', { excludeOutputs: ['out_12', 13], excludePairs: [8] });
  const outs = added.map((c) => c.out);
  assert.equal(outs.includes('out_12'), false);
  assert.equal(outs.includes('out_13'), false);
  assert.equal(outs.includes('out_15'), false); // para 8 (15+16) wykluczona w całości
  assert.equal(outs.includes('out_16'), false);
  assert.ok(outs.includes('out_14') && outs.includes('out_17'));
});
t('firmware początkowy generycznego ESP32', () => {
  const P = emptyProject();
  P.controllers.push({ id: 'g1', node: 'esp-test', name: 'Test', profile: 'generic-esp32', gpioOut: ['GPIO16', 'GPIO17', 'GPIO18'], gpioIn: ['GPIO25'] });
  const added = applyInitialFirmware(P, 'g1');
  assert.deepEqual(added.map((c) => c.name), ['Wyjście 01', 'Wyjście 02', 'Wyjście 03']);
  assert.deepEqual(added.map((c) => c.out), ['out_01', 'out_02', 'out_03']);
  assert.ok(added.every((c) => c.restore === 'ALWAYS_OFF' && c.unassigned === true));
  const yaml = genESPHome(P, P.controllers[0]);
  assert.match(yaml, /pin: GPIO16/);
  assert.match(yaml, /restore_mode: ALWAYS_OFF/);
  assert.deepEqual(applyInitialFirmware(P, 'g1'), []);
});
t('scalanie wersji projektu: etykieta z serwera wygrywa, niezapisane zmiany zostają', () => {
  const base = sampleProject();
  const remote = structuredClone(base);
  remote.circuits[0].name = 'Etykieta z telefonu';
  remote.areas.push({ id: 'nowy_pokoj', name: 'Nowy pokój', floor: 'parter' });
  remote._version = 7;
  const local = structuredClone(base);
  local.circuits[0].fuse = 'F99'; // lokalna zmiana innego pola
  local.circuits[1].name = 'Moja lokalna nazwa'; // lokalna zmiana innego obwodu
  const m = mergeProjectVersions(base, local, remote);
  assert.equal(m.project.circuits[0].name, 'Etykieta z telefonu');
  assert.equal(m.project.circuits[0].fuse, 'F99');
  assert.equal(m.project.circuits[1].name, 'Moja lokalna nazwa');
  assert.ok(m.project.areas.some((a) => a.id === 'nowy_pokoj'));
  assert.equal(m.project._version, 7);
  assert.ok(m.tookLabels.includes('Etykieta z telefonu'));
  // Ten sam obwód edytowany tu i na serwerze: wygrywa zapisana etykieta, jest konflikt.
  const local2 = structuredClone(base);
  local2.circuits[0].name = 'Lokalna nazwa';
  const m2 = mergeProjectVersions(base, local2, remote);
  assert.equal(m2.project.circuits[0].name, 'Etykieta z telefonu');
  assert.ok(m2.conflicts.length >= 1);
});
t('cofnanie zachowuje etykiety zapisane na serwerze, ale cofa lokalne zmiany', () => {
  const snapshot = sampleProject();
  snapshot.circuits[0].fuse = 'F99'; // lokalna zmiana sprzed migawki (do cofnięcia)
  snapshot.areas = snapshot.areas.filter((a) => a.id !== 'nowy_pokoj');
  const current = structuredClone(snapshot);
  current.circuits[0].name = 'Etykieta z telefonu';
  current.circuits[0].area = 'nowy_pokoj';
  current.circuits[0].labelSync = { status: 'synced', at: 200, prev: { name: 'Sufit', area: 'hol' } };
  current.areas.push({ id: 'nowy_pokoj', name: 'Nowy pokój', floor: 'parter' });
  const kept = preserveServerLabels(snapshot, current);
  assert.equal(kept.project.circuits[0].name, 'Etykieta z telefonu'); // etykieta z serwera zostaje
  assert.equal(kept.project.circuits[0].area, 'nowy_pokoj');
  assert.equal(kept.project.circuits[0].fuse, 'F99'); // migawka (stan sprzed połączenia) przywrócona
  assert.ok(kept.project.areas.some((a) => a.id === 'nowy_pokoj')); // pokój etykiety też
  assert.deepEqual(kept.preserved, ['Etykieta z telefonu']);
  // Zwykłe cofnięcie lokalnej zmiany nazwy: ten sam labelSync, nic nie chronimy.
  const localCurrent = structuredClone(current);
  localCurrent.circuits[0].name = 'Moja lokalna nazwa';
  const localSnapshot = structuredClone(current); // nazwa z telefonu, ten sam labelSync
  const undone = preserveServerLabels(localSnapshot, localCurrent);
  assert.equal(undone.project.circuits[0].name, 'Etykieta z telefonu');
  assert.deepEqual(undone.preserved, []);
});
// ---- mobile recognition (stage 2): dictation parsing, speech support, queue ----
t('dyktowanie: „salon światło główne” -> Salon + Światło główne', () => {
  const areas = [{ id: 'salon', name: 'Salon' }, { id: 'kuchnia', name: 'Kuchnia' }];
  const r = parseDictation('salon światło główne', areas);
  assert.equal(r.roomName, 'Salon'); assert.equal(r.roomId, 'salon'); assert.equal(r.name, 'Światło główne');
});
t('dyktowanie: odmiany „w salonie”, „w kuchni”, „kuchnia”', () => {
  const areas = [{ id: 'salon', name: 'Salon' }, { id: 'kuchnia', name: 'Kuchnia' }];
  assert.deepEqual(
    (() => { const r = parseDictation('w salonie lampa nad stołem', areas); return [r.roomName, r.name]; })(),
    ['Salon', 'Lampa nad stołem']);
  assert.deepEqual(
    (() => { const r = parseDictation('W KUCHNI kinkiety', areas); return [r.roomName, r.name]; })(),
    ['Kuchnia', 'Kinkiety']);
  assert.deepEqual(
    (() => { const r = parseDictation('kuchnia sufit', areas); return [r.roomName, r.name]; })(),
    ['Kuchnia', 'Sufit']);
  assert.deepEqual(
    (() => { const r = parseDictation('w łazience lustro', areas); return [r.roomName, r.name]; })(),
    ['Łazienka', 'Lustro']);
});
t('dyktowanie: wielowyrazowe pokoje i nowe typowe pokoje', () => {
  const areas = [{ id: 'pd', name: 'Pokój dziecka' }];
  const a = parseDictation('pokój dziecka lampka nocna', areas);
  assert.equal(a.roomName, 'Pokój dziecka'); assert.equal(a.roomId, 'pd'); assert.equal(a.name, 'Lampka nocna');
  const b = parseDictation('w pokoju dziecka sufit', areas);
  assert.equal(b.roomName, 'Pokój dziecka'); assert.equal(b.name, 'Sufit');
  const c = parseDictation('garderoba światło', []);
  assert.equal(c.roomName, 'Garderoba'); assert.equal(c.roomId, null); assert.equal(c.matchedRoom, true);
});
t('dyktowanie bez pokoju: pamięta bieżący pokój i nie zgaduje', () => {
  const areas = [{ id: 'salon', name: 'Salon' }];
  const r = parseDictation('oświetlenie wzdłuż schodów', areas, { currentRoomName: 'Salon', currentRoomId: 'salon' });
  assert.equal(r.matchedRoom, false); assert.equal(r.roomName, 'Salon'); assert.equal(r.name, 'Oświetlenie wzdłuż schodów');
  const empty = parseDictation('', areas, { currentRoomName: 'Salon', currentRoomId: 'salon' });
  assert.equal(empty.name, ''); assert.equal(empty.roomName, 'Salon');
  const unknown = parseDictation('warsztat światło', areas);
  assert.equal(unknown.matchedRoom, false); assert.equal(unknown.roomName, '');
});
t('wsparcie mowy: kontekst, API i polityka mikrofonu', () => {
  const SR = function () {};
  assert.equal(speechSupport({ isSecureContext: false, SpeechRecognition: SR }, {}).code, 'no-secure-context');
  assert.equal(speechSupport({ isSecureContext: true }, {}).code, 'no-api');
  assert.equal(speechSupport({ isSecureContext: true, SpeechRecognition: SR }, { featurePolicy: { features: () => ['camera'] } }).code, 'policy-blocked');
  assert.equal(speechSupport({ isSecureContext: true, SpeechRecognition: SR }, { featurePolicy: { allowsFeature: () => false } }).code, 'policy-blocked');
  assert.equal(speechSupport({ isSecureContext: true, webkitSpeechRecognition: SR }, { featurePolicy: { features: () => ['microphone'] } }).ok, true);
});
t('kolejka szeregująca: drugie zadanie czeka na pierwsze', () => {
  const order = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const q = createSerialQueue();
  q(async () => { await gate; order.push(1); });
  q(async () => { order.push(2); });
  assert.deepEqual(order, []); // nothing ran ahead of the blocked first job
  release();
});
t('podgląd firmware: wykluczenia wyjść i par, pary rolet bez świateł', () => {
  const P = sampleProject();
  const before = JSON.stringify(P);
  const pv = initialFirmwarePreview(P, 'r1', [2], [1]);
  assert.equal(JSON.stringify(P), before); // preview does not mutate the project
  const addedNums = pv.added.map((c) => Number(c.out.split('_')[1]));
  assert.ok(!addedNums.includes(2)); // excluded output
  assert.ok(!addedNums.includes(1)); // excluded pair 1+2
  assert.ok(!addedNums.includes(25) && !addedNums.includes(26)); // cover pairs (13+) skipped
  assert.ok(pv.coverPairs.includes(13));
  assert.ok(pv.existing.length > 0);
  const un = sessionCircuits(P, 'r1', { onlyUnassigned: true });
  assert.ok(un.every((c) => isUnassigned(c)));
});
{
  // Async queue completion (top-level await; the t() helper above is sync).
  const order = [];
  const q = createSerialQueue();
  const p1 = q(async () => { await new Promise((r) => setTimeout(r, 20)); order.push(1); });
  const p2 = q(async () => { order.push(2); throw new Error('boom'); });
  const p3 = q(async () => { order.push(3); });
  await p1;
  await assert.rejects(p2);
  await p3;
  assert.deepEqual(order, [1, 2, 3]);
  n++; console.log('ok  kolejka szeregująca: kolejność mimo błędów (async)');
}
console.log(`${n} testów OK`);
