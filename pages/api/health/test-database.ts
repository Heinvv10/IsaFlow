/**
 * Says only whether this server runs on a dev or CI database, for the e2e guard (tests/e2e/helpers/devTarget.ts).
 *
 * - No auth: the guard asks before any login. The answer is booleans (`testDatabase` is false in production).
 * - `?marker=<uuid>` also answers `sameDatabase`: whether the connected database carries the setting
 *   `app.e2e_marker=<that uuid>` at database level, which the acceptance run (scripts/acceptance) sets on its throwaway
 *   database, and whether every pool of this server uses that one database. It proves the app and the seed are on the
 *   same database. The setting is read from the catalog and never returned.
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import { sql } from '@/lib/neon';
import { log } from '@/lib/logger';
import { isTestDatabaseServer, usesOnlyDatabase } from '@/lib/observability/testDatabase';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ testDatabase: false });
  }

  try {
    const rows = await sql`SELECT current_database() AS name`;
    const name = rows[0]?.name;
    const body: { testDatabase: boolean; sameDatabase?: boolean } = { testDatabase: isTestDatabaseServer(name, process.env) };
    const marker = req.query?.marker;
    if (typeof marker === 'string' && UUID.test(marker)) {
      const found = await sql`
        SELECT EXISTS (
          SELECT 1 FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase
          WHERE d.datname = current_database() AND s.setrole = 0 AND ${'app.e2e_marker=' + marker} = ANY (s.setconfig)
        ) AS found`;
      body.sameDatabase = found[0]?.found === true && usesOnlyDatabase(name, process.env);
    }
    return res.status(200).json(body);
  } catch (error) {
    log.warn('test-database health check failed', { error: error instanceof Error ? error.message : String(error) });
    return res.status(503).json({ testDatabase: false });
  }
}
