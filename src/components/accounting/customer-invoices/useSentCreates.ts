/**
 * Creates sent from this device and not yet answered. Each has its own mark (id, time first sent, hash of the body)
 * that only that create's own answer or Dismiss removes: what a later create answers says nothing about an earlier one.
 * The id is the request's Idempotency-Key. A create with the body of an unanswered one is its retry and reuses the key,
 * so the server answers the first result instead of creating again (withHttpIdempotency). The page that sent a create
 * with no answer also holds it in memory, so it warns even when the mark is gone (dismissed or signed out in another
 * tab, or refused by the storage).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { v4 as uuid, v5 as uuidOf } from 'uuid';
import { readSentCreates, removeInvoiceDraft, sentCreatePrefix, writeInvoiceDraft, type SentCreate } from '@/lib/invoiceDrafts';

/** The server keeps a key for 24 h (withHttpIdempotency). Past this a same body gets a new key and the warning stays. */
export const KEY_REUSE_MS = 23 * 60 * 60 * 1000;

/** The app's own answer (`created`, `refused`: nothing was written), or none. */
export type CreateOutcome = 'created' | 'refused' | 'unknown';

export function useSentCreates(key: string | null) {
  const out = useRef(new Set<string>()); // this page's creates still waiting: not reported here
  const held = useRef(new Map<string, { sentAt: number; hash: string; owner: string | null }>()); // sent here, no answer
  const [unanswered, setUnanswered] = useState<SentCreate[]>([]);

  /** This owner's marks, in the storage or held here. */
  const marks = useCallback((): SentCreate[] => {
    const all = new Map((key ? readSentCreates(key) : []).map((c) => [c.id, c]));
    for (const [id, c] of held.current) if (c.owner === key) all.set(id, { id, sentAt: c.sentAt, hash: c.hash });
    return [...all.values()];
  }, [key]);
  const refresh = useCallback(() => {
    setUnanswered(marks().filter((c) => !out.current.has(c.id)).sort((a, b) => a.sentAt - b.sentAt));
  }, [marks]);
  useEffect(() => {
    refresh();
    window.addEventListener('storage', refresh); // another tab sent, was answered or dismissed
    return () => window.removeEventListener('storage', refresh);
  }, [refresh]);

  const forget = useCallback((id: string) => {
    held.current.delete(id);
    if (key) removeInvoiceDraft(sentCreatePrefix(key) + id);
  }, [key]);
  /** Marks a create of `body` as sent, under an unanswered one's key when the body is the same; `settle` takes its outcome. */
  const start = useCallback((since: string, body: string) => {
    const hash = uuidOf(body, uuidOf.URL);
    const earlier = marks().find((c) => c.hash === hash && Date.now() - c.sentAt < KEY_REUSE_MS);
    const id = earlier?.id ?? uuid(); // not crypto.randomUUID: that is missing on a plain-http origin
    const sentAt = earlier?.sentAt ?? Date.now();
    out.current.add(id);
    if (key && !earlier) writeInvoiceDraft(sentCreatePrefix(key) + id, { data: { hash }, savedAt: sentAt }, since);
    const settle = (outcome: CreateOutcome) => {
      out.current.delete(id);
      // A refused retry says nothing about the first request, so its mark stays.
      if (outcome === 'created' || (outcome === 'refused' && !earlier)) forget(id);
      else if (outcome === 'unknown') held.current.set(id, { sentAt, hash, owner: key });
      refresh();
    };
    return { id, settle };
  }, [key, marks, forget, refresh]);
  const dismiss = useCallback(() => {
    for (const c of unanswered) forget(c.id);
    refresh();
  }, [unanswered, forget, refresh]);
  const isOut = useCallback(() => out.current.size > 0, []);

  return { start, isOut, unanswered, dismiss };
}
