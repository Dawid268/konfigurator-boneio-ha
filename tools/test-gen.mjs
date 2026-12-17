// Generates all files for the sample project into a directory, for validation with `esphome config`.
import { writeFileSync, mkdirSync } from 'node:fs';
import { sampleProject } from '../konfigurator/app/web/js/model.js';
import { genESPHome, genHAAutomations, genHAPlan, genSecrets, genWiring, validate, allRules } from '../konfigurator/app/web/js/gen.js';
import { randomBytes } from 'node:crypto';
const out = process.argv[2] || 'out';
mkdirSync(out, { recursive: true });
const P = sampleProject();
for (const c of P.controllers) writeFileSync(`${out}/${c.node}.yaml`, genESPHome(P, c));
writeFileSync(`${out}/secrets.yaml`, genSecrets(P, () => randomBytes(32).toString('base64')));
writeFileSync(`${out}/ha_automations.yaml`, genHAAutomations(P));
writeFileSync(`${out}/ha_plan.json`, JSON.stringify(genHAPlan(P), null, 1));
writeFileSync(`${out}/zestawienie.md`, genWiring(P));
console.log(validate(P));
console.log(allRules(P).map((r) => `${r.id} -> ${r.place.where} ${r.place.ctrl || ''}`).join('\n'));
