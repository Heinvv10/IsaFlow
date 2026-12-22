import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BANK_TRANSACTIONS_ROUTES, INVOICE_FORM_ROUTES, LIST_FILTER_ROUTES, MIGRATION_WIZARD_ROUTES, isSessionProblem, isWarm, shouldWarm, warmDevRoutes, warmUntilHealthy, type Answer, type WarmRoute,
} from '../../e2e/golden-paths/helpers/warmDevRoutes';
import { A11Y_SCREENS } from '../../e2e/golden-paths/helpers/a11yScreens';

const h = vi.hoisted(() => ({ get: vi.fn(), dispose: vi.fn(), annotations: [] as Array<{ type: string; description?: string }> }));
vi.mock('@playwright/test', () => ({
  request: { newContext: async () => ({ get: h.get, dispose: h.dispose }) },
  test: { setTimeout: vi.fn(), info: () => ({ project: { use: { baseURL: 'http://localhost:3200', storageState: 'state.json' } }, annotations: h.annotations }) },
}));

const HTML = 'text/html; charset=utf-8';
const JSON_CT = 'application/json';
const api: WarmRoute = { kind: 'api', path: '/api/x' };
const pg: WarmRoute = { kind: 'page', path: '/p' };
const a = (status: number, contentType = JSON_CT): Answer => ({ status, contentType });

describe('isWarm', () => {
  it('a page is warm only at 200', () => {
    expect(isWarm(pg, a(200, HTML))).toBe(true);
    for (const s of [404, 500, 302]) expect(isWarm(pg, a(s, HTML)), String(s)).toBe(false);
  });

  it("an API is warm on its own JSON answers (2xx, 4xx, the app's 500), never on HTML", () => {
    for (const s of [200, 400, 404, 405, 422]) expect(isWarm(api, a(s)), String(s)).toBe(true);
    expect(isWarm(api, a(500, JSON_CT))).toBe(true); // the app's own error envelope: the route compiled and ran
    expect(isWarm(api, a(500, HTML))).toBe(false); // z2's failure: next dev's error page
    expect(isWarm(api, a(502, HTML))).toBe(false);
    expect(isWarm(api, a(404, HTML))).toBe(false); // next's not-found page: a listed route that no longer exists is not 'warm'
    expect(isWarm(api, a(200, HTML))).toBe(false);
  });

  it('never accepts a redirect, 401 or 403: that is the session, not a compile', () => {
    for (const s of [301, 302, 307, 401, 403]) {
      expect(isWarm(api, a(s)), String(s)).toBe(false);
      expect(isSessionProblem(a(s)), String(s)).toBe(true);
    }
    expect(isSessionProblem(a(500, HTML))).toBe(false);
  });

  it('a route that names its status needs exactly that one', () => {
    const exact: WarmRoute = { kind: 'api', path: '/api/uc', status: 200 };
    expect(isWarm(exact, a(200))).toBe(true);
    expect(isWarm(exact, a(405))).toBe(false);
    expect(isWarm(exact, a(500, HTML))).toBe(false);
  });
});

describe('warmUntilHealthy', () => {
  const fast = { intervalMs: 1, perRouteMs: 500 };

  it('waits through the dev server\'s HTML 500 and a reset socket, then moves on', async () => {
    const answers: Array<Answer | Error> = [a(500, HTML), new Error('apiRequestContext.get: read ECONNRESET\nCall log: ...'), a(200)];
    let calls = 0;
    await warmUntilHealthy([api], async () => { const x = answers[calls++]!; if (x instanceof Error) throw x; return x; }, fast);
    expect(calls).toBe(3);
  });

  it('requests the routes one at a time, in order, and nothing else', async () => {
    const seen: string[] = [];
    let inFlight = 0; let overlap = false;
    await warmUntilHealthy([pg, api, { kind: 'page', path: '/q' }], async (p) => {
      if (++inFlight > 1) overlap = true;
      seen.push(p); await new Promise((r) => setTimeout(r, 2)); inFlight--;
      return p.startsWith('/api') ? a(200) : a(200, HTML);
    }, fast);
    expect(seen).toEqual(['/p', '/api/x', '/q']);
    expect(overlap).toBe(false);
  });

  it('fails naming the route and its last answer when it never turns healthy, instead of letting the spec meet the compile', async () => {
    await expect(warmUntilHealthy([pg, api], async (p) => (p === '/p' ? a(200, HTML) : a(500, HTML)), fast))
      .rejects.toThrow(/warm-up \/api\/x was not healthy within 500 ms: last answer 500 text\/html/);
  });

  it('one shared deadline: a stuck route names itself before the hook\'s own timeout, and a request is never given more than the budget left', async () => {
    const timeouts: number[] = [];
    const t0 = Date.now();
    await expect(warmUntilHealthy([pg, api, { kind: 'api', path: '/api/late' }], async (p, timeoutMs) => {
      timeouts.push(timeoutMs);
      return p === '/p' ? a(200, HTML) : a(500, HTML);
    }, { intervalMs: 5, perRouteMs: 60_000, totalMs: 300 })).rejects.toThrow(/warm-up \/api\/x was not healthy within 300 ms/);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(Math.max(...timeouts)).toBeLessThanOrEqual(60_000);
    expect(timeouts.slice(1).every((t) => t <= 1_000)).toBe(true); // the budget left, floored at 1 s
  });

  it('fails at once on a session problem, without waiting out the deadline', async () => {
    const t0 = Date.now();
    await expect(warmUntilHealthy([api], async () => a(401), { intervalMs: 1, perRouteMs: 60_000 })).rejects.toThrow(/golden session is not valid/);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });
});

