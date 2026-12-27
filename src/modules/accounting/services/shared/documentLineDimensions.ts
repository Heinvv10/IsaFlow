/**
 * The CC1 / CC2 / BU labels of a bill or invoice line, for read screens (#1657).
 *
 * CC1 is cc1_id, CC2 is cc2_id, BU is bu_id. A bill (or its line) can also carry the legacy `cost_center_id` pick,
 * which posting places into a slot (gl/dimensions/costCentrePick) without writing it back to the line: it is shown
 * on its own as "Cost centre" when it is in neither slot, so a tagged bill never reads as untagged.
 *
 * Every name is joined on the DOCUMENT's company: an id of another company's centre reads "unknown", never its name.
 * Aliases are fixed code constants, never input, so the fragments are safe for sql.unsafe.
 */
import type { DbRow } from '@/lib/neon';

export interface LineDimensions {
  cc1: string | null;
  cc2: string | null;
  bu: string | null;
  /** The legacy cost centre pick, only when it sits in neither slot. */
  costCentre: string | null;
}

/** Columns and joins to splice into a line query: `line` is the items alias, `owner` the document header alias. */
export function lineDimensionSql(line: 'sii' | 'cii', owner: 'si' | 'ci'): { columns: string; joins: string } {
  // Only a bill has the legacy pick: its line's, else the header's (buildExpenseLines' order).
  const pick = line === 'sii' ? `COALESCE(${line}.cost_center_id, ${owner}.cost_center_id)` : 'NULL::uuid';
  const join = (table: string, alias: string, id: string) =>
    ` LEFT JOIN ${table} ${alias} ON ${alias}.id = ${id} AND ${alias}.company_id = ${owner}.company_id`;
  return {
    columns: `${line}.cc1_id, c1.code AS cc1_code, c1.name AS cc1_name, ${line}.cc2_id, c2.code AS cc2_code,`
      + ` c2.name AS cc2_name, ${line}.bu_id, bu.code AS bu_code, bu.name AS bu_name,`
      + ` ${pick} AS pick_id, pc.code AS pick_code, pc.name AS pick_name`,
    joins: join('cost_centres', 'c1', `${line}.cc1_id`) + join('cost_centres', 'c2', `${line}.cc2_id`)
      + join('business_units', 'bu', `${line}.bu_id`) + join('cost_centres', 'pc', pick),
  };
}

function label(id: unknown, code: unknown, name: unknown): string | null {
  if (!id) return null;
  return [code, name].filter(Boolean).join(' ') || 'unknown';
}

export function mapLineDimensions(r: DbRow): LineDimensions {
  const inASlot = r.pick_id === r.cc1_id || r.pick_id === r.cc2_id;
  return {
    cc1: label(r.cc1_id, r.cc1_code, r.cc1_name),
    cc2: label(r.cc2_id, r.cc2_code, r.cc2_name),
    bu: label(r.bu_id, r.bu_code, r.bu_name),
    costCentre: inASlot ? null : label(r.pick_id, r.pick_code, r.pick_name),
  };
}
