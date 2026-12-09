import { ActivityFeed, Alert, Text } from '@mieweb/ui';
import { useCallback, useEffect, useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { huddleApi, type ProfileHuddlePost } from '../../lib/api';
import { PREVIEW_SOURCE_CHARS } from '../../lib/markdownText';
import { useRefresh } from '../../lib/RefreshContext';
import { useRouter } from '../../ui/router';
import { isAwaitingDelivery, shownBody } from '../huddle/superChatFeed';

const labels = {
  feed: 'Huddle posts',
  loading: 'Loading Huddle posts',
  empty: 'No Huddle posts to show.',
  error: 'Could not load Huddle posts.',
  moreError: 'Could not load older posts. Try loading them again.',
  loadMore: 'Load older posts',
  plan: 'Plan',
  wrapUp: 'Wrap-up',
  scheduled: 'Scheduled',
  image: 'Image',
  video: 'Video',
  file: 'File',
  ticket: 'Linked ticket',
  post: 'Huddle post',
};

const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const list = new Intl.ListFormat(undefined, { style: 'short', type: 'conjunction' });

// The whole preview opens Huddle. Keep link labels, code and checklist text
// readable inside that link; image previews use alt text without downloading files.
const previewElements = ['p', 'li', 'input', 'img', 'em', 'strong', 'del', 'code', 'br'];
const previewComponents: Components = {
  p: ({ children }) => <span className="block">{children}</span>,
  li: ({ children }) => <span className="block">{children}</span>,
  input: ({ checked }) => <>{checked ? '☑ ' : '☐ '}</>,
  img: ({ alt }) => <>{alt || labels.image}</>,
};
const markdownPlugins = [remarkGfm];

function huddleHref(id: string, post: ProfileHuddlePost) {
  const params = new URLSearchParams({ post: id });
  if (post.isPersonal) params.set('view', 'me');
  else params.set('team', post.teamId);
  return `/app/huddle?${params}`;
}

function postPreview(post: ProfileHuddlePost, compact: boolean) {
  const body = shownBody(post).trim().slice(0, PREVIEW_SOURCE_CHARS);
  const attachments = post.attachments.map(
    (item) => item.name || item.filename || labels[item.type] || labels.file,
  );
  const kind = post.wrapUpAt
    ? labels.wrapUp
    : post.clockEventId && !post.sessionUpdate
      ? labels.plan
      : null;
  const detail = [post.teamName, kind, isAwaitingDelivery(post) && labels.scheduled]
    .filter(Boolean)
    .join(' · ');
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-1">
      <Text
        as="span"
        size="xs"
        variant="muted"
        className="flex items-baseline justify-between gap-2"
      >
        <span>{detail}</span>
        <time dateTime={post.createdAt} className="shrink-0">
          {time.format(new Date(post.createdAt))}
        </time>
      </Text>
      {body && (
        <Text as="span" size="sm" className={compact ? 'line-clamp-1' : 'line-clamp-4'}>
          <ReactMarkdown
            remarkPlugins={markdownPlugins}
            allowedElements={previewElements}
            components={previewComponents}
            unwrapDisallowed
            skipHtml
          >
            {body}
          </ReactMarkdown>
        </Text>
      )}
      {attachments.length > 0 && (
        <Text as="span" size="sm" variant="muted" className="line-clamp-2">
          {list.format(attachments)}
        </Text>
      )}
      {!body && !attachments.length && (
        <Text as="span" size="sm">
          {post.ticketCount ? labels.ticket : labels.post}
        </Text>
      )}
    </span>
  );
}

export function ProfileActivityFeed({ userId }: { userId: string }) {
  const { navigate } = useRouter();
  const [posts, setPosts] = useState<ProfileHuddlePost[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [moreFailed, setMoreFailed] = useState(false);
  const latestRequest = useRef(0);

  const load = useCallback(
    async (cursor?: string) => {
      const request = ++latestRequest.current;
      setMoreFailed(false);
      if (!cursor) {
        setLoading(true);
        setError(null);
      }
      try {
        const page = await huddleApi.getProfilePosts(userId, cursor);
        if (request !== latestRequest.current) return;
        setPosts((previous) => (cursor ? [...previous, ...page.posts] : page.posts));
        setNextCursor(page.nextCursor);
      } catch {
        if (request !== latestRequest.current) return;
        if (cursor) setMoreFailed(true);
        else {
          setPosts([]);
          setNextCursor(null);
          setError(new Error(labels.error));
        }
      } finally {
        if (request === latestRequest.current) setLoading(false);
      }
    },
    [userId],
  );

  useEffect(() => {
    void load();
    return () => {
      latestRequest.current += 1;
    };
  }, [load]);
  useRefresh(load);

  return (
    <section aria-labelledby="profile-huddle-posts">
      <Text as="h2" id="profile-huddle-posts" size="lg" weight="semibold" className="mb-2">
        {labels.feed}
      </Text>
      <ActivityFeed
        items={posts}
        getId={(post) => post.id}
        getDate={(post) => post.createdAt}
        getHref={huddleHref}
        onOpen={(id, post) => navigate(huddleHref(id, post))}
        renderItem={(post, { density }) => postPreview(post, density === 'compact')}
        labels={labels}
        loading={loading}
        error={error}
        onRetry={() => void load()}
        hasMore={nextCursor !== null}
        onLoadMore={() => (nextCursor ? load(nextCursor) : undefined)}
      />
      {moreFailed && <Alert variant="danger">{labels.moreError}</Alert>}
    </section>
  );
}
