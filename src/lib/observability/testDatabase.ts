/**
 * Is this server on a dev or CI database? The e2e guard (tests/e2e/helpers/devTarget.ts) asks before a spec may write:
 * the address of a server says nothing about the database it was started with.
 */
export const TEST_DATABASES: readonly string[] = ['isaflow_dev', 'isaflow_golden'];
/** The CI database of the hosted golden run (loopback GoTrue and Postgres of its own). */
const CI_DATABASE = 'isaflow_golden';
/** The dev stack (isaflow-dev-supabase, Kong): its own GoTrue, storage, JWT secret and keys, never production's. */
const DEV_STACK = { host: '100.96.203.105', port: '7791' };
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
/** The Supabase stacks' own ports (shared 7770-7776, dev 7791/7792): loopback services on them are real stacks, never CI's. */
const STACK_PORTS = ['7770', '7771', '7772', '7773', '7774', '7775', '7776', '7791', '7792'];
/** Auth and storage URLs: only the dev stack's, or a CI loopback service (production's GoTrue and storage are refused). */
const SERVICE_URL_KEYS: readonly string[] = ['GOTRUE_URL', 'GOTRUE_PROXY_ORIGIN', 'SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL'];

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

/** An auth or storage URL this server may be wired to: the dev stack, or (CI database only) a service on this machine. */
function serviceUrlAllowed(raw: string, connected: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' || url.username || url.password) return false;
    if (url.hostname === DEV_STACK.host && url.port === DEV_STACK.port) return true;
    // Never a stack's own port: production's GoTrue and storage (and dev's) as seen from this machine.
    return connected === CI_DATABASE && LOOPBACK.includes(url.hostname) && !STACK_PORTS.includes(url.port);
  } catch {
    return false;
  }
}

/**
 * True only when the connected database AND every `*DATABASE_URL` the server holds name a test database (the app opens
 * more than one pool), every GoTrue and storage URL it holds is the dev stack's
 * (CI: a loopback service on any port but a Supabase stack's, 7770-7776 and 7791/7792, which is production's or dev's as seen from this machine).
 */
export function isTestDatabaseServer(connected: unknown, env: Env): boolean {
  if (typeof connected !== 'string' || !TEST_DATABASES.includes(connected)) return false;
  const databasesOk = databaseUrls(env).every((value) => {
    const name = databaseName(value);
    return name !== null && TEST_DATABASES.includes(name);
  });
  const servicesOk = SERVICE_URL_KEYS.every((key) => !env[key] || serviceUrlAllowed(env[key] as string, connected));
  return databasesOk && servicesOk;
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
