/**
 * Creates sent from this device and not yet answered. Each has its own mark (id and time sent) that only that create's
 * own answer or Dismiss removes: what a later create answers says nothing about an earlier one. The page that sent a
 * create with no answer also holds it in memory, so it warns even when the mark is gone (dismissed or signed out in
 * another tab, or refused by the storage). The id is a UUID made per create.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { v4 as uuid } from 'uuid';
import { readSentCreates, removeInvoiceDraft, sentCreatePrefix, writeInvoiceDraft, type SentCreate } from '@/lib/invoiceDrafts';

export function useSentCreates(key: string | null) {
  const out = useRef(new Set<string>()); // this page's creates still waiting: not reported here
  const held = useRef(new Map<string, { sentAt: number; owner: string | null }>()); // sent here, no answer
  const [unanswered, setUnanswered] = useState<SentCreate[]>([]);

  const refresh = useCallback(() => {
    const all = new Map((key ? readSentCreates(key) : []).map((c) => [c.id, c.sentAt]));
    for (const [id, c] of held.current) if (c.owner === key) all.set(id, c.sentAt);
    const shown = [...all].filter(([id]) => !out.current.has(id)).map(([id, sentAt]) => ({ id, sentAt }));
    setUnanswered(shown.sort((a, b) => a.sentAt - b.sentAt));
  }, [key]);
  useEffect(() => {
    refresh();
    window.addEventListener('storage', refresh); // another tab sent, was answered or dismissed
    return () => window.removeEventListener('storage', refresh);
  }, [refresh]);

  const forget = useCallback((id: string) => {
    held.current.delete(id);
    if (key) removeInvoiceDraft(sentCreatePrefix(key) + id);
  }, [key]);
  /** Marks a create as sent; `settle` takes whether the app answered it (created or refused). */
  const start = useCallback((since: string) => {
    const id = uuid(); // not crypto.randomUUID: that is missing on a plain-http origin
    const sentAt = Date.now();
    out.current.add(id);
    if (key) writeInvoiceDraft(sentCreatePrefix(key) + id, { data: true, savedAt: sentAt }, since);
    const settle = (answered: boolean) => {
      out.current.delete(id);
      if (answered) forget(id);
      else held.current.set(id, { sentAt, owner: key });
      refresh();
    };
    return { id, settle };
  }, [key, forget, refresh]);
  const dismiss = useCallback(() => {
    for (const c of unanswered) forget(c.id);
    refresh();
  }, [unanswered, forget, refresh]);
  const isOut = useCallback(() => out.current.size > 0, []);

  return { start, isOut, unanswered, dismiss };
}
