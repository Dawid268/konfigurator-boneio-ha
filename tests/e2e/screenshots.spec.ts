import { test } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const BASE_URL = 'http://localhost:8099';
const SHOT_DIR = process.env.E2E_SCREENSHOT_DIR || '/home/dawid/Projekty/konfigurator-boneio-ha-ember-work/screens';
function shotPath(name: string): string {
  try { mkdirSync(SHOT_DIR, { recursive: true }); return `${SHOT_DIR}/${name}`; }
  catch { const fb = 'test-results/screens'; mkdirSync(fb, { recursive: true }); return `${fb}/${name}`; }
}

test.describe('Screenshots dla dokumentacji', () => {
  test('zrzut ekranu - Start', async ({ page }) => {
    // Clear project first to show Start tab properly
    await page.request.delete(`${BASE_URL}/api/project`).catch(() => {});
    await page.goto(BASE_URL);
    await page.click('text=Start');
    await page.waitForTimeout(1000);
    await page.screenshot({ path: shotPath('screenshot-start.png'), fullPage: true });
  });

  test('zrzut ekranu - Rozdzielnica', async ({ page }) => {
    await page.goto(BASE_URL);
    await page.click('text=Rozdzielnica');
    await page.waitForTimeout(500);
    await page.screenshot({ path: shotPath('screenshot-rozdzielnica.png'), fullPage: true });
  });

  test('zrzut ekranu - Przyciski', async ({ page }) => {
    await page.goto(BASE_URL);
    await page.click('text=Przyciski');
    await page.waitForTimeout(500);
    await page.screenshot({ path: shotPath('screenshot-przyciski.png'), fullPage: true });
  });

  test('zrzut ekranu - Pokoje', async ({ page }) => {
    await page.goto(BASE_URL);
    await page.click('text=Pokoje');
    await page.waitForTimeout(500);
    await page.screenshot({ path: shotPath('screenshot-pokoje.png'), fullPage: true });
  });

  test('zrzut ekranu - Wdrożenie', async ({ page }) => {
    await page.goto(BASE_URL);
    await page.click('text=Wdrożenie');
    await page.waitForTimeout(500);
    await page.screenshot({ path: shotPath('screenshot-wdrozenie.png'), fullPage: true });
  });
});
