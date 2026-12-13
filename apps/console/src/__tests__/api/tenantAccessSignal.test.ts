import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TENANT_ACCESS_REFUSAL_MESSAGE } from '@magick-agency/contracts/api/platform/tenant-access';

/**
 * The account-hold signal from `apiFetch` (docs/tenant-access.md TA14, TA16): a changed
 * `x-tenant-access` value, and every 423 `tenant_read_only` refusal, reach the listener; the
 * helpers read a refusal by shape. Same stubbing as `client.test.ts`.
 */

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  signOut: vi.fn(async () => {}),
  trackApiErrorEvent: vi.fn(),
}));

vi.stubGlobal('fetch', mocks.fetch);

vi.mock('firebase/auth', () => ({
  getAuth: () => ({ currentUser: null, signOut: mocks.signOut }),
}));

vi.mock('../../analytics/events', () => ({
  trackApiErrorEvent: mocks.trackApiErrorEvent,
}));

import { apiFetch, ApiError, apiErrorMessage, isTenantReadOnlyError } from '../../api/client';
import { uploadCustomerFile } from '../../api/agencyCampaigns';
import { fetchAudioBlobUrl, postNamedAudioFile } from '../../api/blobAudio';
import {
  onTenantAccessSignal,
  resetTenantAccessSignal,
  type TenantAccessSignal,
} from '../../api/tenantAccessSignal';

const TENANT = 'ten_1';
const HELD = 'read_only; v=1765638000000';

function ok(header?: string): Response {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (header !== undefined) headers.set('x-tenant-access', header);
  return new Response('{}', { status: 200, headers });
}

function refused(header?: string): Response {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (header !== undefined) headers.set('x-tenant-access', header);
  return new Response(
    JSON.stringify({ error: 'Locked', code: 'tenant_read_only', message: TENANT_ACCESS_REFUSAL_MESSAGE }),
    { status: 423, headers },
  );
}

let seen: TenantAccessSignal[];

beforeEach(() => {
  vi.clearAllMocks();
  resetTenantAccessSignal();
  seen = [];
  onTenantAccessSignal((s) => seen.push(s));
});

afterEach(() => {
  resetTenantAccessSignal();
});

describe('apiFetch — the tenant access signal', () => {
  it('emits when the header changes for a tenant, and not when it repeats', async () => {
    mocks.fetch.mockResolvedValueOnce(ok('active'));
    await apiFetch('/agency/x', {}, TENANT);
    mocks.fetch.mockResolvedValueOnce(ok('active'));
    await apiFetch('/agency/x', {}, TENANT);
    mocks.fetch.mockResolvedValueOnce(ok(HELD));
    await apiFetch('/agency/x', {}, TENANT);
    mocks.fetch.mockResolvedValueOnce(ok(HELD));
    await apiFetch('/agency/x', {}, TENANT);

    expect(seen).toEqual([
      { header: 'active', tenantId: TENANT },
      { header: HELD, tenantId: TENANT },
    ]);
  });

  it('keeps the last value per tenant, so another tenant’s answer does not re-emit', async () => {
    mocks.fetch.mockResolvedValueOnce(ok(HELD));
    await apiFetch('/agency/x', {}, TENANT);
    mocks.fetch.mockResolvedValueOnce(ok('active'));
    await apiFetch('/agency/x', {}, 'ten_2');
    mocks.fetch.mockResolvedValueOnce(ok(HELD));
    await apiFetch('/agency/x', {}, TENANT);

    expect(seen).toEqual([
      { header: HELD, tenantId: TENANT },
      { header: 'active', tenantId: 'ten_2' },
    ]);
  });

  it('says nothing for an answer with no header', async () => {
    mocks.fetch.mockResolvedValueOnce(ok());
    await apiFetch('/agency/x', {}, TENANT);
    expect(seen).toEqual([]);
  });

  it('emits on every 423 tenant_read_only, even with a header it has already seen', async () => {
    mocks.fetch.mockResolvedValueOnce(ok(HELD));
    await apiFetch('/agency/x', {}, TENANT);
    mocks.fetch.mockResolvedValueOnce(refused(HELD));
    await expect(apiFetch('/agency/x', { method: 'POST' }, TENANT)).rejects.toBeInstanceOf(ApiError);
    mocks.fetch.mockResolvedValueOnce(refused());
    await expect(apiFetch('/agency/x', { method: 'POST' }, TENANT)).rejects.toBeInstanceOf(ApiError);

    expect(seen).toEqual([
      { header: HELD, tenantId: TENANT },
      { header: HELD, tenantId: TENANT },
      { header: null, tenantId: TENANT },
    ]);
  });

  it('does not emit for another 423 or another refusal', async () => {
    mocks.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'something_else', message: 'Locked.' }), {
        status: 423,
        headers: new Headers({ 'Content-Type': 'application/json' }),
      }),
    );
    await expect(apiFetch('/agency/x', { method: 'POST' }, TENANT)).rejects.toBeInstanceOf(ApiError);
    mocks.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'tenant_read_only', message: 'x' }), {
        status: 409,
        headers: new Headers({ 'Content-Type': 'application/json' }),
      }),
    );
    await expect(apiFetch('/agency/x', { method: 'POST' }, TENANT)).rejects.toBeInstanceOf(ApiError);
    expect(seen).toEqual([]);
  });

  it('a throwing listener neither breaks the request nor starves the others', async () => {
    resetTenantAccessSignal();
    const after = vi.fn();
    onTenantAccessSignal(() => {
      throw new Error('boom');
    });
    onTenantAccessSignal(after);
    mocks.fetch.mockResolvedValueOnce(ok(HELD));
    await expect(apiFetch('/agency/x', {}, TENANT)).resolves.toEqual({});
    expect(after).toHaveBeenCalledWith({ header: HELD, tenantId: TENANT });
  });
});

