import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';

/**
 * The message picker as the pages feed it (CS28): the account's clips from `useAbandonClips`, its
 * upload named after the file and offered only where the server can store audio, a refusal in its
 * words, and the preview from a blob URL.
 */

const mocks = vi.hoisted(() => ({
  upload: vi.fn(),
  reload: vi.fn(),
  uploadAvailable: true as boolean | null,
  fetchAbandonClipBlobUrl: vi.fn(),
}));
vi.mock('../../../contexts/TenantContext', () => ({ useTenant: () => ({ tenantId: 't1', accountId: 'a1' }) }));
vi.mock('../../../hooks/useAbandonClips', () => ({
  useAbandonClips: () => ({
    clips: [{ id: 'clip-1', name: 'Sorry', duration_seconds: 5, created_at: '2026-12-01T10:00:00Z' }],
    uploadAvailable: mocks.uploadAvailable, loading: false, error: null, uploading: false, reload: mocks.reload, upload: mocks.upload,
  }),
}));
vi.mock('../../../api/abandonClips', () => ({ fetchAbandonClipBlobUrl: mocks.fetchAbandonClipBlobUrl }));

import { AbandonClipField } from '../../../pages/campaigns/agency/setup/AbandonClipField';

function renderField(start: string | null = null) {
  const seen = { value: start };
  function Harness() {
    const [value, setValue] = useState<string | null>(start);
    seen.value = value;
    return <AbandonClipField value={value} onChange={setValue} finding={null} />;
  }
  render(<Harness />);
  return seen;
}

beforeEach(() => {
  mocks.uploadAvailable = true;
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AbandonClipField', () => {
  it('uploads under the file’s name and chooses the new clip', async () => {
    mocks.upload.mockResolvedValue({ ok: true, value: { id: 'clip-2', name: 'Busy', duration_seconds: 4, created_at: 'x' } });
    const seen = renderField();
    const file = new File(['RIFF'], 'Busy message.wav', { type: 'audio/wav' });
    await act(async () => {
      fireEvent.change(screen.getByTestId('abandon-clip-file'), { target: { files: [file] } });
    });
    expect(mocks.upload).toHaveBeenCalledWith(file, 'Busy message');
    await waitFor(() => expect(seen.value).toBe('clip-2'));
  });

  it('says a refused upload in its words', async () => {
    mocks.upload.mockResolvedValue({ ok: false, refusal: { code: 'abandon_clip_name_taken', status: 409, uploadReason: null, message: 'A clip with this name already exists.' } });
    renderField();
    await act(async () => {
      fireEvent.change(screen.getByTestId('abandon-clip-file'), { target: { files: [new File(['x'], 'a.wav')] } });
    });
    expect(await screen.findByText('A clip with this name already exists.')).toBeTruthy();
  });

  it('offers no upload where the server cannot store audio', () => {
    mocks.uploadAvailable = false;
    renderField();
    expect(screen.queryByRole('button', { name: 'Upload a recording' })).toBeNull();
  });

  it('plays the chosen clip from a blob URL, revoking the one before', async () => {
    mocks.fetchAbandonClipBlobUrl.mockResolvedValueOnce({ status: 'ready', url: 'blob:one' }).mockResolvedValueOnce({ status: 'ready', url: 'blob:two' });
    renderField('clip-1');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Play' })); });
    expect(mocks.fetchAbandonClipBlobUrl).toHaveBeenCalledWith('clip-1', 't1', 'a1');
    expect(screen.getByTestId('abandon-clip-audio').getAttribute('src')).toBe('blob:one');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Play' })); });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:one');
  });
});
