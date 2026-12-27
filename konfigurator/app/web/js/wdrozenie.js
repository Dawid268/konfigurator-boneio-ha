// "Start" wizard (for non-technical users), "Wdrożenie" (one-click deploy through the add-on) and "Ustawienia".
import { PROFILES, outputs, inputs, slug, genFiles, secretsMap, genHASync, profileFromDevice, parseCircuitsCSV, validate } from './gen.js';
import { buildFromWizard, ROOM_PRESETS } from './model.js';
import { server, api, aiApi, follow } from './api.js';

export const REPO_URL = 'https://github.com/Dawid268/konfigurator-boneio-ha';
const BONEIO = PROFILES.filter((p) => p.vendor === 'boneIO' || p.id.startsWith('boneio'));
const cap = (profile) => { const c = { profile, gpioOut: ['GPIO16', 'GPIO17', 'GPIO18', 'GPIO19'], gpioIn: ['GPIO25', 'GPIO26', 'GPIO27', 'GPIO32'] }; return { out: outputs(c).length, in: inputs(c).length }; };
const room = (name, o = {}) => ({ name, lights: 1, sockets: 0, covers: 0, buttons: 1, ...o });

// ---------------------------------------------------------------- wizard state
const W = {
  name: 'Mój dom',
  floors: [{ name: 'Parter', rooms: [room('Hol'), room('Salon', { lights: 2, covers: 2, buttons: 2 }), room('Kuchnia', { lights: 2, sockets: 1 }), room('Łazienka')] },
    { name: 'Piętro', rooms: [room('Sypialnia', { covers: 1 }), room('Pokój dziecka', { covers: 1 }), room('Łazienka')] }],
  controllers: [{ profile: 'boneio-gen1-v07', name: 'Rozdzielnica', node: 'boneio-r1', address: '' }],
  found: null, // devices discovered in HA
  aiDescription: '', // AI assistant description
  aiGenerating: false,
  aiError: '',
  aiPreview: null, // generated project preview before applying
};
const D = { plan: null, log: [], busy: '', haDevices: null };

function need() {
  let out = 0; let inp = 0;
  for (const f of W.floors) for (const r of f.rooms) { out += +r.lights + +r.sockets + 2 * r.covers; inp += +r.buttons + 2 * r.covers; }
  const have = W.controllers.reduce((a, c) => { const k = cap(c.profile); return { out: a.out + k.out, in: a.in + k.in }; }, { out: 0, in: 0 });
  // a dry run of the real layout catches what plain counting misses (cover pairs, per-board limits)
  const warnings = W.controllers.length ? buildFromWizard({ name: W.name, floors: W.floors, controllers: structuredClone(W.controllers) }).warnings : ['Brak sterowników'];
  return { out, inp, have, warnings };
}

