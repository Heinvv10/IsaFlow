/**
 * Loads one recurring-invoice template for the edit page. The editor is remounted per id, so this hook only
 * guards against a response landing after unmount; `loaded` is true once the template has been found. `original` is the
 * template's lines and mode as loaded (recurringFormVat: a legacy template left unchanged is sent with no types).
 */

import { useEffect, useRef, useState } from 'react';
import { apiFetch, assertOk, apiErrorMessage } from '@/lib/apiFetch';
import { log } from '@/lib/logger';
import type { TaxMode } from '@/components/accounting/customer-invoices/taxMode';
import type { EditDates } from './recurringEditDates';
import { blankTemplateLine, loadedTemplate, type LoadedTemplate, type TemplateFormLine } from './recurringFormVat';

export interface TemplateForm {
  templateName: string;
  clientId: string;
  frequency: string;
  nextRunDate: string;
  endDate: string;
  description: string;
}

const INITIAL_FORM: TemplateForm = {
  templateName: '',
  clientId: '',
  frequency: 'monthly',
  nextRunDate: '',
  endDate: '',
  description: '',
};

const day = (v: unknown): string => String(v ?? '').slice(0, 10);

export function useRecurringTemplateLoad(id: string) {
  const [form, setForm] = useState<TemplateForm>(INITIAL_FORM);
  const [lines, setLines] = useState<TemplateFormLine[]>(() => [blankTemplateLine()]);
  const [taxMode, setTaxMode] = useState<TaxMode>('exclusive');
  const original = useRef<LoadedTemplate | undefined>(undefined);
  // The template's version as loaded (migration 1068): the save sends it, and a save from an older one is refused (409).
  const version = useRef<number | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const loadedDates = useRef<EditDates>({ nextRunDate: '', endDate: '' });

  useEffect(() => {
    // `cancelled` guards StrictMode's double effect and unmount. It does not cover an id change: this hook
    // assumes a remount per id, so the caller must key the component by id.
    let cancelled = false;
    apiFetch('/api/accounting/recurring-invoices')
      .then(async r => { await assertOk(r, 'Could not load the recurring invoice - try again'); return r.json(); })
      .then((json: { data?: { items?: Record<string, unknown>[] } }) => {
        if (cancelled) return;
        const found = json.data?.items?.find(i => i.id === id);
        if (!found) { setLoadError('Recurring invoice not found'); return; }
        const loadedT = loadedTemplate(found);
        const rows = loadedT.lines;
        loadedDates.current = {
          nextRunDate: day(found.nextRunDate ?? found.next_run_date),
          endDate: day(found.endDate ?? found.end_date),
        };
        setForm({
          templateName: String(found.templateName ?? found.template_name ?? ''),
          clientId: String(found.clientId ?? found.client_id ?? ''),
          frequency: String(found.frequency ?? 'monthly'),
          ...loadedDates.current,
          description: String(found.description ?? ''),
        });
        if (rows.length > 0) setLines(rows);
        setTaxMode(loadedT.mode);
        original.current = rows.length > 0 ? loadedT : undefined;
        version.current = Number.isSafeInteger(found.version) ? Number(found.version) : undefined;
        setLoaded(true);
      })
      .catch(err => {
        if (cancelled) return;
        log.error('Failed to load recurring invoice', { id, error: err }, 'recurring-edit');
        setLoadError(apiErrorMessage(err, 'Could not load the recurring invoice - try again'));
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [id]);

  return { form, setForm, lines, setLines, taxMode, setTaxMode, original, version, loading, loaded, loadError, loadedDates };
}
