/**
 * Bulk "Change VAT" (docs/design/bank-bulk-change-vat.md): the route takes at most 25 lines per call, so a larger
 * selection is sent in batches of 25, one after another, and the answers are combined into one result. A batch that
 * fails stops the run: the lines of the batches before it stand (each was answered), the rest are reported as not sent.
 */
import { apiJson } from '@/lib/apiFetch';

const URL = '/api/accounting/bank-transactions-change-vat';
export const CHANGE_VAT_BATCH = 25;

export type ChangeVatCode = 'none' | 'standard' | 'zero_rated' | 'exempt';
export type ChangeVatResult = Awaited<ReturnType<typeof apiJson<typeof URL>>>;

export interface CombinedResult extends Omit<ChangeVatResult, 'dryRun' | 'toVatCode'> {
  /** Ids never sent because an earlier batch failed. */
  notSent: string[];
  /** The failure that stopped the run, if any. */
  error: string | null;
}

export async function postChangeVat(
  ids: string[], vatCode: ChangeVatCode, dryRun: boolean, expectedJournals?: Record<string, string>,
): Promise<ChangeVatResult> {
  const out = await apiJson(URL, {
    method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ transactionIds: ids, vatCode, dryRun, ...(expectedJournals ? { expectedJournals } : {}) }),
  }, dryRun ? 'Could not preview the VAT change - try again' : 'Could not change the VAT - try again');
  if (!out || !Array.isArray(out.changed) || !Array.isArray(out.skipped) || !Array.isArray(out.unchanged)) {
    throw new Error('The VAT change answer was not understood - reload the page and try again');
  }
  return out;
}

export const emptyCombined = (): CombinedResult => ({
  changed: [], unchanged: [], skipped: [], totals: { outputVatDelta: 0, inputVatDelta: 0 }, notSent: [], error: null,
});

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Every id, in batches of 25, combined. `onProgress(done, total)` after each batch. */
export async function changeVatInBatches(
  ids: string[], vatCode: ChangeVatCode, dryRun: boolean,
  opts: { expectedJournals?: Record<string, string>; onProgress?: (done: number, total: number) => void } = {},
): Promise<CombinedResult> {
  const out = emptyCombined();
  for (let i = 0; i < ids.length; i += CHANGE_VAT_BATCH) {
    const batch = ids.slice(i, i + CHANGE_VAT_BATCH);
    try {
      const expected = opts.expectedJournals
        ? Object.fromEntries(batch.filter((id) => opts.expectedJournals![id]).map((id) => [id, opts.expectedJournals![id]!]))
        : undefined;
      const r = await postChangeVat(batch, vatCode, dryRun, expected);
      out.changed.push(...r.changed);
      out.unchanged.push(...r.unchanged);
      out.skipped.push(...r.skipped);
      out.totals.outputVatDelta = round2(out.totals.outputVatDelta + r.totals.outputVatDelta);
      out.totals.inputVatDelta = round2(out.totals.inputVatDelta + r.totals.inputVatDelta);
    } catch (err) {
      out.error = err instanceof Error ? err.message : 'The request failed - try again';
      out.notSent = ids.slice(i);
      break;
    }
    opts.onProgress?.(Math.min(i + CHANGE_VAT_BATCH, ids.length), ids.length);
  }
  return out;
}
