/**
 * THE SUITE THAT LEAVES A TRIGGER IN ANOTHER MODE FAILS ITSELF, BY NAME (a `setupFiles` entry of
 * vitest.integration.config.ts, beside deployChecksGuard.ts). Many guards are ENABLE ALWAYS so that they fire under
 * session_replication_role = replica too; a suite that switches a table's triggers off and back with
 * `ENABLE TRIGGER USER` leaves them ENABLE, weaker, for every later suite in its shard, and a forged fixture row then
 * passes a guard it should not (w7-gc2-reapproval and w7-gc2-round5 did; tests/integration/helpers/triggerModes.ts puts
 * each back as found). This reads every user trigger's mode (pg_trigger.tgenabled) before and after each file, fails
 * the file that changed one, and puts the mode back so the next file is not blamed for it.
 *
 * Gate only (CI_INTEGRATION_GATE=1: run.sh, one file at a time per shard database), as deployChecksGuard. Blind spots:
 * triggers created or dropped by the file (only triggers present before and after are compared), databases other than
 * DATABASE_URL, and a mode changed at module level (collection runs before the first read).
 */
import pg from 'pg';
import { afterAll, beforeAll } from 'vitest';
import { IN_INTEGRATION_GATE } from '../../helpers/integrationGate';
import { restoreTriggerModes, type TriggerModes } from './triggerModes';

const HOOK_MS = 60_000;

async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url, statement_timeout: 30_000, query_timeout: 35_000 });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

const READ = `SELECT tgrelid::regclass::text AS rel, tgname AS name, tgenabled::text AS mode
                FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1, 2`;
const key = (t: { rel: string; name: string }) => `${t.rel}.${t.name}`;
const read = async (c: pg.Client): Promise<TriggerModes> =>
  (await c.query(READ)).rows.map((r) => ({ rel: String(r.rel), name: String(r.name), mode: String(r.mode) }));

/** The triggers present in both reads whose mode differs, each with the mode it had before. */
export function changedModes(before: TriggerModes, after: TriggerModes): Array<{ rel: string; name: string; was: string; now: string }> {
  const was = new Map(before.map((t) => [key(t), t.mode]));
  return after.flatMap((t) => {
    const mode = was.get(key(t));
    return mode !== undefined && mode !== t.mode ? [{ rel: t.rel, name: t.name, was: mode, now: t.mode }] : [];
  });
}

if (IN_INTEGRATION_GATE) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('triggerModeGuard: the integration gate runs every suite with DATABASE_URL set');
  let before: TriggerModes | undefined;

  beforeAll(async () => {
    before = await withClient(url, read);
  }, HOOK_MS);

  // Vitest requires the hook's first argument to be a destructuring pattern; the second is the file.
  afterAll(async ({}, suite) => {
    if (!before) return;
    const was = before;
    const changed = await withClient(url, async (c) => {
      const found = changedModes(was, await read(c));
      await restoreTriggerModes(c, found.map((t) => ({ rel: t.rel, name: t.name, mode: t.was })));
      return found;
    });
    if (changed.length === 0) return;
    const what = changed.map((t) => `  ${t.rel}.${t.name}: ${t.was} -> ${t.now}`).join('\n');
    throw new Error(`${suite.file.name} left triggers in another mode than it found them (A = ENABLE ALWAYS, O = ENABLE, `
      + `R = ENABLE REPLICA, D = DISABLE); put back for the next suite. Restore each as found `
      + `(tests/integration/helpers/triggerModes.ts), never with ENABLE TRIGGER USER / ALL:\n${what}`);
  }, HOOK_MS);
}
