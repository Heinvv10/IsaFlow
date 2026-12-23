import type { LineDimensions } from '@/modules/accounting/services/shared/documentLineDimensions';

/** "CC1: C1 North · CC2: — · BU: BU1 Region" — a line's dimensions, "—" where none is set. */
export function lineDimensionText(d: LineDimensions): string {
  const parts = [`CC1: ${d.cc1 ?? '—'}`, `CC2: ${d.cc2 ?? '—'}`, `BU: ${d.bu ?? '—'}`];
  if (d.costCentre) parts.push(`Cost centre: ${d.costCentre}`);
  return parts.join(' · ');
}
