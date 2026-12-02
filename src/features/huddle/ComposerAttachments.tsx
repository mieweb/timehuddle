/**
 * Shared attach controls and chips for post composers — the Clock page's
 * plan/wrap-up composer offers Media and Ticket from here, and the Huddle
 * inbox's message box shares the Ticket button. Tickets and mentions are
 * typed (`#`, `@`) and live in the text; the Ticket button types the `#`.
 * Pulse is not a composer attachment: a Pulse video is delivered by the
 * server to where its link was reserved for (see PulseButton), so it has its
 * own button.
 */
import { AttachmentPreviewItem, UploadAnnouncer, type AttachmentUpload } from '@mieweb/ui';
import { UPLOAD_TEXT } from './uploadText';
import { AttachmentBar } from './AttachmentBar';
import { TicketButton } from './TicketButton';
import type { MediaItem } from './types';

interface ComposerAttachButtonsProps {
  teamId?: string | null;
  /** Called with each picked file, to stage and upload (useComposerUploads). */
  onFiles: (files: File[]) => void;
  /** Focuses the editor, for the Ticket button to type `#` into; left out until it exists. */
  focusEditor?: () => void;
}

/** The Media / Ticket button row. */
export function ComposerAttachButtons({
  teamId,
  onFiles,
  focusEditor,
}: ComposerAttachButtonsProps) {
  return (
    <>
      <AttachmentBar onFiles={onFiles} />
      {teamId && <TicketButton focusEditor={focusEditor} />}
    </>
  );
}

interface ComposerChipsProps {
  /** Files staged in the composer, each uploading in place (useComposerUploads). */
  attachments: AttachmentUpload<MediaItem>[];
  /** Takes a file off: cancels its upload, or takes a finished one back. */
  onAttachmentRemove: (id: string) => void;
  /** Uploads a failed file again. */
  onAttachmentRetry?: (id: string) => void;
}

/** Attachment chips staged in the composer so far. */
export function ComposerChips({
  attachments,
  onAttachmentRemove,
  onAttachmentRetry,
}: ComposerChipsProps) {
  if (attachments.length === 0) return null;

  return (
    <>
      {/* Said as files upload, as Huddle's message box says it. */}
      <UploadAnnouncer items={attachments} labels={UPLOAD_TEXT} />
      <div className="composer-attachments mt-2 flex min-w-0 max-w-full flex-wrap gap-2">
        {attachments.map((upload) => {
          const busy = upload.state === 'uploading' || upload.state === 'processing';
          const name = upload.file.name;
          return (
            <AttachmentPreviewItem
              key={upload.id}
              attachment={{
                ...upload,
                // Processing (the server finishing) is still a busy tile.
                state: busy ? 'uploading' : (upload.state as 'pending' | 'uploaded' | 'failed'),
                // Processing is the state's, not a rounded 100%.
                progress:
                  upload.state === 'processing'
                    ? 100
                    : busy
                      ? Math.min(99, Math.round(upload.progress * 100))
                      : undefined,
              }}
              onRemove={() => onAttachmentRemove(upload.id)}
              onRetry={onAttachmentRetry && (() => onAttachmentRetry(upload.id))}
              progressLabel={UPLOAD_TEXT.uploading(name)}
              processingLabel={UPLOAD_TEXT.processing}
              retryLabel={UPLOAD_TEXT.retry}
              removeLabel={busy ? UPLOAD_TEXT.cancel(name) : UPLOAD_TEXT.remove(name)}
            />
          );
        })}
      </div>
    </>
  );
}
