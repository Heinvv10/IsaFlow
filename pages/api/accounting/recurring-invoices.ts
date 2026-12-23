/**
 * Recurring Invoices API
 * GET  — list recurring invoices (?id= one template, in the same { items, total } shape)
 * POST — create recurring invoice
 * PUT  — edit a recurring invoice
 *
 * Per-line VAT (migration 1068, recurringInvoiceLineVat): each line sends `vatType` (standard | zero_rated | exempt), or
 * the template sends the legacy header `taxRate`, never both; `amountsAre` 'exclusive' (default; an edit: the stored
 * mode) | 'inclusive'. STRICTER than before 1068 (as customer-sales-orders): `taxRate` must be a number from 0 to 100 with
 * at most 2 decimals (400), and only the standard rate on the template's next run date or 0 is accepted (400
 * INVOICE_LINE_VAT_REFUSED; a 14% or 7.55% template is refused); a line needs a description; a company not registered
 * for VAT may send no VAT at all (400 INVOICE_VAT_NOT_REGISTERED): omit `taxRate` or send 0. A body in the old shape
 * (lines of description / quantity / unitPrice and a header taxRate of 15 or 0) keeps working: its lines are typed
 * standard / zero-rated. An edit that changes no amount (the quantities, unit prices, types and mode as stored; a
 * description or the order may change) keeps the stored figures (a legacy template stays legacy).
 * An edit body that leaves `description` out keeps it; null or '' clears it. taxRate / amountsAre only with lineItems.
 * `version` (the template's, as loaded): an edit based on an older one is a 409 RECURRING_INVOICE_EDIT_CONFLICT; an edit
 * that sends `lineItems` without a version is a 409 RECURRING_INVOICE_PAGE_OUTDATED (a page or client from before the
 * version: reload), for every template; an edit with no lines (the name, the dates) may leave it out. A TYPED template's
 * lines sent with no vatType, no amountsAre and no taxRate is that 409 too. A NO-VAT template of a company registered since
 * needs each changed line's vatType, a header taxRate included (400 INVOICE_LINE_VAT_REFUSED). A line's quantity and
 * unitPrice must be numbers (a number or a numeric string; null, '' or a boolean is a 400) of at most 2 decimals that come
 * to at least a cent, else a 400 naming the line; a line already saved with more decimals may be resent as it is.
 * `noVat: true` (create and edit): the page priced the lines with NO VAT because it read the company as not registered.
 * The edit page sends it only when it re-prices lines (a save that leaves the lines as loaded sends none and is kept as
 * stored). The server prices such a body with no VAT, never keeps the stored figures for it, and refuses it (400
 * INVOICE_LINE_VAT_REFUSED) when the company is registered now; a noVat that is not a boolean, or one sent with a taxRate
 * other than 0 or a line's vatType, is a 400. The page sends `taxRate: 0` beside it: a build from before per-line VAT
 * (a switch-over, a rollback) reads that as "no VAT" and would price an absent rate at 15%.
 * The PUT answers `{ updated, version, template }`: the new version and the template as now stored (`template` null if
 * that read failed; the edit is saved either way).
 */

