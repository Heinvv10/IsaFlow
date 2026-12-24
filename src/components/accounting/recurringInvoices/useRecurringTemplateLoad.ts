/**
 * Loads one recurring-invoice template for the edit page. The editor is remounted per id, so this hook only
 * guards against a response landing after unmount; `loaded` is true once the template has been found. `original` is the
 * template's lines and mode as loaded (recurringFormVat: a legacy template left unchanged is sent with no types).
 * `apply` puts a template row on the page: the load's, and the one a save answers with (the new baseline).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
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

/** A template version as the server sends it: a whole number, else unknown (a save then cannot be based on it). */
export const templateVersion = (v: unknown): number | undefined => (Number.isSafeInteger(v) ? Number(v) : undefined);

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

  // Puts a template row (the GET's, or the one a save answers with) on the page: its form, lines, mode, the baseline the
  // next save is compared against (`original`) and the version that save is based on.
  const apply = useCallback((found: Record<string, unknown>) => {
    setLoadError('');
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
    version.current = templateVersion(found.version);
    setLoaded(true);
  }, []);

  useEffect(() => {
    // `cancelled` guards StrictMode's double effect and unmount (a response landing after either is dropped). It does
    // not cover an id change: this hook assumes a remount per id, so the caller must key the component by id.
    let cancelled = false;
    apiFetch(`/api/accounting/recurring-invoices?id=${encodeURIComponent(id)}`)
      .then(async r => { await assertOk(r, 'Could not load the recurring invoice - try again'); return r.json(); })
      .then((json: { data?: { items?: Record<string, unknown>[] } }) => {
        if (cancelled) return;
        // Ids compare case-blind, as the database's uuid does.
        const found = json.data?.items?.find(i => String(i.id).toLowerCase() === id.toLowerCase());
        if (!found) { setLoadError('Recurring invoice not found'); return; }
        apply(found);
      })
      .catch(err => {
        if (cancelled) return;
        log.error('Failed to load recurring invoice', { id, error: err }, 'recurring-edit');
        setLoadError(apiErrorMessage(err, 'Could not load the recurring invoice - try again'));
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [id, apply]);

  return { form, setForm, lines, setLines, taxMode, setTaxMode, original, version, loading, loaded, loadError, loadedDates, apply };
}
