// Fast checks of the pure generator functions (no ESPHome needed): node tools/unit.mjs
// Automatic-setup / import tests live in test-auto.mjs and run here too (CI runs this file).
import './test-auto.mjs';
import assert from 'node:assert/strict';
import { sampleProject, buildFromWizard } from '../konfigurator/app/web/js/model.js';
import { parseCircuitsCSV, profileFromDevice, genHASync, genFiles, secretsMap, validate, slug } from '../konfigurator/app/web/js/gen.js';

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
console.log(`${n} testów OK`);
