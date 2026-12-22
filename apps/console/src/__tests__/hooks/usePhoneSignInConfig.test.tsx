import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { usePhoneSignInAnswer, usePhoneSignInConfig } from '../../hooks/usePhoneSignInConfig';

const answer = (body: unknown, status = 200) =>
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status })));

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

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
  ])('%s is not offered, and not asked again', async (_what, body, status) => {
    vi.useFakeTimers();
    answer(body, status);
    const { result } = renderHook(() => usePhoneSignInConfig());
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.current).toBeNull();
  });

  it('a page can tell "off" from "not known yet"', async () => {
    answer({ phone_sign_in: { enabled: false, calling_codes: [] } });
    const { result } = renderHook(() => usePhoneSignInAnswer());
    expect(result.current).toBeNull();
    await waitFor(() => expect(result.current?.enabled).toBe(false));
  });

  describe('a read that failed', () => {
    const phone = { enabled: true, calling_codes: ['91'] };
    const after = (seconds: number) => act(async () => { await vi.advanceTimersByTimeAsync(seconds * 1000); });

    it('is tried again after 3, 6, 12 and then every 30 s, until it answers', async () => {
      vi.useFakeTimers();
      answer({ phone_sign_in: phone }, 503);
      const { result } = renderHook(() => usePhoneSignInConfig());
      await after(0);
      let reads = 1;
      for (const wait of [3, 6, 12, 30, 30]) {
        await after(wait - 1);
        expect(fetch).toHaveBeenCalledTimes(reads);
        await after(1);
        expect(fetch).toHaveBeenCalledTimes(++reads);
      }
      expect(result.current).toBeNull();

      answer({ phone_sign_in: phone });
      await after(30);
      expect(result.current).toEqual(phone);
      await after(120);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('is not tried again once the page is gone', async () => {
      vi.useFakeTimers();
      answer({}, 503);
      const { unmount } = renderHook(() => usePhoneSignInConfig());
      await after(0);
      unmount();
      expect(vi.getTimerCount()).toBe(0);
      await after(60);
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  });
});
