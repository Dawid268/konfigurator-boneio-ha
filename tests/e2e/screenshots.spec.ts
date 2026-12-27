import { test, expect, type Page } from '@playwright/test';
import { existsSync, mkdirSync, rmSync } from 'node:fs';

const BASE_URL = 'http://localhost:8099';
// Default: gitignored test-results/screens. Override with E2E_SCREENSHOT_DIR.
const SHOT_DIR = process.env.E2E_SCREENSHOT_DIR || 'test-results/screens';
function shotPath(name: string): string {
  mkdirSync(SHOT_DIR, { recursive: true });
  return `${SHOT_DIR}/${name}`;
}

const SAMPLE = {
  schema: 1,
  name: 'Dom pod Lipą',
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
    { id: 'r1_o04', ctrl: 'r1', type: 'light', out: 'out_04', name: 'Listwa LED', area: 'salon', labels: ['oświetlenie'], fuse: 'F12' },
    { id: 'r1_o06', ctrl: 'r1', type: 'light', out: 'out_06', name: 'Blat', area: 'kuchnia', labels: ['oświetlenie'], fuse: 'F13' },
    { id: 'r1_o11', ctrl: 'r1', type: 'switch', out: 'out_11', name: 'Gniazdo tarasowe', area: 'salon', labels: ['gniazda'], fuse: 'F17' },
    { id: 'r1_o25', ctrl: 'r1', type: 'cover', out: 'out_25', out2: 'out_26', name: 'Roleta salon', area: 'salon', labels: ['rolety'], open_s: 20, close_s: 20, fuse: 'F20' },
    { id: 'r1_o12', ctrl: 'r1', type: 'switch', out: 'out_12', name: 'Gniazdo garażowe', area: 'garaz', labels: ['gniazda'], fuse: 'F14' },
    { id: 'r2_o01', ctrl: 'r2', type: 'light', out: 'out_01', name: 'Sufit sypialni', area: 'sypialnia', labels: ['oświetlenie'], fuse: 'F31' },
  ],
  inputs: [
    { ctrl: 'r1', ch: 'in_02', kind: 'button', name: 'Salon wejście', area: 'salon', mode: 'local', toHA: true, single: 'toggle:r1_o03', double: 'toggle:r1_o04', hold: 'scope:light:area:salon' },
    { ctrl: 'r1', ch: 'in_25', kind: 'button', name: 'Roleta góra', area: 'salon', mode: 'local', toHA: true, single: 'cover_up_hold:r1_o25', double: '', hold: '' },
    { ctrl: 'r1', ch: 'in_32', kind: 'contact', name: 'Czujnik drzwi', area: 'salon', deviceClass: 'door' },
  ],
  ruleIR: [],
  workspace: null,
  keys: {},
};

async function seedSample(page: Page) {
  const r = await page.request.put(`${BASE_URL}/api/project`, { data: SAMPLE });
  expect(r.ok(), await r.text()).toBeTruthy();
  await page.addInitScript(() => { try { localStorage.clear(); } catch { /* ignore */ } });
}

async function stubHa(page: Page) {
  await page.route('**/api/status', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ mode: 'server', ha: true, esphome: false, esphome_dir: '/tmp/ks-e2e/esphome', has_project: true, esphome_dir_exists: true, backup_enabled: true }),
  }));
  await page.route('**/api/ha/bindings', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      controllers: [
        {
          id: 'r1', node: 'boneio-r1', name: 'Rozdzielnica R1', ha_device_id: 'dev-r1', online: true, status: 'online',
          circuits: [
            { circuit_id: 'r1_o03', name: 'Sufit', type: 'light', entity_id: 'light.salon_sufit', state: 'on', available: true, entities: [] },
            { circuit_id: 'r1_o04', name: 'Listwa LED', type: 'light', entity_id: 'light.salon_led', state: 'off', available: true, entities: [] },
            { circuit_id: 'r1_o06', name: 'Blat', type: 'light', entity_id: 'light.kuchnia_blat', state: 'off', available: true, entities: [] },
            { circuit_id: 'r1_o11', name: 'Gniazdo tarasowe', type: 'switch', entity_id: 'switch.gniazdo_tarasowe', state: 'unavailable', available: false, entities: [] },
            { circuit_id: 'r1_o25', name: 'Roleta salon', type: 'cover', entity_id: 'cover.roleta_salon', state: 'closed', available: true, entities: [] },
            { circuit_id: 'r1_o12', name: 'Gniazdo garażowe', type: 'switch', entity_id: 'switch.gniazdo_garazowe', state: 'off', available: true, entities: [] },
          ],
          inputs: [
            { input_id: 'r1:in_02', ctrl: 'r1', ch: 'in_02', name: 'Salon wejście', kind: 'button', entity_id: 'event.salon_wejscie', state: '2026-01-01T10:00:00+00:00', available: true, event_type: 'single', entities: [] },
            { input_id: 'r1:in_25', ctrl: 'r1', ch: 'in_25', name: 'Roleta góra', kind: 'button', entity_id: 'event.roleta_gora', state: '2026-01-01T09:00:00+00:00', available: true, event_type: 'hold', entities: [] },
            { input_id: 'r1:in_32', ctrl: 'r1', ch: 'in_32', name: 'Czujnik drzwi', kind: 'contact', entity_id: 'binary_sensor.czujnik_drzwi', state: 'off', available: true, entities: [] },
          ],
        },
        {
          id: 'r2', node: 'boneio-r2', name: 'Rozdzielnica R2', ha_device_id: 'dev-r2', online: false, status: 'offline',
          circuits: [{ circuit_id: 'r2_o01', name: 'Sufit sypialni', type: 'light', entity_id: 'light.sufit_sypialni', state: 'unavailable', available: false, entities: [] }],
          inputs: [],
        },
      ],
      floors: [], areas: [], warnings: [],
    }),
  }));
}

