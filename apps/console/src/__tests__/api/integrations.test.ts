import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The account's MagickVoice link (`docs/integrations.md` §4) as the console calls it, through the
 * real `apiFetch`: the paths and bodies, the link's refusals with the server's words, and the
 * refusals retrying cannot fix (the role, the flag, no account) in the page's own words.
 */

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.stubGlobal('fetch', mocks.fetch);
vi.mock('firebase/auth', () => ({ getAuth: () => ({ currentUser: null, signOut: vi.fn() }) }));

import { connectIntegration, disconnectIntegration, rotateIntegrationKey, verifyIntegration } from '../../api/integrations';

const KEY = `mvk_live_${'a1'.repeat(20)}`;

function respond(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: 'x',
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function lastRequest() {
  const [url, init] = mocks.fetch.mock.calls[mocks.fetch.mock.calls.length - 1]! as [string, RequestInit];
  return { url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body as string) : undefined };
}

beforeEach(() => mocks.fetch.mockReset());

describe('the MagickVoice link client', () => {
  it('sends the key once, to the right paths', async () => {
    mocks.fetch.mockResolvedValue(respond(201, { link: null }));
    await connectIntegration(KEY, 't-1', 'a-1');
    expect(lastRequest()).toMatchObject({ method: 'POST', body: { api_key: KEY } });
    expect(lastRequest().url.endsWith('/proxy/agency/integrations/magickvoice')).toBe(true);
    await rotateIntegrationKey(KEY, 't-1', 'a-1');
    expect(lastRequest().url.endsWith('/proxy/agency/integrations/magickvoice/rotate')).toBe(true);
    await verifyIntegration('t-1', 'a-1');
    expect(lastRequest()).toMatchObject({ method: 'POST', body: undefined });
    expect(lastRequest().url.endsWith('/proxy/agency/integrations/magickvoice/verify')).toBe(true);
  });

  it('keeps the server’s words for the link’s own refusals', async () => {
    mocks.fetch.mockResolvedValue(respond(422, { error: 'x', code: 'integration_key_refused', message: 'MagickVoice did not accept this key.' }));
    expect(await connectIntegration(KEY)).toEqual({
      ok: false, refusal: { code: 'integration_key_refused', status: 422, message: 'MagickVoice did not accept this key.' },
    });
  });

  it.each([
    [403, { error: 'Forbidden', message: 'Insufficient permissions' }, 'forbidden', 'Only account admins can connect integrations. Ask an account admin to do this.'],
    [403, { error: 'Feature Not Enabled', code: 'feature_disabled', message: 'x' }, 'feature_disabled', 'Integrations are not switched on for this account. Contact support to switch them on.'],
    [400, { error: 'Bad Request', code: 'account_scope_required', message: 'x' }, 'account_scope_required', 'Integrations belong to one account. Choose an account first.'],
  ] as const)('a %i %j is a final refusal in the page’s words, no "try again"', async (status, body, code, message) => {
    mocks.fetch.mockResolvedValue(respond(status, body));
    const result = await disconnectIntegration();
    expect(result).toEqual({ ok: false, refusal: { code, status, message } });
    expect(message).not.toMatch(/try again/i);
  });
});