export function vStart(ctx) {
  const { h } = ctx; const n = need();
  const okOut = n.out <= n.have.out; const okIn = n.inp <= n.have.in; const fits = !n.warnings.length;
  const num = (fi, ri, k, v) => `<input type="number" min="0" max="20" inputmode="numeric" data-w="${fi}:${ri}:${k}" value="${h(v)}" aria-label="${k}">`;
  const floors = W.floors.map((f, fi) => `<div class="card wz-floor"><div class="fl-head"><input type="text" data-w="${fi}::name" value="${h(f.name)}" aria-label="Nazwa piętra" style="font-weight:700">
      <button class="btn small ghost touch" data-act="w-del-floor" data-f="${fi}">Usuń piętro</button></div>
    <table class="wz"><thead><tr><th>Pokój</th><th title="Obwody oświetlenia">Światła</th><th title="Gniazda sterowane">Gniazda</th><th>Rolety</th><th title="Przyciski w ścianie (bez przycisków rolet)">Przyciski</th><th></th></tr></thead>
    <tbody>${f.rooms.map((r, ri) => `<tr><td><input type="text" data-w="${fi}:${ri}:name" value="${h(r.name)}" aria-label="Nazwa pokoju"></td>
      <td>${num(fi, ri, 'lights', r.lights)}</td><td>${num(fi, ri, 'sockets', r.sockets)}</td><td>${num(fi, ri, 'covers', r.covers)}</td><td>${num(fi, ri, 'buttons', r.buttons)}</td>
      <td><button class="btn small ghost touch" data-act="w-del-room" data-f="${fi}" data-r="${ri}" aria-label="Usuń ${h(r.name)}">✕</button></td></tr>`).join('')}</tbody></table>
    <div class="row wrap">${(ROOM_PRESETS[f.name] || ROOM_PRESETS.Parter).filter((p) => !f.rooms.some((r) => r.name === p)).map((p) => `<button class="btn small ghost touch" data-act="w-add-room" data-f="${fi}" data-n="${h(p)}">+ ${h(p)}</button>`).join('')}
      <button class="btn small touch" data-act="w-add-room" data-f="${fi}" data-n="">+ inny pokój</button></div></div>`).join('');
  const ctrls = W.controllers.map((c, ci) => { const k = cap(c.profile); return `<div class="wz-ctrl"><select data-wc="${ci}:profile">${BONEIO.map((p) => `<option value="${p.id}"${p.id === c.profile ? ' selected' : ''}>${h(p.label)}</option>`).join('')}</select>
    <input type="text" data-wc="${ci}:name" value="${h(c.name)}" aria-label="Nazwa sterownika"><button class="btn small ghost touch" data-act="w-del-ctrl" data-c="${ci}" aria-label="Usuń sterownik">✕</button>
    <span class="meta">${k.out} wyjść · ${k.in} wejść${c.haEntry ? ' · <span class="tag local">z HA</span>' : ''}</span></div>`; }).join('');
  const found = (W.found || []).filter((d) => !W.controllers.some((c) => c.haEntry === d.entry_id));
  const foundHtml = server.on ? (W.found === null ? '<p class="hint">Szukam sterowników w Home Assistant…</p>'
    : found.length ? `<p class="hint">Znalezione w Home Assistant:</p>${found.map((d) => { const g = profileFromDevice(d); return `<div class="wz-ctrl"><b>${h(d.name || d.title)}</b><span class="meta">${h(d.model || '?')} · ${h(d.host)}</span>
      ${g?.profile ? `<button class="btn small touch" data-act="w-use" data-e="${h(d.entry_id)}">Użyj</button>` : '<span class="meta">nieobsługiwana płyta</span>'}</div>`; }).join('')}` : '<p class="hint">W Home Assistant nie ma jeszcze sterowników ESPHome — dodaj je ręcznie poniżej.</p>') : '';
  
  // AI assistant section
  const aiAvailable = server.on && server.ai?.has_key;
  const aiSection = server.on ? `<div class="card ai-card">
    <h2>Asystent AI</h2>
    <p class="hint">Opisz swój dom po polsku — AI wygeneruje projekt. Możesz też wkleić zdjęcie planu lub schematu elektrycznego.</p>
    <textarea id="ai-desc" placeholder="Np.: Mam parter z holem, salonem z 2 światłami i roletą okna tarasowego, kuchnią i łazienką. Na piętrze sypialnia z roletą, pokój dziecka i łazienka. Wszędzie po jednym przycisku. Sterownik boneIO 32x10." ${!aiAvailable ? 'disabled' : ''}>${h(W.aiDescription)}</textarea>
    ${W.aiError ? `<div class="ai-error">${h(W.aiError)}</div>` : ''}
    ${W.aiGenerating ? '<div class="ai-loading"><span class="spin"></span> Generuję projekt…</div>' : ''}
    ${W.aiPreview ? `<div class="ai-preview">
      <h3>Podgląd wygenerowanego projektu</h3>
      <p>${h(W.aiPreview.name)} · ${W.aiPreview.floors?.length || 0} pięter · ${W.aiPreview.areas?.length || 0} pokoi · ${W.aiPreview.circuits?.length || 0} obwodów</p>
      <div class="row"><button class="btn primary touch" data-act="ai-apply">Użyj tego projektu</button><button class="btn touch" data-act="ai-discard">Odrzuć</button></div>
    </div>` : ''}
    <div class="row">
      <button class="btn touch${aiAvailable ? ' primary' : ''}" data-act="ai-generate" ${!aiAvailable || W.aiGenerating ? 'disabled' : ''}>
        ${W.aiGenerating ? 'Generuję…' : 'Wygeneruj z opisu'}
      </button>
      ${!aiAvailable ? `<a class="btn ghost touch" href="#ustawienia">Skonfiguruj AI</a>` : ''}
    </div>
  </div>` : '';
  
  return `<h1>Start — opisz swój dom</h1><p class="lede">Wpisz pokoje i ile w każdym jest świateł, gniazd, rolet i przycisków. Konfigurator sam rozłoży obwody na wyjścia sterowników, podłączy przyciski i przygotuje wszystko dla ESPHome i Home Assistant. Szczegóły zmienisz później na rozdzielnicy.</p>
  <div class="wz-grid"><div>
    ${aiSection}
    <label class="f"><span>Nazwa domu</span><input type="text" data-wn value="${h(W.name)}"></label>
    ${floors}<button class="btn touch" data-act="w-add-floor">+ Piętro</button></div>
  <aside class="card wz-side"><h2>Sterowniki</h2>${foundHtml}${ctrls}<button class="btn small touch" data-act="w-add-ctrl">+ Sterownik</button>
    <div class="wz-need"><div class="${okOut ? 'ok' : 'bad'}">Wyjścia: <b>${n.out}</b> potrzebne / ${n.have.out} dostępne</div><div class="${okIn ? 'ok' : 'bad'}">Wejścia: <b>${n.inp}</b> potrzebne / ${n.have.in} dostępne</div>
    ${fits ? '<div class="ok">Wszystko się mieści ✔</div>' : `<div class="bad">${h(n.warnings[0])}${n.warnings.length > 1 ? ` (+${n.warnings.length - 1})` : ''}</div><button class="btn small touch" data-act="w-fit">Dobierz sterowniki automatycznie</button>`}</div>
    <p class="hint">Każda roleta zajmuje 2 wyjścia i 2 przyciski (góra/dół). Przycisk pokoju: kliknięcie — światło, podwójne — drugie światło, przytrzymanie — gasi cały pokój.</p>
    <button class="btn primary big touch" data-act="w-build">Utwórz projekt</button>
    <p class="hint">Obecny projekt zostanie zastąpiony — przycisk „Cofnij" go przywróci.</p></aside></div>`;
}

