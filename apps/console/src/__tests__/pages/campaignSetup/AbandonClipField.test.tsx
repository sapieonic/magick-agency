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
vi.mock('../../../api/abandonClips', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../api/abandonClips')>()),
  fetchAbandonClipBlobUrl: mocks.fetchAbandonClipBlobUrl,
}));

import { AbandonClipField } from '../../../pages/campaigns/agency/setup/AbandonClipField';

function renderField(start: string | null = null, extra: { placement?: 'predictive' | 'advanced' } = {}) {
  const seen = { value: start };
  function Harness() {
    const [value, setValue] = useState<string | null>(start);
    seen.value = value;
    return <AbandonClipField value={value} onChange={setValue} finding={null} {...extra} />;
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
    fireEvent.change(screen.getByTestId('abandon-clip-file'), { target: { files: [file] } });
    expect((screen.getByTestId('abandon-clip-name') as HTMLInputElement).value).toBe('Busy message');
    await act(async () => {
      fireEvent.click(screen.getByTestId('abandon-clip-upload-confirm'));
    });
    expect(mocks.upload).toHaveBeenCalledWith(file, 'Busy message');
    await waitFor(() => expect(seen.value).toBe('clip-2'));
  });

  it('says a name already used in its words, and uploads again under the name changed', async () => {
    mocks.upload.mockResolvedValueOnce({ ok: false, refusal: { code: 'abandon_clip_name_taken', status: 409, uploadReason: null, message: 'A clip with this name already exists.' } });
    mocks.upload.mockResolvedValueOnce({ ok: true, value: { id: 'clip-3', name: 'a (Hindi)', duration_seconds: 4, created_at: 'x' } });
    const seen = renderField();
    const file = new File(['x'], 'a.wav');
    fireEvent.change(screen.getByTestId('abandon-clip-file'), { target: { files: [file] } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('abandon-clip-upload-confirm'));
    });
    expect(await screen.findByText('A clip with this name already exists.')).toBeTruthy();
    // The name stays to change; the upload is tried again under it.
    fireEvent.change(screen.getByTestId('abandon-clip-name'), { target: { value: 'a (Hindi)' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('abandon-clip-upload-confirm'));
    });
    expect(mocks.upload).toHaveBeenLastCalledWith(file, 'a (Hindi)');
    await waitFor(() => expect(seen.value).toBe('clip-3'));
    expect(screen.queryByTestId('abandon-clip-name')).toBeNull();
  });

  it('words the picker by where it stands (CS39)', () => {
    renderField();
    expect(screen.getByText('Customers hear this, then the call ends. It also plays on this campaign’s abandoned calls when it dials as Power.')).toBeTruthy();
    cleanup();
    renderField(null, { placement: 'advanced' });
    expect(screen.getByText('Customers who answer when no agent is free hear this, then the call ends.')).toBeTruthy();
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
