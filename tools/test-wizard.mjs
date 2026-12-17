// Wizard layout + generator files (incl. custom YAML package) for validation with `esphome config`.
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { buildFromWizard } from '../konfigurator/app/web/js/model.js';
import { genFiles, secretsMap, validate } from '../konfigurator/app/web/js/gen.js';
const out = process.argv[2] || 'out-wizard'; mkdirSync(out, { recursive: true });
const room = (name, o = {}) => ({ name, lights: 1, sockets: 0, covers: 0, buttons: 1, ...o });
const { project: P, warnings } = buildFromWizard({ name: 'Test', floors: [
  { name: 'Parter', rooms: [room('Hol'), room('Salon', { lights: 3, covers: 3, buttons: 2 }), room('Kuchnia', { lights: 2, sockets: 2 }), room('Łazienka')] },
  { name: 'Piętro', rooms: [room('Sypialnia', { covers: 1 }), room('Łazienka')] }],
controllers: [{ profile: 'boneio-gen1-v07', node: 'wiz-r1', pairs: { 1: 'cover', 2: 'cover' } }, { profile: 'boneio-8x10a-gen2', node: 'wiz-r2' }] });
P.controllers[1].extraYaml = 'globals:\n  - id: test_global\n    type: int\n    initial_value: "0"';
if (warnings.length) { console.error(warnings); process.exit(1); }
const errs = validate(P).filter((x) => x.level === 'error'); if (errs.length) { console.error(errs); process.exit(1); }
for (const f of genFiles(P)) { mkdirSync(dirname(`${out}/${f.path}`), { recursive: true }); writeFileSync(`${out}/${f.path}`, f.content); }
writeFileSync(`${out}/secrets.yaml`, Object.entries(secretsMap(P, () => 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=')).map(([k, v]) => `${k}: "${v}"`).join('\n') + '\n');
console.log(`wizard: ${P.circuits.length} obwodów, ${P.inputs.length} wejść, pliki: ${genFiles(P).map((f) => f.path).join(', ')}`);
