import { useCallback, useRef } from 'react';
import { v4 as uuid } from 'uuid';

/**
 * The `Idempotency-Key` for a form that posts a journal (audit 2026-11-15, bank WP2 row 7). One key per request body:
 * a retry or a double-click of the SAME body reuses it, so the server answers the first result and posts nothing
 * twice; an edited body is a new request and gets a new key. Call `done()` once the post succeeded so the next
 * transaction starts fresh.
 *
 * The new goods received note page uses it per FORM on purpose: it passes a constant and never calls `done()`, so everything
 * sent from one open form has one key. A form changed after a lost answer is then refused by the server, not booked twice.
 */
export function useIdempotencyKey() {
  const current = useRef<{ body: string; key: string } | null>(null);
  const keyFor = useCallback((body: string): string => {
    // Not crypto.randomUUID: that is missing on a plain-http origin.
    if (current.current?.body !== body) current.current = { body, key: uuid() };
    return current.current.key;
  }, []);
  const done = useCallback(() => { current.current = null; }, []);
  return { keyFor, done };
}
