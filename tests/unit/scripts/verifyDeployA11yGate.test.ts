/**
 * scripts/verify-deploy.sh runs the golden suite against PRODUCTION after a deploy, and a red run rolls the code
 * back. The a11y gate is a dev/CI gate (its baseline is keyed to dev data), so n-a11y-main-screens must not be part
 * of that run - and must not even be LOADED, or a missing @axe-core/playwright would break a deploy check.
 *
 * This runs the real script against a stub health endpoint and a stub `bun` that records the environment it was
 * given, then asks Playwright which tests that environment selects, with `@axe-core/playwright` made unresolvable
 * (a --require trap): loading the spec would crash the listing.
 */
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { devOnlySpecFiles } from '../../e2e/golden-paths/helpers/devOnlySpecs';
import { listenOnDevPort } from '../../helpers/devPortServer';

const GOLDEN_DIR = path.resolve(__dirname, '../../e2e/golden-paths');
const EXCLUDED = devOnlySpecFiles(GOLDEN_DIR).map((f) => f.replace('.spec.ts', ''));
/** Every spec carrying `// golden:dev-only`, sorted. A PR that adds a dev-only golden adds its line here. */
const DEV_ONLY_SPECS = [
  'n-a11y-main-screens',
  'o-theme-contrast',
  'o2-theme-behaviour',
  'o3-banner-titles',
  'q2-top-nav-axe',
  'r-command-palette',
  's-shell-cls-mobile',
  't-report-filter-dates',
  'v-budget-workspace-axe',
  'v-empty-states',
  'w-setup-checklist',
  'x-contrast-sweep',
  'y1-invoice-form-kit',
  'y2-bank-tx-naming',
  'y3-employee-create-kit',
  'y5-document-dates-sales',
  'y6-document-dates-rest',
  'y7-dashboard-aging-tie',
  'y8-purchase-forms-390',
  'y8b-supplier-invoice-lines-width',
  'z1-invoice-defaults',
  'z10-payslips',
  'z11-kit-select',
  'z12-bank-tx-selects',
  'z13-invoice-preview-unsaved',
  'z14-weekly-run',
  'z15-density',
  'z16-return-lifecycle',
  'z17-return-drill',
  'z18-explain',
  'z19-native-selects',
  'z2-invoice-autosave-send',
  'z20-budgets-three-way',
  'z20-comments',
  'z21-ask',
  'z24-payslip-email',
  'z25-employee-portal',
  'z26-salary-bank-file',
  'z27-filing-files',
  'z28-late-claims',
  'z29-pre-validation',
  'z2b-invoice-held-back',
  'z3-pnl-pdf',
  'z30-bank-bulk-accept',
  'z31-bank-tx-modal-a11y',
  'z32-bank-tx-layout',
  'z33-off-cycle-run',
  'z34-settings-dirty-state',
  'z35-mark-paid',
  'z36-cancel-regular-run',
  // Wave 7 EA1: the employee address card and the portal's read-only details; it writes an employee's address.
  'z37-employee-address',
  'z38-portal-payslip-periods',
  'z39-date-warning-clear',
  'z39-garnishee-creditor-bank',
  'z4-employee-pay-on-create',
  // Wave 7 EA2: the bank-details "Account held by" select (3246); it writes an employee in its own sandbox.
  'z40-bank-holder-relationship',
  'z5-employee-bank-details',
  'z6-payrun-review-grid',
  'z7-undo-drawers',
  'z8-budget-tracking',
  'z9-employee-readiness',
];
const PREFIX = ['s2-shell', 'q-top-nav', 'm-migration'];

let server: Server | null = null;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

