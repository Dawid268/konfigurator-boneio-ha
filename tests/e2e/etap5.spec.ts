import { test, expect, type Page } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';

const BASE_URL = 'http://localhost:8099';
// Screenshots land in the gitignored test-results/screens by default;
// override with E2E_SCREENSHOT_DIR (CI points it at a temp dir).
const SHOT_DIR = process.env.E2E_SCREENSHOT_DIR || 'test-results/screens';

function shotPath(name: string): string {
  mkdirSync(SHOT_DIR, { recursive: true });
  return `${SHOT_DIR}/${name}`;
}

const GEN_MARK = '# Test — wygenerowane przez Konfigurator instalacji.\n';

function dom(name = 'Dom testowy') {
  return {
    schema: 1,
    name,
    settings: { esphomeMin: '2026.11.0', timezone: 'Europe/Warsaw', timing: { click: 0.4, gap: 0.3, hold: 0.7 } },
    floors: [
      { id: 'parter', name: 'Parter', level: 0 },
      { id: 'poddasze', name: 'Poddasze', level: 1 },
    ],
    areas: [
      { id: 'salon', name: 'Salon', floor: 'parter' },
      { id: 'kuchnia', name: 'Kuchnia', floor: 'parter' },
      { id: 'garaz', name: 'Garaż', floor: 'parter' },
      { id: 'sypialnia', name: 'Sypialnia', floor: 'poddasze' },
    ],
    controllers: [
      { id: 'r1', node: 'boneio-r1', name: 'Rozdzielnica R1', profile: 'boneio-gen1-v07', area: '', web: true, address: '', pairs: { 13: 'cover' } },
      { id: 'r2', node: 'boneio-r2', name: 'Rozdzielnica R2', profile: 'boneio-8x10a-gen2', area: '', web: true, address: '' },
    ],
    circuits: [
      { id: 'r1_o03', ctrl: 'r1', type: 'light', out: 'out_03', name: 'Sufit', area: 'salon', labels: ['oświetlenie'], fuse: 'F12' },
      { id: 'r1_o06', ctrl: 'r1', type: 'light', out: 'out_06', name: 'Blat', area: 'kuchnia', labels: ['oświetlenie'], fuse: 'F13' },
      { id: 'r1_o11', ctrl: 'r1', type: 'switch', out: 'out_11', name: 'Gniazdo tarasowe', area: 'salon', labels: ['gniazda'], fuse: 'F17' },
      { id: 'r1_o25', ctrl: 'r1', type: 'cover', out: 'out_25', out2: 'out_26', name: 'Roleta salon', area: 'salon', labels: ['rolety'], open_s: 20, close_s: 20, fuse: 'F20' },
      { id: 'r1_o12', ctrl: 'r1', type: 'switch', out: 'out_12', name: 'Gniazdo garażowe', area: 'garaz', labels: ['gniazda'], fuse: 'F14' },
      { id: 'r2_o01', ctrl: 'r2', type: 'light', out: 'out_01', name: 'Sufit sypialni', area: 'sypialnia', labels: ['oświetlenie'], fuse: 'F31' },
    ],
    inputs: [
      { ctrl: 'r1', ch: 'in_02', kind: 'button', name: 'Salon wejście', area: 'salon', mode: 'local', toHA: true, single: 'toggle:r1_o03', double: '', hold: 'scope:light:area:salon' },
      { ctrl: 'r1', ch: 'in_25', kind: 'button', name: 'Roleta góra', area: 'salon', mode: 'local', toHA: true, single: 'cover_up_hold:r1_o25', double: '', hold: '' },
      { ctrl: 'r1', ch: 'in_32', kind: 'contact', name: 'Czujnik drzwi', area: 'salon', deviceClass: 'door' },
    ],
    ruleIR: [],
    workspace: null,
    keys: {},
  };
}

function emptyDom() {
  return {
    schema: 1, name: 'Nowy dom',
    settings: { esphomeMin: '2026.11.0', timezone: 'Europe/Warsaw', timing: { click: 0.4, gap: 0.3, hold: 0.7 } },
    floors: [{ id: 'parter', name: 'Parter', level: 0 }], areas: [], controllers: [], circuits: [], inputs: [], ruleIR: [], workspace: null, keys: {},
  };
}

