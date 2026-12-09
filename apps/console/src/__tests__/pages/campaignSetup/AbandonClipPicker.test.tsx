import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import {
  AbandonClipPicker,
  clipLabel,
  type AbandonClipOption,
  type AbandonClipPickerProps,
} from '../../../pages/campaigns/agency/setup/AbandonClipPicker';
import { ABANDON_CLIP_GONE_COPY } from '../../../api/abandonClips';

/**
 * The message for when no agent is free (PD2's static audio, the abandon clip): a controlled
 * picker, driven here with fakes for the list, the upload and the preview.
 */

const CLIPS: AbandonClipOption[] = [
  { id: 'clip-sorry', name: 'Sorry, all agents busy', duration_seconds: 12 },
  { id: 'clip-hindi', name: 'Hindi apology', duration_seconds: 65.4 },
  { id: 'clip-plain', name: 'Plain' },
];

function renderPicker(props: Partial<AbandonClipPickerProps> = {}, start: string | null = null) {
  const seen = { selected: start as string | null };
  function Harness() {
    const [selected, setSelected] = useState<string | null>(start);
    seen.selected = selected;
    return (
      <AbandonClipPicker
        clips={CLIPS}
        loading={false}
        error={null}
        selectedId={selected}
        onSelect={setSelected}
        {...props}
      />
    );
  }
  render(<Harness />);
  return seen;
}

const select = () => screen.getByTestId('abandon-clip-select') as HTMLSelectElement;

afterEach(cleanup);

