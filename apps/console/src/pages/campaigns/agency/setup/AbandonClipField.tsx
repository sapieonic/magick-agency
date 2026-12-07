import { useCallback, useEffect, useRef } from 'react';
import { useTenant } from '../../../../contexts/TenantContext';
import { useAbandonClips } from '../../../../hooks/useAbandonClips';
import { fetchAbandonClipBlobUrl } from '../../../../api/abandonClips';
import type { AbandonClipPlacement } from '../../../../utils/agency/dialling';
import { AbandonClipPicker, CLIP_HINT_ADVANCED, CLIP_HINT_PREDICTIVE, type AbandonClipOption } from './AbandonClipPicker';

export interface AbandonClipFieldProps {
  /** The campaign's clip (`abandon_announcement_id`), or null. */
  value: string | null;
  onChange: (next: string | null) => void;
  /** The finding on the message (a predictive campaign without one), or the server's refusal of it. */
  finding: string | null;
  /** Where the picker stands (CS39), which decides its line: under Predictive (default) or in Advanced. */
  placement?: AbandonClipPlacement;
  readOnly?: boolean;
}

/**
 * The message for when no agent is free, as New campaign and Settings show it (CS28, CS39): the
 * controlled `AbandonClipPicker` fed by the account's clips (`useAbandonClips`), its upload (offered
 * only where the deployment can store audio) and its preview (a blob URL, revoked when the next one
 * is made or the field goes).
 */
export function AbandonClipField({ value, onChange, finding, placement = 'predictive', readOnly = false }: AbandonClipFieldProps) {
  const { tenantId, accountId } = useTenant();
  const clips = useAbandonClips();
  const lastUrl = useRef<string | null>(null);
  useEffect(() => () => {
    if (lastUrl.current) URL.revokeObjectURL(lastUrl.current);
  }, []);

  const onUpload = useCallback(async (file: File, name: string): Promise<AbandonClipOption> => {
    const result = await clips.upload(file, name);
    if (!result.ok) throw new Error(result.refusal.message);
    return result.value;
  }, [clips]);

  const previewUrl = useCallback(async (id: string): Promise<string> => {
    const audio = await fetchAbandonClipBlobUrl(id, tenantId ?? '', accountId ?? undefined);
    if (audio.status !== 'ready') throw new Error(audio.message);
    if (lastUrl.current) URL.revokeObjectURL(lastUrl.current);
    lastUrl.current = audio.url;
    return audio.url;
  }, [tenantId, accountId]);

  return (
    <AbandonClipPicker
      clips={clips.loading && clips.clips.length === 0 ? null : clips.error ? null : clips.clips}
      loading={clips.loading}
      error={clips.error}
      onRetry={clips.reload}
      selectedId={value}
      onSelect={onChange}
      onUpload={clips.uploadAvailable === true && !readOnly ? onUpload : undefined}
      previewUrl={previewUrl}
      finding={finding}
      readOnly={readOnly}
      hint={placement === 'advanced' ? CLIP_HINT_ADVANCED : CLIP_HINT_PREDICTIVE}
      id="abandon-clip"
    />
  );
}
