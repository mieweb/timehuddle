import { useCallback, useEffect, useState } from 'react';
import { huddleApi, type HuddlePost } from '../../lib/api';
import { classifyLoadError } from '../../lib/loadError';

type Result = { state: 'found'; post: HuddlePost } | { state: 'missing' | 'error' };

/** Read just the target of a link that the active feed window doesn't contain. */
export function useLinkedHuddlePost(
  teamId: string | null,
  postId: string | null,
  viewerId: string | undefined,
) {
  const [attempt, setAttempt] = useState(0);
  const [answer, setAnswer] = useState<(Result & { key: string }) | null>(null);
  const key = teamId && postId && viewerId ? JSON.stringify([viewerId, teamId, postId]) : null;
  const retry = useCallback(() => {
    // An edit, pull-to-refresh or scheduled delivery may refresh a post while
    // the chat is open. Keep its thread mounted while refreshing that same id.
    setAnswer((previous) => (previous?.state === 'error' ? null : previous));
    setAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!key || !teamId || !postId) {
      setAnswer(null);
      return;
    }
    let current = true;
    huddleApi.getLinkedPost(teamId, postId).then(
      (post) => {
        if (current) setAnswer(post ? { key, state: 'found', post } : { key, state: 'missing' });
      },
      (err: unknown) => {
        if (current)
          setAnswer({ key, state: classifyLoadError(err) === 'error' ? 'error' : 'missing' });
      },
    );
    return () => {
      current = false;
    };
  }, [key, teamId, postId, attempt]);

  return { result: answer?.key === key ? answer : null, retry };
}
