/**
 * Purchases by Item Report API
 * GET: Purchase analysis grouped by product or catalogue item for a date range
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import { sql } from '@/lib/neon';
import { apiResponse } from '@/lib/apiResponse';
import { withAuth, type CompanyAuthedRequest, withWriteAccess} from '@/lib/auth';
import { log } from '@/lib/logger';
import { withErrorHandler } from '@/lib/api-error-handler';
import { csvCell } from '@/lib/csv';
import { COMMITTING_PO_STATUSES } from '@/modules/accounting/services/budgets/poCommitStatus';

// An order is a purchase once approved; closed is a finished one. Draft, submitted and cancelled are not.
const PURCHASE_STATUSES: string[] = [...COMMITTING_PO_STATUSES, 'closed'];

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') return apiResponse.methodNotAllowed(res, req.method!, ['GET']);

  try {
    const companyId = (req as CompanyAuthedRequest).companyId;
    const from = (req.query.from as string) || new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString().split('T')[0];
    const to = (req.query.to as string) || new Date().toISOString().split('T')[0];
    const format = req.query.format as string;

    // Keyed as item-movement: the product when the line resolves to one of this company's, else its catalogue item. A line with
    // neither goes into one "unlinked" row (listed last), so the report's total is not short of what was ordered.
    const rows = await sql`
      WITH lines AS (
        SELECT poi.purchase_order_id, poi.quantity, poi.line_total,
          CASE WHEN p.id IS NOT NULL THEN 'product' WHEN it.id IS NOT NULL THEN 'item' ELSE 'unlinked' END AS kind,
          COALESCE(p.id, it.id) AS key_id,
          CASE WHEN p.id IS NOT NULL THEN p.code ELSE it.code END AS item_code,
          CASE WHEN p.id IS NOT NULL THEN p.name ELSE it.description END AS name,
          CASE WHEN p.id IS NOT NULL THEN p.category ELSE ic.name END AS category
        FROM po_items poi
        JOIN purchase_orders po ON po.id = poi.purchase_order_id AND po.company_id = ${companyId}
        LEFT JOIN products p ON p.id = poi.product_id AND p.company_id = ${companyId}
        LEFT JOIN items it ON p.id IS NULL AND it.id = poi.item_id AND it.company_id = ${companyId}
        LEFT JOIN item_categories ic ON ic.id = it.category_id AND ic.company_id = ${companyId}
        WHERE po.status = ANY(${PURCHASE_STATUSES}::TEXT[])
          AND po.order_date >= ${from}
          AND po.order_date <= ${to}
      )
      SELECT kind, key_id::text AS key_id, item_code, name, category,
        COUNT(DISTINCT purchase_order_id)::int AS po_count,
        COUNT(*)::int AS line_count,
        SUM(quantity)::numeric AS qty_ordered,
        SUM(line_total)::numeric AS total_cost
      FROM lines
      GROUP BY kind, key_id, item_code, name, category
      ORDER BY (kind = 'unlinked'), SUM(line_total) DESC, name
    `;

    const data = rows.map(r => {
      const unlinked = r.kind === 'unlinked';
      const lines = Number(r.line_count);
      return {
        id: unlinked ? 'unlinked' : String(r.key_id),
        kind: String(r.kind) as 'product' | 'item' | 'unlinked',
        itemCode: r.item_code || '',
        name: unlinked ? `Not linked to a product or item (${lines} ${lines === 1 ? 'line' : 'lines'})` : r.name,
        category: r.category || '',
        poCount: Number(r.po_count),
        qtyOrdered: Number(r.qty_ordered),
        totalCost: Number(r.total_cost),
        // No average across unrelated lines.
        avgCost: !unlinked && Number(r.qty_ordered) > 0 ? Number(r.total_cost) / Number(r.qty_ordered) : 0,
      };
    });

    if (format === 'csv') {
      // Catalogue: product or item, so a code that exists in both is told apart.
      const header = 'Catalogue,Item Code,Name,Category,PO Count,Qty Ordered,Total Cost,Avg Cost';
      const csvRows = data.map(r =>
        `${r.kind === 'unlinked' ? '' : r.kind},${csvCell(r.itemCode)},${csvCell(r.name)},${csvCell(r.category)},${r.poCount},${r.qtyOrdered},${r.totalCost.toFixed(2)},${r.kind === 'unlinked' ? '' : r.avgCost.toFixed(2)}`
      );
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="purchases-by-item-${from}-${to}.csv"`);
      return res.send([header, ...csvRows].join('\n'));
    }

    return apiResponse.success(res, data);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    log.error('Purchases by item report error', { error: message });
    return apiResponse.badRequest(res, 'Failed to generate report');
  }
}

export default withAuth(withErrorHandler(withWriteAccess(handler)));
