/**
 * Is this server on a dev or CI database? The e2e guard (tests/e2e/helpers/devTarget.ts) asks before a spec may write:
 * the address of a server says nothing about the database it was started with.
 */
export const TEST_DATABASES: readonly string[] = ['isaflow_dev', 'isaflow_golden'];
/** The CI database of the hosted golden run (loopback GoTrue and Postgres of its own). */
const CI_DATABASE = 'isaflow_golden';
/**
 * The auth and storage service of the IsaFlow Supabase stack on velo-server (Kong). Dev runs use it, and by the stack's
 * design so does production: the service cannot tell the two apart, so this only refuses another environment's.
 */
const SHARED_STACK = { host: '100.96.203.105', port: '7770' };
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
const AUTH_URL_KEYS: readonly string[] = ['GOTRUE_URL', 'SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL'];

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

/** An auth or storage URL this server may be wired to: the shared stack, or (CI database only) a service on this machine. */
function authUrlAllowed(raw: string, connected: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' || url.username || url.password) return false;
    if (url.hostname === SHARED_STACK.host && url.port === SHARED_STACK.port) return true;
    return connected === CI_DATABASE && LOOPBACK.includes(url.hostname);
  } catch {
    return false;
  }
}

/**
 * True only when the connected database AND every `*DATABASE_URL` the server holds name a test database (the app opens
 * more than one pool), and every auth or storage URL it holds is the shared stack's or, in CI, a loopback service.
 */
export function isTestDatabaseServer(connected: unknown, env: Env): boolean {
  if (typeof connected !== 'string' || !TEST_DATABASES.includes(connected)) return false;
  const databasesOk = databaseUrls(env).every((value) => {
    const name = databaseName(value);
    return name !== null && TEST_DATABASES.includes(name);
  });
  const authOk = AUTH_URL_KEYS.every((key) => !env[key] || authUrlAllowed(env[key] as string, connected));
  return databasesOk && authOk;
}

/** True when every `*DATABASE_URL` the server holds names `connected`: one database behind all of its pools. */
export function usesOnlyDatabase(connected: unknown, env: Env): boolean {
  return typeof connected === 'string' && databaseUrls(env).every((value) => databaseName(value) === connected);
}