async function seedProject(page: Page, project: unknown) {
  const r = await page.request.put(`${BASE_URL}/api/project`, { data: project });
  expect(r.ok(), await r.text()).toBeTruthy();
  await page.addInitScript(() => { try { localStorage.clear(); } catch { /* ignore */ } });
}

function bindingsPayload(second: boolean) {
  return {
    controllers: [
      {
        id: 'r1', node: 'boneio-r1', name: 'Rozdzielnica R1', ha_device_id: 'dev-r1', online: true, status: 'online',
        circuits: [
          { circuit_id: 'r1_o03', name: 'Sufit', type: 'light', entity_id: 'light.salon_sufit', state: second ? 'off' : 'on', available: true, entities: [] },
          { circuit_id: 'r1_o06', name: 'Blat', type: 'light', entity_id: 'light.kuchnia_blat', state: 'off', available: true, entities: [] },
          { circuit_id: 'r1_o11', name: 'Gniazdo tarasowe', type: 'switch', entity_id: 'switch.gniazdo_tarasowe', state: 'unavailable', available: false, entities: [] },
          { circuit_id: 'r1_o25', name: 'Roleta salon', type: 'cover', entity_id: 'cover.roleta_salon', state: 'closed', available: true, entities: [] },
          { circuit_id: 'r1_o12', name: 'Gniazdo garażowe', type: 'switch', entity_id: 'switch.gniazdo_garazowe', state: 'off', available: true, entities: [] },
        ],
        inputs: [
          { input_id: 'r1:in_02', ctrl: 'r1', ch: 'in_02', name: 'Salon wejście', kind: 'button', entity_id: 'event.salon_wejscie', state: second ? '2026-01-01T10:05:00+00:00' : '2026-01-01T10:00:00+00:00', available: true, event_type: second ? 'double' : 'single', entities: [] },
          { input_id: 'r1:in_25', ctrl: 'r1', ch: 'in_25', name: 'Roleta góra', kind: 'button', entity_id: 'event.roleta_gora', state: '2026-01-01T09:00:00+00:00', available: true, event_type: 'hold', entities: [] },
          { input_id: 'r1:in_32', ctrl: 'r1', ch: 'in_32', name: 'Czujnik drzwi', kind: 'contact', entity_id: 'binary_sensor.czujnik_drzwi', state: 'off', available: true, entities: [] },
        ],
      },
      {
        id: 'r2', node: 'boneio-r2', name: 'Rozdzielnica R2', ha_device_id: 'dev-r2', online: false, status: 'offline',
        circuits: [
          { circuit_id: 'r2_o01', name: 'Sufit sypialni', type: 'light', entity_id: 'light.sufit_sypialni', state: 'unavailable', available: false, entities: [] },
        ],
        inputs: [],
      },
    ],
    floors: [], areas: [], warnings: [],
  };
}

interface HaStub { bindingsCalls: number; outputs: Array<{ url: string; action?: string; circuit_id?: string }> }

async function stubHa(page: Page): Promise<HaStub> {
  const stub: HaStub = { bindingsCalls: 0, outputs: [] };
  await page.route('**/api/status', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ mode: 'server', ha: true, esphome: false, esphome_dir: '/tmp/ks-e2e/esphome', has_project: true, esphome_dir_exists: true, backup_enabled: true }),
  }));
  await page.route('**/api/ha/bindings', (route) => {
    stub.bindingsCalls++;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(bindingsPayload(stub.bindingsCalls >= 2)) });
  });
  await page.route('**/api/esphome/test/**', (route) => {
    let body: { action?: string; circuit_id?: string } = {};
    try { body = route.request().postDataJSON(); } catch { /* no body */ }
    stub.outputs.push({ url: route.request().url(), action: body.action, circuit_id: body.circuit_id });
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: true, action: body.action, entity_id: 'light.salon_sufit', message: 'Wykonano na encji light.salon_sufit' }) });
  });
  return stub;
}

