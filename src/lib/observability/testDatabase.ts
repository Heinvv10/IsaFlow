/**
 * Is this server on a dev or CI database? The e2e guard (tests/e2e/helpers/devTarget.ts) asks before a spec may write:
 * the address of a server says nothing about the database it was started with.
 */
export const TEST_DATABASES: readonly string[] = ['isaflow_dev', 'isaflow_golden'];
/** The CI database of the hosted golden run (loopback GoTrue and Postgres of its own). */
const CI_DATABASE = 'isaflow_golden';
/**
 * The shared IsaFlow Supabase stack on velo-server (Kong): production's GoTrue, and still the storage dev uses. Storage
 * URLs may name it until dev has its own (#1976); GOTRUE_URL / GOTRUE_PROXY_ORIGIN may not.
 */
const SHARED_STACK = { host: '100.96.203.105', port: '7770' };
/** The dev auth stack (isaflow-dev-supabase, Kong): its own GoTrue, JWT secret and auth.users, never production's. */
const DEV_AUTH_STACK = { host: '100.96.203.105', port: '7791' };
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
/** Auth: only the dev stack's (production's GoTrue is refused). Storage still lives on the shared stack, which stays allowed until dev has its own. */
const AUTH_URL_KEYS: readonly string[] = ['GOTRUE_URL', 'GOTRUE_PROXY_ORIGIN'];
const STORAGE_URL_KEYS: readonly string[] = ['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL'];

type Env = Record<string, string | undefined>;

function databaseName(url: string): string | null {
  try {
    const parsed = new URL(url);
    // pg lets the query string replace the database or host the URL names.
    if (['dbname', 'database', 'host', 'service', 'options'].some((p) => parsed.searchParams.has(p))) return null;
    return decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  } catch {
    return null;
  }
}

const databaseUrls = (env: Env): string[] => Object.entries(env)
  .filter(([key, value]) => Boolean(value) && key.includes('DATABASE_URL')).map(([, value]) => value as string);

/** An auth or storage URL this server may be wired to: one of `stacks`, or (CI database only) a service on this machine. */
function authUrlAllowed(raw: string, connected: string, stacks: readonly { host: string; port: string }[]): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' || url.username || url.password) return false;
    if (stacks.some((s) => url.hostname === s.host && url.port === s.port)) return true;
    // Never the shared stack's own port: production's GoTrue and storage as seen from this machine.
    return connected === CI_DATABASE && LOOPBACK.includes(url.hostname) && url.port !== SHARED_STACK.port;
  } catch {
    return false;
  }
}

/**
 * True only when the connected database AND every `*DATABASE_URL` the server holds name a test database (the app opens
 * more than one pool), every GoTrue URL it holds is the dev stack's, and every storage URL is the dev or shared stack's
 * (CI: a loopback service on any port but the shared stack's, which is production's as seen from this machine).
 */
export function isTestDatabaseServer(connected: unknown, env: Env): boolean {
  if (typeof connected !== 'string' || !TEST_DATABASES.includes(connected)) return false;
  const databasesOk = databaseUrls(env).every((value) => {
    const name = databaseName(value);
    return name !== null && TEST_DATABASES.includes(name);
  });
  const authOk = AUTH_URL_KEYS.every((key) => !env[key] || authUrlAllowed(env[key] as string, connected, [DEV_AUTH_STACK]))
    && STORAGE_URL_KEYS.every((key) => !env[key] || authUrlAllowed(env[key] as string, connected, [DEV_AUTH_STACK, SHARED_STACK]));
  return databasesOk && authOk;
}

/** True when this server's env holds a database URL and every one names a dev or CI database (no query: env only). */
export function envNamesOnlyTestDatabases(env: Env): boolean {
  const urls = databaseUrls(env);
  return urls.length > 0 && urls.every((v) => { const n = databaseName(v); return n !== null && TEST_DATABASES.includes(n); });
}

/** True when every `*DATABASE_URL` the server holds names `connected`: one database behind all of its pools. */
export function usesOnlyDatabase(connected: unknown, env: Env): boolean {
  return typeof connected === 'string' && databaseUrls(env).every((value) => databaseName(value) === connected);
}