describe('AbandonClipPicker', () => {
  it('lists the account’s messages by name and length, and chooses one', () => {
    const seen = renderPicker();
    expect(Array.from(select().options, (o) => o.textContent)).toEqual([
      'Choose a message', 'Sorry, all agents busy (0:12)', 'Hindi apology (1:05)', 'Plain',
    ]);
    expect(screen.getByLabelText('Message')).toBe(select());
    fireEvent.change(select(), { target: { value: 'clip-hindi' } });
    expect(seen.selected).toBe('clip-hindi');
    fireEvent.change(select(), { target: { value: '' } });
    expect(seen.selected).toBeNull();
  });

  it('says the length as m:ss', () => {
    expect(clipLabel({ id: 'a', name: 'A', duration_seconds: 0 })).toBe('A (0:00)');
    expect(clipLabel({ id: 'a', name: 'A', duration_seconds: null })).toBe('A');
  });

  it('says it is loading, and why the list could not be read, with a retry', () => {
    renderPicker({ clips: null, loading: true });
    expect(select().disabled).toBe(true);
    expect(select().options[0]!.textContent).toBe('Loading messages…');
    cleanup();
    const onRetry = vi.fn();
    renderPicker({ clips: null, loading: false, error: 'Could not load the messages.', onRetry });
    expect(screen.getByTestId('abandon-clip-error').textContent).toMatch(/Could not load the messages\./);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('keeps a chosen message the list no longer has, said as such', () => {
    renderPicker({}, 'clip-gone');
    expect(select().value).toBe('clip-gone');
    expect(select().selectedOptions[0]!.textContent).toBe('A message no longer listed');
  });

  it('shows a chosen message as chosen when the list could not be read, never as "Choose a message"', () => {
    renderPicker({ clips: null, loading: false, error: 'Could not load the messages.' }, 'clip-sorry');
    expect(select().value).toBe('clip-sorry');
    expect(select().selectedOptions[0]!.textContent).toBe('A message not listed');
    cleanup();
    // Nothing chosen: nothing made up.
    renderPicker({ clips: null, loading: false, error: 'Could not load the messages.' });
    expect(Array.from(select().options, (o) => o.textContent)).toEqual(['Choose a message']);
  });

  it('says when the account has none yet', () => {
    renderPicker({ clips: [], onUpload: vi.fn() });
    expect(screen.getByTestId('abandon-clip-empty').textContent).toBe('This account has no recorded messages yet. Upload one.');
  });

  it('uploads a recording and chooses it', async () => {
    const uploaded: AbandonClipOption = { id: 'clip-new', name: 'New one', duration_seconds: 8 };
    const onUpload = vi.fn(async () => uploaded);
    const seen = renderPicker({ onUpload });
    const file = new File(['RIFF'], 'sorry.wav', { type: 'audio/wav' });
    fireEvent.change(screen.getByTestId('abandon-clip-file'), { target: { files: [file] } });
    // A name to give it first, prefilled from the file's, labelled.
    const name = screen.getByLabelText('Name for this recording') as HTMLInputElement;
    expect(name.value).toBe('sorry');
    expect(onUpload).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    });
    expect(onUpload).toHaveBeenCalledWith(file, 'sorry');
    await waitFor(() => expect(seen.selected).toBe('clip-new'));
    expect(screen.queryByTestId('abandon-clip-pending')).toBeNull();
  });

  it('asks for a name rather than uploading under none, and Cancel drops the file', async () => {
    const onUpload = vi.fn(async () => CLIPS[0]!);
    renderPicker({ onUpload });
    fireEvent.change(screen.getByTestId('abandon-clip-file'), { target: { files: [new File(['RIFF'], 'a.wav')] } });
    fireEvent.change(screen.getByTestId('abandon-clip-name'), { target: { value: '   ' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    });
    expect(onUpload).not.toHaveBeenCalled();
    expect(screen.getByText('Give the recording a name.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('abandon-clip-pending')).toBeNull();
    expect((screen.getByTestId('abandon-clip-upload') as HTMLButtonElement).disabled).toBe(false);
  });

  it('says an upload that failed, in the server’s words', async () => {
    const seen = renderPicker({ onUpload: vi.fn(async () => { throw new Error('This file is not a recording we can play.'); }) });
    fireEvent.change(screen.getByTestId('abandon-clip-file'), { target: { files: [new File(['x'], 'x.txt')] } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    });
    expect(await screen.findByText('This file is not a recording we can play.')).toBeTruthy();
    expect(seen.selected).toBeNull();
  });

  it('plays the chosen message from the URL it is given', async () => {
    const previewUrl = vi.fn(async (id: string) => `blob:${id}`);
    renderPicker({ previewUrl }, 'clip-sorry');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    });
    expect(previewUrl).toHaveBeenCalledWith('clip-sorry');
    expect((screen.getByTestId('abandon-clip-audio') as HTMLAudioElement).getAttribute('src')).toBe('blob:clip-sorry');
  });

  it('says why a message could not be played, in the field’s words (a clip since removed)', async () => {
    const previewUrl = vi.fn(async () => {
      throw new Error(ABANDON_CLIP_GONE_COPY);
    });
    renderPicker({ previewUrl }, 'clip-sorry');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    });
    expect(screen.getByText(ABANDON_CLIP_GONE_COPY)).toBeTruthy();
    expect(screen.queryByText('Could not play this message.')).toBeNull();
  });

  it('a failed play with no words of its own says it could not play', async () => {
    const previewUrl = vi.fn(async () => {
      throw new Error('');
    });
    renderPicker({ previewUrl }, 'clip-sorry');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    });
    expect(screen.getByText('Could not play this message.')).toBeTruthy();
  });

  it('offers no Play without a message, nor upload or choice when read-only', () => {
    renderPicker({ previewUrl: vi.fn(), onUpload: vi.fn() });
    expect(screen.queryByRole('button', { name: 'Play' })).toBeNull();
    cleanup();
    renderPicker({ readOnly: true, onUpload: vi.fn() }, 'clip-sorry');
    expect(select().disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Upload a recording' })).toBeNull();
  });

  it('says what a good message is, and offers only the types the server takes', () => {
    renderPicker({ onUpload: vi.fn() });
    const guidance = screen.getByTestId('abandon-clip-guidance');
    expect(guidance.textContent).toBe('Say who is calling and that you will call back. Keep it under 10 seconds.');
    expect(select().getAttribute('aria-describedby')).toContain(guidance.id);
    expect(screen.getByTestId('abandon-clip-file').getAttribute('accept')).toBe('.wav,.mp3,.ogg');
  });

  it('shows a finding on the message, named by the select', () => {
    renderPicker({ finding: 'Choose the message to play when no agent is free.' });
    const finding = screen.getByText('Choose the message to play when no agent is free.');
    expect(select().getAttribute('aria-describedby')).toContain(finding.closest('p')!.id);
    expect(select().getAttribute('aria-invalid')).toBe('true');
  });
});
