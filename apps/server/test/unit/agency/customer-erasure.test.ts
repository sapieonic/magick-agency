import { beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * The choice an erasure carries (docs/security.md SEC113): block the number, or leave the Do Not
 * Call list alone. Only an explicit `false` leaves it alone. The SQL, on real Postgres, is
 * `test/integration/maintenance/customer-erasure.test.ts`'s. Mutation-checked.
 */
const mocks = vi.hoisted(() => ({ blockForErasure: vi.fn() }));
vi.mock('@magick-agency/db', () => ({ getPool: () => ({}) }));
vi.mock('@magick-agency/db/utils/transaction', () => ({
  withTransaction: (fn: (client: unknown) => unknown) => fn({ query: async () => ({ rows: [], rowCount: 0 }) }),
}));
vi.mock('../../../src/dnc/dnc.repository.js', () => ({ dncRepository: { blockForErasure: mocks.blockForErasure } }));
vi.mock('../../../src/storage/s3.js', () => ({ deleteAllVersions: vi.fn(), isStorageConfigured: () => true }));

const { eraseCustomerNumber } = await import('../../../src/agency/customer-erasure.js');
const { superAdminErasureSchema } = await import('../../../src/api/validators/super-admin.validator.js');

const NUMBER = '+919876500001';
const ACCOUNTS = { tenantId: 't-1', accountIds: ['a-1', 'a-2'], tenantWide: false };
const TENANT = { ...ACCOUNTS, tenantWide: true };

beforeEach(() => {
  mocks.blockForErasure.mockReset().mockResolvedValue('added');
});

describe('an erasure\'s choice to block the number (SEC113)', () => {
  it.each([['left out', {}], ['true', { addToDnc: true }]])('%s: blocked in each account, or once across the organisation', async (_name, choice) => {
    const audit = vi.fn(async () => undefined);
    expect((await eraseCustomerNumber(ACCOUNTS, NUMBER, { userId: 'u-1', ...choice }, audit)).dnc).toBe('added');
    expect(mocks.blockForErasure.mock.calls.map(([input]) => [input.accountId, input.phone, input.addedBy]))
      .toEqual([['a-1', NUMBER, 'u-1'], ['a-2', NUMBER, 'u-1']]);
    expect(audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ dnc: 'added' }));

    mocks.blockForErasure.mockClear();
    await eraseCustomerNumber(TENANT, NUMBER, { userId: null, ...choice }, audit);
    expect(mocks.blockForErasure.mock.calls.map(([input]) => input.accountId)).toEqual([null]);
  });

  it.each([['accounts', ACCOUNTS], ['organisation', TENANT]])('false, %s: the Do Not Call list is never touched', async (_name, scope) => {
    const audit = vi.fn(async () => undefined);
    expect((await eraseCustomerNumber(scope, NUMBER, { userId: 'u-1', addToDnc: false }, audit)).dnc).toBe('not_added');
    expect(mocks.blockForErasure).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ dnc: 'not_added' }));
  });
});

describe('the super-admin body', () => {
  it('blocks when the choice is left out, and takes only true or false', () => {
    expect(superAdminErasureSchema.parse({ phone_e164: NUMBER }).add_to_dnc).toBe(true);
    expect(superAdminErasureSchema.parse({ phone_e164: NUMBER, add_to_dnc: false }).add_to_dnc).toBe(false);
    expect(superAdminErasureSchema.safeParse({ phone_e164: NUMBER, add_to_dnc: 'false' }).success).toBe(false);
  });
});
