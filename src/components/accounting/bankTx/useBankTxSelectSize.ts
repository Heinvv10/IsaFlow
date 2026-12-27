/** The kit size of a bank grid cell's select: `sm` (32px) in comfortable rows, `xs` (24px) in compact ones (the table
 * density preference, or the bank grid's own compact view). */

import { useOptionalDensity } from '@/contexts/TableDensityContext';

export function useBankTxSelectSize(compactView = false): 'xs' | 'sm' {
  const density = useOptionalDensity();
  return compactView || density === 'compact' ? 'xs' : 'sm';
}
