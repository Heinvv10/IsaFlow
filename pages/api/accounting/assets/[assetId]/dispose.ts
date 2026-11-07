/**
 * POST /api/accounting/assets/:assetId/dispose
 * Dispose an asset with full policy + tax gain/loss calculation and GL posting.
 */

import type { NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { ledgerDaysOf } from '@/modules/accounting/services/gl/journalDateGuard';
import { journalDayWindowError } from '@/modules/accounting/utils/journalDateWindow';
import { withAuth, withWriteAccess, type AuthenticatedNextApiRequest, type CompanyAuthedRequest } from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { sql } from '@/lib/neon';
import { log } from '@/lib/logger';
import { VALID_DISPOSAL_METHODS } from '@/modules/accounting/services/items/assetService';
import { calculateDisposalResult } from '@/modules/accounting/services/items/farDisposalService';
import {
  postAssetDisposalToGL,
  missingAssetAccountMessage,
  resolveAssetAccountId,
} from '@/modules/accounting/services/gl/glCrossModuleHooks';

type Row = Record<string, unknown>;

async function handler(req: AuthenticatedNextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') return apiResponse.methodNotAllowed(res, req.method!, ['POST']);

  const companyId = (req as unknown as CompanyAuthedRequest).companyId;
  const userId = String(req.user.id);
  const { assetId } = req.query as { assetId: string };

  const { proceeds = 0, disposalDate, disposalType, notes } = req.body as {
    proceeds?: unknown;
    disposalDate?: string;
    disposalType?: string;
    notes?: string;
  };

  if (!disposalDate) return apiResponse.badRequest(res, 'disposalDate is required');
  // Proceeds before any write too: "abc" / NaN / a negative reached the journal and died there as "Entry is not balanced".
  // Only a number or a plain decimal string with at most 2 decimals: Number() would read [5] as 5, "0x10" as 16 and
  // "" as 0, and a sub-cent amount died in the journal. The ceiling (checked below once the
  // journal's totals are known) is numeric(15,2), the precision of every column proceeds or the gain flows into
  // (gl_journal_lines.debit/credit, assets.disposal_amount, asset_disposals.disposal_amount/.gain_loss): 9,999,999,999,999.99.
  // One rule for both input types: the canonical text must be a plain decimal with at most 2 decimals (a number goes
  // through String(), so 1e-7, 1e+21, 0.1+0.2 and NaN all fail), and the cents come from that text, not from n * 100
  // (doubles near 1e13 are too coarse for a tolerance on the product).
  const text = typeof proceeds === 'number' ? String(proceeds) : typeof proceeds === 'string' ? proceeds.trim() : '';
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!m) return apiResponse.badRequest(res, 'proceeds must be an amount of 0 or more, in whole cents');
  const cents = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  const proceedsNum = cents / 100;
  // Validated before any write (a 4xx commits). assets.disposal_method and asset_disposals.disposal_method are the
  // columns carrying the app's DisposalMethod values; assets.disposal_type has a different CHECK (mig 361) and is
  // not written here.
  if (disposalType && !(VALID_DISPOSAL_METHODS as readonly string[]).includes(disposalType)) {
    return apiResponse.badRequest(res, `Invalid disposal method. Use one of: ${VALID_DISPOSAL_METHODS.join(', ')}`);
  }
  // asset_disposals.disposal_method is NOT NULL: a caller that names none is a sale when it took proceeds, else a write-off.
  const disposalMethod = disposalType || (proceedsNum > 0 ? 'sale' : 'write_off');
  // The ledger-date window on the day Postgres reads (gl/journalDateGuard), BEFORE the disposal's first write: a 400
  // later would commit the ledger row and the disposal type without the journal (see the GL note below).
  const disposalDay = (await ledgerDaysOf([disposalDate])).get(disposalDate) ?? null;
  const outsideWindow = disposalDay === null ? null : journalDayWindowError(disposalDay);
  if (outsideWindow) return apiResponse.badRequest(res, outsideWindow);

  // Load asset with accumulated depreciation and category data
  // FOR NO KEY UPDATE: the already-disposed check below is only meaningful while
  // the row is held. Two concurrent disposals would otherwise both read
  // status != 'disposed' and both post a disposal journal for the same asset.
  // NO KEY (round 3, brk-fleet B1): this changes no key column, and FOR UPDATE
  // conflicted with the FOR KEY SHARE a bank-line link and a fleet-record create
  // take — while this waited on journal numbering, that closed a deadlock cycle.
  const assetRows = (await sql`
    SELECT
      a.id, a.asset_number, a.name, a.purchase_price AS cost,
      a.accumulated_depreciation AS policy_acc_dep,
      COALESCE(a.tax_accumulated_depreciation, 0) AS tax_acc_dep,
      a.status,
      a.category_id,
      a.gl_asset_account_id
    FROM assets a
    WHERE a.id = ${assetId}::UUID
      AND a.company_id = ${companyId}::UUID
    FOR NO KEY UPDATE
  `) as Row[];

  if (!assetRows[0]) return apiResponse.notFound(res, 'Asset not found');

  const asset = assetRows[0];
  if (asset.status === 'disposed') return apiResponse.badRequest(res, 'Asset is already disposed');

  // The fixed-asset account is the disposal journal's only credit leg. Check it
  // HERE, before the asset_period_ledger write below: withAuth finalises on
  // `statusCode >= 500`, so a 4xx commits — a late 400 would leave the ledger
  // row behind with no journal. Uses the same resolver postAssetDisposalToGL
  // uses, so this gate and the service can never disagree about what counts as
  // resolvable (they did while the route ran its own COALESCE and the service
  // gained a fallback).
  if (!(await resolveAssetAccountId(companyId, assetId))) {
    return apiResponse.badRequest(res, missingAssetAccountMessage(String(asset.asset_number ?? assetId), assetId));
  }

  const cost = Number(asset.cost);
  const policyAccDep = Number(asset.policy_acc_dep ?? 0);
  const taxAccDep = Number(asset.tax_acc_dep ?? 0);

  const calc = calculateDisposalResult({ cost, policyAccDep, taxAccDep, proceeds: proceedsNum });

  // The journal balance trigger (check_journal_balance) sums the entry's debits and credits into NUMERIC(15,2): the
  // entry's TOTAL, not just proceeds, must fit. Debits = proceeds + accumulated depreciation + any loss; credits = cost + any
  // gain. Refused here, before the first write (a 4xx commits). The running per-account, per-period total in
  // gl_account_balances is also NUMERIC(15,2); that one cannot be checked statically and only matters at ~1e13 cumulative.
  const centsOf = (n: number) => Math.round(n * 100);
  const debitCents = cents + centsOf(Math.max(0, policyAccDep)) + centsOf(Math.max(0, -calc.policyGainLoss));
  const creditCents = centsOf(Math.max(0, cost)) + centsOf(Math.max(0, calc.policyGainLoss));
  if (Math.max(debitCents, creditCents) > 999999999999999) {
    return apiResponse.badRequest(res, 'proceeds are too large: the disposal journal total would exceed 9,999,999,999,999.99');
  }

  log.info('Asset disposal calculated', {
    assetId, policyGainLoss: calc.policyGainLoss,
    taxGainLoss: calc.taxGainLoss, recoupment: calc.recoupment,
  }, 'accounting');

  // Update asset_period_ledger disposal fields for current period
  const yyyymm = disposalDate.replace(/-/g, '').slice(0, 6);
  await sql`
    INSERT INTO asset_period_ledger (
      company_id, asset_id, period_date, yyyymm,
      policy_cost, policy_opening_acc_dep, policy_current_dep,
      policy_closing_acc_dep, policy_carrying_amount,
      tax_cost, tax_opening_acc_dep, tax_current_dep,
      tax_closing_acc_dep, tax_carrying_amount,
      disposal_proceeds, policy_profit_loss, tax_profit_loss
    ) VALUES (
      ${companyId}::UUID, ${assetId}::UUID,
      ${disposalDate}::DATE, ${yyyymm},
      ${cost}, ${policyAccDep}, 0,
      ${policyAccDep}, ${calc.policyCarryingAmount},
      ${cost}, ${taxAccDep}, 0,
      ${taxAccDep}, ${calc.taxCarryingAmount},
      ${proceedsNum}, ${calc.policyGainLoss}, ${calc.taxGainLoss}
    )
    ON CONFLICT (company_id, asset_id, yyyymm) DO UPDATE SET
      disposal_proceeds   = EXCLUDED.disposal_proceeds,
      policy_profit_loss  = EXCLUDED.policy_profit_loss,
      tax_profit_loss     = EXCLUDED.tax_profit_loss,
      updated_at          = NOW()
  `;

  await sql`
    UPDATE assets SET disposal_method = ${disposalMethod} WHERE id = ${assetId}::UUID AND company_id = ${companyId}::UUID
  `;

  // A GL failure here must fail the whole disposal. postAssetDisposalToGL used
  // to swallow its errors and return null, which let this route answer 200 with
  // journalEntryId: null — an asset retired from the register with no journal.
  // It throws now, and withAuth rolls back on the resulting 5xx, taking the
  // asset_period_ledger row, the assets.disposal_method update and the asset_disposals row above with it.
  //
  // Note the 400 for a missing asset account is raised BEFORE any write (see
  // above), not from a catch here: withAuth finalises on `statusCode >= 500`,
  // so a 4xx COMMITs — 400-ing at this point would persist the disposal row
  // without its journal, which is the bug being fixed.
  const entryId = await postAssetDisposalToGL(companyId, {
    assetId,
    policyAccDep,
    cost,
    gainLoss: calc.policyGainLoss,
    proceeds: proceedsNum,
    disposalDate,
    notes,
  }, userId);

  // The disposal log (Disposals page, MCP reconcile_fixed_assets). asset_disposals has no company_id: the asset row
  // read and locked above is this company's (company_id in its WHERE), so the insert is tenant-safe. Same transaction
  // as the journal: a throw here is a 5xx and rolls the journal back with it.
  await sql`
    INSERT INTO asset_disposals (asset_id, disposal_date, disposal_method, disposal_amount, book_value_at_disposal,
      gain_loss, reason, journal_entry_id, created_by)
    VALUES (${assetId}::UUID, ${disposalDate}::DATE, ${disposalMethod}, ${proceedsNum}, ${calc.policyCarryingAmount},
      ${calc.policyGainLoss}, ${notes ?? null}, ${entryId}::UUID, ${userId})
  `;

  return apiResponse.success(res, {
    assetId,
    policyCarryingAmount: calc.policyCarryingAmount,
    taxCarryingAmount: calc.taxCarryingAmount,
    policyGainLoss: calc.policyGainLoss,
    taxGainLoss: calc.taxGainLoss,
    recoupment: calc.recoupment,
    hasRecoupment: calc.hasRecoupment,
    capitalGain: calc.capitalGain,
    journalEntryId: entryId,
  });
}

// withWriteAccess (owner/admin/manager) was missing: this route posts a GL
// journal and retires an asset, but was the only one of the accounting posting
// routes a `viewer` could call. receipt-to-journal, gl-import, expense-claims
// post and the sibling gl-account writer all carry it.
export default withAuth(withCsrf(withErrorHandler(withWriteAccess(handler as Parameters<typeof withWriteAccess>[0]))));
