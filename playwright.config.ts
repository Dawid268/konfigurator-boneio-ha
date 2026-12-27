import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 1,
  workers: 1,
  reporter: 'list',
  timeout: 30000,
  use: {
    baseURL: 'http://localhost:8099',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    // Recording needs ffmpeg, which is often absent locally and used to fail
    // every test ("Executable doesn't exist ... ffmpeg"). Off by default;
    // opt in with E2E_VIDEO=1 (locally with ffmpeg, or in CI).
    video: process.env.E2E_VIDEO ? 'retain-on-failure' : 'off',
    // Locally there may be no downloaded Playwright browser; CI installs
    // Chromium (`npx playwright install --with-deps chromium`). To use a
    // system Chrome instead: PLAYWRIGHT_CHANNEL=chrome npx playwright test
    ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}),
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  // Real konfigurator backend (no HA token: ha=false) on an isolated
  // config/data dir. Tests stub Home Assistant in the browser via
  // page.route(...) where they need it.
  webServer: {
    command: 'mkdir -p /tmp/ks-e2e/esphome /tmp/ks-e2e/data && python -m app.server --config /tmp/ks-e2e --data /tmp/ks-e2e/data --host 127.0.0.1 --port 8099',
    cwd: './konfigurator',
    url: 'http://localhost:8099/api/status',
    reuseExistingServer: !process.env.CI,
    timeout: 30000,
  },
  outputDir: './test-results',
});
