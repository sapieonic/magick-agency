import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { ApiError } from '../../api/client';

const mocks = vi.hoisted(() => ({
  listAbandonClips: vi.fn(),
  uploadAbandonClip: vi.fn(),
  useTenant: vi.fn(),
}));

vi.mock('../../api/abandonClips', () => ({
  listAbandonClips: mocks.listAbandonClips,
  uploadAbandonClip: mocks.uploadAbandonClip,
}));
vi.mock('../../contexts/TenantContext', () => ({ useTenant: mocks.useTenant }));
vi.mock('firebase/auth', () => ({ getAuth: () => ({ currentUser: null, signOut: vi.fn() }) }));

import { useAbandonClips } from '../../hooks/useAbandonClips';

const A = { id: 'clip-a', name: 'Sorry', duration_seconds: 3, created_at: '2026-12-06T10:00:00Z' };
const B = { id: 'clip-b', name: 'Call back later', duration_seconds: 5.5, created_at: '2026-12-07T10:00:00Z' };

beforeEach(() => {
  mocks.listAbandonClips.mockReset();
  mocks.uploadAbandonClip.mockReset();
  mocks.useTenant.mockReturnValue({ tenantId: 't-1', accountId: 'a-1' });
});
afterEach(cleanup);

describe('useAbandonClips', () => {
  it('reads the account’s clips and whether one can be uploaded', async () => {
    mocks.listAbandonClips.mockResolvedValue({ clips: [A], upload_available: true });
    const { result } = renderHook(() => useAbandonClips());
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current).toMatchObject({ clips: [A], uploadAvailable: true, error: null });
    expect(mocks.listAbandonClips).toHaveBeenCalledWith('t-1', 'a-1');
  });

  it('reads nothing when disabled or before the account is known', async () => {
    const { result } = renderHook(() => useAbandonClips({ enabled: false }));
    expect(result.current.loading).toBe(false);
    mocks.useTenant.mockReturnValue({ tenantId: 't-1', accountId: null });
    const second = renderHook(() => useAbandonClips());
    expect(second.result.current.loading).toBe(false);
    expect(mocks.listAbandonClips).not.toHaveBeenCalled();
  });

  it('a list that cannot be read says why in words', async () => {
    mocks.listAbandonClips.mockRejectedValue(new ApiError(403, { error: 'Feature Not Enabled', code: 'feature_disabled', message: 'x' }));
    const { result } = renderHook(() => useAbandonClips());
    await waitFor(() => expect(result.current.error).toBe('The dialler isn’t turned on for this account.'));
    mocks.listAbandonClips.mockRejectedValue(new ApiError(500, { error: 'Internal Server Error' }));
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.error).toBe('We couldn’t load the clips. Try again in a moment.'));
  });

  it('an upload puts the new clip at the top; a refusal leaves the list and comes back with its words', async () => {
    mocks.listAbandonClips.mockResolvedValue({ clips: [A], upload_available: true });
    const { result } = renderHook(() => useAbandonClips());
    await waitFor(() => expect(result.current.loading).toBe(false));
    const file = new File(['RIFF'], 'later.wav', { type: 'audio/wav' });

    mocks.uploadAbandonClip.mockResolvedValue({ ok: true, value: B });
    let out: Awaited<ReturnType<typeof result.current.upload>> | undefined;
    await act(async () => { out = await result.current.upload(file, 'Call back later'); });
    expect(out).toEqual({ ok: true, value: B });
    expect(mocks.uploadAbandonClip).toHaveBeenCalledWith(file, 'Call back later', 't-1', 'a-1');
    expect(result.current.clips).toEqual([B, A]);
    expect(result.current.uploading).toBe(false);

    const refusal = { code: 'abandon_clip_name_taken', status: 409, uploadReason: null, message: 'taken' };
    mocks.uploadAbandonClip.mockResolvedValue({ ok: false, refusal });
    await act(async () => { out = await result.current.upload(file, 'Sorry'); });
    expect(out).toEqual({ ok: false, refusal });
    expect(result.current.clips).toEqual([B, A]);
  });

  it('a stale read does not overwrite a newer one', async () => {
    let first!: (v: unknown) => void;
    mocks.listAbandonClips.mockReturnValueOnce(new Promise((r) => { first = r; }));
    mocks.listAbandonClips.mockResolvedValueOnce({ clips: [B], upload_available: false });
    const { result } = renderHook(() => useAbandonClips());
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.clips).toEqual([B]));
    await act(async () => { first({ clips: [A], upload_available: true }); });
    expect(result.current).toMatchObject({ clips: [B], uploadAvailable: false });
  });
});