test.describe('Etap 5 — prowadzony interfejs i przegląd domu', () => {
  test('pierwszy start: prowadzony wybór pokoi, sterownika i propozycji', async ({ page }) => {
    const projFile = '/tmp/ks-e2e/data/projekt.json';
    if (existsSync(projFile)) rmSync(projFile);
    await page.addInitScript(() => { try { localStorage.clear(); } catch { /* ignore */ } });
    await page.goto(`${BASE_URL}/#start`);
    await expect(page.locator('#first-start')).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('Jak zacząć?')).toBeVisible();
    // Bez pokoju przycisk generowania jest wyłączony — pustej propozycji nie będzie.
    const generate = page.locator('#first-start [data-act="auto-setup"]');
    await expect(generate).toBeDisabled();
    await expect(page.locator('#proposal-preview')).toHaveCount(0);
    // Gotowe pokoje jednym kliknięciem + edytowalne liczby.
    await page.locator('[data-first-room="Salon"]').check();
    await page.locator('[data-first-room="Kuchnia"]').check();
    await page.locator('#first-start [data-w="0:0:lights"]').fill('3');
    await page.locator('#first-start [data-w="0:0:lights"]').press('Tab');
    await expect(generate).toBeEnabled();
    await page.selectOption('#first-profile', 'boneio-gen1-v07');
    await page.screenshot({ path: shotPath('etap5-start-wybor-pokoi.png'), fullPage: true });
    await generate.click();
    await expect(page.locator('#proposal-preview')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('#proposal-preview')).toContainText('Salon');
    await expect(page.locator('#proposal-preview')).toContainText('Kuchnia');
    await page.screenshot({ path: shotPath('etap5-start-propozycja.png'), fullPage: true });
    await page.locator('[data-act="proposal-apply"]').click();
    await page.locator('#dlg button[value="ok"]').click();
    await expect(page.locator('h1')).toContainText('Rozdzielnica', { timeout: 10000 });
    // Po zastosowaniu widać wynik i następny krok.
    await expect(page.locator('.applied-notice')).toContainText('Propozycja zastosowana');
    await expect(page.locator('.applied-notice')).toContainText('Następny krok');
    // Zapis do localStorage jest debounced (400 ms) — poczekaj na niego, zamiast
    // polegać na przypadkowej zwłoce między kliknięciami.
    await expect.poll(async () => {
      const s = await page.evaluate(() => JSON.parse(localStorage.getItem('konfigurator.project.v1') || '{}'));
      return s?.controllers?.length || 0;
    }, { timeout: 10000 }).toBe(1);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('konfigurator.project.v1') || '{}'));
    expect(saved.controllers).toHaveLength(1);
    expect(saved.controllers[0].profile).toBe('boneio-gen1-v07');
    expect(saved.areas.map((a: { name: string }) => a.name)).toEqual(expect.arrayContaining(['Salon', 'Kuchnia']));
    const salon = saved.areas.find((a: { name: string }) => a.name === 'Salon');
    const kuchnia = saved.areas.find((a: { name: string }) => a.name === 'Kuchnia');
    expect(saved.circuits.filter((c: { area: string; type: string }) => c.area === salon.id && c.type === 'light')).toHaveLength(3);
    expect(saved.circuits.filter((c: { area: string; type: string }) => c.area === salon.id && c.type === 'switch')).toHaveLength(2);
    expect(saved.circuits.filter((c: { area: string; type: string }) => c.area === salon.id && c.type === 'cover')).toHaveLength(1);
    expect(saved.circuits.filter((c: { area: string }) => c.area === kuchnia.id).length).toBeGreaterThan(0);
    const buttons = saved.inputs.filter((i: { kind: string }) => i.kind === 'button');
    expect(buttons.length).toBeGreaterThan(0);
    expect(buttons.some((i: { single: string }) => String(i.single).startsWith('toggle:'))).toBe(true);
    expect(buttons.some((i: { single: string }) => String(i.single).startsWith('cover_up_hold:'))).toBe(true);
    await page.screenshot({ path: shotPath('etap5-start-po-konfiguracji.png'), fullPage: true });
  });

  test('ponowna automatyczna konfiguracja nie gubi danych projektu', async ({ page }) => {
    const project = dom('Dom z danymi');
    (project.circuits[0] as { name: string }).name = 'Sufit po zmianach';
    await seedProject(page, project);
    await page.goto(`${BASE_URL}/#start`);
    await expect(page.locator('[data-act="auto-setup"]').first()).toBeVisible({ timeout: 10000 });
    await page.locator('[data-act="auto-setup"]').first().click();
    await expect(page.locator('#proposal-preview')).toBeVisible({ timeout: 15000 });
    await page.locator('[data-act="proposal-apply"]').click();
    await page.locator('#dlg button[value="ok"]').click();
    await expect(page.locator('h1')).toContainText('Rozdzielnica', { timeout: 10000 });
    // Zapis do localStorage jest debounced (400 ms) — poczekaj na niego.
    await expect.poll(async () => {
      const s = await page.evaluate(() => JSON.parse(localStorage.getItem('konfigurator.project.v1') || 'null'));
      return s?.circuits?.find((c: { id: string }) => c.id === 'r1_o03')?.name || '';
    }, { timeout: 10000 }).toBe('Sufit po zmianach');
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('konfigurator.project.v1')));
    expect(saved.name).toBe('Dom z danymi');
    expect(saved.controllers.length).toBe(2);
    expect(saved.circuits.find((c: { id: string }) => c.id === 'r1_o03').name).toBe('Sufit po zmianach');
  });

  test('kopia i przywracanie projektu oraz plików ESPHome z projektem', async ({ page }) => {
    test.setTimeout(90000);
    // --- zwykła kopia projektu ---
    await seedProject(page, dom('Kopia A'));
    const createdRes = await page.request.post(`${BASE_URL}/api/backups/projects`);
    expect(createdRes.ok(), await createdRes.text()).toBeTruthy();
    const { created: fname } = await createdRes.json();
    expect(fname).toBeTruthy();
    await seedProject(page, dom('Kopia B'));
    await page.goto(`${BASE_URL}/#ustawienia`);
    await page.locator('[data-act="s-list-backups"]').click();
    const restoreBtn = page.locator(`[data-act="s-restore-backup"][data-f="${fname}"]`);
    await expect(restoreBtn).toBeVisible({ timeout: 10000 });
    await restoreBtn.click();
    await page.locator('#dlg button[value="ok"]').click();
    await page.waitForLoadState('load');
    await expect.poll(async () => {
      const r = await page.request.get(`${BASE_URL}/api/project`);
      return (await r.json())?.name;
    }, { timeout: 15000 }).toBe('Kopia A');

    // --- łączone przywracanie: pliki ESPHome + powiązany projekt ---
    const fileV1 = `${GEN_MARK}wersja: 1\n`;
    const fileV2 = `${GEN_MARK}wersja: 2\n`;
    const apply = async (name: string, content: string) => {
      const r = await page.request.post(`${BASE_URL}/api/apply`, {
        data: { files: [{ path: 'boneio-r1.yaml', content }], secrets: {}, project: dom(name) },
      });
      expect(r.ok(), await r.text()).toBeTruthy();
    };
    await apply('Kopia A', fileV1);
    await apply('Kopia B', fileV2);
    await seedProject(page, dom('Kopia C'));
    await page.goto(`${BASE_URL}/#ustawienia`);
    await page.locator('[data-act="s-list-esphome-backups"]').click();
    const fullBtn = page.locator('[data-act="s-restore-esphome-full"]').first();
    await expect(fullBtn).toBeVisible({ timeout: 10000 });
    await fullBtn.click();
    await page.locator('#dlg button[value="ok"]').click();
    await page.waitForLoadState('load');
    await expect.poll(async () => {
      const r = await page.request.get(`${BASE_URL}/api/project`);
      return (await r.json())?.name;
    }, { timeout: 15000 }).toBe('Kopia B');
    expect(readFileSync('/tmp/ks-e2e/esphome/boneio-r1.yaml', 'utf-8')).toBe(fileV1);
  });

  test('przegląd domu: odświeżanie bez pętli, fokus zachowany, sterowanie działa', async ({ page }) => {
    test.setTimeout(90000);
    await seedProject(page, dom());
    const stub = await stubHa(page);
    await page.goto(`${BASE_URL}/#przeglad`);
    const salon = page.locator('[data-ov-circuit="r1_o03"]');
    await expect(salon.locator('[data-ov-state]')).toHaveText('włączone', { timeout: 10000 });
    // Czytelne polskie stany wejść: rodzaj naciśnięcia + lokalny czas, czujnik drzwi = zamknięte.
    await expect(page.locator('[data-ov-input="r1:in_02"] [data-ov-input-state]')).toContainText('pojedyncze naciśnięcie');
    await expect(page.locator('[data-ov-input="r1:in_25"] [data-ov-input-state]')).toContainText('przytrzymanie naciśnięcie');
    await expect(page.locator('[data-ov-input="r1:in_32"] [data-ov-input-state]')).toHaveText('zamknięte');
    await expect(page.locator('body')).not.toContainText('2026-01-01T');
    // Panel „Ostatnie naciśnięcia” jest uzupełniony już pierwszym pobraniem —
    // nie przeczy wierszom przycisków, które pokazują te same naciśnięcia.
    await expect(page.locator('#ov-presses')).toContainText('Salon wejście');
    await expect(page.locator('#ov-presses')).toContainText('pojedyncze naciśnięcie');
    await expect(page.locator('#ov-presses')).not.toContainText('Brak wykrytych naciśnięć');
    // Wiersz przycisku jest zwarty: nazwa i stan w jednej linii (desktop).
    const inputLine = await page.evaluate(() => {
      const row = document.querySelector('[data-ov-input="r1:in_02"]');
      const name = row?.querySelector('.ov-name')?.getBoundingClientRect();
      const state = row?.querySelector('[data-ov-input-state]')?.getBoundingClientRect();
      return name && state ? Math.abs(name.top - state.top) : 999;
    });
    expect(inputLine).toBeLessThan(3);
    // Nawigacja: jeden rząd — kroki główne, widoki dodatkowe i kontekst postępu w #tabs.
    await expect(page.locator('#tabs #stepbar')).toBeVisible();
    await expect(page.locator('#tabs #subtabs a[href="#ustawienia"]')).toBeVisible();
    expect(await page.locator('#tabs a').count()).toBeGreaterThanOrEqual(12);
    // Pokój bez świateł (tylko gniazdo) nie pokazuje akcji „Wyłącz wszystkie światła”.
    const garaz = page.locator('section.ov-area[aria-label="Pokój Garaż"]');
    await expect(garaz.locator('[data-ov-circuit="r1_o12"]')).toBeVisible();
    await expect(garaz.locator('[data-act="ov-area-off"]')).toHaveCount(0);
    await expect(page.locator('section.ov-area[aria-label="Pokój Salon"] [data-act="ov-area-off"]')).toHaveCount(1);
    // niedostępne gniazdo: przyciski sterowania wyłączone
    await expect(page.getByRole('button', { name: 'Włącz gniazdo Gniazdo tarasowe' })).toBeDisabled();
    // sterownik r2 offline
    await expect(page.locator('[data-ov-ctrl="r2"] [data-ov-ctrl-state]')).toHaveText('offline');

    // fokus w polu wyszukiwania przeżywa poll (odświeżanie w miejscu, bez pełnego renderu)
    const q = page.locator('#ov-q');
    await q.click();
    await q.fill('salon');
    await expect.poll(() => stub.bindingsCalls, { timeout: 15000 }).toBeGreaterThanOrEqual(2);
    await expect(salon.locator('[data-ov-state]')).toHaveText('wyłączone', { timeout: 10000 });
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('ov-q');
    expect(await q.inputValue()).toBe('salon');
    // brak pętli: po ~5 s oczekiwania co najwyżej kilka pobrań, nie dziesiątki
    expect(stub.bindingsCalls).toBeLessThanOrEqual(4);
    // zmiana stanu wejścia między pollami = ostatnie naciśnięcie (też po polsku, bez surowych znaczników)
    await expect(page.locator('#ov-presses')).toContainText('Salon wejście');
    await expect(page.locator('#ov-presses')).toContainText('podwójne naciśnięcie');
    await expect(page.locator('#ov-presses')).not.toContainText('2026-01-01T');
    await expect(page.locator('[data-ov-input="r1:in_02"] [data-ov-input-state]')).toContainText('podwójne naciśnięcie');

    // sterowanie: wyłączenie światła trafia do dokładnej encji przez endpoint testowy
    await q.fill('');
    await page.getByRole('button', { name: 'Wyłącz światło Sufit', exact: true }).click();
    await expect.poll(() => stub.outputs.length, { timeout: 10000 }).toBe(1);
    expect(stub.outputs[0].circuit_id).toBe('r1_o03');
    expect(stub.outputs[0].action).toBe('off');
    expect(stub.outputs[0].url).toContain('/api/esphome/test/boneio-r1/output/out_03');
    await page.screenshot({ path: shotPath('etap5-przeglad.png'), fullPage: true });

    // po opuszczeniu widoku poll się zatrzymuje
    await page.locator('#tabs a[href="#start"]').click();
    const afterLeave = stub.bindingsCalls;
    await page.waitForTimeout(5600);
    expect(stub.bindingsCalls).toBe(afterLeave);
  });

  test('przegląd bez HA pokazuje tylko konfigurację projektu', async ({ page }) => {
    await seedProject(page, dom());
    await page.goto(`${BASE_URL}/#przeglad`);
    await expect(page.locator('#ov-status')).toContainText('Brak połączenia z Home Assistant');
    await expect(page.locator('[data-act="ov-out"]')).toHaveCount(0);
    await expect(page.locator('[data-ov-circuit="r1_o03"] [data-ov-state]')).toHaveText('brak danych z HA');
  });

  test('widok mobilny: brak poziomego przewijania, zrzut ekranu', async ({ page }) => {
    await seedProject(page, dom());
    await stubHa(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${BASE_URL}/#przeglad`);
    await expect(page.locator('[data-ov-circuit="r1_o03"] [data-ov-state]')).toHaveText('włączone', { timeout: 10000 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    // Nazwy urządzeń nie są ucinane na telefonie („Gniazdo tarasowe”, nie „Gniazd…”).
    const nameFits = await page.evaluate(() => {
      const el = document.querySelector('[data-ov-circuit="r1_o11"] .ov-name') as HTMLElement | null;
      return el ? el.scrollWidth <= el.clientWidth + 1 : false;
    });
    expect(nameFits).toBe(true);
    // Nagłówek + jeden rząd nawigacji (kroki, widoki, postęp) nie mogą zjadać ekranu.
    const chromeHeight = await page.evaluate(() => ['.top', '#tabs']
      .reduce((sum, sel) => sum + (document.querySelector(sel)?.getBoundingClientRect().height || 0), 0));
    expect(chromeHeight).toBeLessThan(150);
    await page.screenshot({ path: shotPath('etap5-przeglad-mobilny.png'), fullPage: true });
    await page.goto(`${BASE_URL}/#start`);
    await page.waitForTimeout(800);
    await page.screenshot({ path: shotPath('etap5-start-mobilny.png'), fullPage: true });
    // Tryb zaawansowany jest osiągalny na telefonie przez menu Projekt
    // (przełącznik w nagłówku jest na telefonie ukryty, nagłówek zostaje zwarty).
    await expect(page.locator('#mode')).toBeHidden();
    await page.locator('.pmenu summary').click();
    await expect(page.locator('.pm-mode')).toBeVisible();
    await page.locator('.pm-mode').click();
    await expect(page.locator('body')).not.toHaveClass(/simple/);
    await expect(page.locator('#subtabs a[href="#obwody"]')).toBeVisible();
  });
});
