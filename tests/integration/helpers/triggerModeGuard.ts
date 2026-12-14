/**
 * THE SUITE THAT LEAVES A TRIGGER IN ANOTHER MODE FAILS ITSELF, BY NAME (a `setupFiles` entry of
 * vitest.integration.config.ts, beside deployChecksGuard.ts). Many guards are ENABLE ALWAYS so that they fire under
 * session_replication_role = replica too; a suite that switches a table's triggers off and back with
 * `ENABLE TRIGGER USER` leaves them ENABLE, weaker, for every later suite in its shard, and a forged fixture row then
 * passes a guard it should not (w7-gc2-reapproval and w7-gc2-round5 did; tests/integration/helpers/triggerModes.ts puts
 * each back as found). This reads every user trigger's mode (pg_trigger.tgenabled) before and after each file, fails
 * the file that changed one, and puts the mode back so the next file is not blamed for it.
 *
 * It also fails a file that leaves a trigger CREATED (new after the file) or MISSING (dropped by it): a drop-and-recreate in
 * another mode is a mode change on the same name and is caught as one. A suite that legitimately creates or drops
 * triggers on the shared database declares it with a comment, `// trigger-guard-allow: <why>`, anywhere in the test file;
 * only created / missing triggers are then let through, a changed mode never is. The marker must sit in the TEST FILE
 * itself (the guard reads that file's text), even when the triggers come from a shared helper. The guard is only meaningful
 * one file at a time on a database, which is how the gate runs: files in parallel on one database would blame each other. A missing trigger cannot be put back
 * here, so it is reported as it is (and the next file in the shard runs without it).
 *
 * Gate only (CI_INTEGRATION_GATE=1: run.sh, one file at a time per shard database), as deployChecksGuard. The "before"
 * read happens when this setup file loads, ahead of the test file's own collection, so a mode changed at module level
 * counts. Blind spot: databases other than DATABASE_URL (a suite's own connection to another database).
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll } from 'vitest';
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

type Modes = Array<{ rel: string; name: string; was: string; now: string }>;

/** The triggers present in both reads whose mode differs, each with the mode it had before. */
export function changedModes(before: TriggerModes, after: TriggerModes): Modes {
  const was = new Map(before.map((t) => [key(t), t.mode]));
  return after.flatMap((t) => {
    const mode = was.get(key(t));
    return mode !== undefined && mode !== t.mode ? [{ rel: t.rel, name: t.name, was: mode, now: t.mode }] : [];
  });
}

/** The triggers only the second read has (created) and only the first has (missing now). */
export function createdAndMissing(before: TriggerModes, after: TriggerModes): { created: string[]; missing: string[] } {
  const had = new Set(before.map(key));
  const has = new Set(after.map(key));
  return { created: [...has].filter((k) => !had.has(k)), missing: [...had].filter((k) => !has.has(k)) };
}

export const ALLOW_MARK = /\btrigger-guard-allow:\s*\S/;

/** The failure text, or null when the file left every trigger as it found it (or declared its creates / drops). */
export function describeTriggerDrift(file: string, changed: Modes, cm: { created: string[]; missing: string[] }, allowed: boolean, restoreError?: unknown): string | null {
  const created = allowed ? [] : cm.created;
  const missing = allowed ? [] : cm.missing;
  if (changed.length + created.length + missing.length === 0 && !restoreError) return null;
  const parts: string[] = [];
  if (changed.length > 0) {
    parts.push(`${file} left triggers in another mode than it found them (A = ENABLE ALWAYS, O = ENABLE, R = ENABLE REPLICA, D = DISABLE)`
      + `${restoreError ? '' : '; put back for the next suite'}. Restore each as found (tests/integration/helpers/triggerModes.ts), never with ENABLE TRIGGER USER / ALL:\n`
      + changed.map((t) => `  ${t.rel}.${t.name}: ${t.was} -> ${t.now}`).join('\n'));
  }
  if (created.length > 0) parts.push(`${file} left triggers it created on the shared database (drop them, or declare it with \`// trigger-guard-allow: <why>\`):\n${created.map((k) => `  ${k}`).join('\n')}`);
  if (missing.length > 0) parts.push(`${file} dropped triggers it did not put back (restore them, or declare it with \`// trigger-guard-allow: <why>\`):\n${missing.map((k) => `  ${k}`).join('\n')}`);
  if (restoreError) parts.push(`AND putting the modes back failed (they stay changed for the next suite): ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`);
  return parts.join('\n');
}

if (IN_INTEGRATION_GATE) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('triggerModeGuard: the integration gate runs every suite with DATABASE_URL set');
  // Top level, not beforeAll: a setup file runs before the test file is collected, so a module-level change is seen.
  const before: TriggerModes = await withClient(url, read);

  // Vitest requires the hook's first argument to be a destructuring pattern; the second is the file.
  afterAll(async ({}, suite) => {
    const file = suite.file.name;
    let restoreError: unknown;
    const { changed, cm } = await withClient(url, async (c) => {
      const after = await read(c);
      const found = changedModes(before, after);
      try {
        await restoreTriggerModes(c, found.map((t) => ({ rel: t.rel, name: t.name, mode: t.was })));
      } catch (err) {
        restoreError = err;
      }
      return { changed: found, cm: createdAndMissing(before, after) };
    });
    const allowed = ALLOW_MARK.test(readFileSync(suite.file.filepath, 'utf8'));
    const message = describeTriggerDrift(file, changed, cm, allowed, restoreError);
    if (message) throw new Error(message);
  }, HOOK_MS);
}
