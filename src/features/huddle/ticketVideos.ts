/**
 * The videos already attached to a post's tickets, as post attachments: a
 * post that links a ticket brings them along, so a Pulse video recorded on
 * the ticket shows up in the Huddle post about it.
 */
import { attachmentApi } from '@lib/api';
import { pulseArtifactId } from '../pulse-upload/artifact';
import type { MediaItem } from './types';

/** The Pulse videos attached to `ticketIds`, as composer attachments. Rejects if a request fails. */
export async function fetchTicketVideos(ticketIds: string[]): Promise<MediaItem[]> {
  const lists = await Promise.all(
    ticketIds.map((ticketId) => attachmentApi.list('ticket', ticketId)),
  );
  return (
    lists
      .flat()
      // Only Pulse videos: the server takes a post's video only as one
      // (an older ticket's YouTube link would refuse the whole post).
      .filter((att) => att.type === 'video' && pulseArtifactId(att.url))
      .map((att) => ({
        id: att.id,
        url: att.url,
        filename: att.title || 'video',
        type: 'video',
        size: 0, // not reported by the attachments API
        mimeType: 'video/mp4',
      }))
  );
}
