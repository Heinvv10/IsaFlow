// src/lib/auth/withPlatformAdmin.pools.ts
// Pool factories split into a separate module so tests can vi.doMock them
// without also mocking the core middleware.
import pg from 'pg';
// Side-effect import: registers the DATE (OID 1082) parser for every pg Pool
// in this process. This file builds its own Pool, so it must not depend on
// src/lib/neon.ts having been imported first. See src/lib/pgTypes.ts.
import '@/lib/pgTypes';
import { log } from '@/lib/logger';
import { messageProp } from '@/lib/thrownValue';
import { authPoolMax, poolSizeFromEnv } from '@/lib/limits/poolLimits';

let _appPool: pg.Pool | null = null;
let _adminPool: pg.Pool | null = null;

function sslOpt() {
  return process.env.DATABASE_SSL === 'strict'
    ? { rejectUnauthorized: true }
    : process.env.DATABASE_SSL === 'disable'
      ? false
      : { rejectUnauthorized: false };
}

export function getAppPool(): pg.Pool {
  if (_appPool) return _appPool;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL required');
  _appPool = new pg.Pool({
    connectionString: url,
    max: authPoolMax(),
    connectionTimeoutMillis: 15000,
    idleTimeoutMillis: 30000,
    ssl: sslOpt(),
  });
  _appPool.on('error', (err) =>
    log.warn('withPlatformAdmin app pool error', { message: messageProp(err) }, 'Auth')
  );
  return _appPool;
}

export function getPlatformAdminPool(): pg.Pool {
  if (_adminPool) return _adminPool;
  const url = process.env.PLATFORM_ADMIN_DATABASE_URL;
  if (!url) throw new Error('PLATFORM_ADMIN_DATABASE_URL required');
  _adminPool = new pg.Pool({
    connectionString: url,
    max: poolSizeFromEnv('PLATFORM_ADMIN_POOL_MAX', 10),
    connectionTimeoutMillis: 15000,
    idleTimeoutMillis: 30000,
    ssl: sslOpt(),
  });
  _adminPool.on('error', (err) =>
    log.warn('withPlatformAdmin admin pool error', { message: messageProp(err) }, 'Auth')
  );
  return _adminPool;
}

/**
 * A one-off platform_admin connection for a write that must commit on its own
 * while the caller already holds a pool connection (R-032: the impersonation
 * session record). Taking a second connection from the same pool deadlocks
 * once the pool is exhausted. The caller connects, writes and ends it.
 */
export function newPlatformAdminClient(): pg.Client {
  const url = process.env.PLATFORM_ADMIN_DATABASE_URL;
  if (!url) throw new Error('PLATFORM_ADMIN_DATABASE_URL required');
  return new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000, ssl: sslOpt() });
}
