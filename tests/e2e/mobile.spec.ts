import { test, expect, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const BASE_URL = 'http://localhost:8099';
const SHOT_DIR = process.env.E2E_SCREENSHOT_DIR || 'test-results/screens';
function shotPath(name: string): string {
  mkdirSync(SHOT_DIR, { recursive: true });
  return `${SHOT_DIR}/${name}`;
}

function seedProject(extraCircuits: object[] = []) {
  return {
    schema: 1,
    name: 'Dom mobilny',
    settings: { esphomeMin: '2026.11.0', timezone: 'Europe/Warsaw', timing: { click: 0.4, gap: 0.3, hold: 0.7 } },
    floors: [
      { id: 'parter', name: 'Parter', level: 0 },
      { id: 'poddasze', name: 'Poddasze', level: 1 },
    ],
    areas: [
      { id: 'salon', name: 'Salon', floor: 'parter' },
      { id: 'kuchnia', name: 'Kuchnia', floor: 'parter' },
      { id: 'hol', name: 'Hol', floor: 'parter' },
      { id: 'sypialnia', name: 'Sypialnia', floor: 'poddasze' },
    ],
    controllers: [
      { id: 'r2', node: 'boneio-r2', name: 'Rozdzielnica R2', profile: 'boneio-8x10a-gen2', area: '', web: true, address: '', pairs: {} },
    ],
    circuits: [
      { id: 'r2_o01', ctrl: 'r2', type: 'light', out: 'out_01', name: 'Sufit', area: 'sypialnia', labels: ['oświetlenie'], fuse: 'F31' },
      { id: 'r2_o06', ctrl: 'r2', type: 'switch', out: 'out_06', name: 'Wentylator', area: 'sypialnia', labels: ['wentylacja'], fuse: 'F33' },
      { id: 'r2_o07', ctrl: 'r2', type: 'cover', out: 'out_07', out2: 'out_08', name: 'Roleta sypialni', area: 'sypialnia', labels: ['rolety'], open_s: 20, close_s: 20 },
      ...extraCircuits,
    ],
    inputs: [],
    ruleIR: [],
    workspace: null,
    keys: {},
  };
}

const UNASSIGNED_O03 = { id: 'r2_o03', ctrl: 'r2', type: 'light', out: 'out_03', name: 'Wyjście 03', area: '', labels: ['oświetlenie'], restore: 'ALWAYS_OFF', unassigned: true };
const UNASSIGNED_O04 = { id: 'r2_o04', ctrl: 'r2', type: 'light', out: 'out_04', name: 'Wyjście 04', area: '', labels: ['oświetlenie'], restore: 'ALWAYS_OFF', unassigned: true };

async function seed(page: Page, extraCircuits: object[] = []) {
  const r = await page.request.put(`${BASE_URL}/api/project`, { data: seedProject(extraCircuits) });
  expect(r.ok(), await r.text()).toBeTruthy();
  await page.addInitScript(() => { try { localStorage.clear(); } catch { /* ignore */ } });
}

type TestCall = { url: string; data: Record<string, unknown> };

async function stubHa(page: Page, calls: TestCall[]) {
  let addedToHa = false;
  const bindings = {
    controllers: [{
      id: 'r2', node: 'boneio-r2', name: 'Rozdzielnica R2', online: true, status: 'online',
      circuits: [
        { circuit_id: 'r2_o01', name: 'Sufit', type: 'light', entity_id: 'light.sufit', state: 'on', available: true },
        { circuit_id: 'r2_o02', name: 'Wyjście 02', type: 'light', entity_id: 'light.wyjscie_02', state: 'off', available: true },
        { circuit_id: 'r2_o03', name: 'Wyjście 03', type: 'light', entity_id: 'light.wyjscie_03', state: 'off', available: true },
        { circuit_id: 'r2_o04', name: 'Wyjście 04', type: 'light', entity_id: 'light.wyjscie_04', state: 'off', available: true },
        { circuit_id: 'r2_o05', name: 'Wyjście 05', type: 'light', entity_id: 'light.wyjscie_05', state: 'off', available: true },
        { circuit_id: 'r2_o06', name: 'Wentylator', type: 'switch', entity_id: 'switch.wentylator', state: 'off', available: true },
        { circuit_id: 'r2_o07', name: 'Roleta sypialni', type: 'cover', entity_id: 'cover.roleta', state: 'closed', available: true },
      ],
      inputs: [],
    }],
    floors: [], areas: [], warnings: [],
  };
  const json = (body: unknown) => ({ contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/api/status', (route) => route.fulfill(json({ mode: 'server', ha: true, esphome: true, esphome_dir: '/tmp/ks-e2e/esphome', has_project: true, esphome_dir_exists: true, backup_enabled: true })));
  await page.route('**/api/ha/bindings', (route) => route.fulfill(json(bindings)));
  await page.route('**/api/esphome/test/**', async (route) => {
    try { calls.push({ url: route.request().url(), data: route.request().postDataJSON() }); } catch { calls.push({ url: route.request().url(), data: {} }); }
    await route.fulfill(json({ success: true, message: 'ok', entity_id: 'light.test' }));
  });
  // Plan follows the project in the request: the prepare confirmation must be
  // computed for the proposed project (with initial firmware), so a not-yet
  // added output shows up as a changed file instead of "no changes".
  await page.route('**/api/plan', async (route) => {
    let hasNew = false;
    try {
      const body = route.request().postDataJSON();
      hasNew = ((body?.project?.circuits || []) as Array<{ id?: string }>).some((c) => c.id === 'r2_o03');
    } catch { /* keep empty */ }
    await route.fulfill(json(hasNew ? [{ path: 'boneio-r2.yaml', status: 'change', foreign: false }] : []));
  });
  await page.route('**/api/apply', (route) => route.fulfill(json({ written: [], backup: null })));
  await page.route('**/api/esphome/validate/**', (route) => route.fulfill(json({ job: 'mvalidate' })));
  await page.route('**/api/esphome/install/**', (route) => route.fulfill(json({ job: 'minstall' })));
  await page.route('**/api/jobs/**', (route) => route.fulfill(json({ status: 'ok', title: 'zadanie', node: 'boneio-r2', lines: ['ok'], next: 1 })));
  await page.route('**/api/ha/devices', (route) => route.fulfill(json(addedToHa
    ? [{ name: 'Rozdzielnica R2', host: 'boneio-r2.local', entry_id: 'entry2', manufacturer: 'boneio', model: '8x10a-gen2' }]
    : [])));
  await page.route('**/api/ha/add', async (route) => { addedToHa = true; await route.fulfill(json({ result: 'dodano do HA' })); });
  await page.route('**/api/ha/sync', (route) => route.fulfill(json({ log: [], mappings: [], warnings: [], floor_mappings: [], area_mappings: [] })));
  await page.route('**/api/ha/areas', (route) => route.fulfill(json([])));
  await page.route('**/api/ha/floors', (route) => route.fulfill(json([])));
  await page.route('**/api/esphome/files', (route) => route.fulfill(json([])));
  await page.route('**/api/ai/status', (route) => route.fulfill(json({ available: false })));
}

async function shotAt(page: Page, name: string, selector: string) {
  await page.locator(selector).scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
  await page.screenshot({ path: shotPath(name) });
}

async function openMobile(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE_URL}/#rozpoznawanie`);
  await expect(page.locator('h1')).toContainText('Rozpoznaj światła telefonem', { timeout: 10000 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
}

test.describe('Mobilne rozpoznawanie świateł (390 px, atrapa HA)', () => {
  test('przygotowanie z potwierdzeniem, przełączanie bez potwierdzeń, wyłączenie poprzedniego, zapis etykiety', async ({ page }) => {
    test.setTimeout(90000);
    const calls: TestCall[] = [];
    await seed(page);
    await stubHa(page, calls);
    await openMobile(page);
    await page.screenshot({ path: shotPath('mob-01-przygotowanie.png'), fullPage: true });

    // Checked = exposed as a light: every free output starts checked;
    // uncheck OUT 02 to exclude it from the initial firmware preview.
    await expect(page.locator('[data-mob="incl-out"][data-n="2"]')).toBeChecked();
    await expect(page.locator('[data-mob="incl-out"][data-n="3"]')).toBeChecked();
    await page.locator('[data-mob="incl-out"][data-n="2"]').uncheck();
    await expect(page.locator('[data-mob="incl-out"][data-n="2"]')).not.toBeChecked();

    await page.locator('[data-act="mob-prepare"]').click();
    await expect(page.locator('#dlg')).toBeVisible();
    await expect(page.locator('#dlg')).toContainText('Przygotować sterownik');
    // Plan for the proposed project: boneio-r2.yaml will change once the
    // initial firmware outputs are added — not "bez zmian".
    await expect(page.locator('#dlg')).toContainText('boneio-r2.yaml');
    await page.locator('#dlg button[value="ok"]').click();

    // Session starts on the first unassigned output (OUT 03, OUT 02 excluded).
    await expect(page.locator('.mob-switch')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('.mob-run-head')).toContainText('OUT 03');
    await expect(page.locator('.mob-progress')).toContainText('');
    const proj1 = await (await page.request.get(`${BASE_URL}/api/project`)).json();
    expect(proj1.circuits.some((c: { out: string }) => c.out === 'out_02')).toBe(false);
    expect(proj1.circuits.some((c: { out: string; unassigned?: boolean }) => c.out === 'out_03' && c.unassigned)).toBe(true);

    // Big switch: no extra confirmation dialog for lights.
    await page.locator('.mob-switch').click();
    await expect(page.locator('.mob-test')).toContainText('spójrz, które fizyczne światło świeci');
    expect(page.locator('#dlg')).not.toBeVisible();
    expect(calls.map((c) => `${c.data.circuit_id}:${c.data.action}`)).toContain('r2_o03:on');
    await expect(page.locator('.mob-switch')).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('.mob-switch-label')).toHaveText('Wyłącz światło');
    await page.waitForTimeout(2300); // let the "Sterownik gotowy" toast fade
    await shotAt(page, 'mob-02-test-swiatla.png', '.mob-test');

    // Next: the previously turned-on light goes off first.
    const before = calls.length;
    await page.locator('[data-act="mob-next"]').click();
    await expect(page.locator('.mob-run-head')).toContainText('OUT 04');
    expect(calls.slice(before).map((c) => `${c.data.circuit_id}:${c.data.action}`)).toEqual(['r2_o03:off']);

    // Fast clicks are serialized (on -> off -> on, in that order).
    await page.locator('.mob-switch').click();
    await page.locator('.mob-switch').click();
    await page.locator('.mob-switch').click();
    await expect(page.locator('.mob-test')).toContainText('Włączono: Wyjście 04', { timeout: 10000 });
    const o4 = calls.filter((c) => c.data.circuit_id === 'r2_o04').map((c) => c.data.action);
    expect(o4.slice(0, 3)).toEqual(['on', 'off', 'on']);

    // Dictation by keyboard: parse, correct the name, then save.
    await page.locator('#mob-dictation').fill('salon światło główne');
    await expect(page.locator('#mob-dict-preview')).toContainText('Pokój: Salon');
    await expect(page.locator('#mob-dict-preview')).toContainText('Światło główne');
    // Fields fill immediately from the dictated text — no "Rozpoznaj tekst" tap needed.
    await expect(page.locator('#mob-name')).toHaveValue('Światło główne');
    await expect(page.locator('#mob-area')).toHaveValue('salon');
    await page.locator('[data-act="mob-parse"]').click();
    await expect(page.locator('#mob-name')).toHaveValue('Światło główne');
    await expect(page.locator('#mob-area')).toHaveValue('salon');
    await shotAt(page, 'mob-03-rozpoznany-tekst.png', '#mob-dictation');
    await page.locator('#mob-name').fill('Oświetlenie główne');
    await page.locator('[data-act="mob-save"]').click();
    await expect(page.locator('.mob-save-banner')).toContainText('Zapisano w konfiguratorze', { timeout: 10000 });
    await shotAt(page, 'mob-04-zapisana-etykieta.png', '.mob-save-banner');
    const proj2 = await (await page.request.get(`${BASE_URL}/api/project`)).json();
    const saved = proj2.circuits.find((c: { id: string }) => c.id === 'r2_o04');
    expect(saved.name).toBe('Oświetlenie główne');
    expect(saved.area).toBe('salon');

    // "Dalej" from the banner; the room is remembered for the next output.
    await page.locator('.mob-save-banner [data-act="mob-next"]').click();
    await expect(page.locator('.mob-run-head')).toContainText('OUT 05');
    await expect(page.locator('#mob-area')).toHaveValue('salon');

    // A light that was ON before the test is never auto-turned-off on navigation.
    await page.locator('[data-act="mob-toggle-list"]').click();
    await page.locator('[data-act="mob-goto"][data-c="r2_o01"]').click();
    await expect(page.locator('.mob-run-head')).toContainText('OUT 01');
    await expect(page.locator('.mob-switch')).toHaveAttribute('aria-checked', 'true');
    const offO01 = () => calls.filter((c) => c.data.circuit_id === 'r2_o01' && c.data.action === 'off').length;
    const nOff = offO01();
    await page.locator('[data-act="mob-next"]').click();
    await expect(page.locator('.mob-run-head')).toContainText('OUT 03');
    expect(offO01()).toBe(nOff);

    // Ending the session turns off what we turned on (OUT 05 was never on; OUT 04 was).
    await page.locator('[data-act="mob-end"]').click();
    await expect(page.locator('h1')).toContainText('Rozpoznawanie zakończone', { timeout: 10000 });
    expect(calls.some((c) => c.data.circuit_id === 'r2_o04' && c.data.action === 'off')).toBe(true);
  });

  test('błąd synchronizacji z HA, ponowienie i cofnięcie etykiety (atrapa etykiet)', async ({ page }) => {
    test.setTimeout(90000);
    const calls: TestCall[] = [];
    await seed(page, [UNASSIGNED_O03]);
    await stubHa(page, calls);
    const prev = { name: 'Wyjście 03', area: '', unassigned: true };
    await page.route('**/api/circuits/*/label/retry', (route) => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, circuit_id: 'r2_o03', name: 'Światło główne', area: 'salon', area_name: 'Salon', room_created: false, sync: 'synced', error: null, version: 500, labelSync: { status: 'synced', prev }, unassigned: false }),
    }));
    await page.route('**/api/circuits/*/label/undo', (route) => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, circuit_id: 'r2_o03', name: 'Wyjście 03', area: '', area_name: '', room_created: false, sync: 'saved', error: null, version: 501, labelSync: { status: 'saved', prev: { name: 'Światło główne', area: 'salon' } }, unassigned: true, undone: true }),
    }));
    await page.route('**/api/circuits/*/label', (route) => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, circuit_id: 'r2_o03', name: 'Światło główne', area: 'salon', area_name: 'Salon', room_created: false, sync: 'error', error: 'HA odrzuciło aktualizację (test)', version: 499, labelSync: { status: 'error', error: 'HA odrzuciło aktualizację (test)', prev }, unassigned: false }),
    }));
    await openMobile(page);
    await page.locator('[data-act="mob-start-now"]').click();
    await expect(page.locator('.mob-switch')).toBeVisible({ timeout: 10000 });
    await page.locator('#mob-dictation').fill('salon światło główne');
    await page.locator('[data-act="mob-parse"]').click();
    await page.locator('[data-act="mob-save"]').click();
    await expect(page.locator('.mob-save-banner')).toContainText('ale synchronizacja z Home Assistant nie powiodła się', { timeout: 10000 });
    await expect(page.locator('.mob-save-banner [data-act="mob-retry-label"]')).toBeVisible();
    // The failed sync stays listed for the whole session, also after moving on.
    await expect(page.locator('.mob-unsynced')).toContainText('Światło główne');
    await shotAt(page, 'mob-05-blad-synchronizacji.png', '.mob-save-banner');
    await page.locator('.mob-nav [data-act="mob-next"]').click();
    await expect(page.locator('.mob-run-head')).toContainText('OUT 06');
    await expect(page.locator('.mob-unsynced')).toContainText('Światło główne');
    await shotAt(page, 'mob-07-niezsynchronizowane.png', '.mob-unsynced');

    // ...and on the summary screen, with retry-all. The summary must tell the
    // truth: it cannot claim the labels are in Home Assistant while sync failed.
    await page.locator('[data-act="mob-end"]').click();
    await expect(page.locator('h1')).toContainText('Rozpoznawanie zakończone', { timeout: 10000 });
    await expect(page.locator('.mob-unsynced')).toContainText('Światło główne');
    await expect(page.locator('body')).toContainText('ale synchronizacja z Home Assistant nie powiodła się dla części z nich');
    await expect(page.locator('body')).not.toContainText('Etykiety są zapisane w konfiguratorze i Home Assistant');
    await page.locator('[data-act="mob-retry-all"]').click();
    await expect(page.locator('.mob-unsynced')).toHaveCount(0, { timeout: 10000 });
    await expect(page.locator('body')).toContainText('Etykiety są zapisane w konfiguratorze i Home Assistant');

    await page.locator('[data-act="mob-again"]').click();
    await page.locator('[data-act="mob-start-now"]').click();
    await expect(page.locator('.mob-switch')).toBeVisible({ timeout: 10000 });
    await page.locator('[data-act="mob-toggle-list"]').click();
    await page.locator('[data-act="mob-goto"][data-c="r2_o03"]').click();
    await expect(page.locator('.mob-run-head')).toContainText('OUT 03');

    await page.locator('[data-act="mob-undo-label"]').click();
    await expect(page.locator('.mob-save-banner')).toContainText('Cofnięto etykietę: Wyjście 03', { timeout: 10000 });
  });

  test('dyktowanie atrapą SpeechRecognition poprawiasz przed zapisem (bez auto-zapisu)', async ({ page }) => {
    test.setTimeout(60000);
    const calls: TestCall[] = [];
    await seed(page, [UNASSIGNED_O03]);
    await page.addInitScript(() => {
      class FakeSR {
        lang = ''; interimResults = false; continuous = false;
        onresult: ((ev: unknown) => void) | null = null;
        onerror: ((ev: unknown) => void) | null = null;
        onend: (() => void) | null = null;
        start() { this.onresult?.({ results: [[{ transcript: 'w kuchni kinkiety nad blatem' }]] }); this.onend?.(); }
        stop() { this.onend?.(); }
      }
      (window as unknown as Record<string, unknown>).SpeechRecognition = FakeSR;
    });
    await stubHa(page, calls);
    await openMobile(page);
    await page.locator('[data-act="mob-start-now"]').click();
    await expect(page.locator('.mob-switch')).toBeVisible({ timeout: 10000 });
    // Desktop Chrome (Playwright default page) has no real mic; the stub does.
    await page.locator('[data-act="mob-mic"]').click();
    await expect(page.locator('#mob-dictation')).toHaveValue('w kuchni kinkiety nad blatem', { timeout: 10000 });
    await expect(page.locator('#mob-name')).toHaveValue('Kinkiety nad blatem');
    await expect(page.locator('#mob-area')).toHaveValue('kuchnia');
    // Recognition alone never saves.
    const proj = await (await page.request.get(`${BASE_URL}/api/project`)).json();
    expect(proj.circuits.find((c: { id: string }) => c.id === 'r2_o03').name).toBe('Wyjście 03');
    // User correction before saving goes through.
    await page.locator('#mob-name').fill('Kinkiety');
    await page.locator('[data-act="mob-save"]').click();
    await expect(page.locator('.mob-save-banner')).toContainText('Zapisano w konfiguratorze', { timeout: 10000 });
    const proj2 = await (await page.request.get(`${BASE_URL}/api/project`)).json();
    expect(proj2.circuits.find((c: { id: string }) => c.id === 'r2_o03').name).toBe('Kinkiety');
  });

  test('brak bezpiecznego kontekstu: komunikat i dyktowanie z klawiatury', async ({ page }) => {
    test.setTimeout(60000);
    const calls: TestCall[] = [];
    await seed(page, [UNASSIGNED_O03]);
    await page.addInitScript(() => {
      Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    });
    await stubHa(page, calls);
    await openMobile(page);
    await page.locator('[data-act="mob-start-now"]').click();
    await expect(page.locator('.mob-switch')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('.mob-run')).toContainText('Dyktowanie mikrofonem wymaga bezpiecznego połączenia');
    await expect(page.locator('[data-act="mob-mic"]')).toBeDisabled();
    await expect(page.locator('#mob-dictation')).toBeEnabled();
    await page.locator('#mob-dictation').fill('hol sufit');
    await page.locator('[data-act="mob-parse"]').click();
    await expect(page.locator('#mob-name')).toHaveValue('Sufit');
    await expect(page.locator('#mob-area')).toHaveValue('hol');
  });

  test('gniazdo i roleta wymagają osobnego potwierdzenia przed testem', async ({ page }) => {
    test.setTimeout(60000);
    const calls: TestCall[] = [];
    await seed(page, [UNASSIGNED_O03]);
    await stubHa(page, calls);
    await openMobile(page);
    await page.locator('[data-act="mob-start-now"]').click();
    await expect(page.locator('.mob-switch')).toBeVisible({ timeout: 10000 });
    await page.locator('[data-act="mob-toggle-list"]').click();
    await page.locator('[data-act="mob-goto"][data-c="r2_o06"]').click();
    await expect(page.locator('.mob-run-head')).toContainText('OUT 06');
    await page.locator('.mob-switch').click();
    await expect(page.locator('.mob-confirm')).toContainText('To nie jest światło');
    expect(calls.filter((c) => c.data.circuit_id === 'r2_o06')).toHaveLength(0);
    await page.locator('[data-act="mob-confirm-test"]').click();
    await expect(page.locator('.mob-test')).toContainText('Wentylator', { timeout: 10000 });
    expect(calls.some((c) => c.data.circuit_id === 'r2_o06' && c.data.action === 'on')).toBe(true);

    // Lista wyjść została otwarta wyżej i nadal jest widoczna.
    await page.locator('[data-act="mob-goto"][data-c="r2_o07"]').click();
    await expect(page.locator('.mob-run-head')).toContainText('OUT 07');
    await page.locator('.mob-switch').click();
    await expect(page.locator('.mob-confirm')).toContainText('To nie jest światło (Roleta)');
    await page.locator('[data-act="mob-confirm-test"]').click();
    await expect.poll(() => calls.some((c) => c.data.circuit_id === 'r2_o07' && c.data.action === 'on')).toBe(true);
  });

  test('druga karta laptopa nie nadpisuje etykiety z telefonu', async ({ page, browser }) => {
    test.setTimeout(90000);
    const calls: TestCall[] = [];
    await seed(page, [UNASSIGNED_O03]);
    await stubHa(page, calls);
    const stale = await (await page.request.get(`${BASE_URL}/api/project`)).json();
    await openMobile(page);
    await page.locator('[data-act="mob-start-now"]').click();
    await expect(page.locator('.mob-switch')).toBeVisible({ timeout: 10000 });
    await page.locator('#mob-dictation').fill('salon światło z telefonu');
    await page.locator('[data-act="mob-parse"]').click();
    await page.locator('[data-act="mob-save"]').click();
    await expect(page.locator('.mob-save-banner')).toContainText('Zapisano w konfiguratorze', { timeout: 10000 });

    const ctx2 = await browser.newContext();
    const laptop = await ctx2.newPage();
    const staleBody = JSON.parse(JSON.stringify(stale));
    const r = await laptop.request.put(`${BASE_URL}/api/project`, { headers: { 'X-Konfigurator-Browser': '1' }, data: staleBody });
    expect(r.status()).toBe(409);
    await ctx2.close();

    const proj = await (await page.request.get(`${BASE_URL}/api/project`)).json();
    expect(proj.circuits.find((c: { id: string }) => c.id === 'r2_o03').name).toBe('Światło z telefonu');
    await page.reload();
    await expect(page.locator('body')).toContainText('Światło z telefonu', { timeout: 10000 });
  });

  test('telefon scala zmianę laptopa po zapisie etykiety — obie zmiany zostają po zapisie projektu', async ({ page, browser }) => {
    test.setTimeout(90000);
    const calls: TestCall[] = [];
    await seed(page, [UNASSIGNED_O03]);
    await stubHa(page, calls);
    await openMobile(page);
    await page.locator('[data-act="mob-start-now"]').click();
    await expect(page.locator('.mob-switch')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('.mob-run-head')).toContainText('OUT 03');

    // Laptop meanwhile renames another circuit and saves the whole project.
    const laptopCtx = await browser.newContext();
    const laptop = await laptopCtx.newPage();
    const laptopProj = await (await laptop.request.get(`${BASE_URL}/api/project`)).json();
    laptopProj.circuits.find((c: { id: string }) => c.id === 'r2_o01').name = 'Sufit po obiedzie';
    const put = await laptop.request.put(`${BASE_URL}/api/project`, { headers: { 'X-Konfigurator-Browser': '1' }, data: laptopProj });
    expect(put.ok(), await put.text()).toBeTruthy();
    await laptopCtx.close();

    // Phone saves its label; the app must fetch + merge the server project
    // instead of just adopting the new server version over stale local data.
    await page.locator('#mob-name').fill('Światło z telefonu');
    await page.locator('#mob-area').selectOption('salon');
    await page.locator('[data-act="mob-save"]').click();
    await expect(page.locator('.mob-save-banner')).toContainText('Zapisano w konfiguratorze', { timeout: 10000 });

    // Phone saves the whole project (rename triggers the autosave).
    await page.locator('#pname').fill('Dom mobilny v2');
    await page.locator('#pname').press('Tab');
    await expect.poll(async () => {
      const p = await (await page.request.get(`${BASE_URL}/api/project`)).json();
      return p.name;
    }, { timeout: 15000 }).toBe('Dom mobilny v2');

    const proj = await (await page.request.get(`${BASE_URL}/api/project`)).json();
    expect(proj.circuits.find((c: { id: string }) => c.id === 'r2_o01').name).toBe('Sufit po obiedzie');
    expect(proj.circuits.find((c: { id: string }) => c.id === 'r2_o03').name).toBe('Światło z telefonu');
  });

  test('nowy typowy pokój z klawiatury pokazuje pole nazwy od razu, bez utraty fokusu', async ({ page }) => {
    test.setTimeout(60000);
    const calls: TestCall[] = [];
    await seed(page, [UNASSIGNED_O03]);
    await stubHa(page, calls);
    await openMobile(page);
    await page.locator('[data-act="mob-start-now"]').click();
    await expect(page.locator('.mob-switch')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('#mob-area-new')).toBeHidden();
    // Łazienka is a typical room but not in this project: typing it switches
    // the room select to __new__ and the name field must appear immediately,
    // with the caret staying in the dictation field (no re-render).
    await page.locator('#mob-dictation').fill('łazienka światło główne');
    await expect(page.locator('#mob-area')).toHaveValue('__new__');
    await expect(page.locator('#mob-area-new')).toBeVisible();
    await expect(page.locator('#mob-area-new')).toHaveValue('Łazienka');
    await expect(page.locator('#mob-name')).toHaveValue('Światło główne');
    await expect(page.locator('#mob-dictation')).toBeFocused();
    await expect(page.locator('#mob-dictation')).toHaveValue('łazienka światło główne');
    await page.locator('#mob-area-new').fill('Łazienka górna');
    await shotAt(page, 'mob-08-nowy-pokoj.png', '#mob-area-new');
  });

  test('filtr „Tylko nieprzypisane”: zostajesz na zapisanym obwodzie i wyłączasz światło przy przejściu dalej (też z ostatniego)', async ({ page }) => {
    test.setTimeout(90000);
    const calls: TestCall[] = [];
    await seed(page, [UNASSIGNED_O03, UNASSIGNED_O04]);
    await stubHa(page, calls);
    await openMobile(page);
    await page.locator('[data-act="mob-start-now"]').click();
    await expect(page.locator('.mob-switch')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('.mob-run-head')).toContainText('OUT 03');
    await page.locator('.mob-run-head').screenshot({ path: shotPath('mob-06-naglowek-390.png') });

    await page.locator('[data-mob="only-unassigned"]').check();
    await expect(page.locator('.mob-run-head')).toContainText('OUT 03');

    await page.locator('.mob-switch').click();
    await expect.poll(() => calls.some((c) => c.data.circuit_id === 'r2_o03' && c.data.action === 'on')).toBe(true);

    await page.locator('#mob-name').fill('Światło po teście');
    await page.locator('#mob-area').selectOption('salon');
    await page.locator('[data-act="mob-save"]').click();
    await expect(page.locator('.mob-save-banner')).toContainText('Zapisano w konfiguratorze', { timeout: 10000 });

    // Labelled circuit leaves the filter, but we stay on it — light still on.
    await expect(page.locator('.mob-run-head')).toContainText('OUT 03');
    await expect(page.locator('.mob-switch')).toHaveAttribute('aria-checked', 'true');

    // Moving on switches exactly that light off and lands on the next output.
    await page.locator('.mob-nav [data-act="mob-next"]').click();
    await expect(page.locator('.mob-run-head')).toContainText('OUT 04');
    expect(calls.some((c) => c.data.circuit_id === 'r2_o03' && c.data.action === 'off')).toBe(true);

    // From the last output, "next" still switches its light off.
    await page.locator('.mob-switch').click();
    await expect.poll(() => calls.some((c) => c.data.circuit_id === 'r2_o04' && c.data.action === 'on')).toBe(true);
    await page.locator('.mob-nav [data-act="mob-next"]').click();
    await expect.poll(() => calls.some((c) => c.data.circuit_id === 'r2_o04' && c.data.action === 'off')).toBe(true);
    await expect(page.locator('.mob-run-head')).toContainText('OUT 04');
  });
});