/** What verify-deploy.sh handed the golden step: its arguments and the one variable the config reads. */
async function goldenStep(extra: Record<string, string> = {}): Promise<{
  code: number | null; args: string[]; skipA11y: string; deploy: string[]; out: string;
}> {
  // Answers step 1b as a healthy colour does: logged-out pages redirect to a relative /login.
  server = createServer((req, res) => {
    if (req.url !== '/api/health' && !req.headers.cookie) { res.statusCode = 307; res.setHeader('Location', '/login'); }
    else res.statusCode = 200;
    res.end('ok');
  });
  const port = await listenOnDevPort(server);

  const dir = mkdtempSync(path.join(tmpdir(), 'verify-deploy-'));
  const seen = path.join(dir, 'step.txt');
  const bun = path.join(dir, 'bun');
  writeFileSync(bun, `#!/bin/bash\nif [[ "$*" == *test:e2e:golden* ]]; then { printf 'GOLDEN_SKIP_A11Y=%s\\n' "\${GOLDEN_SKIP_A11Y-<unset>}"; printf '%s\\n' "$@"; printf 'POST_DEPLOY=%s\\n' "\${GOLDEN_POST_DEPLOY-<unset>}"; printf 'DEPLOY_PORT=%s\\n' "\${GOLDEN_DEPLOY_PORT-<unset>}"; printf 'DEPLOY_RUN=%s\\n' "\${GOLDEN_DEPLOY_RUN-<unset>}"; } > "${seen}"; fi\nexit 0\n`);
  chmodSync(bun, 0o755);

  const env = { ...process.env, BUN: bun, VERIFY_SKIP_INTEGRITY: '1', E2E_ADMIN_EMAIL: 'e@x', E2E_ADMIN_PASSWORD: 'p' } as Record<string, string | undefined>;
  delete env.GOLDEN_SKIP_A11Y;
  delete env.GOLDEN_POST_DEPLOY;
  delete env.VERIFY_COLOUR_PORT;
  delete env.VERIFY_DEPLOY_RUN;
  Object.assign(env, extra);
  const child = spawn('bash', ['scripts/verify-deploy.sh', `http://localhost:${port}`], { env });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const code = await new Promise<number | null>((r) => child.on('close', r));
  const lines = readFileSync(seen, 'utf8').split('\n').filter(Boolean);
  return { code, skipA11y: lines[0]!.replace('GOLDEN_SKIP_A11Y=', ''), args: lines.slice(lines.indexOf('test:e2e:golden') + 1, -3), deploy: lines.slice(-3), out };
}

/** A --require module that makes `@axe-core/playwright` fail to resolve, exactly as a missing package would. */
function axeTrap(): string {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'axe-trap-')), 'trap.js');
  writeFileSync(file, `const M = require('module'); const orig = M._resolveFilename;
M._resolveFilename = function (request, ...rest) { if (request === '@axe-core/playwright') throw new Error("TRAP: Cannot find module '@axe-core/playwright'"); return orig.call(this, request, ...rest); };\n`);
  return file;
}

function listTests(env: Record<string, string>, args: string[] = []): string[] {
  const out = execFileSync('npx', ['playwright', 'test', '--list', '--config', 'playwright-golden.config.ts', ...args], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env, NODE_OPTIONS: `--require ${axeTrap()}` },
  });
  return out.split('\n').filter((l) => /\.spec\.ts:\d+:\d+/.test(l));
}

