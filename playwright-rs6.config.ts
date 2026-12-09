import { defineConfig } from '@playwright/test';
export default defineConfig({ testDir: './tests/e2e/rubric', testMatch: 'rs6.harness.ts', timeout: 40 * 60_000, retries: 0, workers: 1, reporter: [['list']], use: { baseURL: process.env.RUBRIC_BASE_URL, headless: true, serviceWorkers: 'block' } });
