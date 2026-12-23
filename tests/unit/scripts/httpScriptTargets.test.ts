/**
 * The two plain-HTTP scripts that sign in and write (qa-http-walkthrough, pentest-admin) reach a dev server only.
 * `fetch` is replaced in every test, so nothing here touches a server even when the guard is broken.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../scripts/_qa', async (original) => ({
  ...(await original<typeof import('../../../scripts/_qa')>()),
  loadDotenvLocal: vi.fn(), // never the machine's own .env.local
}));

import { main as walkthrough, walkthroughBaseUrl } from '../../../scripts/qa-http-walkthrough';
import { main as pentest, pentestBaseUrl } from '../../../scripts/pentest-admin';
import { get, patch, post } from '../../../scripts/pentest-admin-tests';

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
});

it('the pentest never follows a redirect off the dev server', async () => {
  fetchMock.mockImplementation(async () => new Response(null, { status: 204 }));
  await get(DEFAULT, '/x');
  await post(DEFAULT, '/x', {});
  await patch(DEFAULT, '/x', {});
  expect(fetchMock.mock.calls.map(([, init]) => init?.redirect)).toEqual(['manual', 'manual', 'manual']);
});
