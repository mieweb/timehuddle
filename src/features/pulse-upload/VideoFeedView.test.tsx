import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { videoApi, type VideoPublicInfo } from '@lib/api';
import { VideoFeedView, type FeedVideo } from './VideoFeedView';
import { WatchPage } from './WatchPage';
import { saveVideoIntent, saveVideoPosition } from './videoPlaybackPosition';

vi.mock('@lib/api', () => ({
  resolveMediaUrl: (path: string) => path,
  videoApi: { publicInfo: vi.fn() },
  METEOR_BASE_URL: 'http://localhost:3100',
}));

vi.mock('@lib/useSession', () => ({ useSession: () => ({ user: { id: 'viewer-1' } }) }));

const FIRST = '0b7e7c1e-5a3f-4c1d-9e2a-6f1d2c3b4a59';
const SECOND = '1c8f8d2f-6b4a-4d2e-8f3b-7a2e3d4c5b6a';
const VIDEOS: FeedVideo[] = [
  { id: FIRST, name: 'Standup' },
  { id: SECOND, name: 'Sprint demo' },
];

/** A card's ▶ and the feed it opens, as a host wires them. */
function Host() {
  const [openId, setOpenId] = useState<string | null>(null);
  return (
    <>
      <button type="button" onClick={() => setOpenId(SECOND)}>
        Play Sprint demo
      </button>
      <VideoFeedView videos={VIDEOS} openId={openId} onClose={() => setOpenId(null)} />
    </>
  );
}

describe('VideoFeedView', () => {
  afterEach(cleanup);

  it('opens over the page on the video tapped, with the others in the feed', () => {
    render(<Host />);
    fireEvent.click(screen.getByRole('button', { name: 'Play Sprint demo' }));
    const feed = screen.getByRole('dialog', { name: 'Videos' });
    expect(feed.parentElement).toBe(document.body);
    expect(screen.getAllByRole('article')).toHaveLength(2);
    expect(screen.getByRole('article', { name: 'Sprint demo' }).getAttribute('data-active')).toBe(
      'true',
    );
  });

  it('continues from a ticket attachment on its public watch page for the same viewer', async () => {
    localStorage.clear();
    const attachment = render(
      <VideoFeedView videos={[VIDEOS[0]]} openId={FIRST} onClose={() => {}} />,
    );
    const clip = document.querySelector('video')!;
    Object.defineProperty(clip, 'readyState', { configurable: true, value: 1 });
    fireEvent.loadedMetadata(clip);
    clip.currentTime = 21.375;
    fireEvent.seeked(clip);
    attachment.unmount();

    // Video can load before the public page learns who is watching.
    let resolveInfo!: (value: VideoPublicInfo) => void;
    vi.mocked(videoApi.publicInfo).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveInfo = resolve;
      }),
    );
    const { container } = render(<WatchPage videoId={FIRST} />);
    const reopened = container.querySelector('video')!;
    Object.defineProperty(reopened, 'readyState', { configurable: true, value: 1 });
    fireEvent.loadedMetadata(reopened);
    expect(reopened.currentTime).toBe(0);
    await act(async () =>
      resolveInfo({
        viewerId: 'viewer-1',
        videoId: FIRST,
        name: null,
        author: null,
        canRename: false,
        addedAt: null,
      }),
    );
    await waitFor(() => expect(reopened.currentTime).toBe(21.375));
  });

  it('switches watch-page progress when another tab changes account', async () => {
    localStorage.clear();
    const publicInfo = (viewerId: string): VideoPublicInfo => ({
      videoId: FIRST,
      viewerId,
      name: null,
      author: null,
      canRename: false,
      addedAt: null,
    });
    vi.mocked(videoApi.publicInfo)
      .mockResolvedValueOnce(publicInfo('viewer-1'))
      .mockResolvedValueOnce(publicInfo('viewer-2'));
    saveVideoIntent('viewer-1', FIRST, 'pause');
    saveVideoPosition('viewer-1', FIRST, 12300);
    saveVideoPosition('viewer-2', FIRST, 3100);
    saveVideoIntent('viewer-2', FIRST, 'pause');
    const view = render(<WatchPage videoId={FIRST} />);
    const first = view.container.querySelector('video')!;
    Object.defineProperty(first, 'readyState', { configurable: true, value: 1 });
    fireEvent.loadedMetadata(first);
    await waitFor(() => expect(first.currentTime).toBe(12.3));
    fireEvent(window, new StorageEvent('storage', { key: 'meteor_resume_token' }));
    const second = view.container.querySelector('video')!;
    expect(second).not.toBe(first);
    Object.defineProperty(second, 'readyState', { configurable: true, value: 1 });
    fireEvent.loadedMetadata(second);
    await waitFor(() => expect(second.currentTime).toBe(3.1));
    expect(second.paused).toBe(true);
  });

  it('closes on Back and returns focus to the ▶ that opened it', () => {
    render(<Host />);
    const play = screen.getByRole('button', { name: 'Play Sprint demo' });
    play.focus();
    fireEvent.click(play);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(play);
  });

  it('leaves Escape to a video’s open ⋯ menu first', () => {
    render(
      <VideoFeedView videos={[{ id: FIRST, name: 'Standup' }]} openId={FIRST} onClose={() => {}} />,
    );
    const more = screen.getByRole('button', { name: 'More for Standup' });
    fireEvent.click(more);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(more, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'Videos' })).toBeTruthy();
  });

  it.each([
    ['its ⋯', () => screen.getByRole('button', { name: 'More for Standup' })],
    ['an item of its menu', () => screen.getByRole('menuitem', { name: 'Copy link' })],
  ])('closes only an open ⋯ menu on Escape from %s, not a window under the feed', (_, target) => {
    const underneath = vi.fn();
    document.addEventListener('keydown', underneath);
    render(
      <VideoFeedView videos={[{ id: FIRST, name: 'Standup' }]} openId={FIRST} onClose={() => {}} />,
    );
    const more = screen.getByRole('button', { name: 'More for Standup' });
    fireEvent.click(more);
    fireEvent.keyDown(target(), { key: 'Escape' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('dialog', { name: 'Videos' })).toBeTruthy();
    expect(underneath).not.toHaveBeenCalled();
    document.removeEventListener('keydown', underneath);
  });

  it('closes only the ⋯ menu on Escape from another control while that menu is open', () => {
    const onClose = vi.fn();
    render(
      <VideoFeedView videos={[{ id: FIRST, name: 'Standup' }]} openId={FIRST} onClose={onClose} />,
    );
    const more = screen.getByRole('button', { name: 'More for Standup' });
    fireEvent.click(more);
    // Focus moved on to another control in the feed, the menu still open.
    fireEvent.keyDown(screen.getByRole('button', { name: 'Back' }), { key: 'Escape' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes on Escape without it reaching a window under it', () => {
    const underneath = vi.fn();
    document.addEventListener('keydown', underneath);
    render(<Host />);
    fireEvent.click(screen.getByRole('button', { name: 'Play Sprint demo' }));
    fireEvent.keyDown(screen.getByRole('button', { name: 'Back' }), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(underneath).not.toHaveBeenCalled();
    document.removeEventListener('keydown', underneath);
  });
});