test.describe('Screenshots dla dokumentacji', () => {
  test('pierwszy start: ekran startowy, wybór pokoi i podgląd propozycji', async ({ page }) => {
    const projFile = '/tmp/ks-e2e/data/projekt.json';
    if (existsSync(projFile)) rmSync(projFile);
    await page.addInitScript(() => { try { localStorage.clear(); } catch { /* ignore */ } });
    await page.goto(`${BASE_URL}/#start`);
    await expect(page.locator('#first-start')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('[data-first-room="Salon"]')).toBeVisible();
    await page.screenshot({ path: shotPath('screenshot-start.png'), fullPage: true });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${BASE_URL}/#start`);
    await expect(page.locator('#first-start')).toBeVisible({ timeout: 10000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: shotPath('screenshot-start-mobilny.png'), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 720 });

    await page.locator('[data-first-room="Salon"]').check();
    await page.locator('[data-first-room="Kuchnia"]').check();
    await page.locator('[data-first-room="Sypialnia"]').check();
    await page.locator('[data-first-room="Łazienka"]').check();
    await page.locator('[data-first-room="Hol"]').check();
    await page.locator('#first-start [data-w="0:0:lights"]').fill('3');
    await page.locator('#first-start [data-w="0:0:lights"]').press('Tab');
    await expect(page.locator('#first-start [data-act="auto-setup"]')).toBeEnabled();
    await page.screenshot({ path: shotPath('screenshot-pokoje.png'), fullPage: true });

    await page.locator('#first-start [data-act="auto-setup"]').click();
    await expect(page.locator('#proposal-preview')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('#proposal-preview')).toContainText('Salon');
    await page.screenshot({ path: shotPath('screenshot-propozycja.png'), fullPage: true });

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#proposal-preview')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: shotPath('screenshot-propozycja-mobilny.png'), fullPage: true });
  });

  test('przegląd domu na komputerze i telefonie', async ({ page }) => {
    test.setTimeout(90000);
    await seedSample(page);
    await stubHa(page);
    await page.goto(`${BASE_URL}/#przeglad`);
    await expect(page.locator('[data-ov-circuit="r1_o03"] [data-ov-state]')).toHaveText('włączone', { timeout: 10000 });
    await expect(page.locator('[data-ov-input="r1:in_02"] [data-ov-input-state]')).toContainText('pojedyncze naciśnięcie');
    await expect(page.locator('[data-ov-input="r1:in_32"] [data-ov-input-state]')).toHaveText('zamknięte');
    await expect(page.locator('body')).not.toContainText('2026-01-01T');
    // Panel ostatnich naciśnięć zgodny z wierszami przycisków od pierwszego pobrania.
    await expect(page.locator('#ov-presses')).toContainText('Salon wejście');
    await expect(page.locator('#ov-presses')).not.toContainText('Brak wykrytych naciśnięć');
    await page.screenshot({ path: shotPath('screenshot-przeglad.png'), fullPage: true });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${BASE_URL}/#przeglad`);
    await expect(page.locator('[data-ov-circuit="r1_o03"] [data-ov-state]')).toHaveText('włączone', { timeout: 10000 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    const nameFits = await page.evaluate(() => {
      const el = document.querySelector('[data-ov-circuit="r1_o04"] .ov-name') as HTMLElement | null;
      return el ? el.scrollWidth <= el.clientWidth + 1 : false;
    });
    expect(nameFits).toBe(true);
    await page.screenshot({ path: shotPath('screenshot-przeglad-mobilny.png'), fullPage: true });
  });

  test('asystent AI i wdrożenie', async ({ page }) => {
    test.setTimeout(90000);
    await seedSample(page);
    await page.goto(`${BASE_URL}/#asystent`);
    await expect(page.locator('h1')).toContainText('Asystent AI', { timeout: 10000 });
    // Kontrolka pliku wygląda jak przycisk aplikacji i jest osiągalna z klawiatury.
    await expect(page.locator('.file-pick label[for="ai-image"]')).toContainText('Wybierz zdjęcie');
    await page.locator('#ai-image').focus();
    await expect(page.locator('#ai-image')).toBeFocused();
    await page.screenshot({ path: shotPath('screenshot-asystent.png'), fullPage: true });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${BASE_URL}/#asystent`);
    await expect(page.locator('h1')).toContainText('Asystent AI', { timeout: 10000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: shotPath('screenshot-asystent-mobilny.png'), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 720 });

    await page.goto(`${BASE_URL}/#wdrozenie`);
    await expect(page.locator('h1')).toContainText('Wdrożenie', { timeout: 10000 });
    await expect(page.getByRole('button', { name: 'Zrób wszystko' })).toBeVisible();
    await page.screenshot({ path: shotPath('screenshot-wdrozenie.png'), fullPage: true });
  });
});