describe('verify-deploy.sh and the a11y gate', () => {
  it('runs the golden suite with the a11y spec ignored: not listed, not even loaded (axe unresolvable), the rest still listed', async () => {
    const r = await goldenStep();
    expect(r.out).toContain('OK: golden paths green');
    expect(r.code).toBe(0);
    expect(r.skipA11y).toBe('1');
    const tests = listTests({ GOLDEN_SKIP_A11Y: r.skipA11y }, r.args); // throws if the spec were loaded
    // Three independent views must agree: this list (edited on purpose), a grep of the marker, and devOnlySpecFiles. A spec
    // that loses its marker, or one that gains it, fails until the list is edited: a floor or a count nets out.
    const marked = execFileSync('grep', ['-rlx', '--include=*.spec.ts', '// golden:dev-only', '--', GOLDEN_DIR], { encoding: 'utf8' })
      .split('\n').filter(Boolean).map((f) => path.relative(GOLDEN_DIR, f).replace('.spec.ts', '')).sort();
    expect(marked).toEqual(DEV_ONLY_SPECS);
    expect([...EXCLUDED].sort()).toEqual(DEV_ONLY_SPECS);
    expect(tests.filter((l) => EXCLUDED.some((n) => l.includes(`${n}.spec.ts`)))).toEqual([]);
    expect(tests.length).toBeGreaterThanOrEqual(10); // one file left out, not the suite
    for (const p of PREFIX) expect(tests.some((l) => l.includes(p))).toBe(true);
  }, 90_000);

  it('without a caller it passes no port or marker to a dev server, whatever the shell still holds', async () => {
    const r = await goldenStep({ GOLDEN_DEPLOY_PORT: '3111', GOLDEN_DEPLOY_RUN: 'left-over', VERIFY_COLOUR_PORT: '3112', VERIFY_DEPLOY_RUN: 'x' });
    expect(r.deploy).toEqual(['POST_DEPLOY=1', 'DEPLOY_PORT=', 'DEPLOY_RUN=']);
  }, 90_000);

  describe('a production colour (a fake curl and bun: nothing is sent to any server)', () => {
    /** Runs the real script with a `curl` that answers like a healthy colour and records its calls, and a recording `bun`. */
    async function against(url: string, extra: Record<string, string> = {}): Promise<{ code: number | null; out: string; curls: number; golden: string[] }> {
      const dir = mkdtempSync(path.join(tmpdir(), 'verify-colour-'));
      const curlLog = path.join(dir, 'curl.log');
      const seen = path.join(dir, 'golden.txt');
      const curl = path.join(dir, 'curl');
      writeFileSync(curl, `#!/bin/bash\necho "$*" >> "${curlLog}"\ncase " $* " in *" -D "*) printf 'Location: /login\\r\\n';; *" -w "*) printf '200';; esac\nexit 0\n`);
      const bun = path.join(dir, 'bun');
      writeFileSync(bun, `#!/bin/bash\nif [[ "$*" == *test:e2e:golden* ]]; then { printf 'POST_DEPLOY=%s\\n' "\${GOLDEN_POST_DEPLOY-<unset>}"; printf 'DEPLOY_PORT=%s\\n' "\${GOLDEN_DEPLOY_PORT-<unset>}"; printf 'DEPLOY_RUN=%s\\n' "\${GOLDEN_DEPLOY_RUN-<unset>}"; } > "${seen}"; fi\nexit 0\n`);
      for (const f of [curl, bun]) chmodSync(f, 0o755);
      writeFileSync(curlLog, '');
      const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, BUN: bun, VERIFY_SKIP_INTEGRITY: '1', VERIFY_CREDS_FILE: path.join(dir, 'none.env'), E2E_ADMIN_EMAIL: 'e@x', E2E_ADMIN_PASSWORD: 'p' } as Record<string, string | undefined>;
      for (const k of ['GOLDEN_SKIP_A11Y', 'GOLDEN_POST_DEPLOY', 'GOLDEN_DEPLOY_PORT', 'GOLDEN_DEPLOY_RUN', 'VERIFY_COLOUR_PORT', 'VERIFY_DEPLOY_RUN']) delete env[k];
      Object.assign(env, extra);
      const child = spawn('bash', ['scripts/verify-deploy.sh', url], { env });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { out += d; });
      const code = await new Promise<number | null>((r) => child.on('close', r));
      const curls = readFileSync(curlLog, 'utf8').split('\n').filter(Boolean).length;
      let golden: string[] = [];
      try { golden = readFileSync(seen, 'utf8').split('\n').filter(Boolean); } catch { /* the suite never ran */ }
      return { code, out, curls, golden };
    }

    it.each(['3111', '3112'])('hands the golden setup the switch, the colour port and the run marker its caller set (%s)', async (port) => {
      const r = await against(`http://localhost:${port}`, { VERIFY_COLOUR_PORT: port, VERIFY_DEPLOY_RUN: 'deploy:abc123' });
      expect(r.out).toContain('OK: golden paths green');
      expect(r.code).toBe(0);
      expect(r.golden).toEqual(['POST_DEPLOY=1', `DEPLOY_PORT=${port}`, 'DEPLOY_RUN=deploy:abc123']);
    }, 90_000);

    it.each([
      ['a colour with no caller', 'http://localhost:3111', {}],
      ['a colour with only the port', 'http://localhost:3112', { VERIFY_COLOUR_PORT: '3112' }],
      ['a colour with only the marker', 'http://localhost:3111', { VERIFY_DEPLOY_RUN: 'manual' }],
      ['a colour named by the other colour\'s run', 'http://localhost:3112', { VERIFY_COLOUR_PORT: '3111', VERIFY_DEPLOY_RUN: 'deploy:x' }],
      ['a leftover GOLDEN_ pair does not count', 'http://localhost:3111', { GOLDEN_DEPLOY_PORT: '3111', GOLDEN_DEPLOY_RUN: 'left-over' }],
      ['nginx 3101', 'http://localhost:3101', { VERIFY_COLOUR_PORT: '3101', VERIFY_DEPLOY_RUN: 'x' }],
      ['an IP', 'http://127.0.0.1:3111', { VERIFY_COLOUR_PORT: '3111', VERIFY_DEPLOY_RUN: 'x' }],
      ['no port (80)', 'http://localhost', { VERIFY_COLOUR_PORT: '3111', VERIFY_DEPLOY_RUN: 'x' }],
      ['https', 'https://localhost:3111', { VERIFY_COLOUR_PORT: '3111', VERIFY_DEPLOY_RUN: 'x' }],
      ['a trailing path', 'http://localhost:3111/', { VERIFY_COLOUR_PORT: '3111', VERIFY_DEPLOY_RUN: 'x' }],
      ['a look-alike host', 'http://localhost:3111@example.invalid', { VERIFY_COLOUR_PORT: '3111', VERIFY_DEPLOY_RUN: 'x' }],
      ['the public host', 'https://app.isaflow.co.za', { VERIFY_COLOUR_PORT: '3111', VERIFY_DEPLOY_RUN: 'x' }],
      ['a port outside dev', 'http://localhost:3800', {}],
      ['a port below dev', 'http://localhost:3199', {}],
    ] as Array<[string, string, Record<string, string>]>)('refuses %s before any request or login', async (_name, url, extra) => {
      const r = await against(url, extra);
      expect(r.code).toBe(1);
      expect(r.out).toContain('FAIL:');
      expect(r.curls).toBe(0);
      expect(r.golden).toEqual([]);
      expect(r.out).not.toContain('Health check');
    }, 90_000);
  });

  it('control: without the variable the spec IS loaded, and with axe unresolvable that crashes the listing', () => {
    expect(() => listTests({ GOLDEN_SKIP_A11Y: '' })).toThrow(/TRAP: Cannot find module '@axe-core\/playwright'/);
  }, 90_000);

  it('the marker decides: a marked spec in a copied suite is not listed, an unmarked one is, and neither is loaded when ignored', () => {
    const dir = mkdtempSync(path.join(path.resolve(__dirname, '../../..'), '.golden-marker-')); // inside the repo so @playwright/test resolves
    const spec = (title: string, marker: boolean) =>
      `${marker ? '// golden:dev-only\n' : ''}import { test } from '@playwright/test';\ntest('${title}', () => {});\n`;
    writeFileSync(path.join(dir, 'zz-marked.spec.ts'), spec('marked', true));
    writeFileSync(path.join(dir, 'zz-plain.spec.ts'), spec('plain', false));
    const cfg = path.join(dir, 'cfg.ts');
    writeFileSync(cfg, `import { defineConfig } from '@playwright/test';\nimport { devOnlySpecPattern } from ${JSON.stringify(path.join(GOLDEN_DIR, 'helpers/devOnlySpecs.ts'))};\n` +
      `export default defineConfig({ testDir: ${JSON.stringify(dir)}, testIgnore: devOnlySpecPattern(${JSON.stringify(dir)}) });\n`);
    let out: string;
    try {
      out = execFileSync('npx', ['playwright', 'test', '--list', '--config', cfg], { encoding: 'utf8', timeout: 60_000 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(out).toContain('zz-plain.spec.ts');
    expect(out).not.toContain('zz-marked.spec.ts');
  }, 90_000);
});
