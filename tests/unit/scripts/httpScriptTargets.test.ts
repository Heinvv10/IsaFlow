/**
 * The two plain-HTTP scripts that sign in and write (qa-http-walkthrough, pentest-admin) reach a dev server only.
 * `fetch` is replaced in every test, so nothing here touches a server even when the guard is broken.
 */
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../scripts/_qa', async (original) => ({
  ...(await original<typeof import('../../../scripts/_qa')>()),
  loadDotenvLocal: vi.fn(), // never the machine's own .env.local
}));

import { loadDotenvLocal } from '../../../scripts/_qa';
import { main as walkthrough, walkthroughBaseUrl } from '../../../scripts/qa-http-walkthrough';
import { main as pentest, pentestBaseUrl } from '../../../scripts/pentest-admin';
import { get, patch, post, runT01, runT02, runT03, runT04 } from '../../../scripts/pentest-admin-tests';
import { runT05, runT06, runT07, runT08, runT09 } from '../../../scripts/pentest-admin-suites';
import { authAndSwitchCompany, HttpClient } from '../../../scripts/qa-http/client';
import { HttpFindings } from '../../../scripts/qa-http/types';
import {
  journeyApprovalsFilter, journeyPaymentValidation, journeyPracticeUsers, journeyWorkItems,
} from '../../../scripts/qa-http/journeys';

const REFUSED = [
  'https://isaflow.co.za', 'https://www.isaflow.co.za', 'https://app.isaflow.co.za', 'https://admin.isaflow.co.za',
  'http://admin.isaflow.co.za:3200', 'https://ADMIN.isaflow.co.za.',
  'http://localhost', 'https://localhost',
  ...['localhost', '127.0.0.1', '[::1]'].flatMap((h) => [80, 443, 3101, 3111, 3112].map((p) => `http://${h}:${p}`)),
  'http://localhost:3199', 'http://localhost:3800', 'http://100.96.203.105:3200', 'http://localhost:3200@app.isaflow.co.za',
  'localhost:3200', 'not a url', '',
];
const GUARD = /dev-target guard/;
const DEFAULT = 'http://localhost:3200';

const fetchMock = vi.fn<typeof fetch>();
const argv = process.argv;

beforeEach(() => {
  fetchMock.mockReset().mockRejectedValue(new Error('no network in this test'));
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`exit ${code}`); });
  for (const name of ['QA_ADMIN_EMAIL', 'QA_ADMIN_PASSWORD', 'COMPANY_ID_ISADEMO2', 'ADMIN_JWT', 'REGULAR_JWT', 'KNOWN_COMPANY_ID', 'KNOWN_USER_ID']) {
    vi.stubEnv(name, 'x');
  }
  vi.stubEnv('QA_BASE_URL', undefined);
  vi.stubEnv('PENTEST_BASE_URL', undefined);
  process.argv = ['node', 'test'];
});