describe('warmDevRoutes', () => {
  beforeEach(() => { h.get.mockReset(); h.annotations.length = 0; });
  const answer = (status: number, contentType = JSON_CT) => ({ status: () => status, headers: () => ({ 'content-type': contentType }) });

  it("logs and annotates the app's own JSON 5xx without failing, and says nothing about a 4xx or 2xx", async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      h.get.mockImplementation(async (p: string) => answer(p === '/api/x' ? 503 : p === '/api/post-only' ? 405 : 200));
      await warmDevRoutes([api, { kind: 'api', path: '/api/post-only' }, { kind: 'api', path: '/api/fine' }]);
      expect(h.annotations).toEqual([{ type: 'warm-up', description: '/api/x: 503' }]);
      expect(log.mock.calls).toEqual([['[warm-up] /api/x: 503 (not fatal)']]);
    } finally { log.mockRestore(); }
  });
});

describe('shouldWarm', () => {
  it('is off in the production verify (a production build has nothing to compile), on everywhere else', () => {
    expect(shouldWarm({ GOLDEN_SKIP_A11Y: '1' })).toBe(false);
    expect(shouldWarm({})).toBe(true);
    expect(shouldWarm({ GOLDEN_SKIP_A11Y: '0' })).toBe(true);
  });
});

