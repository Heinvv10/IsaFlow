/**
 * items API PUT — the item code is stored trimmed (the dupe check and PO-import lookups
 * trim), and a code that is blank after trimming is refused with nothing written. Its quantities, on PUT and POST: a number, or left out.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';

type H = (req: NextApiRequest, res: NextApiResponse) => unknown;
vi.mock('@/lib/auth', () => ({ withAuth: (h: H) => h, withWriteAccess: (h: H) => h }));
vi.mock('@/lib/auth/withCsrf', () => ({ withCsrf: (h: H) => h }));
vi.mock('@/lib/api-error-handler', () => ({ withErrorHandler: (h: H) => h }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('@/modules/accounting/services/items/itemBundleService', () => ({ expandBundle: vi.fn() }));
vi.mock('@/modules/accounting/services/items/itemService', () => ({
  getItem: vi.fn(), listItems: vi.fn(), createItem: vi.fn(), softDeleteItem: vi.fn(),
  itemExists: vi.fn(async () => true),
  checkCodeDuplicate: vi.fn(async () => false),
  updateItem: vi.fn(async (_c: string, i: unknown) => i),
}));

import { ItemStockRefusal } from '@/modules/accounting/services/items/itemStockGuards';
import { MAX_CODE_LENGTH } from '@/modules/accounting/services/items/itemCatalogTypes';
import { checkCodeDuplicate, createItem, itemExists, updateItem } from '@/modules/accounting/services/items/itemService';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore — pages/ is outside src/ so the @/ alias won't resolve; relative path needed
import route from '../../../../pages/api/accounting/items';

const ID = '11111111-1111-4111-8111-111111111111';

async function call(method: string, body: Record<string, unknown>) {
  const res = {
    statusCode: 0, body: undefined as unknown,
    status(c: number) { this.statusCode = c; return this; },
    json(b: unknown) { this.body = b; return this; },
    setHeader() { /* not needed */ },
  };
  const req = { method, query: {}, body, headers: {}, companyId: 'c1', user: { id: 'u1' } } as unknown as NextApiRequest;
  await (route as H)(req, res as unknown as NextApiResponse);
  return res;
}

const put = (body: Record<string, unknown>) => call('PUT', body);
const post = (body: Record<string, unknown>) => call('POST', { description: 'Fibre', ...body });

describe('items PUT code', () => {
  beforeEach(() => vi.clearAllMocks());

  it('stores and dupe-checks the trimmed code', async () => {
    const res = await put({ id: ID, code: ' FIB-0001 ' });
    expect(res.statusCode).toBe(200);
    expect(checkCodeDuplicate).toHaveBeenCalledWith('c1', 'FIB-0001', ID);
    expect(updateItem).toHaveBeenCalledWith('c1', expect.objectContaining({ id: ID, code: 'FIB-0001' }));
  });

  it('answers the stock guard\'s refusal on the field it names, and rethrows anything else', async () => {
    vi.mocked(updateItem).mockRejectedValueOnce(new ItemStockRefusal('current_qty', 'tracked'));
    const res = await put({ id: ID, current_qty: 5 });
    expect(res.statusCode).toBe(422);
    expect(JSON.stringify(res.body)).toContain('"current_qty":"tracked"');
    vi.mocked(updateItem).mockRejectedValueOnce(new Error('boom'));
    await expect(put({ id: ID, current_qty: 5 })).rejects.toThrow('boom');
  });

  it('clear_typed_quantity: the number and the user reach the service; anything that is not a number, or a quantity beside it, is refused', async () => {
    expect((await put({ id: ID, clear_typed_quantity: '25.50' })).statusCode).toBe(200);
    expect(vi.mocked(updateItem).mock.calls[0][1]).toEqual({ id: ID, clear_typed_quantity: { quantity: '25.5', userId: 'u1' } });
    vi.mocked(updateItem).mockClear();
    for (const clear_typed_quantity of [true, false, null, '', 'all', [25], {}]) expect((await put({ id: ID, clear_typed_quantity })).statusCode, JSON.stringify(clear_typed_quantity)).toBe(422);
    expect((await put({ id: ID, clear_typed_quantity: 25, current_qty: 0 })).statusCode).toBe(422);
    expect(updateItem).not.toHaveBeenCalled();
  });

  it('refuses an id that is not a canonical uuid on PUT and DELETE, before any query', async () => {
    for (const id of [`{${ID}}`, ID.replace(/-/g, ''), [ID], 'x']) {
      for (const method of ['PUT', 'DELETE']) {
        const res = await call(method, { id, current_qty: 5 });
        expect(res.statusCode, `${method} ${String(id)}`).toBe(422);
        expect(JSON.stringify(res.body)).toContain('Item id must be a UUID');
      }
    }
    expect(itemExists).not.toHaveBeenCalled();
    expect(updateItem).not.toHaveBeenCalled();
  });

  it('refuses a blank code and writes nothing', async () => {
    const res = await put({ id: ID, code: '   ' });
    expect(res.statusCode).toBe(422);
    expect(JSON.stringify(res.body)).toContain('Item code cannot be blank');
    expect(updateItem).not.toHaveBeenCalled();
  });

  it('refuses a code that is not text (null would be stored as "null")', async () => {
    const res = await put({ id: ID, code: null });
    expect(res.statusCode).toBe(422);
    expect(JSON.stringify(res.body)).toContain('"null is not allowed on update; omit code to keep it"');
    expect(updateItem).not.toHaveBeenCalled();
  });

  it('refuses a code over the code limit (the column limit)', async () => {
    const res = await put({ id: ID, code: 'X'.repeat(MAX_CODE_LENGTH + 1) });
    expect(res.statusCode).toBe(422);
    expect(JSON.stringify(res.body)).toContain(`at most ${MAX_CODE_LENGTH} characters`);
    expect(updateItem).not.toHaveBeenCalled();
    const ok = await put({ id: ID, code: ` ${'X'.repeat(MAX_CODE_LENGTH)} ` });
    expect(ok.statusCode).toBe(200);
  });

  it('refuses a number code (it would be stored as "123")', async () => {
    const res = await put({ id: ID, code: 123 });
    expect(res.statusCode).toBe(422);
    expect(JSON.stringify(res.body)).toContain('Item code must be text');
    expect(updateItem).not.toHaveBeenCalled();
  });

  it('refuses a code another item holds and writes nothing', async () => {
    vi.mocked(checkCodeDuplicate).mockResolvedValueOnce(true);
    const res = await put({ id: ID, code: 'FIB-0001' });
    expect(res.statusCode).toBe(422);
    expect(JSON.stringify(res.body)).toContain('already exists');
    expect(updateItem).not.toHaveBeenCalled();
  });

  it('leaves the code out of the update when the body has none', async () => {
    await put({ id: ID, description: 'x' });
    const input = vi.mocked(updateItem).mock.calls[0][1];
    expect('code' in input).toBe(false);
  });
});

