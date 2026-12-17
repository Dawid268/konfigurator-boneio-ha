// Generates one config per remaining profile (generic ESP32, gen1 v0.5-0.6, Input24 Gen2) for `esphome config`.
import { writeFileSync, mkdirSync } from 'node:fs';
import { sampleProject } from '../konfigurator/app/web/js/model.js';
import { genESPHome, genSecrets } from '../konfigurator/app/web/js/gen.js';
const out = process.argv[2]; mkdirSync(out, { recursive: true });
const P = sampleProject();
P.controllers.push(
  { id: 'g1', node: 'esp-garaz', name: 'Sterownik G1', profile: 'generic-esp32', area: 'garaz', gpioOut: ['GPIO16', 'GPIO17', 'GPIO18', 'GPIO19'], gpioIn: ['GPIO25', 'GPIO26', 'GPIO27', 'GPIO32'] },
  { id: 'r5', node: 'boneio-r5', name: 'Rozdzielnica R5', profile: 'boneio-gen1-v05', area: 'rozdzielnia', pairs: { 1: 'cover' } },
  { id: 'r6', node: 'boneio-r6', name: 'Panel R6', profile: 'boneio-input24-gen2', area: 'rozdzielnia' },
);
P.circuits.push(
  { id: 'g1_o01', ctrl: 'g1', type: 'light', out: 'out_01', name: 'Sufit', area: 'garaz' },
  { id: 'g1_o02', ctrl: 'g1', type: 'cover', out: 'out_02', out2: 'out_03', name: 'Brama', area: 'garaz', open_s: 18, close_s: 18, deviceClass: 'garage' },
  { id: 'r5_o01', ctrl: 'r5', type: 'cover', out: 'out_01', out2: 'out_02', name: 'Okno', area: 'gabinet', open_s: 20, close_s: 20 },
  { id: 'r5_o03', ctrl: 'r5', type: 'switch', out: 'out_03', name: 'Pompa', area: 'garaz' },
);
P.inputs.push(
  { ctrl: 'g1', ch: 'in_01', kind: 'button', name: 'Garaż drzwi', area: 'garaz', single: 'toggle:g1_o01', double: 'cover_up:g1_o02', hold: '', mode: 'local', toHA: true },
  { ctrl: 'r5', ch: 'in_01', kind: 'button', name: 'Okno gabinet', area: 'gabinet', single: 'cover_up_hold:r5_o01', mode: 'local', toHA: true },
  { ctrl: 'r6', ch: 'in_01', kind: 'button', name: 'Salon panel', area: 'salon', single: 'toggle:r1_o03', double: 'scope:light:area:salon', mode: 'local', toHA: true },
);
for (const id of ['g1', 'r5', 'r6']) { const c = P.controllers.find((x) => x.id === id); writeFileSync(`${out}/${c.node}.yaml`, genESPHome(P, c)); }
writeFileSync(`${out}/secrets.yaml`, genSecrets(P, () => 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY='));
