import { describe, it, expect, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useStoredCueVolume } from '../../hooks/useStoredCueVolume';
import { CUE_PREFS_STORAGE_KEY, writeCuePrefs } from '../../utils/agencyCuePrefs';

/**
 * The soft phone page's cue volume (its ringback): the page has no volume control, so the agent
 * sets it on the station, often in another tab. The `storage` event carries that change here
 * without a reload.
 */

function changeInAnotherTab(volume: number): void {
  writeCuePrefs(window.localStorage, { volume, connectFlash: 'auto' });
  window.dispatchEvent(
    new StorageEvent('storage', { key: CUE_PREFS_STORAGE_KEY, newValue: window.localStorage.getItem(CUE_PREFS_STORAGE_KEY) }),
  );
}

afterEach(() => window.localStorage.clear());

describe('useStoredCueVolume', () => {
  it('starts at the stored volume, or the default when none is stored', () => {
    expect(renderHook(() => useStoredCueVolume()).result.current).toBe(70);
    writeCuePrefs(window.localStorage, { volume: 35, connectFlash: 'auto' });
    expect(renderHook(() => useStoredCueVolume()).result.current).toBe(35);
  });

  it('follows a change made in another tab, to 0 and back up', () => {
    writeCuePrefs(window.localStorage, { volume: 60, connectFlash: 'auto' });
    const { result } = renderHook(() => useStoredCueVolume());
    act(() => changeInAnotherTab(0));
    expect(result.current).toBe(0);
    act(() => changeInAnotherTab(85));
    expect(result.current).toBe(85);
  });

  it('falls back to the default when storage is cleared, and ignores other keys', () => {
    writeCuePrefs(window.localStorage, { volume: 20, connectFlash: 'auto' });
    const { result } = renderHook(() => useStoredCueVolume());
    act(() => {
      window.localStorage.setItem('something-else', '1');
      window.dispatchEvent(new StorageEvent('storage', { key: 'something-else', newValue: '1' }));
    });
    expect(result.current).toBe(20);
    act(() => {
      window.localStorage.clear();
      window.dispatchEvent(new StorageEvent('storage', { key: null }));
    });
    expect(result.current).toBe(70);
  });

  it('stops listening on unmount', () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const { unmount } = renderHook(() => useStoredCueVolume());
    const listener = add.mock.calls.find(([type]) => type === 'storage')?.[1];
    expect(listener).toBeDefined();
    unmount();
    expect(remove).toHaveBeenCalledWith('storage', listener);
    add.mockRestore();
    remove.mockRestore();
  });
});
