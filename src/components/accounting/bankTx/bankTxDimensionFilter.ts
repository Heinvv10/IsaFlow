/**
 * The CC1 -> CC2 rule of a bank row's dimension cells (#1653). A CC2 belongs to the CC1 (FNO) its parent chain reaches,
 * so a CC1's project options are exactly the active CC2s that roll up to it. Pure functions.
 */

import type { SelectOption } from './bankTxTypes';

/** The CC2 options for a chosen CC1; every CC2 while none is chosen. */
export function cc2OptionsForCc1(cc2Options: SelectOption[], cc1Id: string | undefined): SelectOption[] {
  if (!cc1Id) return cc2Options;
  return cc2Options.filter(o => o.fnoId === cc1Id);
}

/** The CC1 a picked CC2 rolls up to, or undefined for no pick or a CC2 with no CC1 in its chain. */
export function cc1ForCc2Pick(cc2Options: SelectOption[], cc2Id: string): string | undefined {
  if (!cc2Id) return undefined;
  return cc2Options.find(o => o.id === cc2Id)?.fnoId ?? undefined;
}
