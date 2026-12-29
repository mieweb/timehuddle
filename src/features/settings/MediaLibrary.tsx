import { Alert, Button, MediaFeed, Text, UploadIcon } from '@mieweb/ui';
import { useCallback, useEffect, useRef, useState } from 'react';

import { mediaApi, resolveMediaUrl, type MediaItem } from '../../lib/api';
import { useRefresh } from '../../lib/RefreshContext';
import { useFileUploadLauncher } from '../../lib/useFileUploadLauncher';
import { posterPath, pulseArtifactId } from '../pulse-upload/artifact';
import { FeedPlayer, useFeedPlayback } from '../pulse-upload/VideoFeedView';
import { isVideoFile, uploadVideoTo, VIDEO_FILE_ACCEPT } from '../pulse-upload/videoFile';

const UPLOAD_ACCEPT = `image/*,.gif,${VIDEO_FILE_ACCEPT}`;

const labels = {
  feed: 'Media library',
  empty: 'No standalone images or videos yet.',
  loading: 'Loading your media',
  error: 'Could not load your media.',
  moreError: 'Could not load older uploads. Try again.',
  loadMore: 'Load older uploads',
  upload: 'Upload',
  uploadAria: 'Upload an image or video to your media library',
  uploading: (percent: number) => `Uploading… ${percent}%`,
  uploadFailed: 'Upload failed. Please try again.',
};

function galleryMedia(item: MediaItem) {
  const kind = item.type === 'video' ? 'video' : 'image';
  const pulse = kind === 'video' ? pulseArtifactId(item.url) : null;
  return {
    kind,
    src: item.url,
    poster: item.thumbnail ?? (pulse ? resolveMediaUrl(posterPath(pulse)) : undefined),
    alt: item.altText ?? undefined,
  } as const;
}

export function MediaLibrary() {
  const [items, setItems] = useState<MediaItem[]>([]);
  const [nextBeforeId, setNextBeforeId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const latestRequest = useRef(0);
  const playback = useFeedPlayback();

  const load = useCallback(async (beforeId?: string) => {
    const request = ++latestRequest.current;
    setLoading(true);
    setError(null);
    if (!beforeId) {
      setItems([]);
      setNextBeforeId(null);
    }
    try {
      const page = await mediaApi.listGallery(beforeId);
      if (request !== latestRequest.current) return;
      setItems((previous) => (beforeId ? [...previous, ...page.items] : page.items));
      setNextBeforeId(page.nextBeforeId);
    } catch {
      if (request !== latestRequest.current) return;
      setError(beforeId ? labels.moreError : labels.error);
    } finally {
      if (request === latestRequest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      latestRequest.current += 1;
    };
  }, [load]);
  useRefresh(load);

  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const uploadFile = async (file: File) => {
    setUploadError(null);
    setUploadProgress(0);
    const onProgress = (fraction: number) => setUploadProgress(Math.round(fraction * 100));
    try {
      // A video is filed in the library by the time this resolves.
      if (isVideoFile(file)) await uploadVideoTo({ kind: 'library' }, file, onProgress);
      else await mediaApi.uploadImage(file, onProgress);
      await load();
    } catch (err) {
      setUploadError(isVideoFile(file) && err instanceof Error ? err.message : labels.uploadFailed);
    } finally {
      setUploadProgress(null);
    }
  };
  const { inputProps: uploadInputProps, openFileDialog } = useFileUploadLauncher({
    accept: UPLOAD_ACCEPT,
    onFile: uploadFile,
  });

  return (
    <>
      <div className="media-library-upload flex items-center justify-end gap-3">
        {uploadProgress !== null && (
          <Text variant="muted" size="sm" role="status" aria-live="polite">
            {labels.uploading(uploadProgress)}
          </Text>
        )}
        <Button
          variant="secondary"
          size="sm"
          aria-label={labels.uploadAria}
          leftIcon={<UploadIcon className="h-4 w-4" aria-hidden="true" />}
          disabled={uploadProgress !== null}
          onClick={openFileDialog}
        >
          {labels.upload}
        </Button>
        <input {...uploadInputProps} type="file" />
      </div>
      {uploadError && <Alert variant="danger">{uploadError}</Alert>}
      <MediaFeed
        items={items}
        getId={(item) => item.id}
        getMedia={galleryMedia}
        // Every item, captioned or not: a renderer that changed as older pages
        // load would swap the player under a video and start it over.
        renderMedia={(media, context) => (
          <FeedPlayer
            media={media}
            context={context}
            captionsUrl={context.item.captionsUrl}
            title={context.item.title || context.item.filename}
            playback={playback}
          />
        )}
        getTitle={(item) => item.title || item.filename}
        getCaption={(item) => item.caption}
        autoPlay={false}
        muted={false}
        loading={loading && items.length === 0}
        error={items.length === 0 ? error : null}
        onRetry={() => load()}
        labels={labels}
      />
      {items.length > 0 && error && <Alert variant="danger">{error}</Alert>}
      {nextBeforeId && (
        <Button variant="secondary" isLoading={loading} onClick={() => load(nextBeforeId)}>
          {labels.loadMore}
        </Button>
      )}
    </>
  );
}
