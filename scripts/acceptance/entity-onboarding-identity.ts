// Proves the app under test is connected to the very database the seed wrote to, before the run signs in or writes through it.
// The seed process puts a random marker on the throwaway database (a database-level setting, visible to every connection);
// the app is asked, at /api/health/test-database, whether ITS database carries that marker. An app on any other database
// (production's, dev's) cannot say yes, whatever address BASE names.
import { randomUUID } from 'node:crypto';
import { BASE, THROWAWAY_DB, psql } from './entity-onboarding-support';

type Ask = (url: string, init: { redirect: 'error'; signal: AbortSignal }) => Promise<{ json: () => Promise<unknown> }>;

/** `ask` and `run` are the ways to reach the app and the throwaway database; the defaults are the real ones. */
export async function assertAppUsesSeedDatabase(
  base: string = BASE, run: (sql: string) => string = psql, ask: Ask = fetch as unknown as Ask,
): Promise<void> {
  const marker = randomUUID();
  run(`alter database ${THROWAWAY_DB} set app.e2e_marker = '${marker}'`);
  const refuse = (why: string): never => {
    throw new Error(`refusing to run: the app at ${base} ${why}, so it is not proven to use the throwaway database ${THROWAWAY_DB} that was seeded`);
  };
  let answer: unknown;
  try {
    // A dev server compiles the route on first hit.
    const res = await ask(new URL(`/api/health/test-database?marker=${marker}`, base).href, { redirect: 'error', signal: AbortSignal.timeout(180_000) });
    answer = await res.json();
  } catch (e) {
    return refuse(`did not answer the database question (${e instanceof Error ? e.message : String(e)})`);
  }
  if ((answer as { sameDatabase?: unknown } | null)?.sameDatabase !== true) refuse('does not report the seed\'s database');
}
