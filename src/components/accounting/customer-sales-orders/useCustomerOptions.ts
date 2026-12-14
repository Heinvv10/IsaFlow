/**
 * The customers a sales-order modal offers, with each one's `default_vat_type` (contactDirectoryService.listCustomers):
 * a line with no type of its own takes it (formVat.lineVatType), as the quote modal's lines do.
 */
import { useEffect, useState } from 'react';
import { apiErrorMessage, apiFetch, assertOk } from '@/lib/apiFetch';

export interface CustomerOption { id: string; name: string; default_vat_type?: string | null }

export function useCustomerOptions(): { customers: CustomerOption[]; error: string } {
  const [customers, setCustomers] = useState<CustomerOption[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    apiFetch('/api/accounting/customers')
      .then(async (r) => { await assertOk(r, 'Could not load customers - try again'); return r.json(); })
      .then((json: { data?: CustomerOption[] }) => {
        const list = Array.isArray(json.data) ? json.data : [];
        if (live) setCustomers(list.map((c) => ({ id: String(c.id), name: String(c.name), default_vat_type: c.default_vat_type ?? null })));
      })
      .catch((err: unknown) => { if (live) setError(apiErrorMessage(err, 'Could not load customers - try again')); });
    return () => { live = false; };
  }, []);
  return { customers, error };
}