export async function discover(ctx) {
  if (!server.on || W.found !== null) return;
  try { W.found = await api.get('api/ha/devices'); } catch { W.found = []; }
  if (ctx.view() === 'start') ctx.render();
}

function useDevice(d) {
  const g = profileFromDevice(d);
  const node = /\.local$/.test(d.host || '') ? d.host.replace(/\.local$/, '') : slug(d.title || d.name || 'boneio').replace(/_/g, '-');
  // the first real device replaces the untouched placeholder controller
  if (!W.controllers.some((c) => c.haEntry)) W.controllers = W.controllers.filter((c) => !(c.name === 'Rozdzielnica' && c.node === 'boneio-r1'));
  W.controllers.push({ profile: g.profile, pairs: g.pairs, name: d.name || d.title, node: node.slice(0, 31), address: d.host || '', haEntry: d.entry_id });
}

function fit() {
  for (let i = W.controllers.length + 1; i <= 12; i++) {
    if (!need().warnings.length) break;
    W.controllers.push({ profile: 'boneio-gen1-v07', name: `Rozdzielnica R${i}`, node: `boneio-r${i}`, address: '' });
  }
}

// ---------------------------------------------------------------- AI assistant
async function aiGenerate(ctx) {
  const desc = document.getElementById('ai-desc')?.value?.trim();
  if (!desc) { ctx.toast('Wpisz opis domu'); return; }
  W.aiDescription = desc;
  W.aiGenerating = true;
  W.aiError = '';
  W.aiPreview = null;
  ctx.render();
  
  try {
    const result = await aiApi.generate(desc, null);
    W.aiPreview = result.project;
    W.aiGenerating = false;
    ctx.render();
  } catch (e) {
    W.aiGenerating = false;
    W.aiError = e.body || e.message || 'Błąd generowania projektu';
    ctx.render();
  }
}

