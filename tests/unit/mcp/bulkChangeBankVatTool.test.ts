/**
 * bulk_change_bank_vat: the tool's own half. Argument refusals before the service, the 25 cap, the posting stamp and
 * tenant from ctx, the unattended VAT guard wired per line, dry run == live (the SAME service call with only the dryRun
 * flag different) answering wroteNothing so the idempotency key stays free, and no catch around the service. The
 * service's per-line decisions are in tests/unit/services/bank/bankBulkChangeVat.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/modules/accounting/services/bank/bankBulkChangeVatService', () => ({ bulkChangeVat: vi.fn() }));
vi.mock('@/lib/mcp/tools/allocationVatGuard', () => ({ resolveLineVatCode: vi.fn() }));
vi.mock('@/lib/neon', () => ({ sql: vi.fn(async () => []) }));

import { bulkChangeVat } from '@/modules/accounting/services/bank/bankBulkChangeVatService';
import { BankRequestRefusal } from '@/modules/accounting/services/bank/bankRequestRefusal';
import { resolveLineVatCode } from '@/lib/mcp/tools/allocationVatGuard';
import { bulkChangeBankVatTool as tool } from '@/lib/mcp/tools/writeBankChangeVat';
import { flowOperationFor } from '@/lib/mcp/flowMetering';
import { CLIENT_MCP_TOOL_NAMES } from '@/lib/mcp/clientMetadata';
import { MCP_TOOLS } from '@/lib/mcp/toolIndex';

const ctx = { companyId: 'company-1', userId: 'user-1', tokenJti: 'jti', oauthAppId: null } as never;
const TX = '045ef594-d81d-4f21-84d6-1151ed71260d';
const TX2 = '145ef594-d81d-4f21-84d6-1151ed71260d';
const text = (r: { content: Array<{ text: string }> }) => r.content[0]!.text;
const RESULT = {
  dryRun: false, toVatCode: 'standard',
  changed: [{ id: TX, fromVatCode: 'none', toVatCode: 'standard', entryDate: '2026-06-10', amount: 115, vatDelta: 15,
    originalJournalEntryId: 'je-1', newJournalEntryId: 'je-new', reversalJournalEntryId: 'je-rev' }],
  unchanged: [], skipped: [{ id: TX2, reason: 'This line is a transfer between bank accounts; transfers carry no VAT.' }],
  totals: { outputVatDelta: 15, inputVatDelta: 0 },
};
const base = { transaction_ids: [TX, TX2], vat_type: 'standard', idempotency_key: 'k1' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(bulkChangeVat).mockImplementation((async (_c: string, _u: string, _ids: string[], _code: string, o: { dryRun?: boolean }) =>
    ({ ...RESULT, dryRun: o.dryRun === true })) as never);
  vi.mocked(resolveLineVatCode).mockImplementation(async (_c, _t, line) => ({ effectiveVatCode: line.vatCode }));
});

describe('bulk_change_bank_vat', () => {
  it('posts: write:bank-tx with write:post, Banking Approve, dry_run and the key required, registered, listed and free', () => {
    expect(tool).toMatchObject({ name: 'bulk_change_bank_vat', scope: 'write:bank-tx', write: true, requiresPost: true,
      approveModule: 'banking' });
    expect(tool.inputSchema.required).toEqual(['transaction_ids', 'vat_type', 'dry_run', 'idempotency_key']);
    expect(tool.inputSchema.additionalProperties).toBe(false);
    expect(MCP_TOOLS).toContain(tool);
    expect(CLIENT_MCP_TOOL_NAMES).toContain('bulk_change_bank_vat');
    expect(flowOperationFor('bulk_change_bank_vat', {})).toBeNull();
  });

  it.each([
    [{ ...base, transaction_ids: undefined, dry_run: false }, /transaction_ids is required/],
    [{ ...base, transaction_ids: [], dry_run: false }, /transaction_ids is required/],
    [{ ...base, transaction_ids: Array.from({ length: 26 }, () => TX), dry_run: false }, /at most 25/],
    [{ ...base, transaction_ids: [TX, 'nope'], dry_run: false }, /not a UUID/],
    [{ ...base, vat_type: 'zero-rated', dry_run: false }, /vat_type must be one of/],
    [{ ...base }, /dry_run is required/],
  ])('refuses a malformed call before the service: %j', async (args, pattern) => {
    const r = await tool.handler(args as Record<string, unknown>, ctx);
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(pattern);
    expect(bulkChangeVat).not.toHaveBeenCalled();
  });

  it('live: tenant, actor and stamp from ctx; answers changed and skipped with reasons', async () => {
    const r = await tool.handler({ ...base, dry_run: false }, ctx);
    expect(bulkChangeVat).toHaveBeenCalledWith('company-1', 'user-1', [TX, TX2], 'standard', expect.objectContaining({
      postingAgent: 'mcp:bulk_change_bank_vat:v1', actorType: 'agent', actorTokenJti: 'jti', dryRun: false,
    }));
    expect(r.wroteNothing).toBeUndefined();
    expect(JSON.parse(text(r))).toMatchObject({
      dry_run: false, vat_type: 'standard',
      changed: [{ transaction_id: TX, from_vat_type: 'none', to_vat_type: 'standard', vat_delta: 15,
        new_journal_entry_id: 'je-new', reversal_journal_entry_id: 'je-rev' }],
      skipped: [{ transaction_id: TX2, reason: expect.stringMatching(/transfer/) }],
      totals: { output_vat_delta: 15, input_vat_delta: 0 },
    });
  });

  it('wires the unattended VAT guard per line (a coercion is passed back to the service)', async () => {
    await tool.handler({ ...base, dry_run: false }, ctx);
    const opts = vi.mocked(bulkChangeVat).mock.calls[0]![4]!;
    vi.mocked(resolveLineVatCode).mockResolvedValueOnce({
      effectiveVatCode: 'none', vatCoerced: { from: 'standard', to: 'none', reason: 'input_tax_denied' } });
    await expect(opts.vatCodeFor!(TX, 'acct-1', 'standard')).resolves.toEqual(
      { code: 'none', coerced: { from: 'standard', to: 'none', reason: 'input_tax_denied' } });
    expect(resolveLineVatCode).toHaveBeenCalledWith('company-1', TX,
      { allocType: 'account', contraAccountId: 'acct-1', vatCode: 'standard' }, 'bulk_change_bank_vat');
    await expect(opts.vatCodeFor!(TX, 'acct-1', 'zero_rated')).resolves.toEqual({ code: 'zero_rated' });
  });

  it('dry run: the SAME service call with dryRun true; wroteNothing frees the key, so the live call that follows runs', async () => {
    const dry = await tool.handler({ ...base, dry_run: true }, ctx);
    expect(dry.wroteNothing).toBe(true);
    expect(dry.billable).toBe(false);
    expect(JSON.parse(text(dry))).toMatchObject({ dry_run: true });
    const live = await tool.handler({ ...base, dry_run: false }, ctx);
    expect(live.isError).toBeUndefined();
    expect(live.wroteNothing).toBeUndefined();
    const [d, l] = vi.mocked(bulkChangeVat).mock.calls;
    expect(d!.slice(0, 4)).toEqual(l!.slice(0, 4));
    const strip = (o: Record<string, unknown>) => { const { dryRun: _d, vatCodeFor: _v, ...rest } = o; return rest; };
    expect(strip(d![4] as never)).toEqual(strip(l![4] as never));
  });

  it('a live call that changed nothing writes nothing (key freed, not billed)', async () => {
    vi.mocked(bulkChangeVat).mockResolvedValue({ ...RESULT, changed: [], totals: { outputVatDelta: 0, inputVatDelta: 0 } } as never);
    const r = await tool.handler({ ...base, dry_run: false }, ctx);
    expect(r.wroteNothing).toBe(true);
  });

  it('a refusal of the request is thrown to the registry savepoint, never caught', async () => {
    const refusal = new BankRequestRefusal('At most 25 transactions per request');
    vi.mocked(bulkChangeVat).mockRejectedValue(refusal);
    await expect(tool.handler({ ...base, dry_run: false }, ctx)).rejects.toBe(refusal);
  });
});
