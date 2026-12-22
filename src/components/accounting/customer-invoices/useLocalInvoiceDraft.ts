/**
 * A new invoice's form, kept in this browser until it is created (master plan wave 3, PR S; spec decision 1: no server
 * draft, so no wallet charge and no burnt invoice number). 800 ms after the last change the form, lines and VAT mode,
 * taken together from one render, go to localStorage under the company and user (src/lib/invoiceDrafts.ts).
 *
 * - Nothing is written until the form differs from how the page opened, and nothing without a company and a user.
 * - A kept draft is offered on the next visit; nothing overwrites it until the user restores or discards it. An invoice
 *   created meanwhile leaves it kept and still offered (after Save & New too), and this page writes nothing over it
 *   until the user answers; the page says so beside the offer.
 * - A clear (sign-out, a company switch) ends this page's writing: a timer still pending writes nothing back. A clear
 *   in ANOTHER tab says so on this page ("no longer kept"), and leaving still asks: what is on screen is the only copy.
 * - Left before the 800 ms are up (Back, a link), the page writes what was typed as it goes; not while a kept draft is
 *   unanswered, and not after the user chose "Leave without them".
 * - A storage that throws is shown, never raised; the next change tries again.
 * - `sending` keeps the form before a create goes out and marks it on the device until the app answers: a reload or a
 *   lost answer leaves the mark, and the page then says the invoice may already exist.
 * - `clear` after a successful create; sign-out and a company switch clear every draft (AuthContext, CompanyContext).
 */
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AuthContext } from '@/contexts/AuthContext';
import { CompanyContext } from '@/contexts/CompanyContext';
import type { AutosaveState } from '@/components/ui/AutosaveStatus';
import { INVOICE_DRAFT_GENERATION_KEY, invoiceDraftGeneration, invoiceDraftsClearedSince, invoiceDraftKey, readInvoiceDraft, removeInvoiceDraft, writeInvoiceDraft, type StoredDraft } from '@/lib/invoiceDrafts';
import type { InvoiceHeaderForm } from './invoiceHeaderForm';
import type { InvoiceLine } from './InvoiceLineItemsTable';
import type { TaxMode } from './taxMode';
import { useCommitEffect } from './useServerInvoiceAutosave';

export const LOCAL_DEBOUNCE_MS = 800;

export interface LocalDraftData { form: InvoiceHeaderForm; lines: InvoiceLine[]; taxMode: TaxMode }

export interface LocalDraftOptions {
  mode: 'local';
  companyId: string | null;
  userId: string | null;
  /** This render's form, lines and mode. */
  snapshot: LocalDraftData;
  /** Puts a kept draft back on the form, all three together. */
  onRestore: (draft: LocalDraftData) => void;
}

export interface LocalDraft {
  state: AutosaveState | null;
  savedAt: number | null;
  error: string | null;
  /** A draft kept from an earlier visit, not yet restored or discarded. */
  offer: { savedAt: number } | null;
  restore: () => void;
  discard: () => void;
  /** The invoice was created: forget the draft, and start again from the form as it is next. */
  clear: () => void;
  /** A create is about to go out; call the result with whether the app answered (created or refused). */
  sending: () => (answered: boolean) => void;
  saveOut: () => boolean;
  /** A create from this device got no answer: the invoice may already exist. */
  unanswered: boolean;
  dismissUnanswered: () => void;
  unsaved: () => boolean;
  /** The form as it would be kept, at the moment of asking. */
  current: () => string | null;
  /** The user chose to leave without the change: nothing is written as the page goes (for this form only). */
  leaveWithout: () => void;
  /** Whether "Leave without them" was chosen and the form has not changed since. */
  leftWithout: () => boolean;
}

const sentKey = (key: string): string => `${key}:sent`; // under the draft prefix, so a sign-out clears it too
const isSent = (v: unknown): v is true => v === true;

