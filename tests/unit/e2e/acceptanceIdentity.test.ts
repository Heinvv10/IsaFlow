/** The acceptance run proves its app is on the database it seeded before it signs in or writes (scripts/acceptance). */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

async function load() {
  vi.stubEnv('BASE', 'http://localhost:3200');
  vi.stubEnv('PORT', '55499');
  vi.stubEnv('PGPASSWORD', 'x');
  vi.stubEnv('JWT', 'x');
  return (await import('../../../scripts/acceptance/entity-onboarding-identity')).assertAppUsesSeedDatabase;
}
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

/** Records the order of what the proof does. */
function rig(answer: () => Promise<unknown>) {
  const events: string[] = [];
  const urls: string[] = [];
  return {
    events, urls,
    run: (sql: string): string => { events.push(`sql:${sql}`); return ''; },
    ask: async (url: string, init: { redirect: string }): Promise<{ json: () => Promise<unknown> }> => {
      events.push('ask'); urls.push(url);
      expect(init.redirect).toBe('error');
      return { json: answer };
    },
  };
}

describe('assertAppUsesSeedDatabase', () => {
  it('puts a marker on the throwaway database, then asks the app at BASE whether its database carries it', async () => {
    const assertSame = await load();
    const r = rig(async () => ({ testDatabase: false, sameDatabase: true }));
    await assertSame('http://localhost:3200', r.run, r.ask);
    const marker = r.events[0]!.match(UUID)![0];
    expect(r.events[0]).toBe(`sql:alter database isaflow_e2e set app.e2e_marker = '${marker}'`);
    expect(r.events[1]).toBe('ask');
    expect(r.urls).toEqual([`http://localhost:3200/api/health/test-database?marker=${marker}`]);
  });

  it('uses a new marker every run', async () => {
    const assertSame = await load();
    const seen = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const r = rig(async () => ({ sameDatabase: true }));
      await assertSame('http://localhost:3200', r.run, r.ask);
      seen.add(r.events[0]!.match(UUID)![0]);
    }
    expect(seen.size).toBe(3);
  });

  it.each([
    ['no', { sameDatabase: false }], ['absent (an older app)', { testDatabase: true }], ['a string', { sameDatabase: 'true' }],
    ['null', null], ['an array', [true]],
  ])('refuses an app that answers %s', async (_name, body) => {
    const assertSame = await load();
    const r = rig(async () => body);
    await expect(assertSame('http://localhost:3200', r.run, r.ask)).rejects.toThrow(/not proven to use the throwaway database isaflow_e2e/);
  });

  it('refuses an app that cannot be reached or answers no JSON', async () => {
    const assertSame = await load();
    const down = rig(async () => ({}));
    down.ask = async () => { throw new Error('connect ECONNREFUSED'); };
    await expect(assertSame('http://localhost:3200', down.run, down.ask)).rejects.toThrow(/did not answer the database question \(connect ECONNREFUSED\)/);
    const html = rig(async () => { throw new SyntaxError('Unexpected token <'); });
    await expect(assertSame('http://localhost:3200', html.run, html.ask)).rejects.toThrow(/did not answer the database question/);
  });

  it('runs before anything that signs in or writes through the app', () => {
    const main = readFileSync(path.resolve(__dirname, '../../../scripts/acceptance/entity-onboarding.ts'), 'utf8');
    const proof = main.indexOf('await assertAppUsesSeedDatabase()');
    expect(proof).toBeGreaterThan(main.indexOf('seedThrowawayDb();'));
    for (const later of ['fetch(`${BASE}/${path}`', 'results.push(...await attempt(', 'await writeReport(']) {
      expect(main.indexOf(later), later).toBeGreaterThan(proof);
    }
  });
});