describe('the routes each spec warms', () => {
  const dir = path.resolve(__dirname, '../../e2e/golden-paths');
  const apiPaths = (file: string): string[] => [...new Set([...readFileSync(path.join(dir, file), 'utf8').matchAll(/\/api\/accounting\/[a-zA-Z0-9/_-]+/g)].map((m) => m[0]))];
  const covered = (routes: readonly WarmRoute[]): Set<string> => new Set(routes.map((r) => r.path.split('?')[0]!));

  // TEXT GUARD (drift): a route the spec starts calling and the warm-up list does not know is a cold compile mid-test again.
  it('m-migration-wizard: every /api/accounting route the spec and its sandbox helper name is warmed', () => {
    const named = [...apiPaths('m-migration-wizard.spec.ts'), ...apiPaths('_migrationSandbox.ts')];
    expect(named.length).toBeGreaterThan(10);
    expect(named.filter((p) => !covered(MIGRATION_WIZARD_ROUTES).has(p))).toEqual([]);
    expect(covered(MIGRATION_WIZARD_ROUTES).has('/api/accounting/customers')).toBe(true); // Api.fixtureCustomer(), named in _api.ts
  });
  it('z2-invoice-autosave-send: every /api/accounting route the spec and its fixture name is warmed', () => {
    const named = [...apiPaths('z2-invoice-autosave-send.spec.ts'), ...apiPaths('_invoiceAutosaveFixture.ts')];
    expect(named.filter((p) => !covered(INVOICE_FORM_ROUTES).has(p))).toEqual([]);
  });
  it('the user-companies lookup that failed in #1835 must answer 200 before the spec starts', () => {
    for (const routes of [MIGRATION_WIZARD_ROUTES, INVOICE_FORM_ROUTES]) {
      expect(routes.find((r) => r.path === '/api/accounting/companies?action=user-companies')).toMatchObject({ kind: 'api', status: 200 });
    }
  });
  it('u-list-filter-dates: every API route its watchers name, and every page it opens, is warmed', () => {
    const src = readFileSync(path.join(dir, 'u-list-filter-dates.spec.ts'), 'utf8');
    const watched = [...src.matchAll(/watch\(page, \/(.+)\/\);/g)].map((m) => m[1]!.replace(/\\/g, '').replace(/\?$/, ''));
    expect(watched).toHaveLength(3);
    const pages = [...src.matchAll(/path: '(\/accounting\/[^']+)'/g)].map((m) => m[1]!);
    expect(pages).toHaveLength(3);
    const c = covered(LIST_FILTER_ROUTES);
    expect([...watched, ...pages].filter((p) => !c.has(p))).toEqual([]);
  });
  it('bank transactions: exactly the routes the page and its shell request, the page last; the a11y screen waits for nothing else', () => {
    // The whole list, so that dropping any one is red: one cold route holds up every other request of the page.
    expect(BANK_TRANSACTIONS_ROUTES.map((r) => r.path.split('?')[0])).toEqual([
      '/api/auth/me', '/api/auth/preferences', '/api/track/event', '/api/announcements/active', '/api/features/check',
      '/api/accounting/companies', '/api/accounting/my-permissions', '/api/accounting/notifications', '/api/accounting/page-visits',
      '/api/accounting/setup-guide', '/api/accounting/accounting-settings', '/api/accounting/bank-account-summaries',
      '/api/accounting/bank-transactions', '/api/accounting/chart-of-accounts', '/api/accounting/customers', '/api/accounting/suppliers-list',
      '/api/accounting/cost-centres', '/api/accounting/business-units', '/api/accounting/bank-relink-transfers', '/api/accounting/bank-auto-post',
      '/api/accounting/coding-metrics', '/api/accounting/bank-transfer-links', '/api/accounting/bank-bulk-accept', '/accounting/bank-transactions',
    ]);
    const screen = A11Y_SCREENS.find((s) => s.path === '/accounting/bank-transactions')!;
    expect(screen.responses!.length).toBeGreaterThan(4);
    // Each pattern is matched with a query, as the page sends it (some patterns require the "?").
    const asked = BANK_TRANSACTIONS_ROUTES.map((r) => `${r.path.split('?')[0]}?`);
    expect(screen.responses!.filter((re) => !asked.some((p) => re.test(p)))).toEqual([]);
  });
  // TEXT GUARD: the warm-up must be the statement right before the page is opened.
  it('n-a11y and z15 warm the bank-transactions routes inside the test, before the page is opened', () => {
    for (const [file, open] of [['n-a11y-main-screens.spec.ts', 'await openScreen(page, screen);'], ['z15-density.spec.ts', "await open(page, path, 'comfortable');"]] as const) {
      const src = readFileSync(path.join(dir, file), 'utf8');
      const warm = /^ +if \((?:screen\.)?path === '\/accounting\/bank-transactions'\) await warmDevRoutes\(BANK_TRANSACTIONS_ROUTES\);/m.exec(src);
      expect(warm, file).not.toBeNull();
      expect(src.slice(warm!.index + warm![0].length).split('\n')[1]!.trim(), file).toBe(open);
    }
  });
  // TEXT GUARD: the warm-up lifts the test's limit to 240 s, so z15's page load needs a limit of its own.
  it('z15 bounds its page load', () => {
    expect(readFileSync(path.join(dir, 'z15-density.spec.ts'), 'utf8')).toMatch(/^ {2}await page\.goto\(path, \{ waitUntil: 'domcontentloaded', timeout: 60_000 \}\);/m);
  });
  // TEXT GUARD: z11 saves an invoice, so the create API and the invoice's page must be compiled before /new is open.
  it('z11 warms the invoice routes in a top-level test.beforeAll', () => {
    expect(readFileSync(path.join(dir, 'z11-kit-select.spec.ts'), 'utf8')).toMatch(/^test\.beforeAll\(warmInvoiceRoutes\);$/m);
  });
  // TEXT GUARD: the call must be inside a top-level test.beforeAll (not a comment, not a test body).
  it('every spec calls warmDevRoutes with its list from a test.beforeAll', () => {
    const calls: Array<[string, string]> = [
      ['m-migration-wizard.spec.ts', 'MIGRATION_WIZARD_ROUTES'], ['z2-invoice-autosave-send.spec.ts', 'INVOICE_FORM_ROUTES'], ['u-list-filter-dates.spec.ts', 'LIST_FILTER_ROUTES'],
      ['z30-bank-bulk-accept.spec.ts', 'BANK_TRANSACTIONS_ROUTES'],
    ];
    for (const [file, list] of calls) {
      expect(readFileSync(path.join(dir, file), 'utf8'), file).toMatch(new RegExp(`^test\\.beforeAll\\(async \\(\\) => \\{ await warmDevRoutes\\(${list}\\); \\}\\);`, 'm'));
    }
  });
});
