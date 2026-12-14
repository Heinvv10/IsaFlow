/**
 * Golden-paths E2E config (A–Z fix programme, Phase 0).
 *
 * Runs the money-path suite in tests/e2e/golden-paths/. Dev and CI only (tests/e2e/helpers/devTarget.ts, enforced in
 * the global setup for EVERY project, whatever the switches), except a deploy run: scripts/verify-deploy.sh, started by
 * deploy.sh, restart-colours.sh or cutover.sh for one colour, which loads no dev-only spec and may name only
 * http://localhost:<that colour> (isDeployRun / assertGoldenTarget there). GOLDEN_SKIP_A11Y=1 alone is not one:
 *   BASE_URL=http://localhost:3200 (default — workspace dev server)
 *   BASE_URL=<the idle colour> (post-deploy verification, scripts/verify-deploy.sh: logs in as the dedicated verify user,
 *   whose only company is the hidden "Deploy Verification" company; without E2E_VERIFY_* it falls back to the Demo company)
 *
 * NOTE: never default to localhost:3101 — on velo-server that port is the
 * PRODUCTION next-server, not a dev instance.
 *
 * Specs are HTTP-only where possible (APIRequestContext) so the same suite
 * works in CI, against dev, and against production's Deploy Verification company. Serial workers: the specs
 * share that company's books.
 */
import path from 'node:path';
import { defineConfig } from '@playwright/test';
import { devOnlySpecPattern } from './tests/e2e/golden-paths/helpers/devOnlySpecs';
import { quarantineGrepInvert } from './tests/e2e/golden-paths/helpers/quarantine';
import { goldenEvidence } from './tests/e2e/golden-paths/helpers/goldenEvidence';

export default defineConfig({
  testDir: './tests/e2e/golden-paths',
  // scripts/verify-deploy.sh sets GOLDEN_SKIP_A11Y=1 for the post-deploy run against production, and Playwright then
  // never LOADS any spec whose first lines carry `// golden:dev-only` (see helpers/devOnlySpecs.ts); a --grep-invert
  // would still import it. A spec needs the marker if it uses axe, writes data or a sandbox company, measures timing
  // or layout shift, or depends on dev data. Production verify specs must be read-only and deterministic, because a
  // red run rolls the deploy back. Never edit a regex here: mark the spec.
  testMatch: '**/*.spec.ts',
  testIgnore: process.env.GOLDEN_SKIP_A11Y === '1' ? devOnlySpecPattern(path.join(__dirname, 'tests/e2e/golden-paths')) : undefined,
  // A test that flaked twice carries quarantined(<issue>) and is left out until fixed (helpers/quarantine.ts).
  grepInvert: quarantineGrepInvert(process.env),
  globalSetup: './tests/e2e/golden-paths/_global-setup.ts',
  timeout: 90_000,
  retries: 0,
  workers: 1,
  // CI also writes a JSON report (PLAYWRIGHT_JSON_OUTPUT_NAME) so the golden gate can name the red specs (golden-hosted/failed-specs.ts).
  reporter: process.env.PLAYWRIGHT_JSON_OUTPUT_NAME ? [['list'], ['json']] : [['list']],
  use: {
    baseURL: process.env.BASE_URL || 'http://localhost:3200',
    headless: true,
    storageState: 'tests/e2e/.auth/golden-session.json',
    ...goldenEvidence(), // traces and screenshots of red specs, hosted CI only (GOLDEN_EVIDENCE=1)
  },
});
