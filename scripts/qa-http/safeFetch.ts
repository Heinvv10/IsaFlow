/** The path of a request, for messages: a query or fragment can carry a secret. */
export function withoutQuery(url: string): string {
  return url.split(/[?#]/, 1)[0]!;
}

/** Where a redirect points, for messages: scheme://host:port only. The rest can carry a code, a signature or a token. */
export function redirectOrigin(location: string | null, requestUrl: string): string {
  if (location === null) return '(no location)';
  try {
    const { origin } = new URL(location, requestUrl);
    return origin === 'null' ? '(location withheld)' : origin;
  } catch {
    return '(unreadable location)';
  }
}

/**
 * fetch that follows no redirect and whose failure names no secret: fetch quotes a header it refuses, session cookie
 * included, so the original error is neither repeated nor attached as the cause.
 */
export async function safeFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, redirect: 'manual' });
  } catch (err) {
    const cause = err instanceof Error ? (err.cause as { code?: unknown } | undefined) : undefined;
    const why = typeof cause?.code === 'string' ? cause.code : err instanceof Error ? err.name : 'unknown error';
    throw new Error(`${init.method} ${withoutQuery(url)} → request failed (${why})`);
  }
}