describe('the raw-fetch requests signal as apiFetch does (TA16)', () => {
  const file = () => new File(['a,b'], 'list.csv', { type: 'text/csv' });

  it('the customer file upload: a 423 refusal signals, and so does a changed header on success', async () => {
    mocks.fetch.mockResolvedValueOnce(refused(HELD));
    await expect(uploadCustomerFile(file(), TENANT, 'acc_1')).rejects.toBeInstanceOf(ApiError);
    mocks.fetch.mockResolvedValueOnce(ok('active'));
    await uploadCustomerFile(file(), TENANT, 'acc_1');
    // The new header, the refusal itself, then the restore's header.
    expect(seen).toEqual([
      { header: HELD, tenantId: TENANT },
      { header: HELD, tenantId: TENANT },
      { header: 'active', tenantId: TENANT },
    ]);
  });

  it('a named audio upload: a 423 refusal with no header still signals', async () => {
    mocks.fetch.mockResolvedValueOnce(refused());
    await expect(postNamedAudioFile('/agency/clips', file(), 'Greeting', TENANT, 'acc_1')).rejects.toBeInstanceOf(ApiError);
    expect(seen).toEqual([{ header: null, tenantId: TENANT }]);
  });

  it('an audio read: the header signals', async () => {
    const was = URL.createObjectURL;
    URL.createObjectURL = () => 'blob:x';
    try {
      mocks.fetch.mockResolvedValueOnce(ok(HELD));
      await fetchAudioBlobUrl('/agency/clips/1/audio', TENANT, 'acc_1', { gone: 'Gone.', failed: 'Failed.' });
      expect(seen).toEqual([{ header: HELD, tenantId: TENANT }]);
    } finally {
      URL.createObjectURL = was;
    }
  });
});

describe('isTenantReadOnlyError and apiErrorMessage', () => {
  it('reads the refusal from what apiFetch throws, and shows the hold’s words', async () => {
    mocks.fetch.mockResolvedValueOnce(refused(HELD));
    const err = await apiFetch('/agency/x', { method: 'POST' }, TENANT).catch((e: unknown) => e);
    expect(isTenantReadOnlyError(err)).toBe(true);
    expect(apiErrorMessage(err, 'Could not save.')).toBe(TENANT_ACCESS_REFUSAL_MESSAGE);
  });

  it('leaves every other error to the caller’s words', () => {
    const other = new ApiError(409, { code: 'tenant_read_only', message: 'Conflict.' });
    const locked = new ApiError(423, { code: 'campaign_locked', message: 'Locked.' });
    expect(isTenantReadOnlyError(other)).toBe(false);
    expect(isTenantReadOnlyError(locked)).toBe(false);
    expect(isTenantReadOnlyError(new Error('x'))).toBe(false);
    expect(isTenantReadOnlyError(null)).toBe(false);
    expect(apiErrorMessage(locked, 'Could not save.')).toBe('Could not save.');
    expect(apiErrorMessage(locked, (e) => (e as Error).message)).toBe('Locked.');
  });
});
