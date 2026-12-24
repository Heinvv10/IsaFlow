/** A quantity typed by hand (typedQuantity.ts), pure: how the number to clear is read, and that the refusal names every number to write down. */
import { describe, expect, it } from 'vitest';
import { quantityText, typedQuantityMessage } from '@/modules/accounting/services/items/typedQuantity';

describe('quantityText', () => {
  it('gives the decimal the database gives', () => {
    for (const [raw, text] of [[25, '25'], [2.5, '2.5'], [-1.5, '-1.5'], [0, '0'], [-0, '0'], ['25.0000', '25'], [' 007.10 ', '7.1'], ['-0.0', '0'], ['0.0001', '0.0001'], ['100', '100'], ['123456789012345.6789', '123456789012345.6789'], ['NaN', 'NaN']] as const) {
      expect(quantityText(raw), String(raw)).toBe(text);
    }
  });

  it('is null for anything else, so nothing odd is read as a number', () => {
    for (const raw of [true, false, null, undefined, '', ' ', '25 units', '1e3', '0x10', '1,5', '.5', '5.', 0.00001, 1e21, Number.NaN, Infinity, [25], {}, '1.23456']) expect(quantityText(raw), String(raw)).toBeNull();
  });
});

describe('typedQuantityMessage', () => {
  it('names the item, the number to write down and the call that clears it', () => {
    const text = typedQuantityMessage([{ code: 'FIB', quantity: '25' }]);
    for (const part of ['Item FIB has a quantity of 25', 'no stock movements behind it', 'Opening stock cannot be recorded yet', 'write 25 down', 'entered again as opening stock later', 'clear_typed_quantity: 25']) expect(text).toContain(part);
  });

  it('names every item and number of several, however many', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ code: `I${i}`, quantity: String(i + 1) }));
    for (const i of many) expect(typedQuantityMessage(many)).toContain(`${i.code} (${i.quantity})`);
  });
});
