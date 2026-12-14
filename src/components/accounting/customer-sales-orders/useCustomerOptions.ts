/**
 * The customers a sales-order modal offers (contactDirectoryService.listCustomers: the first 200). The picked
 * customer's VAT default is read from its own record (useCustomerLookup), not from this list, and an edit adds the
 * order's own customer when the list does not hold it.
 */
import { useEffect, useState } from 'react';
import { apiErrorMessage, apiFetch, assertOk } from '@/lib/apiFetch';

export interface CustomerOption { id: string; name: string }

export function useCustomerOptions(): { customers: CustomerOption[]; error: string } {
  const [customers, setCustomers] = useState<CustomerOption[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    apiFetch('/api/accounting/customers')
      .then(async (r) => { await assertOk(r, 'Could not load customers - try again'); return r.json(); })
      .then((json: { data?: CustomerOption[] }) => {
        const list = Array.isArray(json.data) ? json.data : [];
        if (live) setCustomers(list.map((c) => ({ id: String(c.id), name: String(c.name) })));
      })
      .catch((err: unknown) => { if (live) setError(apiErrorMessage(err, 'Could not load customers - try again')); });
    return () => { live = false; };
  }, []);
  return { customers, error };
}
