/**
 * Creates sent from this device and not yet answered. Each has its own mark (id and time sent) that only that create's
 * own answer or Dismiss removes: what a later create answers says nothing about an earlier one. A mark the storage
 * refuses is held in memory, so this page still says it. The id is a UUID made per create.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { v4 as uuid } from 'uuid';
import { readSentCreates, removeInvoiceDraft, sentCreatePrefix, writeInvoiceDraft, type SentCreate } from '@/lib/invoiceDrafts';

export function useSentCreates(key: string | null) {
  const out = useRef(new Set<string>()); // this page's creates still waiting: not reported here
  const unkept = useRef(new Map<string, number>()); // marks the storage refused
  const [unanswered, setUnanswered] = useState<SentCreate[]>([]);

  const refresh = useCallback(() => {
    const kept = key ? readSentCreates(key) : [];
    const held = [...unkept.current].map(([id, sentAt]) => ({ id, sentAt }));
    setUnanswered([...kept, ...held].filter((c) => !out.current.has(c.id)).sort((a, b) => a.sentAt - b.sentAt));
  }, [key]);
  useEffect(() => {
    refresh();
    window.addEventListener('storage', refresh); // another tab sent, was answered or dismissed
    return () => window.removeEventListener('storage', refresh);
  }, [refresh]);

  const forget = useCallback((id: string) => {
    unkept.current.delete(id);
    if (key) removeInvoiceDraft(sentCreatePrefix(key) + id);
  }, [key]);
  /** Marks a create as sent; `settle` takes whether the app answered it (created or refused). */
  const start = useCallback((since: string) => {
    const id = uuid(); // not crypto.randomUUID: that is missing on a plain-http origin
    const sentAt = Date.now();
    out.current.add(id);
    if (!key || !writeInvoiceDraft(sentCreatePrefix(key) + id, { data: true, savedAt: sentAt }, since)) unkept.current.set(id, sentAt);
    const settle = (answered: boolean) => {
      out.current.delete(id);
      if (answered) forget(id);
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
