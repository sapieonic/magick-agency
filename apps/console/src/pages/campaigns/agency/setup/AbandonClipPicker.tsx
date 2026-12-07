import { useId, useRef, useState } from 'react';
import { FieldError } from '../../../../components/common/FieldError';
import styles from './DiallingModeBlock.module.css';

/** One of the account's recorded messages, as the picker lists it. */
export interface AbandonClipOption {
  id: string;
  name: string;
  /** Its length in seconds, when known. */
  duration_seconds?: number | null;
}

export interface AbandonClipPickerProps {
  /** The account's messages, or `null` while they are being read (or could not be). */
  clips: readonly AbandonClipOption[] | null;
  loading: boolean;
  /** Why the list could not be read. */
  error: string | null;
  onRetry?: () => void;
  /** The campaign's message (`abandon_announcement_id`), or `null` for none. */
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  /** Upload a recording; resolves to the new message, which is then chosen. Left out: no upload. */
  onUpload?: (file: File) => Promise<AbandonClipOption>;
  /** A URL a message can be played from (a blob URL the caller made). Left out: no Play. */
  previewUrl?: (id: string) => Promise<string>;
  /** A finding or the server's refusal, shown under the control. */
  finding?: string | null;
  /** `announce` the finding (a server refusal) rather than a quiet live finding. */
  announceFinding?: boolean;
  readOnly?: boolean;
  /** The select's id: the Settings anchor (`…/settings#abandon-clip`). */
  id?: string;
}

/** `0:12`, `1:05`. */
function clipLength(seconds: number | null | undefined): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return null;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** What the list says for one message: its name, and its length when known. */
export function clipLabel(clip: AbandonClipOption): string {
  const length = clipLength(clip.duration_seconds);
  return length ? `${clip.name} (${length})` : clip.name;
}

/**
 * The message a customer hears when they answer and no agent is free (PD2's `static_audio`, the
 * campaign's abandon clip, PR16): choose one of the account's recordings, upload a new one, play
 * the one chosen. Controlled: the list, the choice, the upload and the preview are the caller's
 * (`hooks/useAbandonClips.ts`); this is the markup and the words.
 */
export function AbandonClipPicker({
  clips,
  loading,
  error,
  onRetry,
  selectedId,
  onSelect,
  onUpload,
  previewUrl,
  finding = null,
  announceFinding = false,
  readOnly = false,
  id,
}: AbandonClipPickerProps) {
  const uid = useId();
  const selectId = id ?? `${uid}-select`;
  const hintId = `${uid}-hint`;
  const findingId = `${uid}-finding`;
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [playing, setPlaying] = useState<{ id: string; url: string } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const listed = clips ?? [];
  // A chosen message the list does not have (retired, or the list not read yet) is shown as it is.
  const unknownSelected = selectedId !== null && clips !== null && !listed.some((c) => c.id === selectedId);

  async function upload(file: File) {
    if (!onUpload) return;
    setUploading(true);
    setUploadError(null);
    try {
      const clip = await onUpload(file);
      onSelect(clip.id);
    } catch (err: unknown) {
      setUploadError(err instanceof Error && err.message ? err.message : 'Could not upload the recording. Try again.');
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function play() {
    if (!previewUrl || selectedId === null) return;
    setPreviewError(null);
    try {
      setPlaying({ id: selectedId, url: await previewUrl(selectedId) });
    } catch {
      setPreviewError('Could not play this message.');
    }
  }

  const describedBy = [hintId, finding ? findingId : null].filter(Boolean).join(' ');

  return (
    <div className={styles.clip} data-testid="abandon-clip">
      <label className={styles.fieldLabel} htmlFor={selectId}>Message</label>
      <p className={styles.hint} id={hintId}>
        Customers hear this, then the call ends. It also plays on any call that answers when no agent is free.
      </p>
      {error && clips === null ? (
        <p className={styles.hint} role="status" data-testid="abandon-clip-error">
          {`${error} `}
          {onRetry ? (
            <button type="button" className={styles.linkButton} onClick={onRetry}>Try again</button>
          ) : null}
        </p>
      ) : null}
      <div className={styles.clipRow}>
        <select
          id={selectId}
          className={styles.clipSelect}
          value={selectedId ?? ''}
          disabled={readOnly || (loading && clips === null)}
          aria-describedby={describedBy || undefined}
          aria-invalid={finding ? true : undefined}
          onChange={(event) => {
            setPlaying(null);
            onSelect(event.target.value === '' ? null : event.target.value);
          }}
          data-testid="abandon-clip-select"
        >
          <option value="">{loading && clips === null ? 'Loading messages…' : 'Choose a message'}</option>
          {listed.map((clip) => (
            <option key={clip.id} value={clip.id}>{clipLabel(clip)}</option>
          ))}
          {unknownSelected ? <option value={selectedId}>A message no longer listed</option> : null}
        </select>
        {previewUrl && selectedId !== null && !unknownSelected ? (
          <button type="button" className="btn btn-secondary" onClick={() => void play()} data-testid="abandon-clip-play">
            Play
          </button>
        ) : null}
        {onUpload && !readOnly ? (
          <>
            <input
              ref={fileRef}
              type="file"
              accept="audio/*,.wav,.mp3"
              className="sr-only"
              tabIndex={-1}
              aria-hidden="true"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void upload(file);
              }}
              data-testid="abandon-clip-file"
            />
            <button
              type="button"
              className="btn btn-secondary"
              disabled={uploading}
              onClick={() => fileRef.current?.click()}
              data-testid="abandon-clip-upload"
            >
              {uploading ? 'Uploading…' : 'Upload a recording'}
            </button>
          </>
        ) : null}
      </div>
      {!loading && clips !== null && clips.length === 0 && !readOnly ? (
        <p className={styles.hint} data-testid="abandon-clip-empty">
          {onUpload ? 'This account has no recorded messages yet. Upload one.' : 'This account has no recorded messages yet.'}
        </p>
      ) : null}
      {playing && playing.id === selectedId ? (
        // A preview the supervisor asked for: started by their press, with the player's own controls.
        <audio className={styles.player} src={playing.url} controls autoPlay data-testid="abandon-clip-audio" />
      ) : null}
      <FieldError id={`${uid}-upload-error`} message={uploadError ?? previewError} className="error-text" />
      <FieldError id={findingId} message={finding} className="error-text" announce={announceFinding} />
    </div>
  );
}
