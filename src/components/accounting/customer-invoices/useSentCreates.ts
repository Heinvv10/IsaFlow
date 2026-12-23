/**
 * Creates sent from this device and not yet answered, kept for the warning only: nothing is looked up by content. Each
 * send has its own mark (time, Idempotency-Key, which invoice it is), removed by its own answer or Dismiss. A success
 * also settles the other sends of the same key that the server still answers with that one invoice. The page that sent
 * a create with no answer also holds it in memory, so it warns even when the mark is gone (dismissed or signed out in
 * another tab, or refused by the storage).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { v4 as uuid } from 'uuid';
import { readSentCreates, removeInvoiceDraft, sentCreatePrefix, writeInvoiceDraft, type SentCreate } from '@/lib/invoiceDrafts';

/** How long a key is taken to be answered with the same invoice: the server keeps it for 24 h (withHttpIdempotency). */
export const KEY_ANSWERS_MS = 23 * 60 * 60 * 1000;

/** The app's own answer (`created`, `refused`: nothing was written), or none. */
export type CreateOutcome = 'created' | 'refused' | 'unknown';

const sameInvoice = (a: { key?: string; sentAt: number }, b: { key?: string; sentAt: number }) =>
  Boolean(a.key) && a.key === b.key && Math.abs(a.sentAt - b.sentAt) < KEY_ANSWERS_MS;

export function useSentCreates(key: string | null) {
  const out = useRef(new Set<string>()); // this page's creates still waiting: not reported here
  const held = useRef(new Map<string, { sentAt: number; key: string; what: string; owner: string | null }>()); // sent here, no answer
  const [unanswered, setUnanswered] = useState<SentCreate[]>([]);

  /** This owner's marks, in the storage or held here. */
  const marks = useCallback((): SentCreate[] => {
    const all = new Map((key ? readSentCreates(key) : []).map((c) => [c.id, c]));
    for (const [id, c] of held.current) if (c.owner === key) all.set(id, { id, sentAt: c.sentAt, key: c.key, what: c.what });
    return [...all.values()];
  }, [key]);
  const refresh = useCallback(() => {
    const open = marks().filter((c) => !out.current.has(c.id)).sort((a, b) => a.sentAt - b.sentAt);
    // Sends that can only have made one invoice are said once, from the first.
    setUnanswered(open.reduce<SentCreate[]>((said, c) => (said.some((s) => sameInvoice(s, c)) ? said : [...said, c]), []));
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
  /** Marks a create as sent under `requestKey`; `settle` takes its outcome. */
  const start = useCallback((since: string, requestKey: string, what: string) => {
    const id = uuid(); // not crypto.randomUUID: that is missing on a plain-http origin
    const sent = { key: requestKey, sentAt: Date.now() };
    out.current.add(id);
    if (key) writeInvoiceDraft(sentCreatePrefix(key) + id, { data: { key: requestKey, what }, savedAt: sent.sentAt }, since);
    const settle = (outcome: CreateOutcome) => {
      out.current.delete(id);
      if (outcome === 'unknown') held.current.set(id, { ...sent, what, owner: key });
      else {
        // A refusal says nothing about any other send; a success answers the ones the server answers with it.
        if (outcome === 'created') for (const c of marks()) if (sameInvoice(c, sent)) forget(c.id);
        forget(id);
      }
      refresh();
    };
    return { id, settle };
  }, [key, marks, forget, refresh]);
  const dismiss = useCallback(() => {
    for (const c of marks()) if (!out.current.has(c.id)) forget(c.id);
    refresh();
  }, [marks, forget, refresh]);
  const isOut = useCallback(() => out.current.size > 0, []);

  return { start, isOut, unanswered, dismiss };
}
