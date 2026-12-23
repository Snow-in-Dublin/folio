import { defineConfig, devices } from '@playwright/test'

// Needs the e2e web build (`pnpm --filter @folio/web build:e2e`, which `pnpm e2e` runs)
// and Chromium installed
// (`pnpm --filter @folio/web exec playwright install chromium`; set PLAYWRIGHT_BROWSERS_PATH
// to keep the browser somewhere else). Each test starts its own server on a free port with a
// temporary workspace and the mock AI backend, so tests can run side by side.
const executablePath = process.env['PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH']

export default defineConfig({
  testDir: 'e2e',
  testIgnore: ['**/screenshots.spec.ts'],
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  workers: process.env['CI'] ? 2 : 4,
  forbidOnly: process.env['CI'] !== undefined,
  reporter: 'list',
  outputDir: 'test-results',
  use: {
    ...devices['Desktop Chrome'],
    ...(executablePath ? { launchOptions: { executablePath, args: ['--no-sandbox'] } } : {}),
    viewport: { width: 1600, height: 960 },
    locale: 'zh-CN',
    colorScheme: 'dark',
    trace: 'retain-on-failure',
  },
})
