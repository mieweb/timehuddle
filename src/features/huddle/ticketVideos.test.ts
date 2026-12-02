import { beforeEach, describe, expect, it, vi } from 'vitest';

import { attachmentApi } from '@lib/api';
import { fetchTicketVideos } from './ticketVideos';

vi.mock('@lib/api', () => ({
  attachmentApi: { list: vi.fn() },
}));

const mockList = vi.mocked(attachmentApi.list);

/** A UUID-shaped artifact id for a readable test id, as PulseVault's are. */
const artifactFor = (id: string) =>
  `00000000-0000-4000-8000-${[...id]
    .map((c) => c.charCodeAt(0).toString(16))
    .join('')
    .padStart(12, '0')
    .slice(-12)}`;

function videoAttachment(id: string) {
  return { id, type: 'video', url: `/pulsevault/artifacts/${artifactFor(id)}`, title: id };
}

describe('fetchTicketVideos', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns only the ticket’s Pulse videos', async () => {
    mockList.mockResolvedValue([
      videoAttachment('vid-a'),
      { id: 'doc-1', type: 'file', url: '/uploads/a.pdf', title: 'a.pdf' },
      {
        id: 'yt-1',
        type: 'video',
        url: 'https://www.youtube.com/watch?v=f0PvEs5l1qs',
        title: 'yt',
      },
    ] as never);

    const videos = await fetchTicketVideos(['ticket-a']);
    expect(videos.map((v) => v.id)).toEqual(['vid-a']);
    expect(mockList).toHaveBeenCalledWith('ticket', 'ticket-a');
  });

  it('combines the videos of every ticket', async () => {
    mockList.mockImplementation(
      (_kind, ticketId) => Promise.resolve([videoAttachment(`vid-${ticketId}`)]) as never,
    );

    const videos = await fetchTicketVideos(['ticket-a', 'ticket-b']);
    expect(videos.map((v) => v.id)).toEqual(['vid-ticket-a', 'vid-ticket-b']);
  });

  it('rejects when a ticket’s request fails, so the send can refuse', async () => {
    mockList.mockRejectedValue(new Error('boom'));
    await expect(fetchTicketVideos(['ticket-a'])).rejects.toThrow('boom');
  });
});
