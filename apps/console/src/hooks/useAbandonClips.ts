import { useCallback, useEffect, useRef, useState } from 'react';
import { useTenant } from '../contexts/TenantContext';
import { listAbandonClips, uploadAbandonClip, type AbandonClipResult } from '../api/abandonClips';
import { NETWORK_ERROR_MESSAGE } from '../api/errorFamily';
import { errorCode, errorStatus } from '../utils/agencyErrors';
import type { AgencyAbandonClip } from '@magick-agency/contracts/api/agency/abandon-clips';

/** The list could not be read, in the console's words. */
function listErrorMessage(err: unknown): string {
  const status = errorStatus(err);
  if (status === null) return NETWORK_ERROR_MESSAGE;
  if (errorCode(err) === 'feature_disabled') return 'The dialler isn’t turned on for this account.';
  if (status === 403) return 'You don’t have permission to see this account’s clips.';
  return 'We couldn’t load the clips. Try again in a moment.';
}

/**
 * The account's abandon clips for a campaign's picker (`docs/predictive.md` PR16): loaded on
 * mount (and again when the account changes), `reload` to read them again, and `upload`, which
 * adds the new clip at the top of the list on success and resolves to the result either way (a
 * refusal carries its words; nothing throws).
 *
 * `uploadAvailable` is the server's word: false when the deployment has no audio storage, so the
 * picker hides its upload instead of offering one that is refused. null until the list is read.
 */
export function useAbandonClips(options: { enabled?: boolean } = {}) {
  const { enabled = true } = options;
  const { tenantId, accountId } = useTenant();
  const [clips, setClips] = useState<AgencyAbandonClip[]>([]);
  const [uploadAvailable, setUploadAvailable] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  // The read in flight; a later one (or an unmount) makes an earlier answer stale.
  const generation = useRef(0);

  const load = useCallback(() => {
    const mine = ++generation.current;
    if (!enabled || !tenantId || !accountId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    listAbandonClips(tenantId, accountId)
      .then((res) => {
        if (mine !== generation.current) return;
        setClips(res.clips ?? []);
        setUploadAvailable(res.upload_available);
      })
      .catch((err: unknown) => {
        if (mine !== generation.current) return;
        setError(listErrorMessage(err));
      })
      .finally(() => {
        if (mine === generation.current) setLoading(false);
      });
  }, [enabled, tenantId, accountId]);

  useEffect(() => {
    load();
    return () => { generation.current += 1; };
  }, [load]);

  const upload = useCallback(async (file: File, name: string): Promise<AbandonClipResult<AgencyAbandonClip>> => {
    if (!tenantId || !accountId) {
      return {
        ok: false,
        refusal: { code: 'unknown', status: null, uploadReason: null, message: 'No account is selected. Reload the page and try again.' },
      };
    }
    setUploading(true);
    try {
      const result = await uploadAbandonClip(file, name, tenantId, accountId);
      if (result.ok) setClips((prev) => [result.value, ...prev.filter((c) => c.id !== result.value.id)]);
      return result;
    } finally {
      setUploading(false);
    }
  }, [tenantId, accountId]);

  return { clips, uploadAvailable, loading, error, uploading, reload: load, upload };
}
