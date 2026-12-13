/**
 * Bulk "Change VAT" dialog state: pick a code -> Preview (a dry run of every batch of 25: nothing is written) ->
 * Confirm (the change, batch by batch, each line pinned to the journal the preview saw) -> the combined result.
 */
import { useCallback, useState } from 'react';
import { changeVatInBatches, type ChangeVatCode, type CombinedResult } from './changeVatApi';

export type ChangeVatPhase = 'pick' | 'previewing' | 'preview' | 'confirming' | 'result';

export interface ChangeVatState {
  phase: ChangeVatPhase;
  code: ChangeVatCode | null;
  preview: CombinedResult | null;
  result: CombinedResult | null;
  progress: { done: number; total: number } | null;
  /** Something was written (a confirm was sent): the page reloads when the dialog closes. */
  changed: boolean;
}

const INITIAL: ChangeVatState = { phase: 'pick', code: null, preview: null, result: null, progress: null, changed: false };

export function useChangeVat() {
  const [state, setState] = useState<ChangeVatState>(INITIAL);

  const setCode = useCallback((code: ChangeVatCode | null) => {
    setState((s) => (s.phase === 'pick' || s.phase === 'preview' ? { ...INITIAL, code, changed: s.changed } : s));
  }, []);

  const runPreview = useCallback(async (ids: readonly string[], code: ChangeVatCode) => {
    const all = [...ids];
    setState((s) => ({ ...s, phase: 'previewing', progress: { done: 0, total: all.length } }));
    const preview = await changeVatInBatches(all, code, true, {
      onProgress: (done, total) => setState((s) => ({ ...s, progress: { done, total } })),
    });
    setState((s) => ({ ...s, phase: 'preview', preview, progress: null }));
  }, []);

  const confirm = useCallback(async (code: ChangeVatCode, preview: CombinedResult) => {
    const toChange = preview.changed.map((c) => c.id);
    const expectedJournals = Object.fromEntries(preview.changed.map((c) => [c.id, c.originalJournalEntryId]));
    setState((s) => ({ ...s, phase: 'confirming', changed: true, progress: { done: 0, total: toChange.length } }));
    const result = await changeVatInBatches(toChange, code, false, {
      expectedJournals,
      onProgress: (done, total) => setState((s) => ({ ...s, progress: { done, total } })),
    });
    // The lines the preview already skipped or found unchanged are part of the outcome the person reads.
    result.skipped.push(...preview.skipped);
    result.unchanged.push(...preview.unchanged);
    setState((s) => ({ ...s, phase: 'result', result, progress: null }));
  }, []);

  const reset = useCallback(() => setState(INITIAL), []);
  return { state, setCode, runPreview, confirm, reset };
}
