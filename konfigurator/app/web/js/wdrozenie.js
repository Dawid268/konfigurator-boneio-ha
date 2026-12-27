// "Start" wizard (for non-technical users), "Wdrożenie" (one-click deploy through the add-on) and "Ustawienia".
import { PROFILES, outputs, inputs, slug, genFiles, secretsMap, genHASync, profileFromDevice, parseCircuitsCSV, validate } from './gen.js';
import { buildFromWizard, ROOM_PRESETS } from './model.js';
import { server, api, follow } from './api.js';

export const REPO_URL = 'https://github.com/Dawid268/konfigurator-boneio-ha';
const BONEIO = PROFILES.filter((p) => p.vendor === 'boneIO' || p.id.startsWith('boneio'));
const cap = (profile) => { const c = { profile, gpioOut: ['GPIO16', 'GPIO17', 'GPIO18', 'GPIO19'], gpioIn: ['GPIO25', 'GPIO26', 'GPIO27', 'GPIO32'] }; return { out: outputs(c).length, in: inputs(c).length }; };
const room = (name, o = {}) => ({ name, lights: 1, sockets: 0, covers: 0, buttons: 1, ...o });

// ---------------------------------------------------------------- wizard state
function emptyWizard() {
  return {
    name: 'Mój dom',
    floors: [{ name: 'Parter', rooms: [] }],
    controllers: [],
    found: null,
    initialized: false, // true once user adds rooms or uses HA device
  };
}
let W = emptyWizard();
const D = { plan: null, log: [], busy: '', haDevices: null, haAreas: null, addErrors: [], aiPreview: null, yamlImport: null, aiStatus: undefined, autoProposal: null };

// Render a readable proposal for auto-setup
function renderProposal(ctx, proposal) {
  const { h } = ctx;
  if (!proposal) return '';
  
  const lines = [];
  
  // Controllers
  if (proposal.controllers?.length) {
    lines.push(`<div style="margin-bottom:12px"><b>🔌 Sterowniki (${proposal.controllers.length}):</b><ul style="margin:4px 0;padding-left:20px">`);
    for (const c of proposal.controllers) {
      lines.push(`<li>${h(c.name)} <span class="meta">(${h(c.profile || 'boneIO')})</span></li>`);
    }
    lines.push('</ul></div>');
  }
  
  // Rooms
  if (proposal.areas?.length) {
    lines.push(`<div style="margin-bottom:12px"><b>🏠 Pokoje (${proposal.areas.length}):</b><ul style="margin:4px 0;padding-left:20px">`);
    for (const a of proposal.areas) {
      const circuits = (proposal.circuits || []).filter(c => c.area === a.id);
      const inputs = (proposal.inputs || []).filter(i => i.area === a.id);
      lines.push(`<li>${h(a.name)} — ${circuits.length} obwodów, ${inputs.length} przycisków</li>`);
    }
    lines.push('</ul></div>');
  }
  
  // Summary
  const totalCircuits = (proposal.circuits || []).length;
  const totalInputs = (proposal.inputs || []).length;
  const totalRules = (proposal.ruleIR || []).length;
  
  lines.push(`<div style="display:flex;gap:16px;flex-wrap:wrap;margin-top:8px">`);
  lines.push(`<span class="tag">${totalCircuits} obwodów</span>`);
  lines.push(`<span class="tag">${totalInputs} przycisków</span>`);
  if (totalRules) lines.push(`<span class="tag">${totalRules} reguł</span>`);
  lines.push('</div>');
  
  return lines.join('');
}

// Generate automatic proposal from HA data, existing ESPHome configs, and wizard data
// This is the core of "Auto-setup without AI" - distributes circuits across controllers by capacity
function generateAutoProposal(found, haAreas, existingProject = null, importedYaml = null) {
  const proposal = {
    schema: 1,
    name: existingProject?.name || 'Mój dom',
    floors: [],
    areas: [],
    controllers: [],
    circuits: [],
    inputs: [],
    ruleIR: [],
    settings: existingProject?.settings || { esphomeMin: '2026.11.0', timezone: 'Europe/Warsaw', timing: { click: 0.4, gap: 0.3, hold: 0.7 } },
  };
  
  // Helper: get controller capacity
  const getCapacity = (ctrl) => {
    const p = PROFILES.find(x => x.id === ctrl.profile);
    if (!p) return { out: 32, in: 24 };
    return { out: outputs({ profile: ctrl.profile }).length, in: inputs({ profile: ctrl.profile }).length };
  };
  
  // Helper: count used outputs/inputs on a controller
  const countUsed = (ctrlId) => {
    const usedOut = proposal.circuits.filter(c => c.ctrl === ctrlId).reduce((n, c) => n + (c.type === 'cover' ? 2 : 1), 0);
    const usedIn = proposal.inputs.filter(i => i.ctrl === ctrlId && i.kind !== 'unused').length;
    return { out: usedOut, in: usedIn };
  };
  
  // Helper: find next free output on any controller (distributes load)
  const findFreeOutput = (preferCtrl, needsCover = false) => {
    const tryOrder = preferCtrl 
      ? [preferCtrl, ...proposal.controllers.filter(c => c.id !== preferCtrl.id)]
      : proposal.controllers;
    
    for (const ctrl of tryOrder) {
      const cap = getCapacity(ctrl);
      const used = countUsed(ctrl.id);
      const outs = outputs({ profile: ctrl.profile });
      
      if (needsCover && used.out + 2 <= cap.out) {
        for (let i = 0; i < outs.length - 1; i += 2) {
          const o1 = outs[i].id, o2 = outs[i + 1].id;
          const inUse = proposal.circuits.some(c => c.ctrl === ctrl.id && (c.out === o1 || c.out === o2 || c.out2 === o1 || c.out2 === o2));
          if (!inUse) return { ctrl, out: o1, out2: o2 };
        }
      } else if (!needsCover && used.out + 1 <= cap.out) {
        for (const o of outs) {
          const inUse = proposal.circuits.some(c => c.ctrl === ctrl.id && (c.out === o.id || c.out2 === o.id));
          if (!inUse) return { ctrl, out: o.id };
        }
      }
    }
    return null;
  };
  
  // Helper: find next free input on any controller
  const findFreeInput = (preferCtrl) => {
    const tryOrder = preferCtrl 
      ? [preferCtrl, ...proposal.controllers.filter(c => c.id !== preferCtrl.id)]
      : proposal.controllers;
    
    for (const ctrl of tryOrder) {
      const cap = getCapacity(ctrl);
      const used = countUsed(ctrl.id);
      if (used.in + 1 <= cap.in) {
        const ins = inputs({ profile: ctrl.profile });
        for (const i of ins) {
          const inUse = proposal.inputs.some(inp => inp.ctrl === ctrl.id && inp.ch === i.id);
          if (!inUse) return { ctrl, ch: i.id };
        }
      }
    }
    return null;
  };
  
  // Step 1: Import controllers from HA discovery
  for (const d of (found || [])) {
    const g = profileFromDevice(d);
    if (!g?.profile) continue;
    
    const node = /\.local$/.test(d.host || '') ? d.host.replace(/\.local$/, '') : slug(d.title || d.name || 'boneio').replace(/_/g, '-');
    proposal.controllers.push({
      id: `ctrl_${proposal.controllers.length + 1}`,
      name: d.name || d.title || `Sterownik ${proposal.controllers.length + 1}`,
      node: node.slice(0, 31),
      profile: g.profile,
      pairs: g.pairs || {},
      address: d.host || '',
      haEntry: d.entry_id,
      web: true,
    });
  }
  
  // Step 2: Import from existing project (preserve existing config)
  if (existingProject?.controllers?.length) {
    for (const ctrl of existingProject.controllers) {
      const exists = proposal.controllers.some(c => c.haEntry === ctrl.haEntry || c.node === ctrl.node);
      if (!exists) {
        proposal.controllers.push({ ...ctrl, id: `ctrl_${proposal.controllers.length + 1}` });
      }
    }
    for (const c of existingProject.circuits || []) {
      const ctrlMatch = proposal.controllers.find(x => x.node === existingProject.controllers.find(y => y.id === c.ctrl)?.node);
      if (ctrlMatch) proposal.circuits.push({ ...c, id: `${ctrlMatch.id}_${c.out}`, ctrl: ctrlMatch.id });
    }
    for (const i of existingProject.inputs || []) {
      const ctrlMatch = proposal.controllers.find(x => x.node === existingProject.controllers.find(y => y.id === i.ctrl)?.node);
      if (ctrlMatch) proposal.inputs.push({ ...i, ctrl: ctrlMatch.id });
    }
  }
  
  // Step 3: Import from parsed ESPHome YAML
  if (importedYaml?.outputs?.length || importedYaml?.inputs?.length) {
    let ctrl = proposal.controllers.find(c => c.node === importedYaml.node);
    if (!ctrl && importedYaml.node) {
      ctrl = { id: `ctrl_${proposal.controllers.length + 1}`, name: importedYaml.node, node: importedYaml.node, profile: importedYaml.profile || 'boneio-gen1-v07', pairs: {}, address: '', web: true };
      proposal.controllers.push(ctrl);
    }
    if (ctrl) {
      for (const out of importedYaml.outputs || []) {
        if (!proposal.circuits.some(c => c.ctrl === ctrl.id && c.out === out.id)) {
          proposal.circuits.push({ id: `${ctrl.id}_${out.id}`, ctrl: ctrl.id, out: out.id, type: out.type || 'light', name: out.name, area: out.area || '', labels: out.type === 'cover' ? ['rolety'] : ['oświetlenie'] });
        }
      }
      for (const inp of importedYaml.inputs || []) {
        if (!proposal.inputs.some(i => i.ctrl === ctrl.id && i.ch === inp.id)) {
          proposal.inputs.push({ ctrl: ctrl.id, ch: inp.id, kind: 'button', name: inp.name, area: inp.area || '', mode: 'local', toHA: true, single: '', double: '', hold: '' });
        }
      }
    }
  }
  
  // Step 4: If no controllers found, add a default one
  if (!proposal.controllers.length) {
    proposal.controllers.push({ id: 'ctrl_1', name: 'Rozdzielnica R1', node: 'boneio-r1', profile: 'boneio-gen1-v07', pairs: {}, web: true, address: '' });
  }
  
  // Step 5: Import floors and areas from HA
  const floorMap = new Map();
  for (const a of (haAreas || [])) {
    const floorId = a.floor_id ? slug(a.floor_id) : 'parter';
    if (!floorMap.has(floorId)) floorMap.set(floorId, { id: floorId, name: a.floor_id || 'Parter', level: floorMap.size });
  }
  if (!floorMap.size) floorMap.set('parter', { id: 'parter', name: 'Parter', level: 0 });
  proposal.floors = [...floorMap.values()];
  
  const existingAreas = new Set((proposal.circuits.map(c => c.area).concat(proposal.inputs.map(i => i.area))).filter(Boolean));
  
  for (const a of (haAreas || [])) {
    const areaId = slug(a.name || `area_${proposal.areas.length + 1}`);
    if (!proposal.areas.some(x => x.id === areaId)) {
      const floorId = a.floor_id ? slug(a.floor_id) : 'parter';
      proposal.areas.push({ id: areaId, name: a.name, floor: floorId });
    }
  }
  
  for (const areaId of existingAreas) {
    if (!proposal.areas.some(a => a.id === areaId)) {
      const existing = existingProject?.areas?.find(a => a.id === areaId);
      proposal.areas.push(existing || { id: areaId, name: areaId, floor: 'parter' });
    }
  }
  
  // Step 6: Generate STANDARD circuits only for empty areas (1 light, 1 button) - conservative
  for (const area of proposal.areas) {
    const areaCircuits = proposal.circuits.filter(c => c.area === area.id);
    const areaInputs = proposal.inputs.filter(i => i.area === area.id && i.kind !== 'unused');
    
    if (areaCircuits.length === 0) {
      const slot = findFreeOutput(null, false);
      if (slot) {
        const circuitId = `${slot.ctrl.id}_${slot.out}`;
        proposal.circuits.push({ id: circuitId, ctrl: slot.ctrl.id, out: slot.out, type: 'light', name: 'Sufit', area: area.id, labels: ['oświetlenie'] });
        
        if (areaInputs.length === 0) {
          const inSlot = findFreeInput(slot.ctrl);
          if (inSlot) proposal.inputs.push({ ctrl: inSlot.ctrl.id, ch: inSlot.ch, kind: 'button', name: area.name, area: area.id, mode: 'local', toHA: true, single: `toggle:${circuitId}`, double: '', hold: `scope:light:area:${area.id}` });
        }
      }
    } else if (areaInputs.length === 0 && areaCircuits.some(c => c.type === 'light')) {
      const firstLight = areaCircuits.find(c => c.type === 'light');
      if (firstLight) {
        const ctrl = proposal.controllers.find(c => c.id === firstLight.ctrl);
        const inSlot = findFreeInput(ctrl);
        if (inSlot) {
          const secondLight = areaCircuits.filter(c => c.type === 'light')[1];
          proposal.inputs.push({ ctrl: inSlot.ctrl.id, ch: inSlot.ch, kind: 'button', name: area.name, area: area.id, mode: 'local', toHA: true, single: `toggle:${firstLight.id}`, double: secondLight ? `toggle:${secondLight.id}` : '', hold: `scope:light:area:${area.id}` });
        }
      }
    }
  }
  
  // Step 7: Wire up any unassigned inputs to lights in the same area
  for (const inp of proposal.inputs) {
    if (inp.kind !== 'button' || inp.single) continue;
    const areaLights = proposal.circuits.filter(c => c.area === inp.area && c.type === 'light');
    if (areaLights.length > 0) {
      inp.single = `toggle:${areaLights[0].id}`;
      if (areaLights.length > 1) inp.double = `toggle:${areaLights[1].id}`;
      inp.hold = `scope:light:area:${inp.area}`;
    }
  }
  
  return proposal;
}

