/** The bills that can be chosen for a supplier credit note and what posting it would lower, for the current choices. */
import { useCallback, useEffect, useState } from 'react';
import { apiFetch, assertOk, apiErrorMessage } from '@/lib/apiFetch';
import type { SupplierCreditPreview } from '@/modules/accounting/services/ap/supplierCreditNotePreview';

const FAILED = 'Could not read the supplier\'s bills - try again';

export function useSupplierCreditPreview(supplierId: string, billId: string, total: number, keepOnAccount = false) {
  const autoApply = keepOnAccount ? 'none' : 'fifo';
  const [held, setHeld] = useState<{ key: string; preview: SupplierCreditPreview | null; error: string }>({ key: '', preview: null, error: '' });
  const [version, setVersion] = useState(0);
  const amount = Number.isFinite(total) && total > 0 ? total.toFixed(2) : '0';
  const key = supplierId ? `${supplierId}|${billId}|${amount}|${autoApply}|${version}` : '';

  useEffect(() => {
    if (!key) return;
    let current = true;
    void (async () => {
      try {
        const query = new URLSearchParams({ supplierId, billId, total: amount, autoApply });
        const res = await apiFetch(`/api/accounting/supplier-credit-note-preview?${query.toString()}`);
        await assertOk(res, FAILED);
        const json = await res.json() as { data: SupplierCreditPreview };
        if (current) setHeld({ key, preview: json.data, error: '' });
      } catch (err) {
        if (current) setHeld({ key, preview: null, error: apiErrorMessage(err, FAILED) });
      }
    })();
    return () => { current = false; };
  }, [key, supplierId, billId, amount, autoApply]);

  const fresh = held.key === key && key !== '';
  return {
    /** Only what was read for the choices on screen: a posting is compared with this. */
    preview: fresh ? held.preview : null,
    /** The last list read for this supplier, so the bill choice does not empty while an amount is typed. */
    bills: held.key.startsWith(`${supplierId}|`) ? held.preview?.bills ?? [] : [],
    error: fresh ? held.error : '',
    /** Holds while an amount is typed: it depends on the chosen bill only. */
    openingBalance: held.key.startsWith(`${supplierId}|${billId}|`) && held.preview?.openingBalance === true,
    reload: useCallback(() => setVersion((v) => v + 1), []),
  };
}
