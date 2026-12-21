import { useEffect, useState } from 'react';
import { CUE_PREFS_STORAGE_KEY, readCuePrefs } from '../utils/agencyCuePrefs';

function readStoredVolume(): number {
  try {
    return readCuePrefs(window.localStorage).volume;
  } catch {
    // `window.localStorage` itself throws when site data is blocked.
    return readCuePrefs(undefined).volume;
  }
}

/**
 * The agent's stored cue volume (0–100), kept current. For a page with no volume control of its
 * own (the soft phone page): the agent moves the slider on the station, often in another tab, and
 * the browser's `storage` event brings the change here without a reload. A `null` key is the
 * store being cleared, which falls back to the default.
 */
export function useStoredCueVolume(): number {
  const [volume, setVolume] = useState(readStoredVolume);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === CUE_PREFS_STORAGE_KEY) setVolume(readStoredVolume());
    };
    window.addEventListener('storage', onStorage);
    // A change between the first render's read and this listener would otherwise be missed.
    setVolume(readStoredVolume());
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  return volume;
}