function aiApply(ctx) {
  if (!W.aiPreview) return;
  ctx.setProject(W.aiPreview);
  W.aiPreview = null;
  W.aiDescription = '';
  ctx.toast('Projekt wygenerowany przez AI — sprawdź rozdzielnicę');
  location.hash = '#sterowniki';
}

function aiDiscard(ctx) {
  W.aiPreview = null;
  ctx.render();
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
      <button class="btn touch" data-act="copy-json">Kopiuj projekt do przeniesienia</button></div>
    <div class="card"><h2>Ręcznie — kopiuj i wklej</h2><p>Zakładka <a href="#eksport">Eksport</a> ma gotowe pliki: YAML dla każdego sterownika, <code>secrets.yaml</code> i automatyzacje HA, z instrukcją krok po kroku.</p></div></div>`;
  }
  const busy = D.busy; const dis = busy ? ' disabled' : '';
  const planHtml = D.plan ? `<table class="tbl plan"><tbody>${D.plan.map((f) => `<tr><td><code>${h(f.path)}</code></td><td><span class="tag ${f.status === 'same' ? 'ha' : f.status === 'new' ? 'local' : 'ha_first'}">${{ same: 'bez zmian', new: 'nowy', changed: 'zmiana' }[f.status]}</span>
    ${f.foreign ? '<span class="tag err">plik pisany ręcznie</span>' : ''}</td><td>${f.diff ? `<details><summary>różnice</summary><pre class="code">${h(f.diff)}</pre></details>` : ''}</td></tr>`).join('')}</tbody></table>` : '';
  const ha = D.haDevices;
  const ctrlRows = p.controllers.map((c) => { const inHa = ha && findHa(ha, c); return `<tr><td><b>${h(c.name)}</b><br><small class="meta">${h(c.node)} · ${h(ctrlHost(c))}</small></td>
    <td><button class="btn small touch" data-act="d-validate" data-n="${h(c.node)}"${dis}>Sprawdź</button> <button class="btn small touch" data-act="d-install" data-n="${h(c.node)}"${dis || (server.esphome ? '' : ' disabled')}>Wgraj</button></td>
    <td>${!server.ha ? '<span class="meta">brak połączenia z HA</span>' : inHa ? '<span class="tag local">w HA</span>' : `<button class="btn small touch" data-act="d-add" data-n="${h(c.node)}"${dis}>Dodaj do HA</button>`}</td></tr>`; }).join('');
  return `<h1>Wdrożenie</h1><p class="lede">Jeden przycisk zapisuje pliki w ESPHome, sprawdza je, wgrywa na sterowniki, dodaje sterowniki do Home Assistant i ustawia piętra, pokoje, etykiety i automatyzacje. Każdy krok możesz też uruchomić osobno.</p>
  ${errs.length ? `<div class="problems">${errs.map((x) => `<div class="problem" style="--c:var(--err)">${h(x.msg)}</div>`).join('')}</div>` : ''}
  <div class="row" style="margin:6px 0 18px"><button class="btn primary big touch" data-act="d-all"${dis || (errs.length ? ' disabled' : '')}>Zrób wszystko</button>
    ${busy ? `<span class="spin"></span><b>${h(busy)}</b><button class="btn small ghost touch" data-act="d-stop">Przerwij</button>` : ''}<span class="grow"></span>
    <span class="meta">ESPHome: ${server.esphome ? 'dostępny' : 'brak — wgrywaj w ESPHome Device Builder'} · Home Assistant: ${server.ha ? 'połączony' : 'brak'}</span></div>
  <div class="dep-grid"><div>
    <div class="card"><h2>1. Pliki ESPHome</h2><p class="hint">Trafiają do <code>${h(server.info?.esphome_dir || 'esphome')}</code>. Zmieniane pliki są wcześniej kopiowane do <code>.konfigurator-kopie</code>.</p>
      <div class="row"><button class="btn touch" data-act="d-plan"${dis}>Pokaż zmiany</button><button class="btn touch" data-act="d-apply"${dis}>Zapisz pliki</button></div>${planHtml}</div>
    <div class="card"><h2>2. Sterowniki</h2><table class="tbl"><tbody>${ctrlRows}</tbody></table>
      <p class="hint">Pierwsze wgranie trwa kilka minut (kompilacja). Sterownik musi być w sieci; gdy ma dziś inną nazwę, wpisz jego adres IP w ustawieniach sterownika.</p></div>
    <div class="card"><h2>3. Home Assistant</h2><p class="hint">Tworzy brakujące piętra, pokoje i etykiety, przypisuje urządzenia do pokoi i zapisuje automatyzacje z prefiksem <code>ks_</code> (stare z tym prefiksem usuwa, Twoich nie rusza).</p>
      <button class="btn touch" data-act="d-sync"${dis || (server.ha ? '' : ' disabled')}>Synchronizuj z Home Assistant</button></div></div>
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
async function job(ctx, kind, node) {
  const c = ctx.P().controllers.find((x) => x.node === node);
  const { job: id } = await api.post(`api/esphome/${kind}/${node}`, kind === 'install' ? { address: ctrlHost(c) } : {});
  D.job = id;
  // `esphome config` prints the whole resolved config; show it only when something is wrong
  const buf = [];
  const st = await follow(id, kind === 'validate' ? (l) => buf.push(...l) : logLines); D.job = null;
  if (kind === 'validate' && st !== 'ok') { const i = buf.findIndex((l) => /Failed config|ERROR/.test(l)); logLines(i >= 0 ? buf.slice(i) : buf.slice(-60)); }
  say(`${kind === 'install' ? 'Wgrywanie' : 'Sprawdzenie'} ${node}: ${st === 'ok' ? 'OK' : 'BŁĄD'}`);
  return st === 'ok';
}
async function haDevices() { try { D.haDevices = await api.get('api/ha/devices'); } catch { D.haDevices = []; } return D.haDevices; }
async function addToHa(ctx, c) {
  const r = await api.post('api/ha/add', { host: ctrlHost(c), key: ctx.keyFor(c.node) });
  say(`${c.name}: ${r.result}`);
}
async function sync(ctx) {
  const r = await api.post('api/ha/sync', genHASync(ctx.P()));
  logLines(r.log.map((x) => `  ${x}`)); say('Home Assistant zsynchronizowany');
}

async function doAll(ctx) {
  const p = ctx.P(); D.log = [];
  const pl = await step(ctx, 'Porównuję pliki…', () => plan(ctx));
  const foreign = pl.filter((f) => f.foreign).map((f) => f.path);
  if (foreign.length && !(await ctx.ask(`<h2>Nadpisać pliki pisane ręcznie?</h2><p>W katalogu ESPHome są już pliki o tych nazwach, ale nie pochodzą z konfiguratora: <b>${foreign.map(ctx.h).join(', ')}</b>. Kopia trafi do <code>.konfigurator-kopie</code>.</p>`))) return say('Przerwano');
  await step(ctx, 'Zapisuję pliki…', () => apply(ctx, foreign));
  if (server.esphome) {
    for (const c of p.controllers) if (!(await step(ctx, `Sprawdzam ${c.name}…`, () => job(ctx, 'validate', c.node)))) return say('Popraw błędy w projekcie i spróbuj ponownie');
    if (await ctx.ask(`<h2>Wgrać na sterowniki?</h2><p>Sterowniki (${p.controllers.map((c) => ctx.h(c.name)).join(', ')}) zrestartują się — na kilka sekund wyjścia mogą się wyłączyć. Pierwsza kompilacja trwa kilka minut.</p>`)) {
      for (const c of p.controllers) if (!(await step(ctx, `Wgrywam ${c.name}…`, () => job(ctx, 'install', c.node)))) return say(`Nie udało się wgrać ${c.name} — sprawdź adres w ustawieniach sterownika`);
    } else say('Pominięto wgrywanie');
  } else say('Brak ESPHome w dodatku — wgraj pliki w ESPHome Device Builder (Install → Wirelessly)');
  if (!server.ha) return say('Brak połączenia z HA — pomijam ten krok');
  const devs = await step(ctx, 'Sprawdzam Home Assistant…', haDevices);
  for (const c of p.controllers) if (!findHa(devs, c)) await step(ctx, `Dodaję ${c.name} do HA…`, () => addToHa(ctx, c)).catch((e) => say(`${c.name}: ${e.body || e.message}`));
  await step(ctx, 'Synchronizuję HA…', () => sync(ctx));
  await haDevices(); say('Gotowe ✔'); ctx.toast('Wdrożenie zakończone');
}

// ---------------------------------------------------------------- settings (advanced)
export function vSettings(ctx) {
  const { h, P } = ctx; const p = P(); const t = p.settings.timing || { click: 0.4, gap: 0.3, hold: 0.7 };
  const num = (k, v, step = 0.05) => `<input type="number" step="${step}" min="0.05" max="5" inputmode="decimal" data-set="timing.${k}" value="${h(v)}">`;
  
  // AI configuration section
  const ai = server.ai || {};
  const aiSection = server.on ? `<div class="card"><h2>Asystent AI</h2>
    <p class="hint">Asystent AI może generować projekty z opisów po polsku. Klucz API jest przechowywany tylko na serwerze.</p>
    <label class="f"><span>Dostawca</span><select data-ai="provider">
      <option value="meta"${ai.provider === 'meta' ? ' selected' : ''}>Meta Muse (muse-ember-1.1)</option>
      <option value="openai"${ai.provider === 'openai' ? ' selected' : ''}>OpenAI (gpt-4o)</option>
      <option value="anthropic"${ai.provider === 'anthropic' ? ' selected' : ''}>Anthropic (Claude)</option>
    </select></label>
    <label class="f"><span>Klucz API</span><input type="password" data-ai="api_key" placeholder="${ai.has_key ? '••••••••• (zapisany)' : 'Wklej klucz API'}" autocomplete="off"></label>
    <label class="f"><span>Model (opcjonalnie)</span><input type="text" data-ai="model" value="${h(ai.model || '')}" placeholder="${h(ai.provider === 'meta' ? 'muse-ember-1.1' : ai.provider === 'openai' ? 'gpt-4o' : 'claude-sonnet-4-20250514')}"></label>
    <button class="btn touch" data-act="ai-save">Zapisz ustawienia AI</button>
    ${ai.has_key ? '<p class="hint ok">Asystent AI jest skonfigurowany i gotowy do użycia.</p>' : '<p class="hint">Aby użyć asystenta AI, wklej klucz API wybranego dostawcy.</p>'}
  </div>` : '';
  
  return `<h1>Ustawienia</h1><div class="dep-grid"><div>
  ${aiSection}
  <div class="card"><h2>Przyciski</h2><div class="set3"><label class="f"><span>Maks. czas kliknięcia [s]</span>${num('click', t.click)}</label>
    <label class="f"><span>Przerwa przy podwójnym [s]</span>${num('gap', t.gap)}</label><label class="f"><span>Przytrzymanie od [s]</span>${num('hold', t.hold)}</label></div>
    <p class="hint">Krótsze czasy = szybsza reakcja, ale trudniej trafić podwójne kliknięcie. Pojedyncze kliknięcie czeka na ewentualne drugie tylko wtedy, gdy przycisk ma przypisane podwójne.</p></div>
  <div class="card"><h2>ESPHome</h2><label class="f"><span>Minimalna wersja ESPHome</span><input type="text" data-set="esphomeMin" value="${h(p.settings.esphomeMin)}"></label>
    <label class="f"><span>Strefa czasowa (reguły czasowe)</span><input type="text" data-set="timezone" value="${h(p.settings.timezone || 'Europe/Warsaw')}"></label></div>
  <div class="card"><h2>Import obwodów z arkusza</h2><p class="hint">Wklej kolumny z Excela: <code>sterownik; wyjście; rodzaj; nazwa; pokój; etykiety; zabezpieczenie; otwieranie [s]; zamykanie [s]</code>. Istniejące obwody na tych samych wyjściach zostaną zastąpione.</p>
    <textarea id="csv" placeholder="R1;1;światło;Sufit;Salon;oświetlenie;F1"></textarea><button class="btn touch" data-act="s-csv">Importuj</button></div></div>
  <div><div class="card"><h2>Własny YAML na sterowniku</h2><p class="hint">Dla zaawansowanych: dowolne sekcje ESPHome (czujniki, Modbus, 1-Wire…) dołączane do pliku sterownika jako pakiet. Konfigurator nie zmienia tego tekstu.</p>
    ${p.controllers.map((c) => `<label class="f"><span>${h(c.name)} <code>${h(c.node)}</code></span><textarea class="mono" data-extra="${h(c.id)}" spellcheck="false" placeholder="sensor:\n  - platform: dallas_temp\n    ...">${h(c.extraYaml || '')}</textarea></label>`).join('')}</div>
  <div class="card"><h2>Projekt</h2><div class="row wrap"><button class="btn touch" data-act="s-download">Pobierz plik projektu</button><button class="btn touch" data-act="copy-json">Kopiuj projekt</button></div>
    <p class="hint">Plik projektu zawiera klucze API sterowników — traktuj go jak hasło.</p></div></div></div>`;
}

// ---------------------------------------------------------------- events
export function onChange(ctx, t) {
  const v = t.value;
  if (t.dataset.w) {
    const [fi, ri, k] = t.dataset.w.split(':');
    if (k === 'name' && ri === '') W.floors[fi].name = v;
    else W.floors[fi].rooms[ri][k] = k === 'name' ? v : Math.max(0, Math.min(20, Number(v) || 0));
    return ctx.render(), true;
  }
  if (t.dataset.wc) { const [ci, k] = t.dataset.wc.split(':'); W.controllers[ci][k] = v; if (k === 'name' && !W.controllers[ci].haEntry) W.controllers[ci].node = slug(v).replace(/_/g, '-').slice(0, 31); return ctx.render(), true; }
  if (t.dataset.wn !== undefined) { W.name = v; return true; }
  if (t.dataset.set) {
    ctx.mutate(() => { const s = ctx.P().settings; const [a, b] = t.dataset.set.split('.'); if (b) { s[a] ||= { click: 0.4, gap: 0.3, hold: 0.7 }; s[a][b] = Number(v); } else s[a] = v; }, { render: false });
    return true;
  }
  if (t.dataset.extra) { ctx.mutate(() => { ctx.P().controllers.find((c) => c.id === t.dataset.extra).extraYaml = v; }, { render: false }); ctx.toast('Zapisano własny YAML'); return true; }
  if (t.id === 'ai-desc') { W.aiDescription = v; return true; }
  return false;
}

export function onClick(ctx, b) {
  const a = b.dataset.act; const run = (label, fn) => step(ctx, label, fn).catch((e) => { say(`Błąd: ${e.body || e.message}`); ctx.toast('Coś poszło nie tak — zobacz dziennik'); });
  switch (a) {
    case 'w-add-room': { const n = b.dataset.n || 'Pokój'; W.floors[b.dataset.f].rooms.push(room(n, n === 'Garaż' ? { sockets: 1 } : {})); break; }
    case 'w-del-room': W.floors[b.dataset.f].rooms.splice(b.dataset.r, 1); break;
    case 'w-add-floor': W.floors.push({ name: W.floors.length === 1 ? 'Piętro' : `Piętro ${W.floors.length}`, rooms: [] }); break;
    case 'w-del-floor': W.floors.splice(b.dataset.f, 1); break;
    case 'w-add-ctrl': { const i = W.controllers.length + 1; W.controllers.push({ profile: 'boneio-gen1-v07', name: `Rozdzielnica R${i}`, node: `boneio-r${i}`, address: '' }); break; }
    case 'w-del-ctrl': W.controllers.splice(b.dataset.c, 1); break;
    case 'w-use': { const d = W.found.find((x) => x.entry_id === b.dataset.e); useDevice(d); break; }
    case 'w-fit': fit(); break;
    case 'w-build': {
      if (!W.controllers.length) return ctx.toast('Dodaj co najmniej jeden sterownik'), true;
      const { project, warnings } = buildFromWizard({ name: W.name, floors: W.floors, controllers: W.controllers });
      ctx.setProject(project);
      // keep the keys HA already knows, so devices added before do not need re-pairing
      for (const c of W.controllers.filter((x) => x.haEntry)) api.get(`api/ha/key/${c.haEntry}`).then((r) => { if (r?.key && atob(r.key).length === 32) ctx.mutate(() => { ctx.P().keys[c.node] = r.key; }, { render: false }); }).catch(() => {});
      ctx.toast(warnings.length ? `Projekt utworzony z uwagami: ${warnings.length}` : 'Projekt gotowy — sprawdź rozdzielnicę');
      if (warnings.length) ctx.ask(`<h2>Projekt utworzony, ale…</h2><ul>${warnings.map((w) => `<li>${ctx.h(w)}</li>`).join('')}</ul><p>Dodaj sterownik albo zmniejsz liczby i utwórz projekt ponownie.</p>`);
      location.hash = '#sterowniki'; return true;
    }
    // AI actions
    case 'ai-generate': aiGenerate(ctx); return true;
    case 'ai-apply': aiApply(ctx); return true;
    case 'ai-discard': aiDiscard(ctx); return true;
    case 'ai-save': {
      const provider = document.querySelector('[data-ai="provider"]')?.value || 'meta';
      const api_key = document.querySelector('[data-ai="api_key"]')?.value || '';
      const model = document.querySelector('[data-ai="model"]')?.value || '';
      aiApi.setConfig({ provider, api_key: api_key || undefined, model }).then((r) => {
        server.ai = r.config;
        ctx.toast('Ustawienia AI zapisane');
        ctx.render();
      }).catch((e) => ctx.toast(`Błąd: ${e.message}`));
      return true;
    }
    // Deploy actions
    case 'd-plan': run('Porównuję pliki…', () => plan(ctx)); return true;
    case 'd-apply': run('Zapisuję pliki…', async () => {
      const pl = await plan(ctx); const foreign = pl.filter((f) => f.foreign).map((f) => f.path);
      if (foreign.length && !(await ctx.ask(`<h2>Nadpisać pliki pisane ręcznie?</h2><p>${foreign.map(ctx.h).join(', ')} — kopia trafi do <code>.konfigurator-kopie</code>.</p>`))) return;
      await apply(ctx, foreign);
    }); return true;
    case 'd-validate': run(`Sprawdzam ${b.dataset.n}…`, async () => { await apply(ctx).catch((e) => { if (e.status !== 409) throw e; }); await job(ctx, 'validate', b.dataset.n); }); return true;
    case 'd-install': run(`Wgrywam ${b.dataset.n}…`, async () => { await apply(ctx).catch((e) => { if (e.status !== 409) throw e; }); await job(ctx, 'install', b.dataset.n); }); return true;
    case 'd-add': run('Dodaję do HA…', async () => { await addToHa(ctx, ctx.P().controllers.find((c) => c.node === b.dataset.n)); await haDevices(); }); return true;
    case 'd-sync': run('Synchronizuję HA…', () => sync(ctx)); return true;
    case 'd-all': doAll(ctx).catch((e) => { D.busy = ''; say(`Błąd: ${e.body || e.message}`); ctx.render(); }); return true;
    case 'd-stop': if (D.job) api.del(`api/jobs/${D.job}`); return true;
    case 's-csv': {
      const p = ctx.P(); const { circuits, errors } = parseCircuitsCSV(p, document.getElementById('csv').value);
      if (circuits.length) ctx.mutate(() => { const keys = new Set(circuits.flatMap((c) => [`${c.ctrl}:${c.out}`, c.out2 && `${c.ctrl}:${c.out2}`])); p.circuits = p.circuits.filter((c) => !keys.has(`${c.ctrl}:${c.out}`) && !keys.has(`${c.ctrl}:${c.out2}`)).concat(circuits); });
      ctx.toast(`Zaimportowano ${circuits.length} obwodów${errors.length ? `, problemy: ${errors.length}` : ''}`);
      if (errors.length) ctx.ask(`<h2>Uwagi do importu</h2><ul>${errors.map((x) => `<li>${ctx.h(x)}</li>`).join('')}</ul>`);
      return true;
    }
    case 's-download': {
      const blob = new Blob([JSON.stringify(ctx.P(), null, 1)], { type: 'application/json' });
      const el = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `${slug(ctx.P().name) || 'projekt'}.json` }); el.click(); return true;
    }
    default: return false;
  }
  ctx.render(); return true;
}

export async function onDeployShown(ctx) { if (server.ha && D.haDevices === null) { D.haDevices = []; await haDevices(); ctx.render(); } }