import type { NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { respondIfLockTimeout } from '@/lib/apiDocumentLock';
import { apiResponse } from '@/lib/apiResponse';
import { withAuth, type AuthenticatedNextApiRequest, type CompanyAuthedRequest, withWriteAccess} from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { log } from '@/lib/logger';
import { sql, withSavepoint, type DbRow } from '@/lib/neon';
import {
  assertEditDatesConsistent,
  nextPutSavepoint,
  parseDescriptionEdit,
  parseEndDateEdit,
  parseNextRunDateEdit,
  RecurringInvoiceEditError,
} from '@/modules/accounting/services/ar/recurringInvoiceEdit';
import { editPricingDate, priceRecurringLines, rearrangeTemplateLines } from '@/modules/accounting/services/ar/recurringInvoiceLineVat';
import { assertEditBasis, RecurringInvoiceEditConflict } from '@/modules/accounting/services/ar/recurringInvoiceEditBasis';
import { LineValidationError } from '@/modules/accounting/services/ar/quoteLineChecks';
import { InvoiceLineVatRefusal, InvoiceVatNotRegisteredRefusal } from '@/modules/accounting/services/ar/invoiceLineVatTypes';
import { CustomerNotInCompanyError } from '@/modules/accounting/services/core/contactDirectoryService';
import { lockRecurringTemplate } from '@/modules/accounting/services/ar/recurringInvoiceLock';
import {
  getRecurringInvoices,
  createRecurringInvoice,
} from '@/modules/accounting/services/ar/recurringInvoiceService';

/** A refusal raised before any write, answered 400 with its message (and its code, for a VAT refusal). */
function refusal(err: unknown): { message: string; details?: { code: string } } | null {
  if (err instanceof InvoiceLineVatRefusal || err instanceof InvoiceVatNotRegisteredRefusal) return { message: err.message, details: { code: err.code } };
  if (err instanceof RecurringInvoiceEditError || err instanceof LineValidationError || err instanceof CustomerNotInCompanyError) return { message: err.message };
  return null;
}

async function handler(req: AuthenticatedNextApiRequest, res: NextApiResponse) {
  const { companyId } = req as CompanyAuthedRequest;

  if (req.method === 'GET') {
    const { id, status, clientId, limit, offset } = req.query;
    // One id, as a string: a repeated ?id= must not fall back to the whole list.
    if (id !== undefined && typeof id !== 'string') return apiResponse.badRequest(res, 'id must be a single template id');
    const result = await getRecurringInvoices(companyId, {
      // ?id= reads one template (the edit page), in the list's { items, total } shape.
      id,
      status: status as string,
      clientId: clientId as string,
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined,
    });
    return apiResponse.success(res, result);
  }

  if (req.method === 'POST') {
    const userId = req.user.id;
    try {
      const item = await createRecurringInvoice(companyId, req.body, userId);
      return apiResponse.success(res, item);
    } catch (err) {
      const refused = refusal(err);
      if (refused) return apiResponse.badRequest(res, refused.message, refused.details);
      if (respondIfLockTimeout(res, err)) return;
      log.error('Recurring invoice create failed', { error: err }, 'accounting-api');
      return apiResponse.badRequestFromError(res, err, 'Create failed');
    }
  }

  if (req.method === 'PUT') {
    const { id, templateName, frequency, lineItems } = req.body;
    if (!id) return apiResponse.badRequest(res, 'id is required');
    try {
      const endDate = parseEndDateEdit(req.body);
      const nextRun = parseNextRunDateEdit(req.body);
      if (req.body.taxRate != null && lineItems == null) {
        return apiResponse.badRequest(res, 'taxRate can only be changed together with lineItems');
      }
      if (req.body.amountsAre != null && lineItems == null) {
        return apiResponse.badRequest(res, 'amountsAre can only be changed together with lineItems');
      }
      const description = parseDescriptionEdit(req.body);
      // Row-locked read of the stored template: the lines an edit is matched against (an unchanged edit keeps them and
      // their figures), and nothing may change them between this read and the UPDATE.
      const stored = await lockRecurringTemplate(companyId, id, 'edit');
      if (!stored) return apiResponse.notFound(res, 'Recurring invoice', id);
      // The UPDATE below only matches active/paused rows; without this a
      // cancelled or completed template answered {updated:true} and wrote nothing.
      if (stored.status !== 'active' && stored.status !== 'paused') {
        return apiResponse.conflict(res, `A ${String(stored.status)} recurring invoice cannot be edited`);
      }
      assertEditDatesConsistent(endDate, nextRun, stored);
      // The version the page loaded, and a page from before per-line VAT (recurringInvoiceEditBasis): 409, before any write.
      assertEditBasis(req.body, stored);
      // Migration 1068 (recurringInvoiceLineVat): the lines priced at the next run date the edit leaves, each line's type
      // or the legacy taxRate; an edit naming no mode keeps the stored one. W1 and VAT refusals before any write.
      const priced = lineItems == null ? null : await priceRecurringLines(companyId, {
        clientId: stored.client_id ? String(stored.client_id) : null, date: editPricingDate(nextRun, stored), lines: lineItems,
        taxRate: req.body.taxRate, amountsAre: req.body.amountsAre ?? stored.amounts_are, stored, noVat: req.body.noVat,
      });
      // What the edit writes to the lines (recurringInvoiceLineVat.PricedTemplate): 'price' = lines and figures as priced;
      // 'rearrange' = a kept edit that re-orders lines or describes them differently: the STORED JSON
      // elements, in the order sent, with only `description` replaced (rearrangeTemplateLines, in SQL, so every other field
      // keeps its stored text); nothing (no lineItems, or a kept edit that changed nothing) = line_items untouched.
      const write = priced === null ? 'none' : !priced.kept ? 'price' : priced.keptPlan ? 'rearrange' : 'none';
      const lines = write === 'none' ? null : JSON.stringify(priced!.lineItems);
      const price = write === 'price';
      // R-035 PR4 review F1: an edit that changes what the template bills makes the editor an author of every invoice it
      // mints from now on, and so does one that says something else on a line (`reworded`). An order, or a description's case
      // or spacing, does not: no author.
      // One savepoint for both writes: a failed line rewrite takes the edit's other changes with it (the 4xx below
      // COMMITs whatever is left, so nothing of a half-made edit may be).
      const newVersion = await withSavepoint(nextPutSavepoint(), async () => {
        const updated = (await sql`
          UPDATE recurring_invoices SET
            content_authors = CASE WHEN ${priced?.reworded === true}::BOOLEAN OR ${price}::BOOLEAN
                AND (line_items, subtotal, tax_amount, total_amount, amounts_are) IS DISTINCT FROM
                    (${lines}::JSONB, ${priced?.subtotal ?? null}::NUMERIC, ${priced?.tax ?? null}::NUMERIC,
                     ${priced?.total ?? null}::NUMERIC, ${priced?.amountsAre ?? null}::TEXT)
              THEN approval_add_author(content_authors, ${req.user.id}::UUID) ELSE content_authors END,
            template_name = COALESCE(${templateName || null}, template_name),
            frequency = COALESCE(${frequency || null}, frequency),
            next_run_date = COALESCE(${nextRun.value}::DATE, next_run_date),
            end_date = CASE WHEN ${endDate.provided}::BOOLEAN THEN ${endDate.value}::DATE ELSE end_date END,
            description = CASE WHEN ${description.provided}::BOOLEAN THEN ${description.value} ELSE description END,
            line_items = CASE WHEN ${price}::BOOLEAN THEN ${lines}::JSONB ELSE line_items END,
            tax_rate = CASE WHEN ${price}::BOOLEAN THEN ${priced?.taxRate ?? null}::NUMERIC ELSE tax_rate END,
            subtotal = CASE WHEN ${price}::BOOLEAN THEN ${priced?.subtotal ?? null}::NUMERIC ELSE subtotal END,
            tax_amount = CASE WHEN ${price}::BOOLEAN THEN ${priced?.tax ?? null}::NUMERIC ELSE tax_amount END,
            total_amount = CASE WHEN ${price}::BOOLEAN THEN ${priced?.total ?? null}::NUMERIC ELSE total_amount END,
            amounts_are = CASE WHEN ${price}::BOOLEAN THEN ${priced?.amountsAre ?? null}::TEXT ELSE amounts_are END,
            -- Bumped by the statement that writes the lines: a rearrange's own (rearrangeTemplateLines), else this one.
            version = CASE WHEN ${write === 'rearrange'}::BOOLEAN THEN version ELSE version + 1 END,
            updated_at = NOW()
          WHERE id = ${id}::UUID AND company_id = ${companyId} AND status IN ('active', 'paused')
          RETURNING version
        `) as DbRow[];
        // A kept re-order / description edit: the stored elements rewritten in place (recurringInvoiceLineVat), in this request.
        if (write === 'rearrange') {
          return rearrangeTemplateLines(companyId, id, priced!.keptPlan!.map((p, o) => ({ o, i: p.index, d: p.description })), lines);
        }
        return updated[0] ? Number(updated[0].version) : null;
      });
      log.info('Recurring invoice updated', { id });
      // The new version, and the template as now stored: the page's baseline for its next save. The read has its own
      // savepoint: a failure there must not abort the request's transaction and lose the edit just written; the answer
      // is then template null (the page says to reload).
      let template: unknown = null;
      try {
        template = await withSavepoint(nextPutSavepoint(), async () => (await getRecurringInvoices(companyId, { id })).items[0] ?? null);
      } catch (readErr) {
        log.error('Recurring invoice read after update failed', { id, error: readErr }, 'accounting-api');
      }
      return apiResponse.success(res, { updated: true, version: newVersion, template });
    } catch (err) {
      if (err instanceof RecurringInvoiceEditConflict) return apiResponse.conflict(res, err.message, { code: err.code });
      const refused = refusal(err);
      if (refused) return apiResponse.badRequest(res, refused.message, refused.details);
      if (respondIfLockTimeout(res, err)) return;
      log.error('Recurring invoice update failed', { error: err }, 'accounting-api');
      return apiResponse.badRequest(res, 'Update failed');
    }
  }

  return apiResponse.methodNotAllowed(res, req.method || 'UNKNOWN', ['GET', 'POST', 'PUT']);
}

 
export default withAuth(withErrorHandler(withCsrf(withWriteAccess(handler))));