const MODES: readonly string[] = ['exclusive', 'inclusive', 'none'];
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const isLocalDraftData = (v: unknown): v is LocalDraftData =>
  isRecord(v) && isRecord(v.form) && Array.isArray(v.lines) && v.lines.every(isRecord) && typeof v.taxMode === 'string' && MODES.includes(v.taxMode);

/** User-restorable state only: editing a line drops this internal default-tracking marker even when typed back blank. */
const comparableDraft = (d: LocalDraftData | null): string | null => d && JSON.stringify({
  ...d,
  lines: d.lines.map(({ discountFromDefault: _defaultTracking, accountFromDefault: _accountTracking, ...line }) => line),
});

/** The signed-in user and the active company, or nulls outside their providers. */
export function useInvoiceDraftOwner(): { companyId: string | null; userId: string | null } {
  const auth = useContext(AuthContext);
  const company = useContext(CompanyContext);
  return { companyId: company?.activeCompany?.id ?? null, userId: auth?.user?.id ?? null };
}

const FAILED = 'Could not keep this draft on this device';
const CLEARED_ELSEWHERE = 'This draft is no longer kept: signed out or company switched in another tab';

export function useLocalInvoiceDraft(opts: LocalDraftOptions | null): LocalDraft {
  const key = opts?.companyId && opts.userId ? invoiceDraftKey(opts.companyId, opts.userId) : null;
  const json = opts ? JSON.stringify(opts.snapshot) : null;
  const latest = useRef<{ json: string | null; data: LocalDraftData | null }>({ json: null, data: null });
  const comparableBaseline = useRef<string | null>(null);
  const written = useRef<string | null>(null);
  const rebase = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const since = useRef(invoiceDraftGeneration());
  const [clearedElsewhere, setClearedElsewhere] = useState(false);
  const discarded = useRef<string | null>(null); // the form "Leave without them" was about; any change after it ends it
  const [offer, setOffer] = useState<StoredDraft<LocalDraftData> | null>(null);
  const [writtenJson, setWrittenJson] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const creating = useRef(false);
  const [unanswered, setUnanswered] = useState(false);

  useCommitEffect(() => {
    // A real change after "Leave without them" (even one typed back to the same text) ends it: the form is kept again.
    if (discarded.current !== null && json !== latest.current.json) discarded.current = null;
    latest.current = { json, data: opts?.snapshot ?? null };
  });
  useEffect(() => {
    if (!rebase.current || json === null) return;
    rebase.current = false;
    const opened: unknown = JSON.parse(json); // the snapshot this visit opened with, as this render's json carries it
    comparableBaseline.current = comparableDraft(isLocalDraftData(opened) ? opened : null);
    written.current = json;
    setWrittenJson(json);
  }, [json]);

  useEffect(() => {
    setOffer(key ? readInvoiceDraft(key, isLocalDraftData) : null);
    setUnanswered(Boolean(key && readInvoiceDraft(sentKey(key), isSent)));
  }, [key]);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === INVOICE_DRAFT_GENERATION_KEY && invoiceDraftsClearedSince(since.current) === 'elsewhere') setClearedElsewhere(true);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const armed = Boolean(key && !offer);
  const writer = useRef({ key, armed, offered: Boolean(offer) });
  useCommitEffect(() => { writer.current = { key, armed, offered: Boolean(offer) }; });
  /** Keeps the form now. Never past a clear; back to how the page opened, there is nothing to keep. */
  const writeNow = useCallback(() => {
    const now = latest.current;
    const { key: k } = writer.current;
    if (!k || now.json === null || now.data === null) return;
    const cleared = invoiceDraftsClearedSince(since.current);
    if (cleared !== 'none') { if (cleared === 'elsewhere') setClearedElsewhere(true); return; }
    // Every restorable field in the snapshot counts. Only the form this visit opened with is blank; dates, rates,
    // mode, quantities, discounts and coding can be the user's sole edit and must still be kept.
    const blank = comparableDraft(now.data) === comparableBaseline.current;
    const kept = blank ? removeInvoiceDraft(k) : writeInvoiceDraft(k, { data: now.data, savedAt: Date.now() }, since.current);
    setFailed(!kept);
    if (!kept) return;
    written.current = now.json;
    setWrittenJson(now.json);
    setSavedAt(blank ? null : Date.now());
  }, []);
  /** A change the timer has not written yet, unless a kept draft is unanswered or the user chose to leave without it. */
  const writePending = useCallback(() => {
    const { key: k, offered } = writer.current;
    if (k && !offered && discarded.current === null && latest.current.json !== written.current) writeNow();
  }, [writeNow]);
  // Declared before the timer's effect, so on unmount it runs first: the draft keeps the typed values, so it restores
  // what was on screen.
  useEffect(() => () => writePending(), [writePending]);
  useEffect(() => {
    if (!armed || !key || json === written.current) return undefined;
    timer.current = setTimeout(() => { timer.current = null; writeNow(); }, LOCAL_DEBOUNCE_MS);
    return () => { if (timer.current) clearTimeout(timer.current); timer.current = null; };
  }, [armed, json, key, writeNow]);

  const onRestore = opts?.onRestore;
  const restore = useCallback(() => {
    if (offer && onRestore) onRestore(offer.data);
    setOffer(null);
  }, [offer, onRestore]);
  const discard = useCallback(() => {
    if (key) removeInvoiceDraft(key);
    setOffer(null);
  }, [key]);
  const clear = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (!offer && key) removeInvoiceDraft(key); // an unanswered kept draft is not this invoice: it stays, still offered
    written.current = latest.current.json; // nothing unsaved now; the next render's form is the new start
    rebase.current = true;
    discarded.current = null;
    since.current = invoiceDraftGeneration(); // the next form starts after any clear already seen
    setClearedElsewhere(false);
    setSavedAt(null);
    setFailed(false);
    setUnanswered(false);
  }, [key, offer]);
  const sending = useCallback(() => {
    creating.current = true;
    writePending();
    const mark = writer.current.key && sentKey(writer.current.key);
    if (mark) writeInvoiceDraft(mark, { data: true, savedAt: Date.now() }, since.current);
    return (answered: boolean) => {
      creating.current = false;
      if (!answered) setUnanswered(true);
      else if (mark) removeInvoiceDraft(mark);
    };
  }, [writePending]);
  const saveOut = useCallback(() => creating.current, []);
  const dismissUnanswered = useCallback(() => {
    if (key) removeInvoiceDraft(sentKey(key));
    setUnanswered(false);
  }, [key]);
  const unsaved = useCallback(() => {
    if (!key) return creating.current;
    const cleared = invoiceDraftsClearedSince(since.current);
    // Cleared here: this tab is signing out or switching, and leaving is the point. Elsewhere: the screen is the only
    // copy. A form back to how the page opened has nothing to lose.
    const json = latest.current.json;
    if (creating.current && cleared !== 'here') return true; // the draft is kept, but the create has no answer yet
    if (comparableDraft(latest.current.data) === comparableBaseline.current) return false;
    return cleared === 'elsewhere' || (cleared === 'none' && json !== written.current);
  }, [key]);
  const current = useCallback(() => latest.current.json, []);
  const leaveWithout = useCallback(() => { discarded.current = latest.current.json; }, []);
  /** "Leave without them" was chosen for the form on screen now. */
  const leftWithout = useCallback(() => discarded.current !== null, []);

  const state: AutosaveState | null = !key ? null
    : failed || clearedElsewhere ? 'error'
      : writtenJson !== null && json !== writtenJson ? 'dirty'
        : savedAt !== null ? 'saved' : null;
  return { state, savedAt, error: clearedElsewhere ? CLEARED_ELSEWHERE : failed ? FAILED : null, offer: offer ? { savedAt: offer.savedAt } : null, restore, discard, clear, sending, saveOut, unanswered, dismissUnanswered, unsaved, current, leaveWithout, leftWithout };
}
