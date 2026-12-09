import { useId, useRef, useState } from 'react';
import { FieldError } from '../../../../components/common/FieldError';
import { ABANDON_CLIP_ACCEPT } from '../../../../api/abandonClips';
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
  /**
   * Upload a recording under `name` (prefilled from the file's name, editable: a name already used
   * in the account is refused, and the supervisor can change it and try again). Resolves to the new
   * message, which is then chosen. Left out: no upload.
   */
  onUpload?: (file: File, name: string) => Promise<AbandonClipOption>;
  /** A URL a message can be played from (a blob URL the caller made). Left out: no Play. */
  previewUrl?: (id: string) => Promise<string>;
  /** A finding or the server's refusal, shown under the control. */
  finding?: string | null;
  /** `announce` the finding (a server refusal) rather than a quiet live finding. */
  announceFinding?: boolean;
  readOnly?: boolean;
  /** The select's id. */
  id?: string;
  /** The line under "Message": what the message is for, where the picker stands (CS39). */
  hint?: string;
}

/** The picker's line in the Predictive settings: it also plays when the campaign dials as Power (CS28). */
export const CLIP_HINT_PREDICTIVE = 'Customers hear this, then the call ends. It also plays on this campaign’s abandoned calls when it dials as Power.';

/** The picker's line in Advanced, beside the abandonment limit (CS39). */
export const CLIP_HINT_ADVANCED = 'Customers who answer when no agent is free hear this, then the call ends.';

/** What makes a good message, said under its line in either place (CS47). */
export const CLIP_GUIDANCE = 'Say who is calling and that you will call back. Keep it under 10 seconds.';

/** A file's name without its extension: the name a new message is given unless the supervisor changes it. */
export function clipNameOfFile(file: File): string {
  return file.name.replace(/\.[^.]+$/, '').trim() || 'Recording';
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
  hint = CLIP_HINT_PREDICTIVE,
}: AbandonClipPickerProps) {
  const uid = useId();
  const selectId = id ?? `${uid}-select`;
  const hintId = `${uid}-hint`;
  const findingId = `${uid}-finding`;
  const nameId = `${uid}-name`;
  const uploadErrorId = `${uid}-upload-error`;
  const fileRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  /** A file chosen and waiting for its name and "Upload". */
  const [pending, setPending] = useState<{ file: File; name: string } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [playing, setPlaying] = useState<{ id: string; url: string } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const listed = clips ?? [];
  /*
    A chosen message the list does not have is shown as chosen, never as "Choose a message": one
    since retired ("no longer listed"), or any while the list could not be read ("not listed").
    While the list is still loading the select says so.
  */
  const listFailed = clips === null && !loading && error !== null;
  const unknownSelected = selectedId !== null && (clips !== null || listFailed) && !listed.some((c) => c.id === selectedId);
  const unknownLabel = clips === null ? 'A message not listed' : 'A message no longer listed';

  function choose(file: File) {
    setUploadError(null);
    setPending({ file, name: clipNameOfFile(file) });
    requestAnimationFrame(() => nameRef.current?.focus());
  }

  async function upload() {
    if (!onUpload || !pending) return;
    const name = pending.name.trim();
    if (name === '') {
      setUploadError('Give the recording a name.');
      return;
    }
    setUploading(true);
    setUploadError(null);
    try {
      const clip = await onUpload(pending.file, name);
      onSelect(clip.id);
      setPending(null);
      if (fileRef.current) fileRef.current.value = '';
    } catch (err: unknown) {
      // Kept: the name can be changed (a name already used) and the upload tried again.
      setUploadError(err instanceof Error && err.message ? err.message : 'Could not upload the recording. Try again.');
    } finally {
      setUploading(false);
    }
  }

  function cancelUpload() {
    setPending(null);
    setUploadError(null);
    if (fileRef.current) fileRef.current.value = '';
  }

  async function play() {
    if (!previewUrl || selectedId === null) return;
    setPreviewError(null);
    try {
      setPlaying({ id: selectedId, url: await previewUrl(selectedId) });
    } catch (err: unknown) {
      // The field's own words when it has them (a clip since removed, a load that failed).
      setPreviewError(err instanceof Error && err.message ? err.message : 'Could not play this message.');
    }
  }

  const guidanceId = `${uid}-guidance`;
  const describedBy = [hintId, guidanceId, finding ? findingId : null].filter(Boolean).join(' ');

  return (
    <div className={styles.clip} data-testid="abandon-clip">
      <label className={styles.fieldLabel} htmlFor={selectId}>Message</label>
      <p className={styles.hint} id={hintId}>{hint}</p>
      <p className={styles.hint} id={guidanceId} data-testid="abandon-clip-guidance">{CLIP_GUIDANCE}</p>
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
          {unknownSelected ? <option value={selectedId}>{unknownLabel}</option> : null}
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
              // The contract's extensions (.wav, .mp3, .ogg): what the server takes, nothing it refuses.
              accept={ABANDON_CLIP_ACCEPT}
              className="sr-only"
              tabIndex={-1}
              aria-hidden="true"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) choose(file);
              }}
              data-testid="abandon-clip-file"
            />
            <button
              type="button"
              className="btn btn-secondary"
              disabled={uploading || pending !== null}
              onClick={() => fileRef.current?.click()}
              data-testid="abandon-clip-upload"
            >
              {uploading ? 'Uploading…' : 'Upload a recording'}
            </button>
          </>
        ) : null}
      </div>
      {pending && onUpload && !readOnly ? (
        <div className={styles.uploadRow} data-testid="abandon-clip-pending">
          <label className={styles.fieldLabel} htmlFor={nameId}>Name for this recording</label>
          <div className={styles.clipRow}>
            <input
              ref={nameRef}
              id={nameId}
              type="text"
              className={styles.clipName}
              value={pending.name}
              maxLength={200}
              disabled={uploading}
              aria-describedby={uploadError ? uploadErrorId : undefined}
              aria-invalid={uploadError ? true : undefined}
              onChange={(event) => setPending({ ...pending, name: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void upload();
                }
              }}
              data-testid="abandon-clip-name"
            />
            <button type="button" className="btn btn-primary" disabled={uploading} onClick={() => void upload()} data-testid="abandon-clip-upload-confirm">
              {uploading ? 'Uploading…' : 'Upload'}
            </button>
            <button type="button" className="btn btn-secondary" disabled={uploading} onClick={cancelUpload} data-testid="abandon-clip-upload-cancel">
              Cancel
            </button>
          </div>
        </div>
      ) : null}
      {!loading && clips !== null && clips.length === 0 && !readOnly ? (
        <p className={styles.hint} data-testid="abandon-clip-empty">
          {onUpload ? 'This account has no recorded messages yet. Upload one.' : 'This account has no recorded messages yet.'}
        </p>
      ) : null}
      {playing && playing.id === selectedId ? (
        // A preview the supervisor asked for: started by their press, with the player's own controls.
        <audio className={styles.player} src={playing.url} controls autoPlay data-testid="abandon-clip-audio" />
      ) : null}
      <FieldError id={uploadErrorId} message={uploadError ?? previewError} className="error-text" />
      <FieldError id={findingId} message={finding} className="error-text" announce={announceFinding} />
    </div>
  );
}
