/**
 * Switching a table's triggers off for a fixture write, and back to EXACTLY the mode each was in. `ENABLE TRIGGER USER`
 * is not "back": it sets every user trigger to ENABLE (origin), and the payroll guards are ENABLE ALWAYS (they fire under
 * session_replication_role = replica too). A suite that put them back with it left them weaker for every later suite in
 * its shard (w7-gc2-reapproval, w7-gc2-round5). triggerModeGuard.ts fails any suite that leaves a mode changed.
 */
type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> };

const MODE: Record<string, string> = { A: 'ENABLE ALWAYS', O: 'ENABLE', R: 'ENABLE REPLICA', D: 'DISABLE' };

export type TriggerModes = Array<{ rel: string; name: string; mode: string }>;

/** Each user (not constraint) trigger of `table` and its mode (pg_trigger.tgenabled). */
export async function userTriggerModes(db: Queryable, table: string): Promise<TriggerModes> {
  const { rows } = await db.query(
    `SELECT tgrelid::regclass::text AS rel, tgname AS name, tgenabled::text AS mode
       FROM pg_trigger WHERE tgrelid = $1::regclass AND NOT tgisinternal ORDER BY tgname`, [table]);
  return rows.map((r) => ({ rel: String(r.rel), name: String(r.name), mode: String(r.mode) }));
}

/** Puts each trigger back in the mode it was read in. */
export async function restoreTriggerModes(db: Queryable, modes: TriggerModes): Promise<void> {
  for (const t of modes) {
    const mode = MODE[t.mode];
    if (!mode) throw new Error(`restoreTriggerModes: unknown mode ${t.mode} for ${t.rel}.${t.name}`);
    await db.query(`ALTER TABLE ${t.rel} ${mode} TRIGGER "${t.name.replace(/"/g, '""')}"`);
  }
}

/**
 * `fn` with every user trigger of `table` off; each is put back in its own mode afterwards, even when `fn` throws. When
 * `fn` throws AND the restore throws too, `fn`'s error is the one rethrown (the cause of the failure); the restore's is
 * on it as `restoreError` and named in its message, so a trigger left in another mode is not lost behind it.
 */
export async function withUserTriggersOff<T>(db: Queryable, table: string, fn: () => Promise<T>): Promise<T> {
  const modes = await userTriggerModes(db, table);
  await db.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
  let result: T;
  try {
    result = await fn();
  } catch (err) {
    try {
      await restoreTriggerModes(db, modes);
    } catch (restoreError) {
      const detail = restoreError instanceof Error ? restoreError.message : String(restoreError);
      if (err instanceof Error) {
        err.message += ` (AND restoring the triggers of ${table} failed, so they may be left off or in another mode: ${detail})`;
        Object.assign(err, { restoreError });
      }
    }
    throw err;
  }
  await restoreTriggerModes(db, modes);
  return result;
}
