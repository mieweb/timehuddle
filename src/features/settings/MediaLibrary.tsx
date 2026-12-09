import { Alert, Button, MediaFeed } from '@mieweb/ui';
import { useCallback, useEffect, useRef, useState } from 'react';

import { mediaApi, resolveMediaUrl, type MediaItem } from '../../lib/api';
import { useRefresh } from '../../lib/RefreshContext';
import { posterPath, pulseArtifactId } from '../pulse-upload/artifact';

const labels = {
  feed: 'Media library',
  empty: 'No standalone images or videos yet.',
  loading: 'Loading your media',
  error: 'Could not load your media.',
  moreError: 'Could not load older uploads. Try again.',
  loadMore: 'Load older uploads',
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

  return (
    <>
      <MediaFeed
        items={items}
        getId={(item) => item.id}
        getMedia={galleryMedia}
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