afterEach(() => {
  process.argv = argv;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('target address', () => {
  it.each(REFUSED)('refuses %j', (url) => {
    expect(() => walkthroughBaseUrl({ QA_BASE_URL: url })).toThrow(GUARD);
    expect(() => pentestBaseUrl([], { PENTEST_BASE_URL: url })).toThrow(GUARD);
    expect(() => pentestBaseUrl(['--base-url', url], {})).toThrow(GUARD);
  });

  it.each(['http://localhost:3200', 'http://localhost:3457', 'http://127.0.0.1:3799'])('accepts %s', (url) => {
    expect(walkthroughBaseUrl({ QA_BASE_URL: url })).toBe(url);
    expect(pentestBaseUrl([], { PENTEST_BASE_URL: url })).toBe(url);
    expect(pentestBaseUrl(['--base-url', url], {})).toBe(url);
  });

  it.each(['http://localhost:3200/', 'http://127.0.0.1:3799/'])('returns %s without its trailing slash', (url) => {
    const origin = url.slice(0, -1);
    expect(walkthroughBaseUrl({ QA_BASE_URL: url })).toBe(origin);
    expect(pentestBaseUrl([], { PENTEST_BASE_URL: url })).toBe(origin);
    expect(pentestBaseUrl(['--base-url', url], {})).toBe(origin);
  });

  it.each([
    ...['/fixture', '/fixture/', '//', '/fixture?x=1', '?x=1', '/?x=1', '/?', '?', '#top', '/#top', '/#', '#'].map((s) => DEFAULT + s),
    ...['/app/..', '/.', '/..', '/./', '/%2e%2e', '\\', '/\\', '\\app\\..', ' ', '/ ', '\n', '\t', '/\u0000'].map((s) => DEFAULT + s),
    ` ${DEFAULT}`, `\t${DEFAULT}`, 'http://local\thost:3200', 'http://localhost:32\n00',
    'http://@localhost:3200', 'http://:@localhost:3200', 'http://user:pw@localhost:3200',
    'http:localhost:3200', 'http:/localhost:3200', 'http:///localhost:3200', 'http:\\\\localhost:3200',
    'http://local%68ost:3200', 'http://0x7f.1:3200', 'http://localhost:03200', `${DEFAULT},http://localhost:3300`,
  ])('refuses %j, which is not a bare origin', (url) => {
    expect(() => walkthroughBaseUrl({ QA_BASE_URL: url })).toThrow(GUARD);
    expect(() => pentestBaseUrl([], { PENTEST_BASE_URL: url })).toThrow(GUARD);
    expect(() => pentestBaseUrl(['--base-url', url], {})).toThrow(GUARD);
  });

  it('defaults to the dev server', () => {
    expect(walkthroughBaseUrl({})).toBe(DEFAULT);
    expect(pentestBaseUrl([], {})).toBe(DEFAULT);
  });

  it('judges --base-url, not the env value it overrides', () => {
    expect(() => pentestBaseUrl(['--base-url', 'https://admin.isaflow.co.za'], { PENTEST_BASE_URL: DEFAULT })).toThrow(GUARD);
  });
});

describe.each([
  { name: 'qa-http-walkthrough', main: walkthrough, key: 'QA_BASE_URL' },
  { name: 'pentest-admin', main: pentest, key: 'PENTEST_BASE_URL' },
])('$name run', ({ main, key }) => {
  it.each(['https://admin.isaflow.co.za', 'https://app.isaflow.co.za', 'http://localhost:3101', 'http://localhost:3111'])(
    'refuses %s before any request', async (url) => {
      vi.stubEnv(key, url);
      await expect(main()).rejects.toThrow(GUARD);
      expect(fetchMock).not.toHaveBeenCalled();
    });

  it('stops before the login or any write when the dev server is not on a dev database', async () => {
    fetchMock.mockImplementation(async () => Response.json({ testDatabase: false }));
    await expect(main()).rejects.toThrow(/does not report a dev or CI database/);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([`${DEFAULT}/api/health/test-database`]);
  });

  it.each([404, 500, 503])('sends nothing more when the server says yes with HTTP %i', async (status) => {
    fetchMock.mockImplementation(async () => Response.json({ testDatabase: true }, { status }));
    await expect(main()).rejects.toThrow(`successfully (HTTP ${status})`);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([`${DEFAULT}/api/health/test-database`]);
  });

  it('refuses a server that answers no JSON without quoting its body', async () => {
    const printed = (['log', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    fetchMock.mockImplementation(async () => new Response('SENTINEL'));
    const error: unknown = await main().catch((e: unknown) => e);
    // inspect() is what the entry points' console.error(e) prints: message, stack and cause.
    expect(inspect(error)).toContain(`the server at ${DEFAULT} did not answer /api/health/test-database with readable JSON`);
    expect(inspect(error)).not.toContain('SENTINEL');
    expect(inspect(printed.map((p) => p.mock.calls), { depth: null })).not.toContain('SENTINEL');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('a target selection that cannot be read stops the run before any request', () => {
  it.each([
    { args: ['--base-url'], why: /--base-url needs a value/ },
    { args: ['--base-url', '--admin-jwt', 'x'], why: /--base-url needs a value/ },
    { args: ['--admin-jwt', '--base-url', DEFAULT], why: /--admin-jwt needs a value/ },
    { args: ['--base-url', ''], why: GUARD },
    { args: ['--base-url', DEFAULT, '--base-url', 'http://localhost:3300'], why: /more than once/ },
    { args: [`--base-url=${DEFAULT}`], why: /argument 1 is not one of/ },
    { args: ['--baseurl', DEFAULT], why: /argument 1 is not one of/ },
    { args: ['--user-id', 'x', DEFAULT], why: /argument 3 is not one of/ },
  ])('pentest-admin $args', async ({ args, why }) => {
    vi.stubEnv('PENTEST_BASE_URL', DEFAULT); // the fallback a dropped flag would reach
    process.argv = ['node', 'test', ...args];
    await expect(pentest()).rejects.toThrow(why);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('pentest-admin does not print a token it cannot place', async () => {
    process.argv = ['node', 'test', '--admin-jwt=secret-token'];
    await expect(pentest()).rejects.toThrow(/^(?!.*secret-token)/);
  });

  it('pentest-admin, empty PENTEST_BASE_URL', async () => {
    vi.stubEnv('PENTEST_BASE_URL', '');
    await expect(pentest()).rejects.toThrow(GUARD);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('qa-http-walkthrough, empty QA_BASE_URL, even when .env.local would fill it', async () => {
    vi.stubEnv('QA_BASE_URL', '');
    vi.mocked(loadDotenvLocal).mockImplementationOnce(() => { process.env.QA_BASE_URL ||= DEFAULT; });
    await expect(walkthrough()).rejects.toThrow(GUARD);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.mocked(loadDotenvLocal).mockReset(); // the once-implementation was never used
  });

  it('qa-http-walkthrough, any argument', async () => {
    process.argv = ['node', 'test', '--base-url', 'http://localhost:3300'];
    await expect(walkthrough()).rejects.toThrow(/takes no arguments/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

it('the pentest never follows a redirect off the dev server', async () => {
  fetchMock.mockImplementation(async () => new Response(null, { status: 204 }));
  await get(DEFAULT, '/x');
  await post(DEFAULT, '/x', {});
  await patch(DEFAULT, '/x', {});
  expect(fetchMock.mock.calls.map(([, init]) => init?.redirect)).toEqual(['manual', 'manual', 'manual']);
});

describe('a redirect is never a pass', () => {
  const jwt = `h.${Buffer.from('{}').toString('base64url')}.s`;
  const cfg = { baseUrl: DEFAULT, adminJwt: jwt, regularJwt: jwt, companyId: 'c', userId: 'u' };
  const redirect = (status = 307) => new Response(null, { status, headers: { location: 'https://app.isaflow.co.za/login' } });

  it.each([301, 302, 303, 307, 308])('the pentest helpers throw on HTTP %i', async (status) => {
    fetchMock.mockImplementation(async () => redirect(status));
    for (const send of [() => get(DEFAULT, '/x'), () => post(DEFAULT, '/x', {}), () => patch(DEFAULT, '/x', {})]) {
      await expect(send()).rejects.toThrow(`HTTP ${status} redirect to https://app.isaflow.co.za;`);
    }
  });

  it.each([
    { run: runT01, count: 16 }, { run: runT02, count: 16 }, { run: runT03, count: 7 }, { run: runT04, count: 5 },
    { run: runT05, count: 1 }, { run: runT06, count: 2 }, { run: runT07, count: 3 }, { run: runT08, count: 5 },
    { run: runT09, count: 1 },
  ])('$run.name records every redirected check as ERROR', async ({ run, count }) => {
    fetchMock.mockImplementation(async () => redirect());
    const cases = await run(cfg);
    expect(cases.map((c) => c.result)).toEqual(Array(count).fill('ERROR'));
    for (const c of cases) expect(c.detail).toContain('HTTP 307 redirect');
  });

  it('T-05 does not pass when only the PATCH is redirected', async () => {
    fetchMock.mockImplementation(async (_url, init) => (init?.method === 'PATCH' ? redirect() : Response.json({ data: {} })));
    expect((await runT05(cfg))[0]?.result).toBe('ERROR');
  });

  it('T-05 still passes when the schema answers 400', async () => {
    fetchMock.mockImplementation(async (_url, init) => Response.json({ data: {} }, { status: init?.method === 'PATCH' ? 400 : 200 }));
    expect((await runT05(cfg))[0]?.result).toBe('PASS');
  });

  it('T-06 keeps an earlier failure when a later check is redirected', async () => {
    fetchMock.mockImplementationOnce(async () => Response.json({ data: { role: 'super_admin' } }));
    fetchMock.mockImplementation(async () => redirect());
    expect((await runT06(cfg)).map((c) => c.result)).toEqual(['FAIL', 'ERROR']);
  });

  it('T-09 does not pass on a 429 when other requests were redirected', async () => {
    fetchMock.mockImplementationOnce(async () => new Response(null, { status: 429 }));
    fetchMock.mockImplementation(async () => redirect());
    expect((await runT09(cfg))[0]?.result).toBe('ERROR');
  });

  it('the pentest exits 1 when its only problem is a redirected check', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    fetchMock.mockImplementation(async (url, init) => {
      const path = String(url);
      if (path.endsWith('/api/health/test-database')) return Response.json({ testDatabase: true });
      if (path.endsWith('/api/admin/alert-settings') && init?.method === 'PATCH') return redirect();
      if (path.endsWith('/bulk-action') && init?.headers && 'X-Admin-Request' in init.headers) return new Response(null, { status: 400 });
      if (path.endsWith('/api/admin/health') && init?.headers && 'X-Admin-Request' in init.headers) return new Response(null, { status: 429 });
      return new Response(null, { status: 401 });
    });
    vi.stubEnv('REGULAR_JWT', jwt);
    // Its own port: assertDevServer remembers a confirmed server, and the refusal tests need DEFAULT unconfirmed.
    vi.stubEnv('PENTEST_BASE_URL', 'http://localhost:3299/');
    await expect(pentest()).rejects.toThrow('exit 1');
    expect(log.mock.calls.flat().join('\n')).toContain('0 failed, 1 inconclusive (error)');
    expect(fetchMock.mock.calls.filter(([url]) => !String(url).startsWith('http://localhost:3299/api/'))).toEqual([]);
  });

  it('the walkthrough records no pass, and does not follow the redirect', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    fetchMock.mockImplementation(async () => redirect());
    const client = new HttpClient(DEFAULT);
    const findings = new HttpFindings();
    for (const journey of [journeyWorkItems, journeyPracticeUsers, journeyPaymentValidation, journeyApprovalsFilter]) {
      await journey(client, findings);
    }
    expect(findings.all().map((f) => f.verdict)).toEqual(['FAIL', 'FAIL', 'BLOCKED', 'FAIL']);
    expect(fetchMock.mock.calls.every(([, init]) => init?.redirect === 'manual')).toBe(true);
  });
});

describe('no secret reaches the output', () => {
  const cfg = { baseUrl: DEFAULT, adminJwt: 'JWTSECRET', regularJwt: 'JWTSECRET', companyId: 'c', userId: 'u' };
  const redirectTo = (location: string) => async () => new Response(`Redirecting to ${location}`, { status: 302, headers: { location } });

  it.each([
    { location: 'https://user:SECRET@auth.example.com:8443/SECRET?code=SECRET#frag', shown: 'redirect to https://auth.example.com:8443;' },
    { location: '/callback?code=SECRET#frag', shown: `redirect to ${DEFAULT};` },
    { location: 'http://[SECRET?code=SECRET#frag', shown: 'redirect to (unreadable location);' },
    { location: 'isaflow://callback?code=SECRET#frag', shown: 'redirect to (location withheld);' },
  ])('a redirect to $location is reported by origin only', async ({ location, shown }) => {
    fetchMock.mockImplementation(redirectTo(location));
    for (const c of [...await runT01(cfg), ...await runT03(cfg)]) {
      expect(c.detail).toContain('HTTP 302');
      expect(c.detail).toContain(shown);
      expect(c.detail).not.toMatch(/SECRET|frag|[?#]/);
    }
  });

  it('the pentest prints no request query when the request is answered', async () => {
    fetchMock.mockImplementation(async () => Response.json({ data: [] }));
    for (const c of await runT03(cfg)) expect(c.detail).toMatch(/^path=[^?#]+ → HTTP 200, rows=0$/);
  });

  it('a header fetch refuses is not quoted', async () => {
    fetchMock.mockImplementation(async (_url, init) => { new Headers(init?.headers); throw new Error('header was accepted'); });
    const [first] = await runT02({ ...cfg, regularJwt: 'JWT\nSECRET' });
    expect(first?.detail).toBe(`Error: GET ${DEFAULT}/api/admin/dashboard-stats → request failed (TypeError)`);
    const client = new HttpClient(DEFAULT);
    client.jar.set('isaflow_auth', 'JWT\nSECRET');
    await expect(client.request('GET', '/x?code=SECRET')).rejects.toThrow(`GET ${DEFAULT}/x → request failed (TypeError)`);
  });

  it('the walkthrough keeps redirect destinations and session cookies out of its findings', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    fetchMock.mockImplementation(async () => new Response('/login?code=SECRET#frag', {
      status: 307, headers: { location: '/login?code=SECRET#frag', 'set-cookie': 'isaflow_auth=SECRET' },
    }));
    const findings = new HttpFindings();
    await journeyWorkItems(new HttpClient(DEFAULT), findings);
    expect(findings.all()).toHaveLength(1);
    expect(JSON.stringify(findings.all())).not.toMatch(/SECRET|frag|setCookies/);
  });

  it('a failed walkthrough login prints the status, not the credentials or the response', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fetchMock.mockImplementation(async () => Response.json({ token: 'SECRET' }, { status: 401 }));
    await expect(authAndSwitchCompany(new HttpClient(DEFAULT), 'SECRET@example.com', 'SECRET', 'c')).rejects.toThrow('exit 1');
    expect(error.mock.calls).toEqual([['[auth] login failed: HTTP 401']]);
    expect(JSON.stringify(log.mock.calls)).not.toContain('SECRET');
  });
});