describe('items POST code', () => {
  beforeEach(() => { vi.clearAllMocks(); vi.mocked(createItem).mockResolvedValue({ id: ID } as never); });

  it('refuses a code that is not text (an object would become "[object Object]")', async () => {
    for (const code of [{ a: 1 }, 123, true, ['X'], 0, false, Number.NaN]) {
      const res = await post({ code });
      expect(res.statusCode).toBe(422);
      expect(JSON.stringify(res.body)).toContain('Item code must be text');
    }
    expect(createItem).not.toHaveBeenCalled();
  });

  it('refuses a code over the code limit (VARCHAR(50) would 500), accepts 50 after trimming', async () => {
    const res = await post({ code: 'X'.repeat(MAX_CODE_LENGTH + 1) });
    expect(res.statusCode).toBe(422);
    expect(JSON.stringify(res.body)).toContain(`Item code must be at most ${MAX_CODE_LENGTH} characters`);
    expect(createItem).not.toHaveBeenCalled();
    const ok = await post({ code: ` ${'X'.repeat(MAX_CODE_LENGTH)} ` });
    expect(ok.statusCode).toBe(201);
    expect(createItem).toHaveBeenCalledWith('c1', expect.objectContaining({ code: 'X'.repeat(MAX_CODE_LENGTH) }));
  });

  it('a missing, null or blank code still means auto-generate', async () => {
    for (const code of [undefined, null, '', '   ']) {
      await post({ code });
      expect(vi.mocked(createItem).mock.calls.at(-1)![1].code).toBeUndefined();
    }
    expect(checkCodeDuplicate).not.toHaveBeenCalled();
  });
});

describe('a quantity in the body (rule 11): a number, or left out', () => {
  beforeEach(() => { vi.clearAllMocks(); vi.mocked(createItem).mockResolvedValue({ id: ID } as never); });
  const BAD = [null, '', '  ', false, true, 'abc', 'NaN', '0x10', '1,5', '5 m', NaN, Infinity, 1e15, '1000000000000000', [], [5], {}];
  const FIELDS = [['PUT', 'current_qty'], ['PUT', 'opening_qty'], ['POST', 'opening_qty']] as const;

  it.each(FIELDS)('%s %s: blank, not a number or too large is refused by name, and nothing is written', async (method, field) => {
    for (const bad of [...BAD, ...(field === 'opening_qty' ? [1e8, 99999999.99999] : [])]) {
      const res = await call(method, { id: ID, description: 'Fibre', [field]: bad });
      expect(res.statusCode, JSON.stringify(bad)).toBe(422);
      expect(JSON.stringify(res.body), JSON.stringify(bad)).toMatch(new RegExp(`"${field}":"${field} (must be a number|is too large)`));
    }
    expect(updateItem).not.toHaveBeenCalled();
    expect(createItem).not.toHaveBeenCalled();
  });

  it('PUT: a number or its decimal text reaches the service, 0 and a negative one included, with the user for current_qty', async () => {
    for (const [sent, quantity] of [[0, '0'], [2.5, '2.5'], ['2.50', '2.50'], [-3, '-3'], [' 7 ', '7'], ['99999999999999.9999', '99999999999999.9999']] as const) {
      expect((await put({ id: ID, current_qty: sent })).statusCode).toBe(200);
      expect(vi.mocked(updateItem).mock.calls.at(-1)![1]).toEqual({ id: ID, current_qty: { quantity, userId: 'u1' } });
    }
    expect((await put({ id: ID, opening_qty: '2.50' })).statusCode).toBe(200);
    expect(vi.mocked(updateItem).mock.calls.at(-1)![1]).toEqual({ id: ID, opening_qty: 2.5 });
  });

  it('left out: unchanged on PUT, none on POST', async () => {
    await put({ id: ID, description: 'x' });
    expect(vi.mocked(updateItem).mock.calls[0]![1]).toEqual({ id: ID, description: 'x' });
    expect((await post({})).statusCode).toBe(201);
    expect(vi.mocked(createItem).mock.calls[0]![1].opening_qty).toBe(0);
    expect((await post({ opening_qty: '12.5' })).statusCode).toBe(201);
    expect(vi.mocked(createItem).mock.calls[1]![1].opening_qty).toBe(12.5);
  });
});