// YAML parser for ESPHome/boneIO files
// Supports: konfigurator-generated files, official boneIO format
function parseEsphomeYaml(yaml, project) {
  try {
    const result = { 
      node: null, 
      profile: null, 
      outputs: [], 
      inputs: [], 
      warnings: [],
      error: null,
      source: null, // 'konfigurator' | 'boneio-official' | 'unknown'
    };
    
    // Detect source format
    if (yaml.includes('wygenerowane przez Konfigurator')) {
      result.source = 'konfigurator';
    } else if (yaml.includes('boneio.') || yaml.includes('boneIO')) {
      result.source = 'boneio-official';
    } else {
      result.source = 'unknown';
    }
    
    // Extract node name from substitutions or esphome.name
    const subsMatch = yaml.match(/substitutions:\s*\n\s*name:\s*["']?([a-z0-9_-]+)["']?/i);
    const esphomeMatch = yaml.match(/esphome:\s*\n\s*name:\s*["']?\$?\{?name\}?["']?/i) || yaml.match(/esphome:\s*\n\s*name:\s*["']?([a-z0-9_-]+)["']?/i);
    result.node = subsMatch?.[1] || (esphomeMatch?.[1] && esphomeMatch[1] !== '${name}' ? esphomeMatch[1] : null) || subsMatch?.[1];
    
    // Detect profile from project name or package references
    const projectMatch = yaml.match(/project:\s*\n\s*name:\s*["']?boneio\.([^"'\s]+)["']?/i);
    const packageMatch = yaml.match(/packages:\s*\n(?:\s+\w+:\s*!include[^\n]+\n)*\s+board:\s*!include[^\n]*(boneio[^/\n]+)/i);
    const modelStr = projectMatch?.[1] || packageMatch?.[1] || '';
    
    if (modelStr.includes('32x10') || yaml.includes('boneio-32x10') || yaml.includes('32x10-lights')) {
      result.profile = modelStr.includes('v0_5') || modelStr.includes('v0_6') ? 'boneio-gen1-v05' : 'boneio-gen1-v07';
    } else if (modelStr.includes('8x10a') || yaml.includes('8x10a')) {
      result.profile = 'boneio-8x10a-gen2';
    } else if (modelStr.includes('input24') || yaml.includes('input24')) {
      result.profile = 'boneio-input24-gen2';
    }
    
    // Parse devices section (konfigurator format) - most reliable
    const devicesMatch = yaml.match(/devices:\s*\n((?:\s+-[^\n]+\n|\s+\w+:[^\n]+\n)+)/);
    if (devicesMatch) {
      const devBlock = devicesMatch[1];
      const deviceItems = devBlock.split(/\n\s+-\s+/).filter(Boolean);
      for (const item of deviceItems) {
        const idMatch = item.match(/id:\s*["']?dev_([^"'\s\n]+)["']?/);
        const nameMatch = item.match(/name:\s*["']([^"']+)["']|name:\s*([^"\n]+)/);
        const areaMatch = item.match(/area_id:\s*["']?a_([^"'\s\n]+)["']?/);
        
        if (idMatch && nameMatch) {
          const devId = idMatch[1]; // e.g., "r1_o01" or "r1_in_01"
          const name = (nameMatch[1] || nameMatch[2])?.trim();
          const area = areaMatch?.[1] || '';
          
          if (devId.includes('_o') && !devId.includes('_in')) {
            // Output (circuit)
            const outNum = devId.match(/_o(\d+)/)?.[1];
            if (outNum) {
              const outId = `out_${outNum.padStart(2, '0')}`;
              if (!result.outputs.some((o) => o.id === outId)) {
                result.outputs.push({ id: outId, name, type: 'light', area, _devId: devId });
              }
            }
          } else if (devId.includes('_in') || devId.includes('in_')) {
            // Input
            const inNum = devId.match(/_in_?(\d+)|in_(\d+)/)?.[1] || devId.match(/in_?(\d+)/)?.[1];
            if (inNum) {
              const inId = `in_${inNum.padStart(2, '0')}`;
              if (!result.inputs.some((i) => i.id === inId)) {
                result.inputs.push({ id: inId, name, area });
              }
            }
          }
        }
      }
    }
    
    // Parse light/switch/cover/binary_sensor sections (fallback for official boneIO format)
    if (result.outputs.length === 0) {
      // Extract lights
      const lightSection = yaml.match(/^light:\s*\n((?:[ \t]+[^\n]+\n)*)/m);
      if (lightSection) {
        const items = [...lightSection[1].matchAll(/-\s*(?:[^\n]*\n(?:[ \t]+[^\n]+\n)*)/g)];
        for (const [item] of items) {
          const idMatch = item.match(/id:\s*["']?c_([^"'\s\n]+)["']?/) || item.match(/id:\s*["']?([^"'\s\n]+)["']?/);
          const nameMatch = item.match(/name:\s*["']([^"']+)["']|name:\s*"([^"]+)"/);
          if (nameMatch) {
            const name = (nameMatch[1] || nameMatch[2])?.trim();
            const rawId = idMatch?.[1] || '';
            const outMatch = rawId.match(/o(\d+)|out_?(\d+)/i);
            if (outMatch) {
              const outId = `out_${(outMatch[1] || outMatch[2]).padStart(2, '0')}`;
              if (!result.outputs.some((o) => o.id === outId)) {
                result.outputs.push({ id: outId, name, type: 'light', _guessed: !idMatch });
              }
            } else {
              result.warnings.push(`Światło "${name}" - nie można określić numeru wyjścia`);
            }
          }
        }
      }
      
      // Extract switches
      const switchSection = yaml.match(/^switch:\s*\n((?:[ \t]+[^\n]+\n)*)/m);
      if (switchSection) {
        const items = [...switchSection[1].matchAll(/-\s*(?:[^\n]*\n(?:[ \t]+[^\n]+\n)*)/g)];
        for (const [item] of items) {
          // Skip internal/system switches
          if (item.includes('internal: true') || item.includes('platform: restart') || item.includes('local_control')) continue;
          
          const idMatch = item.match(/id:\s*["']?c_([^"'\s\n]+)["']?/) || item.match(/id:\s*["']?([^"'\s\n]+)["']?/);
          const nameMatch = item.match(/name:\s*["']([^"']+)["']|name:\s*"([^"]+)"/);
          if (nameMatch) {
            const name = (nameMatch[1] || nameMatch[2])?.trim();
            const rawId = idMatch?.[1] || '';
            const outMatch = rawId.match(/o(\d+)|out_?(\d+)/i);
            if (outMatch) {
              const outId = `out_${(outMatch[1] || outMatch[2]).padStart(2, '0')}`;
              if (!result.outputs.some((o) => o.id === outId)) {
                result.outputs.push({ id: outId, name, type: 'switch', _guessed: !idMatch });
              }
            }
          }
        }
      }
    }
    
    // Extract inputs from binary_sensor (fallback)
    if (result.inputs.length === 0) {
      const binarySection = yaml.match(/^binary_sensor:\s*\n((?:[ \t]+[^\n]+\n)*)/m);
      if (binarySection) {
        const items = [...binarySection[1].matchAll(/-\s*(?:[^\n]*\n(?:[ \t]+[^\n]+\n)*)/g)];
        for (const [item] of items) {
          const idMatch = item.match(/id:\s*["']?([^"'\s\n]+)["']?/);
          const nameMatch = item.match(/name:\s*["']([^"']+)["']|name:\s*"([^"]+)"/);
          if (nameMatch) {
            const name = (nameMatch[1] || nameMatch[2])?.trim();
            const rawId = idMatch?.[1] || '';
            const inMatch = rawId.match(/in_?(\d+)/i);
            if (inMatch) {
              const inId = `in_${inMatch[1].padStart(2, '0')}`;
              if (!result.inputs.some((i) => i.id === inId)) {
                result.inputs.push({ id: inId, name, _guessed: !idMatch });
              }
            } else if (name) {
              result.warnings.push(`Wejście "${name}" - nie można określić numeru`);
            }
          }
        }
      }
    }
    
    // Add warnings for guessed values
    const guessedOutputs = result.outputs.filter((o) => o._guessed);
    const guessedInputs = result.inputs.filter((i) => i._guessed);
    if (guessedOutputs.length) {
      result.warnings.push(`${guessedOutputs.length} wyjść z niedokładnym przypisaniem - sprawdź ręcznie`);
    }
    if (guessedInputs.length) {
      result.warnings.push(`${guessedInputs.length} wejść z niedokładnym przypisaniem - sprawdź ręcznie`);
    }
    
    // Clean up internal flags
    result.outputs.forEach((o) => delete o._guessed);
    result.inputs.forEach((i) => delete i._guessed);
    
    if (!result.node && !result.outputs.length && !result.inputs.length) {
      result.error = 'Nie znaleziono rozpoznawalnych elementów ESPHome w pliku YAML. Upewnij się, że to plik boneIO lub wygenerowany przez konfigurator.';
    }
    
    return result;
  } catch (e) {
    return { error: `Błąd parsowania: ${e.message}`, outputs: [], inputs: [], warnings: [] };
  }
}

// Reset wizard to empty state (called when switching to Start tab)
export function resetWizardIfNeeded() {
  if (!W.initialized && W.floors.every((f) => f.rooms.length === 0) && W.controllers.length === 0) {
    W = emptyWizard();
  }
}

function markInitialized() { W.initialized = true; }

function need() {
  let out = 0; let inp = 0;
  for (const f of W.floors) for (const r of f.rooms) { out += +r.lights + +r.sockets + 2 * r.covers; inp += +r.buttons + 2 * r.covers; }
  const have = W.controllers.reduce((a, c) => { const k = cap(c.profile); return { out: a.out + k.out, in: a.in + k.in }; }, { out: 0, in: 0 });
  const warnings = W.controllers.length && W.floors.some((f) => f.rooms.length > 0)
    ? buildFromWizard({ name: W.name, floors: W.floors, controllers: structuredClone(W.controllers) }).warnings
    : [];
  return { out, inp, have, warnings };
}

export function vStart(ctx) {
  const { h } = ctx; const n = need();
  const okOut = n.out <= n.have.out; const okIn = n.inp <= n.have.in; const fits = !n.warnings.length;
  const hasContent = W.floors.some((f) => f.rooms.length > 0);
  const canBuild = hasContent && W.controllers.length > 0;
  const num = (fi, ri, k, v) => `<input type="number" min="0" max="20" data-w="${fi}:${ri}:${k}" value="${h(v)}" aria-label="${k}">`;
  const floors = W.floors.map((f, fi) => `<div class="card wz-floor"><div class="fl-head"><input type="text" data-w="${fi}::name" value="${h(f.name)}" aria-label="Nazwa piętra" style="font-weight:700">
      <button class="btn small ghost" data-act="w-del-floor" data-f="${fi}">Usuń piętro</button></div>
    <table class="wz"><thead><tr><th>Pokój</th><th title="Obwody oświetlenia">Światła</th><th title="Gniazda sterowane">Gniazda</th><th>Rolety</th><th title="Przyciski w ścianie (bez przycisków rolet)">Przyciski</th><th></th></tr></thead>
    <tbody>${f.rooms.length ? f.rooms.map((r, ri) => `<tr><td><input type="text" data-w="${fi}:${ri}:name" value="${h(r.name)}" aria-label="Nazwa pokoju"></td>
      <td>${num(fi, ri, 'lights', r.lights)}</td><td>${num(fi, ri, 'sockets', r.sockets)}</td><td>${num(fi, ri, 'covers', r.covers)}</td><td>${num(fi, ri, 'buttons', r.buttons)}</td>
      <td><button class="btn small ghost" data-act="w-del-room" data-f="${fi}" data-r="${ri}" aria-label="Usuń ${h(r.name)}">✕</button></td></tr>`).join('') : '<tr><td colspan="6" class="hint" style="text-align:center;padding:12px">Dodaj pokoje przyciskami poniżej</td></tr>'}</tbody></table>
    <div class="row wrap">${(ROOM_PRESETS[f.name] || ROOM_PRESETS.Parter).filter((p) => !f.rooms.some((r) => r.name === p)).map((p) => `<button class="btn small ghost" data-act="w-add-room" data-f="${fi}" data-n="${h(p)}">+ ${h(p)}</button>`).join('')}
      <button class="btn small" data-act="w-add-room" data-f="${fi}" data-n="">+ inny pokój</button></div></div>`).join('');
  const ctrls = W.controllers.map((c, ci) => { const k = cap(c.profile); return `<div class="wz-ctrl"><select data-wc="${ci}:profile">${BONEIO.map((p) => `<option value="${p.id}"${p.id === c.profile ? ' selected' : ''}>${h(p.label)}</option>`).join('')}</select>
    <input type="text" data-wc="${ci}:name" value="${h(c.name)}" aria-label="Nazwa sterownika"><button class="btn small ghost" data-act="w-del-ctrl" data-c="${ci}" aria-label="Usuń sterownik">✕</button>
    <span class="meta">${k.out} wyjść · ${k.in} wejść${c.haEntry ? ' · <span class="tag local">z HA</span>' : ''}</span></div>`; }).join('');
  const found = (W.found || []).filter((d) => !W.controllers.some((c) => c.haEntry === d.entry_id));
  const foundHtml = server.on ? (W.found === null ? '<p class="hint">Szukam sterowników w Home Assistant…</p>'
    : found.length ? `<p class="hint">Znalezione w Home Assistant:</p>${found.map((d) => { const g = profileFromDevice(d); return `<div class="wz-ctrl"><b>${h(d.name || d.title)}</b><span class="meta">${h(d.model || '?')} · ${h(d.host)}</span>
      ${g?.profile ? `<button class="btn small" data-act="w-use" data-e="${h(d.entry_id)}">Użyj</button>` : '<span class="meta">nieobsługiwana płyta</span>'}</div>`; }).join('')}` : '<p class="hint">W Home Assistant nie ma jeszcze sterowników ESPHome — dodaj je ręcznie poniżej.</p>') : '';
  const noCtrlHint = !W.controllers.length ? '<p class="hint warn">Dodaj sterownik z Home Assistant (powyżej) lub ręcznie, żeby móc utworzyć projekt.</p>' : '';
  const haAreasBtn = server.on && D.haAreas?.length ? `<button class="btn small ghost" data-act="w-import-ha-areas">Importuj pokoje z HA (${D.haAreas.length})</button>` : '';
  
  // Automatic setup panel - works WITHOUT AI
  const hasHaData = server.on && (W.found?.length || D.haAreas?.length);
  const aiStatus = D.aiStatus;
  
  // Build auto-setup panel content
  let autoSetupHtml = '';
  if (server.on) {
    const foundCount = (W.found || []).length;
    const areasCount = (D.haAreas || []).length;
    const canAutoSetup = foundCount > 0 || areasCount > 0;
    
    autoSetupHtml = `<div class="card highlight" style="margin-bottom:24px;border-left:4px solid var(--accent);background:linear-gradient(135deg,var(--panel) 0%,var(--panel2) 100%)">
      <h2 style="margin-top:0">⚡ Szybka konfiguracja</h2>
      <p class="hint" style="margin-bottom:16px">Wykryj istniejące sterowniki i pokoje z Home Assistant, a konfigurator automatycznie przygotuje projekt.</p>
      
      <div class="auto-setup-status" style="display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));margin-bottom:16px">
        <div class="status-item" style="padding:12px;background:var(--bg2);border-radius:8px">
          <div style="font-weight:600;margin-bottom:4px">🔌 Sterowniki</div>
          ${foundCount > 0 
            ? `<span class="tag local">${foundCount} znaleziono</span>` 
            : '<span class="meta">Brak w HA</span>'}
        </div>
        <div class="status-item" style="padding:12px;background:var(--bg2);border-radius:8px">
          <div style="font-weight:600;margin-bottom:4px">🏠 Pokoje</div>
          ${areasCount > 0 
            ? `<span class="tag local">${areasCount} w HA</span>` 
            : '<span class="meta">Brak w HA</span>'}
        </div>
        <div class="status-item" style="padding:12px;background:var(--bg2);border-radius:8px">
          <div style="font-weight:600;margin-bottom:4px">🤖 Asystent AI</div>
          ${aiStatus?.available 
            ? '<span class="tag local">Dostępny</span>' 
            : '<span class="meta">Nieskonfigurowany</span>'}
        </div>
      </div>
      
      ${canAutoSetup ? `
        <button class="btn primary big" data-act="auto-setup" style="width:100%;margin-bottom:12px">
          🚀 Automatyczna konfiguracja
        </button>
        <p class="hint">Importuje sterowniki i pokoje z HA, przypisuje standardowe obwody i przyciski. Możesz wszystko zmienić przed zatwierdzeniem.</p>
      ` : `
        <p class="hint" style="text-align:center;padding:12px;background:var(--bg2);border-radius:8px">
          <b>Brak danych do importu.</b><br>
          Dodaj sterowniki ESPHome do Home Assistant lub opisz dom ręcznie poniżej.
        </p>
      `}
      
      ${aiStatus?.available ? `
        <div style="margin-top:16px;padding-top:16px;border-top:1px solid var(--border)">
          <label class="f"><span>Lub opisz dom po polsku (AI)</span>
            <textarea id="ai-quick" rows="2" placeholder="Np.: Dom parterowy, 4 pokoje, w każdym 2 światła i 2 przyciski." style="margin-top:4px"></textarea>
          </label>
          <button class="btn" data-act="ai-quick-generate" style="margin-top:8px">Wygeneruj z AI</button>
        </div>
      ` : ''}
    </div>`;
  }
  
  // Show proposal if available
  const proposalHtml = D.autoProposal ? `<div class="card" style="margin-bottom:24px;border:2px solid var(--accent)">
    <h2 style="margin-top:0">📋 Propozycja konfiguracji</h2>
    <div style="background:var(--bg2);padding:12px;border-radius:8px;margin-bottom:12px">
      ${renderProposal(ctx, D.autoProposal)}
    </div>
    <div class="row wrap" style="gap:8px">
      <button class="btn primary" data-act="proposal-apply">✓ Zastosuj</button>
      <button class="btn" data-act="proposal-edit">✏️ Edytuj</button>
      <button class="btn ghost" data-act="proposal-cancel">✕ Anuluj</button>
    </div>
  </div>` : '';
  
  return `<h1>Start — opisz swój dom</h1>
  <p class="lede">Konfigurator automatycznie rozłoży obwody na sterowniki, podłączy przyciski i przygotuje wszystko dla ESPHome i Home Assistant.</p>
  ${autoSetupHtml}
  ${proposalHtml}
  <div class="wz-grid"><div>
    <label class="f"><span>Nazwa domu</span><input type="text" data-wn value="${h(W.name)}"></label>
    ${floors}<div class="row wrap"><button class="btn" data-act="w-add-floor">+ Piętro</button>${haAreasBtn}</div></div>
  <aside class="card wz-side"><h2>Sterowniki</h2>${foundHtml}${ctrls}<button class="btn small" data-act="w-add-ctrl">+ Sterownik</button>
    ${noCtrlHint}
    ${hasContent ? `<div class="wz-need"><div class="${okOut ? 'ok' : 'bad'}">Wyjścia: <b>${n.out}</b> potrzebne / ${n.have.out} dostępne</div><div class="${okIn ? 'ok' : 'bad'}">Wejścia: <b>${n.inp}</b> potrzebne / ${n.have.in} dostępne</div>
    ${W.controllers.length && fits ? '<div class="ok">Wszystko się mieści ✔</div>' : W.controllers.length ? `<div class="bad">${h(n.warnings[0])}${n.warnings.length > 1 ? ` (+${n.warnings.length - 1})` : ''}</div><button class="btn small" data-act="w-fit">Dobierz sterowniki automatycznie</button>` : ''}</div>` : ''}
    <p class="hint">Każda roleta zajmuje 2 wyjścia i 2 przyciski (góra/dół). Przycisk pokoju: kliknięcie — światło, podwójne — drugie światło, przytrzymanie — gasi cały pokój.</p>
    <button class="btn primary big" data-act="w-build"${canBuild ? '' : ' disabled'}>Utwórz projekt</button>
    <p class="hint">Obecny projekt zostanie zastąpiony — możesz to cofnąć przyciskiem „Cofnij".</p></aside></div>`;
}

export async function discover(ctx) {
  if (!server.on) return;
  if (W.found === null) {
    try { W.found = await api.get('api/ha/devices'); } catch { W.found = []; }
  }
  if (D.haAreas === null && server.ha) {
    try { D.haAreas = await api.get('api/ha/areas'); } catch { D.haAreas = []; }
  }
  if (D.aiStatus === undefined) {
    try { D.aiStatus = await api.get('api/ai/status'); } catch { D.aiStatus = null; }
  }
  if (ctx.view() === 'start') ctx.render();
}

function useDevice(d) {
  const g = profileFromDevice(d);
  const node = /\.local$/.test(d.host || '') ? d.host.replace(/\.local$/, '') : slug(d.title || d.name || 'boneio').replace(/_/g, '-');
  W.controllers.push({ profile: g.profile, pairs: g.pairs || {}, name: d.name || d.title, node: node.slice(0, 31), address: d.host || '', haEntry: d.entry_id });
  markInitialized();
}

function fit() {
  for (let i = W.controllers.length + 1; i <= 12; i++) {
    if (!need().warnings.length) break;
    W.controllers.push({ profile: 'boneio-gen1-v07', name: `Rozdzielnica R${i}`, node: `boneio-r${i}`, address: '' });
  }
}

// ---------------------------------------------------------------- deployment
const ctrlHost = (c) => c.address || `${c.node}.local`;
function logLines(lines) {
  D.log.push(...lines); if (D.log.length > 3000) D.log.splice(0, D.log.length - 3000);
  const el = document.getElementById('joblog');
  if (el) { el.textContent = D.log.join('\n'); el.scrollTop = el.scrollHeight; }
}
const say = (s) => logLines([`» ${s}`]);

export function vDeploy(ctx) {
  const { h, P } = ctx; const p = P();
  const pr = validate(p); const errs = pr.filter((x) => x.level === 'error');
  if (!server.on) {
    return `<h1>Wdrożenie</h1><p class="lede">Ta strona działa teraz w samej przeglądarce, więc nie może sama zapisać plików ani wgrać sterowników. Masz dwie drogi:</p>
    <div class="dep-grid"><div class="card"><h2>Automatycznie — dodatek do Home Assistant</h2><ol class="steps">
      <li>W Home Assistant: <b>Ustawienia → Dodatki → Sklep z dodatkami</b>, menu ⋮ → <b>Repozytoria</b>.</li>
      <li>Dodaj adres: <code>${h(REPO_URL)}</code></li><li>Zainstaluj „Konfigurator boneIO" i włącz „Pokaż na pasku bocznym".</li>
      <li>W konfiguratorze w HA wczytaj ten projekt (menu „Wczytaj") i kliknij <b>Zrób wszystko</b>.</li></ol>
      <button class="btn" data-act="copy-json">Kopiuj projekt do przeniesienia</button></div>
    <div class="card"><h2>Ręcznie — kopiuj i wklej</h2><p>Zakładka <a href="#eksport">Eksport</a> ma gotowe pliki: YAML dla każdego sterownika, <code>secrets.yaml</code> i automatyzacje HA, z instrukcją krok po kroku.</p></div></div>`;
  }
  const busy = D.busy; const dis = busy ? ' disabled' : '';
  const planHtml = D.plan ? `<table class="tbl plan"><tbody>${D.plan.map((f) => `<tr><td><code>${h(f.path)}</code></td><td><span class="tag ${f.status === 'same' ? 'ha' : f.status === 'new' ? 'local' : 'ha_first'}">${{ same: 'bez zmian', new: 'nowy', changed: 'zmiana' }[f.status]}</span>
    ${f.foreign ? '<span class="tag err">plik pisany ręcznie</span>' : ''}</td><td>${f.diff ? `<details><summary>różnice</summary><pre class="code">${h(f.diff)}</pre></details>` : ''}</td></tr>`).join('')}</tbody></table>` : '';
  const ha = D.haDevices;
  const installDis = (dis || errs.length || !server.esphome) ? ' disabled' : '';
  const ctrlRows = p.controllers.map((c) => { const inHa = ha && findHa(ha, c); return `<tr><td><b>${h(c.name)}</b><br><small class="meta">${h(c.node)} · ${h(ctrlHost(c))}</small></td>
    <td><button class="btn small" data-act="d-validate" data-n="${h(c.node)}"${dis}>Sprawdź</button> <button class="btn small" data-act="d-install" data-n="${h(c.node)}"${installDis}>Wgraj</button>
      <button class="btn small ghost" data-act="d-test" data-n="${h(c.node)}" title="Test wyjść">Test</button></td>
    <td>${!server.ha ? '<span class="meta">brak połączenia z HA</span>' : inHa ? '<span class="tag local">w HA</span>' : `<button class="btn small" data-act="d-add" data-n="${h(c.node)}"${dis}>Dodaj do HA</button>`}</td></tr>`; }).join('');
  const addErrHtml = D.addErrors.length ? `<div class="problems">${D.addErrors.map((e) => `<div class="problem" style="--c:var(--warn)">${h(e)}</div>`).join('')}</div>` : '';
  return `<h1>Wdrożenie</h1><p class="lede">Jeden przycisk zapisuje pliki w ESPHome, sprawdza je, wgrywa na sterowniki, dodaje sterowniki do Home Assistant i ustawia piętra, pokoje, etykiety i automatyzacje. Każdy krok możesz też uruchomić osobno.</p>
  ${errs.length ? `<div class="problems">${errs.map((x) => `<div class="problem" style="--c:var(--err)">${h(x.msg)}</div>`).join('')}</div>` : ''}
  <div class="row" style="margin:6px 0 18px"><button class="btn primary big" data-act="d-all"${dis || (errs.length ? ' disabled' : '')}>Zrób wszystko</button>
    ${busy ? `<span class="spin"></span><b>${h(busy)}</b><button class="btn small ghost" data-act="d-stop">Przerwij</button>` : ''}<span class="grow"></span>
    <span class="meta">ESPHome: ${server.esphome ? 'dostępny' : 'brak — wgrywaj w ESPHome Device Builder'} · Home Assistant: ${server.ha ? 'połączony' : 'brak'}</span></div>
  <div class="dep-grid"><div>
    <div class="card"><h2>1. Pliki ESPHome</h2><p class="hint">Trafiają do <code>${h(server.info?.esphome_dir || 'esphome')}</code>. Zmieniane pliki są wcześniej kopiowane do <code>.konfigurator-kopie</code>.</p>
      <div class="row"><button class="btn" data-act="d-plan"${dis}>Pokaż zmiany</button><button class="btn" data-act="d-apply"${dis}>Zapisz pliki</button></div>${planHtml}</div>
    <div class="card"><h2>2. Sterowniki</h2><table class="tbl"><tbody>${ctrlRows}</tbody></table>
      <p class="hint">Pierwsze wgranie trwa kilka minut (kompilacja). Sterownik musi być w sieci; gdy ma dziś inną nazwę, wpisz jego adres IP w ustawieniach sterownika.</p></div>
    <div class="card"><h2>3. Home Assistant</h2><p class="hint">Tworzy brakujące piętra, pokoje i etykiety, przypisuje urządzenia do pokoi i zapisuje automatyzacje z prefiksem <code>ks_</code> (stare z tym prefiksem usuwa, Twoich nie rusza).</p>
      ${addErrHtml}
      <div class="row wrap"><button class="btn" data-act="d-sync"${dis || (server.ha ? '' : ' disabled')}>Synchronizuj z Home Assistant</button>
      <button class="btn ghost" data-act="d-list-ha-backups"${server.ha ? '' : ' disabled'}>Pokaż kopie automatyzacji ks_</button></div>
      <div id="ha-backups-list" style="margin-top:8px"></div>
      <p class="hint">Przed synchronizacją konfigurator zapisuje kopię automatyzacji <code>ks_</code>, które zmieni lub usunie — możesz ją tu przywrócić.</p></div></div>
    <div class="card"><h2>Dziennik</h2><pre class="code log" id="joblog">${h(D.log.join('\n') || 'Tu pojawią się komunikaty.')}</pre></div></div>`;
}

const findHa = (devs, c) => devs.find((d) => (d.name || '').toLowerCase() === c.name.toLowerCase() || (d.host || '').replace(/\.local$/, '') === c.node || (c.address && d.host === c.address));

function payload(ctx) {
  const p = ctx.P();
  return { files: genFiles(p).map(({ path, content }) => ({ path, content })), secrets: secretsMap(p, ctx.keyFor) };
}

async function step(ctx, label, fn) {
  D.busy = label; ctx.render();
  try { return await fn(); } finally { D.busy = ''; ctx.render(); }
}

async function plan(ctx) { D.plan = await api.post('api/plan', payload(ctx)); return D.plan; }

async function apply(ctx, force = []) {
  const r = await api.post('api/apply', { ...payload(ctx), force });
  say(r.written.length ? `Zapisano: ${r.written.join(', ')}${r.backup ? ` (kopia: ${r.backup})` : ''}` : 'Pliki były już aktualne');
  D.plan = null; return r;
}

async function ensureFilesWritten(ctx, force = []) {
  const pl = await plan(ctx);
  const foreign = pl.filter((f) => f.foreign && !force.includes(f.path)).map((f) => f.path);
  if (foreign.length) {
    const e = new Error(`Zablokowane przez pliki ręczne: ${foreign.join(', ')}`);
    e.blocked = foreign;
    throw e;
  }
  const changed = pl.filter((f) => f.status !== 'same');
  if (changed.length) {
    await apply(ctx, force);
  }
  return pl;
}

// Copy the server-side project before the UI replaces it wholesale (auto setup / AI / wizard).
async function backupBeforeReplace(ctx) {
  if (!server.on) return true;
  try {
    await api.post('api/backups/projects/before-replace');
    return true;
  } catch (e) {
    ctx.toast(`Nie udało się utworzyć kopii projektu przed zastąpieniem — przerwano (${e.body || e.message})`);
    say(`Nie udało się utworzyć kopii przed zastąpieniem projektu — nic nie zastąpiono`);
    return false;
  }
}

const JOB_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes

async function job(ctx, kind, node) {
  const c = ctx.P().controllers.find((x) => x.node === node);
  const { job: id } = await api.post(`api/esphome/${kind}/${node}`, kind === 'install' ? { address: ctrlHost(c) } : {});
  D.job = id;
  const buf = [];
  const startTime = Date.now();
  const st = await follow(id, kind === 'validate' ? (l) => buf.push(...l) : logLines, JOB_TIMEOUT_MS);
  D.job = null;
  if (st === 'timeout') {
    try { await api.del(`api/jobs/${id}`); } catch { /* best effort */ }
    say(`${kind === 'install' ? 'Wgrywanie' : 'Sprawdzenie'} ${node}: TIMEOUT po ${Math.round((Date.now() - startTime) / 60000)} min — zatrzymano zadanie`);
    return false;
  }
  if (kind === 'validate' && st !== 'ok') {
    const i = buf.findIndex((l) => /Failed config|ERROR/.test(l));
    logLines(i >= 0 ? buf.slice(i) : buf.slice(-60));
  }
  say(`${kind === 'install' ? 'Wgrywanie' : 'Sprawdzenie'} ${node}: ${st === 'ok' ? 'OK' : 'BŁĄD'}`);
  return st === 'ok';
}

async function haDevices() { try { D.haDevices = await api.get('api/ha/devices'); } catch { D.haDevices = []; } return D.haDevices; }

async function addToHa(ctx, c) {
  try {
    const r = await api.post('api/ha/add', { host: ctrlHost(c), key: ctx.keyFor(c.node) });
    say(`${c.name}: ${r.result}`);
    return true;
  } catch (e) {
    const msg = `${c.name}: nie udało się dodać do HA — ${e.body || e.message}`;
    D.addErrors.push(msg);
    say(msg);
    return false;
  }
}

async function sync(ctx) {
  const r = await api.post('api/ha/sync', genHASync(ctx.P()));
  logLines(r.log.map((x) => `  ${x}`));
  const missing = r.log.filter((x) => x.includes('nie ma jeszcze w HA'));
  if (missing.length) say(`Home Assistant zsynchronizowany częściowo — brakuje sterownika w HA: ${missing.join('; ')}`);
  else say('Home Assistant zsynchronizowany');
  return r.log;
}

async function doAll(ctx) {
  const p = ctx.P(); D.log = []; D.addErrors = [];
  const partial = [];
  const finishPartial = (msg) => {
    say(`Wdrożenie częściowe${partial.length ? ` — ${partial.join('; ')}` : ''}${msg ? ` (${msg})` : ''}`);
    ctx.toast('Wdrożenie zakończone częściowo');
  };

  const errs = validate(p).filter((x) => x.level === 'error');
  if (errs.length) {
    finishPartial('projekt ma błędy walidacji — nic nie zapisano ani nie wgrano');
    return say(`Popraw błędy w projekcie i spróbuj ponownie: ${errs.map((x) => x.msg).join('; ')}`);
  }

  const pl = await step(ctx, 'Porównuję pliki…', () => plan(ctx));
  const foreign = pl.filter((f) => f.foreign).map((f) => f.path);
  const toWrite = pl.filter((f) => f.status !== 'same');
  const summaryFiles = toWrite.length
    ? `<ul>${toWrite.map((f) => `<li><code>${ctx.h(f.path)}</code> — ${f.status === 'new' ? 'nowy plik' : 'zmiana'}${f.foreign ? ' <b>(plik pisany ręcznie — zostanie nadpisany)</b>' : ''}</li>`).join('')}</ul>`
    : '<p>Żadne pliki się nie zmienią (wszystkie aktualne).</p>';
  const summarySteps = [
    server.esphome
      ? `Sprawdzenie plików każdego sterownika, potem wgranie na: ${p.controllers.map((c) => ctx.h(c.name)).join(', ') || 'brak sterowników'} (sterowniki zrestartują się).`
      : 'Brak ESPHome w dodatku — pliki wgraj ręcznie w ESPHome Device Builder; wynik będzie częściowy.',
    server.ha
      ? 'Dodanie brakujących sterowników do Home Assistant oraz synchronizacja pięter, pokoi, etykiet i automatyzacji ks_.'
      : 'Brak połączenia z Home Assistant — krok HA zostanie pominięty; wynik będzie częściowy.',
  ].join('</li><li>');
  const confirmed = await ctx.ask(`<h2>Wdrożyć zmiany?</h2>
    <p><b>Pliki do zapisania:</b></p>${summaryFiles}
    ${foreign.length ? `<p class="hint warn">Pliki pisane ręcznie (${foreign.map(ctx.h).join(', ')}) zostaną zastąpione; ich kopie trafią do <code>.konfigurator-kopie</code>.</p>` : ''}
    <p><b>Kolejne kroki:</b></p><ul><li>${summarySteps}</li></ul>
    <p class="hint">Nic nie zostanie zapisane ani wgrane, dopóki nie potwierdzisz.</p>`);
  if (!confirmed) return say('Przerwano przed zapisem — nic nie zapisano ani nie wgrano');

  await step(ctx, 'Zapisuję pliki…', () => apply(ctx, foreign));

  if (server.esphome) {
    for (const c of p.controllers) {
      if (!(await step(ctx, `Sprawdzam ${c.name}…`, () => job(ctx, 'validate', c.node)))) {
        partial.push(`nieudane sprawdzenie ${c.name}`);
        finishPartial();
        return say('Popraw błędy w projekcie i spróbuj ponownie');
      }
    }
    for (const c of p.controllers) {
      if (!(await step(ctx, `Wgrywam ${c.name}…`, () => job(ctx, 'install', c.node)))) {
        partial.push(`nieudane wgranie ${c.name}`);
        finishPartial();
        return say(`Nie udało się wgrać ${c.name} — sprawdź adres w ustawieniach sterownika`);
      }
    }
  } else {
    partial.push('pominięto wgrywanie — brak ESPHome w dodatku');
    say('Brak ESPHome w dodatku — wgraj pliki w ESPHome Device Builder (Install → Wirelessly)');
  }

  if (!server.ha) {
    partial.push('pomijam synchronizację HA — brak połączenia z Home Assistant');
    finishPartial();
    return;
  }
  const devs = await step(ctx, 'Sprawdzam Home Assistant…', haDevices);
  let allAdded = true;
  for (const c of p.controllers) {
    if (!findHa(devs, c)) {
      const ok = await step(ctx, `Dodaję ${c.name} do HA…`, () => addToHa(ctx, c));
      if (!ok) allAdded = false;
    }
  }
  if (!allAdded || D.addErrors.length) partial.push(`nie dodano do HA: ${D.addErrors.length} sterowników`);
  const syncLog = await step(ctx, 'Synchronizuję HA…', () => sync(ctx));
  const missingInHa = (syncLog || []).filter((x) => x.includes('nie ma jeszcze w HA'));
  if (missingInHa.length) partial.push(`brak sterownika w HA podczas synchronizacji: ${missingInHa.join('; ')}`);
  await haDevices();

  if (partial.length === 0) {
    say('Gotowe ✔'); ctx.toast('Wdrożenie zakończone');
  } else {
    finishPartial();
  }
}

// ---------------------------------------------------------------- settings (advanced)
export function vSettings(ctx) {
  const { h, P } = ctx; const p = P(); const t = p.settings.timing || { click: 0.4, gap: 0.3, hold: 0.7 };
  const num = (k, v, step = 0.05) => `<input type="number" step="${step}" min="0.05" max="5" data-set="timing.${k}" value="${h(v)}">`;
  const backupsHtml = server.on ? `<div class="card"><h2>Kopie zapasowe</h2>
    <p class="hint">Kopie projektu tworzone są automatycznie przed zmianami i wdrożeniem. Pliki ESPHome kopiowane są przy każdym zapisie.</p>
    <div class="row wrap" style="margin-bottom:12px"><button class="btn" data-act="s-backup">Utwórz kopię ręcznie</button><button class="btn" data-act="s-list-backups">Pokaż kopie projektu</button><button class="btn" data-act="s-list-esphome-backups">Pokaż kopie ESPHome</button></div>
    <div id="backups-list"></div>
    <p class="hint warn" style="margin-top:12px">⚠️ Kopie zawierają klucze API sterowników — przechowuj je bezpiecznie.</p></div>` : '';
  return `<h1>Ustawienia</h1><div class="dep-grid"><div>
  <div class="card"><h2>Przyciski</h2><div class="set3"><label class="f"><span>Maks. czas kliknięcia [s]</span>${num('click', t.click)}</label>
    <label class="f"><span>Przerwa przy podwójnym [s]</span>${num('gap', t.gap)}</label><label class="f"><span>Przytrzymanie od [s]</span>${num('hold', t.hold)}</label></div>
    <p class="hint">Krótsze czasy = szybsza reakcja, ale trudniej trafić podwójne kliknięcie. Pojedyncze kliknięcie czeka na ewentualne drugie tylko wtedy, gdy przycisk ma przypisane podwójne.</p></div>
  <div class="card"><h2>ESPHome</h2><label class="f"><span>Minimalna wersja ESPHome</span><input type="text" data-set="esphomeMin" value="${h(p.settings.esphomeMin)}"></label>
    <label class="f"><span>Strefa czasowa (reguły czasowe)</span><input type="text" data-set="timezone" value="${h(p.settings.timezone || 'Europe/Warsaw')}"></label></div>
  <div class="card"><h2>Import obwodów z arkusza</h2><p class="hint">Wklej kolumny z Excela: <code>sterownik; wyjście; rodzaj; nazwa; pokój; etykiety; zabezpieczenie; otwieranie [s]; zamykanie [s]</code>. Istniejące obwody na tych samych wyjściach zostaną zastąpione.</p>
    <textarea id="csv" placeholder="R1;1;światło;Sufit;Salon;oświetlenie;F1"></textarea><button class="btn" data-act="s-csv">Importuj</button></div>
  <div class="card"><h2>Import istniejących plików ESPHome</h2><p class="hint">Wklej zawartość pliku YAML boneIO, aby zaimportować rozpoznane wyjścia i wejścia do projektu. Dodaje nowy sterownik lub aktualizuje istniejący.</p>
    <textarea id="esphome-yaml" rows="6" placeholder="esphome:\n  name: boneio-r1\n..."></textarea><button class="btn" data-act="s-import-yaml">Analizuj i importuj</button>
    <div id="yaml-result" style="margin-top:8px"></div></div>
  <div class="card"><h2>Szablony przycisków</h2><p class="hint">Zastosuj standardowe przypisania do wszystkich wolnych przycisków w wybranym pokoju lub na całym sterowniku.</p>
    <div class="f2"><label class="f"><span>Szablon</span><select id="btn-template">
      <option value="room">Pokój: 1× światło, 2× drugie, przytrzymanie = gasi pokój</option>
      <option value="cover">Roleta: 1× góra/dół (trzymaj), 2× całkowicie</option>
      <option value="toggle">Prosty: 1× przełącz przypisane światło</option>
    </select></label>
    <label class="f"><span>Zakres</span><select id="btn-scope">
      <option value="">Wszystkie wolne przyciski</option>
      ${p.controllers.map((c) => `<option value="ctrl:${h(c.id)}">Sterownik: ${h(c.name)}</option>`).join('')}
      ${p.areas.map((a) => `<option value="area:${h(a.id)}">Pokój: ${h(a.name)}</option>`).join('')}
    </select></label></div>
    <button class="btn" data-act="s-apply-template">Zastosuj szablon</button></div></div>
  <div><div class="card"><h2>Własny YAML na sterowniku</h2><p class="hint">Dla zaawansowanych: dowolne sekcje ESPHome (czujniki, Modbus, 1-Wire…) dołączane do pliku sterownika jako pakiet. Konfigurator nie zmienia tego tekstu.</p>
    ${p.controllers.map((c) => `<label class="f"><span>${h(c.name)} <code>${h(c.node)}</code></span><textarea class="mono" data-extra="${h(c.id)}" spellcheck="false" placeholder="sensor:\n  - platform: dallas_temp\n    ...">${h(c.extraYaml || '')}</textarea></label>`).join('')}</div>
  ${backupsHtml}
  <div class="card"><h2>Asystent AI</h2><p class="hint">Opcjonalny asystent AI pomaga tworzyć i edytować projekt na podstawie opisu w języku naturalnym (po polsku).</p>
    <label class="f"><span>Dostawca</span><select data-set="ai.provider"><option value="">Wyłączony</option><option value="meta"${(p.settings.ai?.provider) === 'meta' ? ' selected' : ''}>Meta (Muse Ember 1.1)</option><option value="openai"${(p.settings.ai?.provider) === 'openai' ? ' selected' : ''}>OpenAI (GPT-4o)</option><option value="anthropic"${(p.settings.ai?.provider) === 'anthropic' ? ' selected' : ''}>Anthropic (Claude)</option></select></label>
    <p class="hint">Klucz API ustaw jako zmienną środowiskową <code>KS_AI_KEY</code> (lub <code>OPENAI_API_KEY</code> / <code>ANTHROPIC_API_KEY</code>) lub w sekretach Home Assistant.</p>
    ${p.settings.ai?.provider ? `<div class="ai-panel" style="margin-top:12px">
      <label class="f"><span>Opisz projekt lub zmiany po polsku</span><textarea id="ai-prompt" rows="4" placeholder="Np.: Dom parterowy, 3 pokoje (salon, sypialnia, kuchnia), po 2 światła i 2 przyciski w każdym. Jedna roleta w salonie."></textarea></label>
      <div class="row wrap" style="margin-top:8px"><button class="btn" data-act="ai-generate">Wygeneruj nowy projekt</button><button class="btn ghost" data-act="ai-edit">Zmodyfikuj obecny projekt</button></div>
      <div id="ai-result" style="margin-top:12px"></div></div>` : '<p class="hint" style="margin-top:8px">Wybierz dostawcę AI, aby włączyć asystenta.</p>'}</div>
  <div class="card"><h2>Projekt</h2><div class="row wrap"><button class="btn" data-act="s-download">Pobierz plik projektu</button><button class="btn" data-act="copy-json">Kopiuj projekt</button></div>
    <p class="hint">Plik projektu zawiera klucze API sterowników — traktuj go jak hasło.</p></div></div></div>`;
}

// ---------------------------------------------------------------- events
export function onChange(ctx, t) {
  const v = t.value;
  if (t.dataset.w) {
    const [fi, ri, k] = t.dataset.w.split(':');
    if (k === 'name' && ri === '') W.floors[fi].name = v;
    else { W.floors[fi].rooms[ri][k] = k === 'name' ? v : Math.max(0, Math.min(20, Number(v) || 0)); markInitialized(); }
    return ctx.render(), true;
  }
  if (t.dataset.wc) { const [ci, k] = t.dataset.wc.split(':'); W.controllers[ci][k] = v; if (k === 'name' && !W.controllers[ci].haEntry) W.controllers[ci].node = slug(v).replace(/_/g, '-').slice(0, 31); return ctx.render(), true; }
  if (t.dataset.wn !== undefined) { W.name = v; return true; }
  if (t.dataset.set) {
    ctx.mutate(() => {
      const s = ctx.P().settings;
      const [a, b] = t.dataset.set.split('.');
      if (a === 'ai') {
        s.ai ||= {}; s.ai[b] = v || undefined;
      } else if (b) {
        s[a] ||= { click: 0.4, gap: 0.3, hold: 0.7 }; s[a][b] = Number(v);
      } else s[a] = v;
    }, { render: false });
    return true;
  }
  if (t.dataset.extra) { ctx.mutate(() => { ctx.P().controllers.find((c) => c.id === t.dataset.extra).extraYaml = v; }, { render: false }); ctx.toast('Zapisano własny YAML'); return true; }
  return false;
}

export function onClick(ctx, b) {
  const a = b.dataset.act; const run = (label, fn) => step(ctx, label, fn).catch((e) => { say(`Błąd: ${e.body || e.message}`); ctx.toast('Coś poszło nie tak — zobacz dziennik'); });
  switch (a) {
    // Auto-setup actions
    case 'auto-setup': {
      // Pass existing project to preserve existing config and distribute properly
      const existingProject = ctx.P().circuits.length > 0 ? ctx.P() : null;
      D.autoProposal = generateAutoProposal(W.found, D.haAreas, existingProject, D.yamlImport);
      D.yamlImport = null; // Clear after use
      ctx.render();
      ctx.toast('Propozycja gotowa — sprawdź i zatwierdź');
      return true;
    }
    case 'proposal-apply': {
      if (!D.autoProposal) return ctx.toast('Brak propozycji'), true;
      ctx.ask(`<h2>Zastosować propozycję?</h2>
        <p>Obecny projekt zostanie zastąpiony automatycznie wygenerowaną konfiguracją. Możesz to cofnąć przyciskiem „Cofnij".</p>
        <p class="hint">Szczegóły możesz zmienić później na zakładkach Rozdzielnica i Przyciski.</p>`).then(async (ok) => {
        if (ok && D.autoProposal && await backupBeforeReplace(ctx)) {
          ctx.setProject(D.autoProposal);
          D.autoProposal = null;
          ctx.toast('Projekt utworzony');
          location.hash = '#rozdzielnica';
        }
      });
      return true;
    }
    case 'proposal-edit': {
      if (!D.autoProposal) return ctx.toast('Brak propozycji'), true;
      // Show detailed preview with edit options before applying
      const p = D.autoProposal;
      const circuitsTable = p.circuits.map(c => {
        const area = p.areas.find(a => a.id === c.area);
        const ctrl = p.controllers.find(x => x.id === c.ctrl);
        return `<tr><td>${ctx.h(ctrl?.name || '-')}</td><td>${ctx.h(c.out)}</td><td>${ctx.h(c.type)}</td><td>${ctx.h(c.name)}</td><td>${ctx.h(area?.name || '-')}</td></tr>`;
      }).join('');
      const inputsTable = p.inputs.filter(i => i.kind !== 'unused').map(i => {
        const area = p.areas.find(a => a.id === i.area);
        const ctrl = p.controllers.find(x => x.id === i.ctrl);
        return `<tr><td>${ctx.h(ctrl?.name || '-')}</td><td>${ctx.h(i.ch)}</td><td>${ctx.h(i.name)}</td><td>${ctx.h(area?.name || '-')}</td><td>${ctx.h(i.single ? 'tak' : '-')}</td></tr>`;
      }).join('');
      
      ctx.ask(`<h2>Podgląd propozycji</h2>
        <p class="hint">Sprawdź szczegóły przed zastosowaniem. Po zatwierdzeniu możesz dalej edytować projekt w zakładkach.</p>
        <details open><summary><b>Obwody (${p.circuits.length})</b></summary>
        <table class="tbl" style="font-size:12px;margin:8px 0"><thead><tr><th>Sterownik</th><th>Wyjście</th><th>Typ</th><th>Nazwa</th><th>Pokój</th></tr></thead>
        <tbody>${circuitsTable || '<tr><td colspan="5">Brak obwodów</td></tr>'}</tbody></table></details>
        <details><summary><b>Przyciski (${p.inputs.filter(i => i.kind !== 'unused').length})</b></summary>
        <table class="tbl" style="font-size:12px;margin:8px 0"><thead><tr><th>Sterownik</th><th>Wejście</th><th>Nazwa</th><th>Pokój</th><th>Przypisany</th></tr></thead>
        <tbody>${inputsTable || '<tr><td colspan="5">Brak przycisków</td></tr>'}</tbody></table></details>
        <p class="hint" style="margin-top:12px">Obecny projekt zostanie zastąpiony. Możesz to cofnąć przyciskiem „Cofnij".</p>`).then(async (ok) => {
        if (ok && D.autoProposal && await backupBeforeReplace(ctx)) {
          ctx.setProject(D.autoProposal);
          D.autoProposal = null;
          ctx.toast('Projekt utworzony — możesz go teraz edytować');
          location.hash = '#rozdzielnica';
        }
      });
      return true;
    }
    case 'proposal-cancel': {
      D.autoProposal = null;
      ctx.render();
      return true;
    }
    
    case 'w-add-room': { const n = b.dataset.n || 'Pokój'; W.floors[b.dataset.f].rooms.push(room(n, n === 'Garaż' ? { sockets: 1 } : {})); markInitialized(); break; }
    case 'w-del-room': W.floors[b.dataset.f].rooms.splice(b.dataset.r, 1); break;
    case 'w-add-floor': W.floors.push({ name: W.floors.length === 1 ? 'Piętro' : `Piętro ${W.floors.length}`, rooms: [] }); break;
    case 'w-del-floor': W.floors.splice(b.dataset.f, 1); break;
    case 'w-add-ctrl': { const i = W.controllers.length + 1; W.controllers.push({ profile: 'boneio-gen1-v07', name: `Rozdzielnica R${i}`, node: `boneio-r${i}`, address: '' }); break; }
    case 'w-del-ctrl': W.controllers.splice(b.dataset.c, 1); break;
    case 'w-use': { const d = W.found.find((x) => x.entry_id === b.dataset.e); useDevice(d); break; }
    case 'w-fit': fit(); break;
    case 'w-import-ha-areas': {
      if (!D.haAreas?.length) return ctx.toast('Brak pokoi w Home Assistant'), true;
      const existing = new Set(W.floors.flatMap((f) => f.rooms.map((r) => r.name.toLowerCase())));
      let added = 0;
      for (const area of D.haAreas) {
        if (existing.has(area.name.toLowerCase())) continue;
        const floor = W.floors.find((f) => area.floor_id && f.name.toLowerCase() === area.floor_id.toLowerCase()) || W.floors[0];
        if (floor) { floor.rooms.push(room(area.name)); added++; markInitialized(); }
      }
      ctx.toast(added ? `Dodano ${added} pokoi z Home Assistant` : 'Wszystkie pokoje z HA już są w projekcie');
      break;
    }
    case 'w-build': {
      if (!W.controllers.length) return ctx.toast('Dodaj co najmniej jeden sterownik'), true;
      if (!W.floors.some((f) => f.rooms.length > 0)) return ctx.toast('Dodaj co najmniej jeden pokój'), true;
      const hasExistingProject = ctx.P().circuits.length > 0 || ctx.P().inputs.some((i) => i.kind !== 'unused');
      if (hasExistingProject) {
        ctx.ask(`<h2>Zastąpić obecny projekt?</h2><p>Masz już skonfigurowane obwody i przyciski. Nowy projekt z kreatora je zastąpi. Możesz to cofnąć przyciskiem „Cofnij".</p>`).then((ok) => {
          if (ok) doBuild(ctx);
        });
        return true;
      }
      doBuild(ctx);
      return true;
    }
    case 'd-plan': run('Porównuję pliki…', () => plan(ctx)); return true;
    case 'd-apply': run('Zapisuję pliki…', async () => {
      const pl = await plan(ctx); const foreign = pl.filter((f) => f.foreign).map((f) => f.path);
      if (foreign.length && !(await ctx.ask(`<h2>Nadpisać pliki pisane ręcznie?</h2><p>${foreign.map(ctx.h).join(', ')} — kopia trafi do <code>.konfigurator-kopie</code>.</p>`))) return;
      await apply(ctx, foreign);
    }); return true;
    case 'd-validate': run(`Sprawdzam ${b.dataset.n}…`, async () => {
      const node = b.dataset.n;
      const pl = await plan(ctx);
      const changed = pl.filter((f) => f.status !== 'same');
      const foreign = pl.filter((f) => f.foreign).map((f) => f.path);
      if (changed.length) {
        const ok = await ctx.ask(`<h2>Zapisać pliki przed sprawdzeniem?</h2>
          <p>Sprawdzenie sterownika <b>${ctx.h(node)}</b> używa plików zapisanych w katalogu ESPHome. Zmienione pliki: <b>${changed.map((f) => ctx.h(f.path)).join(', ')}</b>.</p>
          ${foreign.length ? `<p class="hint warn">Pliki pisane ręcznie (${foreign.map(ctx.h).join(', ')}) zostaną nadpisane (z kopią w <code>.konfigurator-kopie</code>).</p>` : ''}
          <p class="hint">Bez potwierdzenia plików nie nadpisujemy.</p>`);
        if (!ok) { say(`Sprawdzenie ${node} anulowane — plików nie zapisano`); return; }
      }
      try { await ensureFilesWritten(ctx, foreign); } catch (e) { if (e.blocked) { say(`Zablokowane przez: ${e.blocked.join(', ')}`); return; } throw e; }
      await job(ctx, 'validate', node);
    }); return true;
    case 'd-install': run(`Wgrywam ${b.dataset.n}…`, async () => {
      const node = b.dataset.n;
      const errs = validate(ctx.P()).filter((x) => x.level === 'error');
      if (errs.length) {
        say(`Nie można wgrać ${node} — projekt ma błędy walidacji: ${errs.map((x) => x.msg).join('; ')}`);
        ctx.toast('Najpierw popraw błędy walidacji projektu');
        return;
      }
      const c = ctx.P().controllers.find((x) => x.node === node);
      const pl = await plan(ctx);
      const changed = pl.filter((f) => f.status !== 'same');
      const foreign = pl.filter((f) => f.foreign).map((f) => f.path);
      const ok = await ctx.ask(`<h2>Wgrać na sterownik ${ctx.h(c?.name || node)}?</h2>
        <p>${changed.length ? `Najpierw zapisane zostaną zmienione pliki: <b>${changed.map((f) => ctx.h(f.path)).join(', ')}</b>.` : 'Pliki w katalogu ESPHome są już aktualne.'}
        ${foreign.length ? `<span class="hint warn">Pliki pisane ręcznie (${foreign.map(ctx.h).join(', ')}) zostaną nadpisane.</span>` : ''}</p>
        <p>Sterownik (<code>${ctx.h(c ? ctrlHost(c) : node)}</code>) zrestartuje się — na kilka sekund wyjścia mogą się wyłączyć. Pierwsza kompilacja trwa kilka minut.</p>`);
      if (!ok) { say(`Wgrywanie ${node} anulowane — nic nie wgrano`); return; }
      try { await ensureFilesWritten(ctx, foreign); } catch (e) { if (e.blocked) { say(`Zablokowane przez: ${e.blocked.join(', ')}`); return; } throw e; }
      await job(ctx, 'install', node);
    }); return true;
    case 'd-add': run('Dodaję do HA…', async () => { await addToHa(ctx, ctx.P().controllers.find((c) => c.node === b.dataset.n)); await haDevices(); }); return true;
    case 'd-sync': run('Synchronizuję HA…', () => sync(ctx)); return true;
    case 'd-list-ha-backups': {
      const list = document.getElementById('ha-backups-list');
      if (!list) return true;
      list.innerHTML = '<p class="hint">Ładowanie…</p>';
      api.get('api/ha/automation-backups').then((backups) => {
        list.innerHTML = backups.length
          ? `<table class="tbl"><thead><tr><th>Data</th><th>Automatyzacje</th><th></th></tr></thead><tbody>${backups.map((bk) => `<tr><td><small>${ctx.h(bk.time)}</small></td><td>${ctx.h(bk.ids.join(', '))}</td><td><button class="btn small" data-act="d-restore-ha-backup" data-f="${ctx.h(bk.filename)}">Przywróć</button></td></tr>`).join('')}</tbody></table>`
          : '<p class="hint">Brak kopii automatyzacji ks_.</p>';
      }).catch((e) => { list.innerHTML = `<p class="hint err">Błąd: ${ctx.h(e.body || e.message)}</p>`; });
      return true;
    }
    case 'd-restore-ha-backup': {
      const filename = b.dataset.f;
      ctx.ask(`<h2>Przywrócić kopię automatyzacji ks_?</h2><p>Automatyzacje zapisane w kopii <b>${ctx.h(filename)}</b> zostaną wysłane do Home Assistant. Nie zmienia to pozostałych automatyzacji ani nie wgrywa firmware na sterowniki.</p>`).then((ok) => {
        if (ok) api.post(`api/ha/automation-backups/${filename}/restore`).then((r) => { say(`Przywrócono automatyzacje ks_: ${r.restored.join(', ')}`); ctx.toast('Przywrócono kopię automatyzacji'); }).catch((e) => { say(`Błąd przywracania kopii automatyzacji: ${e.body || e.message}`); ctx.toast('Nie udało się przywrócić kopii automatyzacji'); });
      });
      return true;
    }
    case 'd-all': doAll(ctx).catch((e) => { D.busy = ''; say(`Błąd: ${e.body || e.message}`); ctx.render(); }); return true;
    case 'd-stop': if (D.job) api.del(`api/jobs/${D.job}`); return true;
    case 'd-test': {
      const node = b.dataset.n;
      const ctrl = ctx.P().controllers.find((c) => c.node === node);
      const host = ctrlHost(ctrl);
      ctx.ask(`<h2>Test sterownika: ${ctx.h(ctrl.name)}</h2>
        <div class="card" style="margin:12px 0">
          <h3>Panel WWW sterownika</h3>
          <p>Otwórz w przeglądarce, aby ręcznie przełączać wyjścia:</p>
          <p><a href="http://${ctx.h(host)}" target="_blank" class="btn">http://${ctx.h(host)}</a></p>
        </div>
        <div class="card" style="margin:12px 0">
          <h3>Identyfikacja wejść</h3>
          <p>Aby sprawdzić które wejście odpowiada któremu przyciskowi:</p>
          <ol class="steps">
            <li>Otwórz dziennik sterownika: <a href="http://${ctx.h(host)}/logs" target="_blank">http://${ctx.h(host)}/logs</a></li>
            <li>Naciśnij fizyczny przycisk w ścianie</li>
            <li>W dzienniku pojawi się nazwa wejścia (np. <code>in_01</code>)</li>
          </ol>
        </div>`);
      return true;
    }
    case 's-csv': {
      const p = ctx.P(); const { circuits, errors } = parseCircuitsCSV(p, document.getElementById('csv').value);
      if (circuits.length) ctx.mutate(() => { const keys = new Set(circuits.flatMap((c) => [`${c.ctrl}:${c.out}`, c.out2 && `${c.ctrl}:${c.out2}`])); p.circuits = p.circuits.filter((c) => !keys.has(`${c.ctrl}:${c.out}`) && !keys.has(`${c.ctrl}:${c.out2}`)).concat(circuits); });
      ctx.toast(`Zaimportowano ${circuits.length} obwodów${errors.length ? `, problemy: ${errors.length}` : ''}`);
      if (errors.length) ctx.ask(`<h2>Uwagi do importu</h2><ul>${errors.map((x) => `<li>${ctx.h(x)}</li>`).join('')}</ul>`);
      return true;
    }
    case 's-import-yaml': {
      const yaml = document.getElementById('esphome-yaml')?.value?.trim();
      if (!yaml) return ctx.toast('Wklej zawartość pliku YAML'), true;
      const result = parseEsphomeYaml(yaml, ctx.P());
      const resultDiv = document.getElementById('yaml-result');
      if (result.error) {
        if (resultDiv) resultDiv.innerHTML = `<p class="hint" style="color:var(--err)">${ctx.h(result.error)}</p>`;
        return true;
      }
      if (resultDiv) resultDiv.innerHTML = `<div class="card" style="background:var(--panel2)">
        <p><b>Znaleziono:</b> ${result.node ? `sterownik <code>${ctx.h(result.node)}</code>` : 'nieznany sterownik'}</p>
        <p>Wyjścia: ${result.outputs.length}, Wejścia: ${result.inputs.length}</p>
        ${result.outputs.length ? `<details><summary>Wyjścia</summary><ul>${result.outputs.map((o) => `<li><code>${ctx.h(o.id)}</code>: ${ctx.h(o.name)} (${o.type})</li>`).join('')}</ul></details>` : ''}
        ${result.inputs.length ? `<details><summary>Wejścia</summary><ul>${result.inputs.map((i) => `<li><code>${ctx.h(i.id)}</code>: ${ctx.h(i.name)}</li>`).join('')}</ul></details>` : ''}
        <div class="row" style="margin-top:12px"><button class="btn primary" data-act="s-import-yaml-apply">Importuj do projektu</button></div>
      </div>`;
      D.yamlImport = result;
      return true;
    }
    case 's-import-yaml-apply': {
      if (!D.yamlImport) return ctx.toast('Najpierw przeanalizuj plik YAML'), true;
      const result = D.yamlImport;
      const p = ctx.P();
      
      ctx.mutate(() => {
        // Find or create controller
        let ctrl = p.controllers.find((c) => c.node === result.node);
        if (!ctrl) {
          ctrl = { id: `c${Date.now()}`, name: result.node || 'Nowy sterownik', node: result.node || `boneio-${p.controllers.length + 1}`, profile: result.profile || 'boneio-gen1-v07', address: '' };
          p.controllers.push(ctrl);
        }
        
        // Import outputs as circuits
        for (const out of result.outputs) {
          const existing = p.circuits.find((c) => c.ctrl === ctrl.id && c.out === out.id);
          if (!existing) {
            p.circuits.push({ id: `${ctrl.id}_${out.id}`, ctrl: ctrl.id, out: out.id, type: out.type, name: out.name, area: '', labels: [] });
          }
        }
        
        // Import inputs
        for (const inp of result.inputs) {
          const existing = p.inputs.find((i) => i.ctrl === ctrl.id && i.ch === inp.id);
          if (existing) {
            if (existing.kind === 'unused') existing.kind = 'button';
            if (inp.name && !existing.name) existing.name = inp.name;
          } else {
            p.inputs.push({ ctrl: ctrl.id, ch: inp.id, kind: 'button', name: inp.name || inp.id });
          }
        }
      });
      
      ctx.toast(`Zaimportowano: ${result.outputs.length} wyjść, ${result.inputs.length} wejść`);
      D.yamlImport = null;
      document.getElementById('yaml-result').innerHTML = '';
      return true;
    }
    case 's-apply-template': {
      const template = document.getElementById('btn-template')?.value;
      const scope = document.getElementById('btn-scope')?.value || '';
      const p = ctx.P();
      const [scopeKind, scopeId] = scope.split(':');
      
      // Find inputs that match the scope
      let targetInputs = p.inputs.filter((i) => i.kind === 'button' || i.kind === 'unused');
      if (scopeKind === 'ctrl') {
        targetInputs = targetInputs.filter((i) => i.ctrl === scopeId);
      } else if (scopeKind === 'area') {
        targetInputs = targetInputs.filter((i) => i.area === scopeId);
      }
      
      // Find inputs without assignments (or unused)
      const freeInputs = targetInputs.filter((i) => i.kind === 'unused' || (!i.single && !i.double && !i.hold));
      if (!freeInputs.length) {
        ctx.toast('Brak wolnych przycisków w wybranym zakresie');
        return true;
      }
      
      let assigned = 0;
      ctx.mutate(() => {
        for (const inp of freeInputs) {
          // Find circuits in the same area or on the same controller
          const areaCircuits = inp.area ? p.circuits.filter((c) => c.area === inp.area) : p.circuits.filter((c) => c.ctrl === inp.ctrl);
          const lights = areaCircuits.filter((c) => c.type === 'light');
          const covers = areaCircuits.filter((c) => c.type === 'cover');
          
          if (inp.kind === 'unused') inp.kind = 'button';
          
          if (template === 'room' && lights.length > 0) {
            inp.single = `toggle:${lights[0].id}`;
            if (lights.length > 1) inp.double = `toggle:${lights[1].id}`;
            const area = p.areas.find((a) => a.id === inp.area);
            if (area) inp.hold = `scope:light:area:${area.id}`;
            assigned++;
          } else if (template === 'cover' && covers.length > 0) {
            inp.single = `cover_up_hold:${covers[0].id}`;
            inp.double = `cover_up:${covers[0].id}`;
            assigned++;
          } else if (template === 'toggle' && lights.length > 0) {
            inp.single = `toggle:${lights[0].id}`;
            assigned++;
          }
        }
      });
      
      ctx.toast(assigned ? `Zastosowano szablon do ${assigned} przycisków` : 'Brak pasujących obwodów dla szablonu');
      return true;
    }
    case 's-download': {
      const blob = new Blob([JSON.stringify(ctx.P(), null, 1)], { type: 'application/json' });
      const el = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `${slug(ctx.P().name) || 'projekt'}.json` }); el.click(); return true;
    }
    case 's-backup': {
      api.post('api/backups/projects').then((r) => ctx.toast(r.created ? `Utworzono kopię: ${r.created}` : 'Kopia już istnieje (bez zmian)')).catch((e) => ctx.toast(`Błąd: ${e.message}`));
      return true;
    }
    case 's-list-backups': {
      showProjectBackups(ctx);
      return true;
    }
    case 's-list-esphome-backups': {
      showEsphomeBackups(ctx);
      return true;
    }
    case 's-restore-backup': {
      const filename = b.dataset.f;
      ctx.ask(`<h2>Przywrócić kopię?</h2><p>Obecny projekt zostanie zastąpiony kopią <b>${ctx.h(filename)}</b>. Przed przywróceniem zostanie utworzona kopia obecnego stanu.</p>`).then((ok) => {
        if (ok) api.post(`api/backups/projects/${filename}/restore`).then(() => { ctx.toast('Przywrócono kopię'); location.reload(); }).catch((e) => ctx.toast(`Błąd: ${e.message}`));
      });
      return true;
    }
    case 's-delete-backup': {
      const filename = b.dataset.f;
      ctx.ask(`<h2>Usunąć kopię?</h2><p>Kopia <b>${ctx.h(filename)}</b> zostanie trwale usunięta.</p>`).then((ok) => {
        if (ok) api.del(`api/backups/projects/${filename}`).then(() => { ctx.toast('Usunięto kopię'); showProjectBackups(ctx); }).catch((e) => ctx.toast(`Błąd: ${e.message}`));
      });
      return true;
    }
    case 's-restore-esphome': {
      const dirname = b.dataset.d;
      const linked = b.dataset.p;
      ctx.ask(`<h2>Przywrócić pliki ESPHome?</h2><p>Pliki z kopii <b>${ctx.h(dirname)}</b> zastąpią obecne (pliki utworzone przez tamten zapis zostaną usunięte). Obecne pliki zostaną najpierw skopiowane.</p>
        ${linked ? `<p class="hint">Ta kopia jest powiązana z kopią projektu <b>${ctx.h(linked)}</b> — aby przywrócić spójny stan, przywróć ją osobno z listy kopii projektu.</p>` : ''}
        <p class="hint warn">Przywrócenie plików nie wgrywa firmware na sterownik — sterownik nadal działa z wgranym wcześniej oprogramowaniem.</p>`).then((ok) => {
        if (ok) api.post(`api/backups/esphome/${dirname}/restore`).then((r) => ctx.toast(`Przywrócono pliki (bez wgrywania firmware): ${r.restored.join(', ')}${r.removed?.length ? `; usunięto: ${r.removed.join(', ')}` : ''}`)).catch((e) => ctx.toast(`Błąd: ${e.body || e.message}`));
      });
      return true;
    }
    case 'ai-quick-generate': {
      const prompt = document.getElementById('ai-quick')?.value?.trim();
      if (!prompt) return ctx.toast('Wpisz opis swojego domu'), true;
      const btn = b;
      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span> Generuję...';
      api.post('api/ai/generate', { description: prompt, edit: false }).then((r) => {
        btn.disabled = false;
        btn.textContent = 'Wygeneruj projekt z AI';
        if (r.error) {
          ctx.toast(`Błąd AI: ${r.error}`);
          return;
        }
        // Store project object (not string) for consistency
        D.aiPreview = { project: r.project, summary: r.summary };
        
        // Build readable preview
        const p = r.project;
        const preview = [
          `<b>Nazwa:</b> ${ctx.h(p.name || 'Nowy projekt')}`,
          `<b>Piętra:</b> ${(p.floors || []).map(f => ctx.h(f.name)).join(', ') || 'brak'}`,
          `<b>Pokoje:</b> ${(p.areas || []).map(a => ctx.h(a.name)).join(', ') || 'brak'}`,
          `<b>Sterowniki:</b> ${(p.controllers || []).length}`,
          `<b>Obwody:</b> ${(p.circuits || []).length}`,
          `<b>Wejścia:</b> ${(p.inputs || []).length}`,
        ].join('<br>');
        
        ctx.ask(`<h2>Podgląd projektu z AI</h2>
          <p>${ctx.h(r.summary)}</p>
          <div style="background:var(--bg2);padding:12px;border-radius:8px;margin:12px 0">${preview}</div>
          <details><summary>Szczegóły (JSON)</summary><pre class="code" style="max-height:200px;overflow:auto;font-size:11px">${ctx.h(JSON.stringify(p, null, 2))}</pre></details>
          <p class="hint">Możesz projekt zatwierdzić lub wrócić i zmodyfikować opis.</p>`).then(async (ok) => {
          if (ok && D.aiPreview?.project && await backupBeforeReplace(ctx)) {
            ctx.setProject(D.aiPreview.project);
            D.aiPreview = null;
            ctx.toast('Projekt utworzony przez AI');
            location.hash = '#rozdzielnica';
          } else {
            D.aiPreview = null;
            ctx.render();
          }
        });
      }).catch((e) => {
        btn.disabled = false;
        btn.textContent = 'Wygeneruj projekt z AI';
        ctx.toast(`Błąd: ${e.message || e.body}`);
      });
      return true;
    }
    case 'ai-generate':
    case 'ai-edit': {
      const prompt = document.getElementById('ai-prompt')?.value?.trim();
      if (!prompt) return ctx.toast('Wpisz opis projektu'), true;
      const resultDiv = document.getElementById('ai-result');
      if (resultDiv) resultDiv.innerHTML = '<p class="hint"><span class="spin"></span> Generuję...</p>';
      api.post('api/ai/generate', { description: prompt, edit: a === 'ai-edit' }).then((r) => {
        if (r.error) {
          if (resultDiv) resultDiv.innerHTML = `<p class="hint err" style="color:var(--err)">${ctx.h(r.error)}</p>`;
          return;
        }
        if (resultDiv) resultDiv.innerHTML = `<div class="card" style="background:var(--panel2)">
          <p><b>Podgląd:</b> ${ctx.h(r.summary)}</p>
          <details><summary>Pokaż JSON</summary><pre class="code" style="max-height:200px;overflow:auto">${ctx.h(JSON.stringify(r.project, null, 2))}</pre></details>
          <div class="row" style="margin-top:12px"><button class="btn primary" data-act="ai-apply">Zastosuj projekt</button><button class="btn ghost" data-act="ai-cancel">Anuluj</button></div>
        </div>`;
        D.aiPreview = r.project;
      }).catch((e) => {
        if (resultDiv) resultDiv.innerHTML = `<p class="hint err" style="color:var(--err)">Błąd: ${ctx.h(e.message || e.body)}</p>`;
      });
      return true;
    }
    case 'ai-apply': {
      if (!D.aiPreview) return ctx.toast('Brak podglądu do zastosowania'), true;
      const projectToApply = D.aiPreview.project || D.aiPreview;
      ctx.ask(`<h2>Zastosować projekt z AI?</h2><p>Obecny projekt zostanie zastąpiony. Możesz to cofnąć przyciskiem „Cofnij".</p>`).then(async (ok) => {
        if (ok && projectToApply && await backupBeforeReplace(ctx)) {
          ctx.setProject(projectToApply);
          D.aiPreview = null;
          ctx.toast('Projekt zastosowany');
          location.hash = '#rozdzielnica';
        }
      });
      return true;
    }
    case 'ai-cancel': {
      D.aiPreview = null;
      const resultDiv = document.getElementById('ai-result');
      if (resultDiv) resultDiv.innerHTML = '';
      return true;
    }
    default: return false;
  }
  ctx.render(); return true;
}

async function showProjectBackups(ctx) {
  const list = document.getElementById('backups-list');
  if (!list) return;
  list.innerHTML = '<p class="hint">Ładowanie…</p>';
  try {
    const backups = await api.get('api/backups/projects');
    if (!backups.length) {
      list.innerHTML = '<p class="hint">Brak kopii zapasowych projektu.</p>';
      return;
    }
    const reasonLabels = { auto: 'automatyczna', manual: 'ręczna', 'before-save': 'przed zapisem', 'before-deploy': 'przed wdrożeniem', 'before-restore': 'przed przywróceniem' };
    list.innerHTML = `<table class="tbl"><thead><tr><th>Data</th><th>Powód</th><th>Nazwa</th><th>Sterowniki</th><th>Obwody</th><th></th></tr></thead><tbody>
      ${backups.map((b) => `<tr><td><small>${ctx.h(b.time)}</small></td><td><span class="tag">${ctx.h(reasonLabels[b.reason] || b.reason)}</span></td><td>${ctx.h(b.name)}</td><td>${b.controllers}</td><td>${b.circuits}</td>
        <td><button class="btn small" data-act="s-restore-backup" data-f="${ctx.h(b.filename)}">Przywróć</button> <button class="btn small ghost" data-act="s-delete-backup" data-f="${ctx.h(b.filename)}">Usuń</button></td></tr>`).join('')}
    </tbody></table>`;
  } catch (e) {
    list.innerHTML = `<p class="hint err">Błąd: ${ctx.h(e.message)}</p>`;
  }
}

async function showEsphomeBackups(ctx) {
  const list = document.getElementById('backups-list');
  if (!list) return;
  list.innerHTML = '<p class="hint">Ładowanie…</p>';
  try {
    const backups = await api.get('api/backups/esphome');
    if (!backups.length) {
      list.innerHTML = '<p class="hint">Brak kopii zapasowych plików ESPHome.</p>';
      return;
    }
    list.innerHTML = `<table class="tbl"><thead><tr><th>Data</th><th>Pliki</th><th>Kopia projektu</th><th></th></tr></thead><tbody>
      ${backups.map((b) => `<tr><td><small>${ctx.h(b.time)}</small></td><td>${ctx.h(b.files.join(', '))}${b.created?.length ? `<br><small class="meta">utworzy ten zapis: ${ctx.h(b.created.join(', '))}</small>` : ''}</td>
        <td>${b.project_backup ? `<code>${ctx.h(b.project_backup)}</code>` : '<span class="meta">—</span>'}</td>
        <td><button class="btn small" data-act="s-restore-esphome" data-d="${ctx.h(b.dirname)}" data-p="${ctx.h(b.project_backup || '')}">Przywróć</button></td></tr>`).join('')}
    </tbody></table>
    <p class="hint warn">Przywrócenie plików nie wgrywa firmware na sterownik. Aby przywrócić też projekt powiązany z kopią, użyj przycisku „Przywróć” przy tej kopii projektu powyżej.</p>`;
  } catch (e) {
    list.innerHTML = `<p class="hint err">Błąd: ${ctx.h(e.message)}</p>`;
  }
}

async function doBuild(ctx) {
  if (!(await backupBeforeReplace(ctx))) return;
  const { project, warnings } = buildFromWizard({ name: W.name, floors: W.floors, controllers: W.controllers });
  ctx.setProject(project);
  for (const c of W.controllers.filter((x) => x.haEntry)) {
    api.get(`api/ha/key/${c.haEntry}`).then((r) => {
      if (r?.key && atob(r.key).length === 32) ctx.mutate(() => { ctx.P().keys[c.node] = r.key; }, { render: false });
    }).catch(() => {});
  }
  ctx.toast(warnings.length ? `Projekt utworzony z uwagami: ${warnings.length}` : 'Projekt gotowy — sprawdź rozdzielnicę');
  if (warnings.length) ctx.ask(`<h2>Projekt utworzony, ale…</h2><ul>${warnings.map((w) => `<li>${ctx.h(w)}</li>`).join('')}</ul><p>Dodaj sterownik albo zmniejsz liczby i utwórz projekt ponownie.</p>`);
  location.hash = '#sterowniki';
}

export async function onDeployShown(ctx) { if (server.ha && D.haDevices === null) { D.haDevices = []; await haDevices(); ctx.render(); } }
