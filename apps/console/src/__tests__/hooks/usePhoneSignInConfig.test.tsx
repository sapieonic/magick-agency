import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { usePhoneSignInConfig } from '../../hooks/usePhoneSignInConfig';

const answer = (body: unknown, status = 200) =>
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status })));

afterEach(() => vi.unstubAllGlobals());

describe('usePhoneSignInConfig (MN9)', () => {
  it('gives the countries when it is on', async () => {
    const phone = { enabled: true, calling_codes: ['91', '971'] };
    answer({ mobile: {}, phone_sign_in: phone });
    const { result } = renderHook(() => usePhoneSignInConfig());
    expect(result.current).toBeNull();
    await waitFor(() => expect(result.current).toEqual(phone));
  });

  it.each([
    ['off', { phone_sign_in: { enabled: false, calling_codes: ['91'] } }, 200],
    ['absent (an older server)', { mobile: {} }, 200],
    ['on with no country', { phone_sign_in: { enabled: true, calling_codes: [] } }, 200],
    ['refused', { error: 'x', phone_sign_in: { enabled: true, calling_codes: ['91'] } }, 503],
  ])('%s is not offered', async (_what, body, status) => {
    answer(body, status);
    const { result } = renderHook(() => usePhoneSignInConfig());
    await act(async () => { await Promise.resolve(); });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(result.current).toBeNull();
  });
});
