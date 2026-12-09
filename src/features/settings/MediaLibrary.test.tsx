import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listGallery = vi.fn();
const uploadImage = vi.fn();
const uploadVideoTo = vi.fn();
vi.mock('../../lib/api', () => ({
  mediaApi: {
    listGallery: (...args: unknown[]) => listGallery(...args),
    uploadImage: (...args: unknown[]) => uploadImage(...args),
  },
  resolveMediaUrl: (path: string) => path,
}));
vi.mock('../pulse-upload/videoFile', () => ({
  VIDEO_FILE_ACCEPT: 'video/*',
  isVideoFile: (file: File) => file.type.startsWith('video/'),
  uploadVideoTo: (...args: unknown[]) => uploadVideoTo(...args),
}));

import { MediaLibrary } from './MediaLibrary';

const empty = { items: [], nextBeforeId: null };
const chooseFile = (file: File) => {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (!input) throw new Error('no file input');
  fireEvent.change(input, { target: { files: [file] } });
};

describe('MediaLibrary upload', () => {
  beforeEach(() => {
    listGallery.mockReset().mockResolvedValue(empty);
    uploadImage.mockReset();
    uploadVideoTo.mockReset();
  });
  afterEach(cleanup);

  it('adds an image to the library and lists it again', async () => {
    uploadImage.mockResolvedValue({});
    render(<MediaLibrary />);
    await waitFor(() => expect(listGallery).toHaveBeenCalledTimes(1));

    chooseFile(new File(['x'], 'photo.png', { type: 'image/png' }));

    await waitFor(() => expect(listGallery).toHaveBeenCalledTimes(2));
    expect(uploadImage).toHaveBeenCalledTimes(1);
    expect(uploadVideoTo).not.toHaveBeenCalled();
  });

  it('sends a video to the library destination and shows why it failed', async () => {
    uploadVideoTo.mockRejectedValue(new Error('That file is larger than 500 MB.'));
    render(<MediaLibrary />);
    await waitFor(() => expect(listGallery).toHaveBeenCalledTimes(1));

    chooseFile(new File(['x'], 'clip.mp4', { type: 'video/mp4' }));

    expect(await screen.findByText('That file is larger than 500 MB.')).toBeTruthy();
    expect(uploadVideoTo.mock.calls[0][0]).toEqual({ kind: 'library' });
    expect(listGallery).toHaveBeenCalledTimes(1);
  });
});
