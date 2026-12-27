/** The bills that can be chosen for a supplier credit note and what posting it would lower, for the current choices. */
import { useCallback, useEffect, useState } from 'react';
import { apiFetch, assertOk, apiErrorMessage } from '@/lib/apiFetch';
import type { SupplierCreditPreview } from '@/modules/accounting/services/ap/supplierCreditNotePreview';

const FAILED = 'Could not read the supplier\'s bills - try again';

/** The note's own figures: with them the preview also answers with the journal posting would write. */
export interface NoteDraftFigures { net: number; vat: number; glAccountId: string; creditDate: string; lines?: number }

export function useSupplierCreditPreview(
  supplierId: string, billId: string, total: number, keepOnAccount = false, note?: NoteDraftFigures,
) {
  const autoApply = keepOnAccount ? 'none' : 'fifo';
  const [held, setHeld] = useState<{ key: string; preview: SupplierCreditPreview | null; error: string }>({ key: '', preview: null, error: '' });
  const [version, setVersion] = useState(0);
  const amount = Number.isFinite(total) && total > 0 ? total.toFixed(2) : '0';
  const figures = note && Number.isFinite(note.net) && note.net > 0
    ? new URLSearchParams({ net: note.net.toFixed(2), vat: note.vat.toFixed(2), glAccountId: note.glAccountId, creditDate: note.creditDate, lines: String(note.lines ?? 1) }).toString()
    : '';
  const key = supplierId ? `${supplierId}|${billId}|${amount}|${autoApply}|${version}|${figures}` : '';

  useEffect(() => {
    if (!key) return;
    let current = true;
    void (async () => {
      try {
        const query = new URLSearchParams({ supplierId, billId, total: amount, autoApply });
        const res = await apiFetch(`/api/accounting/supplier-credit-note-preview?${query.toString()}${figures ? `&${figures}` : ''}`);
        await assertOk(res, FAILED);
        const json = await res.json() as { data: SupplierCreditPreview };
        if (current) setHeld({ key, preview: json.data, error: '' });
      } catch (err) {
        if (current) setHeld({ key, preview: null, error: apiErrorMessage(err, FAILED) });
      }
    })();
    return () => { current = false; };
  }, [key, supplierId, billId, amount, autoApply, figures]);

  const fresh = held.key === key && key !== '';
  return {
    /** Only what was read for the choices on screen: a posting is compared with this. */
    preview: fresh ? held.preview : null,
    /** The last list read for this supplier, so the bill choice does not empty while an amount is typed. */
    bills: held.key.startsWith(`${supplierId}|`) ? held.preview?.bills ?? [] : [],
    error: fresh ? held.error : '',
    /** Holds while an amount is typed: it depends on the chosen bill only. */
    openingBalance: held.key.startsWith(`${supplierId}|${billId}|`) && held.preview?.openingBalance === true,
    /** The chosen bill's VAT type and what it can still take: they hold while an amount is typed. */
    billVat: held.key.startsWith(`${supplierId}|${billId}|`) ? held.preview?.billVat ?? null : null,
    inactiveAccount: held.key.startsWith(`${supplierId}|${billId}|`) && held.preview?.inactiveAccount ? held.preview.inactiveAccount : null,
    billLeft: held.key.startsWith(`${supplierId}|${billId}|`) ? held.preview?.billLeft ?? null : null,
    reload: useCallback(() => setVersion((v) => v + 1), []),
  };
}
