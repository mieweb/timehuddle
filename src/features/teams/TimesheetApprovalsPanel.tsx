/**
 * TimesheetApprovalsPanel — an admin's queue of timesheet changes waiting on
 * them, with the requester's written justification and video in view before
 * they rule.
 *
 * Lives alongside the admin timesheet rather than in a separate screen: the
 * decision is about the numbers on that timesheet, so it belongs where the
 * reviewer is already looking at them.
 */
import { faVideo } from '@fortawesome/free-solid-svg-icons';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Spinner,
  Text,
  Textarea,
} from '@mieweb/ui';
import { AppModal } from '@ui/AppModal';
import React, { useCallback, useEffect, useRef, useState } from 'react';

import {
  ApiError,
  resolveMediaUrl,
  timesheetApprovalApi,
  videoApi,
  type TimesheetChangeRequest,
} from '../../lib/api';
import { useRefresh } from '../../lib/RefreshContext';
import { getDdpClient } from '../../lib/ddp';
import { pulseArtifactId } from '../pulse-upload/artifact';
import { PulseVideoPlayer } from '../pulse-upload/PulseVideoPlayer';
import { VideoFeedView } from '../pulse-upload/VideoFeedView';
import { ACTION_LABEL, describeChange, TimesheetChangeDetails } from './TimesheetChangeDetails';

interface Props {
  teamId?: string;
  /** Opened automatically when a notification deep-links to one request. */
  focusRequestId?: string | null;
  /** Called once the deep link has been acted on, so remounting this panel
   *  (switching views) doesn't reopen a request the reviewer already closed. */
  onFocusHandled?: () => void;
  /** Keeps a badge outside this panel in step with a decision made inside it. */
  onPendingCountChange?: (count: number) => void;
}

export const TimesheetApprovalsPanel: React.FC<Props> = ({
  teamId,
  focusRequestId,
  onFocusHandled,
  onPendingCountChange,
}) => {
  const [requests, setRequests] = useState<TimesheetChangeRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [active, setActive] = useState<TimesheetChangeRequest | null>(null);
  const walkthroughVideo = pulseArtifactId(active?.videoUrl);
  // The walkthrough playing in its feed, over this window (false: closed).
  const [watching, setWatching] = useState(false);
  // Closed for each request the window shows.
  useEffect(() => setWatching(false), [active?.id]);
  // The walkthrough's captions. A request doesn't carry them, so they're looked
  // up as the video's own page does (`videos.publicInfo`), once per walkthrough
  // and before its ▶ is likely tapped; until then, and if that fails, it plays
  // without. The feed keeps the captions it opened with (feedCaptionsUrl): an
  // answer that comes while it's open waits for the next ▶, since a track
  // arriving mid-play swaps the player and starts the video over.
  const [walkthroughCaptions, setWalkthroughCaptions] = useState<{
    video: string;
    url: string | null;
  } | null>(null);
  useEffect(() => {
    if (!walkthroughVideo) return;
    let current = true;
    videoApi.publicInfo(walkthroughVideo).then(
      (info) =>
        current &&
        setWalkthroughCaptions({ video: walkthroughVideo, url: info.captionsUrl ?? null }),
      () => {},
    );
    return () => {
      current = false;
    };
  }, [walkthroughVideo]);
  const walkthroughCaptionsUrl =
    walkthroughCaptions?.video === walkthroughVideo ? walkthroughCaptions.url : null;
  const [feedCaptionsUrl, setFeedCaptionsUrl] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Claimed per call so a slower response for the team the reviewer just left
  // can't overwrite the current team's queue — which would put another team's
  // requests in front of them, approvable, under this team's timesheet.
  const loadSeqRef = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const next = await timesheetApprovalApi.listPending(teamId);
      if (loadSeqRef.current !== seq) return;
      setRequests(next);
      // The open request too, so a walkthrough that lands while it's open shows.
      setActive((current) => (current && next.find((r) => r.id === current.id)) || current);
    } catch {
      if (loadSeqRef.current === seq) setRequests([]);
    } finally {
      if (loadSeqRef.current === seq) setLoading(false);
    }
  }, [teamId]);

  // Reported on every change rather than only on load, so a badge elsewhere
  // drops the moment a decision removes a request from this list.
  useEffect(() => {
    if (!loading) onPendingCountChange?.(requests.length);
  }, [requests.length, loading, onPendingCountChange]);

  useEffect(() => {
    void load();
  }, [load]);

  useRefresh(load);

  // Deciding clears the prompt from every admin's inbox and raising one adds it,
  // so the set of these notifications is a live mirror of the queue. Watching
  // the collection rather than only arrivals is what catches the removal when
  // another admin rules first — otherwise their answered request sits here
  // looking actionable.
  useEffect(() => {
    const ddp = getDdpClient();
    let prompts = '';
    const offChange = ddp.onCollectionChange('notifications', () => {
      const next = ddp
        .docs('notifications')
        .filter(
          (d) => (d.data as { type?: string } | undefined)?.type === 'timesheet-change-request',
        )
        // A walkthrough landing flags the prompt, which reloads the queue too.
        .map((d) => `${d._id}:${(d.data as { hasWalkthrough?: boolean }).hasWalkthrough ? 1 : 0}`)
        .sort()
        .join(',');
      if (next === prompts) return;
      prompts = next;
      void load();
    });
    const unsubscribe = ddp.subscribe('notifications.liveForUser', []);
    return () => {
      offChange();
      unsubscribe();
    };
  }, [load]);

  // A notification names one request; open it directly rather than making the
  // reviewer find it in the list. Guarded by id because the effect re-runs
  // whenever `requests` changes — including the moment a decision removes the
  // request, which would otherwise re-fetch the resolved one and reopen the
  // modal on top of the reviewer. The guard resets once the deep link is
  // cleared, so tapping the same notification again still works.
  const autoOpenedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!focusRequestId) {
      autoOpenedRef.current = null;
      return;
    }
    if (autoOpenedRef.current === focusRequestId) return;

    const match = requests.find((r) => r.id === focusRequestId);
    if (match) {
      autoOpenedRef.current = focusRequestId;
      setActive(match);
      return;
    }
    if (loading) return;
    // Not in the pending list — it may already be resolved, so fetch it to show why.
    autoOpenedRef.current = focusRequestId;
    timesheetApprovalApi
      .get(focusRequestId)
      .then(setActive)
      .catch(() => {
        // Nothing to open: let the link stop pointing at it.
        onFocusHandled?.();
      });
  }, [focusRequestId, requests, loading, onFocusHandled]);

  // Another admin ruling on the request that is open here drops it from the
  // refreshed queue but leaves this copy saying `pending`, so the modal would
  // keep offering Approve/Decline until one of them failed. Re-read it instead
  // and let the already-reviewed notice take over.
  const reconciledRef = useRef<string | null>(null);
  useEffect(() => {
    if (loading || busy || !active || active.status !== 'pending') return;
    if (requests.some((r) => r.id === active.id)) {
      reconciledRef.current = null;
      return;
    }
    if (reconciledRef.current === active.id) return;
    reconciledRef.current = active.id;
    timesheetApprovalApi
      .get(active.id)
      .then((fresh) => setActive((cur) => (cur?.id === fresh.id ? fresh : cur)))
      .catch(() => {});
  }, [requests, active, loading, busy]);

  // The deep link holds the request open: it is only handed back when the
  // modal closes, so reloading or copying the URL meanwhile reopens the same
  // request. `autoOpenedRef` is what stops it reopening after the close.
  const close = useCallback(() => {
    setActive(null);
    setNote('');
    setError(null);
    onFocusHandled?.();
  }, [onFocusHandled]);

  const respond = useCallback(
    async (approved: boolean) => {
      if (!active) return;
      setBusy(approved ? 'approve' : 'reject');
      setError(null);
      try {
        if (approved) await timesheetApprovalApi.approve(active.id, note || undefined);
        else await timesheetApprovalApi.reject(active.id, note);
        setRequests((prev) => prev.filter((r) => r.id !== active.id));
        close();
      } catch (e) {
        setError(e instanceof ApiError ? e.message : 'Unable to record that decision.');
      } finally {
        setBusy(null);
      }
    },
    [active, note, close],
  );

  if (loading && requests.length === 0) {
    return (
      <div className="flex justify-center p-6">
        <Spinner size="md" label="Loading approvals…" />
      </div>
    );
  }

  if (requests.length === 0 && !active) return null;

  const rejectDisabled = busy !== null || note.trim().length === 0;

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            Timesheet approvals
            <Badge variant="warning" size="sm">
              {requests.length}
            </Badge>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          <ul className="divide-y divide-neutral-100 dark:divide-neutral-800" role="list">
            {requests.map((r) => (
              <li key={r.id}>
                <Button
                  variant="ghost"
                  fullWidth
                  onClick={() => setActive(r)}
                  className="h-auto justify-start gap-3 px-0 py-3 text-left font-normal"
                  aria-label={`Review ${r.requesterName}'s timesheet change`}
                >
                  <div className="min-w-0 flex-1">
                    <Text size="sm" weight="medium" className="truncate">
                      {r.requesterName} — {ACTION_LABEL[r.action]}
                    </Text>
                    <Text variant="muted" size="xs" className="truncate">
                      {describeChange(r).after ??
                        describeChange(r).before ??
                        r.label ??
                        r.description}
                    </Text>
                  </div>
                  {r.videoUrl && (
                    <FontAwesomeIcon
                      icon={faVideo}
                      className="shrink-0 text-neutral-400"
                      title="Has a video"
                    />
                  )}
                </Button>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>

      <AppModal
        open={active !== null}
        onOpenChange={(o) => !o && close()}
        className="mt-[env(safe-area-inset-top,0px)]"
      >
        <ModalHeader>
          <Text weight="semibold">
            {active ? `${active.requesterName} — ${ACTION_LABEL[active.action]}` : ''}
          </Text>
        </ModalHeader>
        <ModalBody className="space-y-3">
          {active?.status !== 'pending' && active && (
            <Text size="sm" variant="muted">
              This request was already {active.status}.
            </Text>
          )}

          {active && <TimesheetChangeDetails request={active} />}

          {active?.videoUrl &&
            // A Pulse walkthrough gets the same card as everywhere else; any
            // other URL plays as is, capped so a portrait recording doesn't
            // push the decision buttons off the bottom of a phone screen.
            (walkthroughVideo ? (
              <PulseVideoPlayer
                video={walkthroughVideo}
                title={active.videoName ?? 'Walkthrough'}
                caption={active.videoName}
                onOpen={() => {
                  setFeedCaptionsUrl(walkthroughCaptionsUrl);
                  setWatching(true);
                }}
              />
            ) : (
              <video
                src={resolveMediaUrl(active.videoUrl)}
                controls
                playsInline
                className="max-h-[45vh] w-full rounded-lg bg-black"
              />
            ))}

          {active?.status === 'pending' && (
            <div className="space-y-1">
              <label htmlFor="approval-note">
                <Text size="xs" weight="medium">
                  Note {`(required to decline)`}
                </Text>
              </label>
              <Textarea
                id="approval-note"
                rows={2}
                value={note}
                disabled={busy !== null}
                placeholder="Optional when approving."
                onChange={(e) => setNote(e.target.value)}
              />
            </div>
          )}

          {error && (
            <Text size="xs" className="text-danger" role="alert">
              {error}
            </Text>
          )}
        </ModalBody>
        <ModalFooter>
          {/* Approve and Decline share a row: on a phone they split the width,
              from sm up each is as wide as its label. The icons are dropped:
              with them the labels truncated to "Appro…" on a phone, and the
              colours already carry the same signal. (flex-1 alone truncated
              "Approve" from sm up: a zero basis in a row only as wide as its
              content.) */}
          <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-center">
            {active?.status === 'pending' ? (
              <>
                <div className="approval-decision-buttons flex w-full gap-2 sm:w-auto">
                  <Button
                    variant="primary"
                    className="flex-1 sm:flex-none"
                    isLoading={busy === 'approve'}
                    disabled={busy !== null}
                    onClick={() => void respond(true)}
                  >
                    Approve
                  </Button>
                  <Button
                    variant="danger"
                    className="flex-1 sm:flex-none"
                    isLoading={busy === 'reject'}
                    disabled={rejectDisabled}
                    onClick={() => void respond(false)}
                  >
                    Decline
                  </Button>
                </div>
                <Button
                  variant="ghost"
                  className="sm:ml-auto"
                  onClick={close}
                  disabled={busy !== null}
                >
                  Cancel
                </Button>
              </>
            ) : (
              <Button variant="ghost" onClick={close}>
                Close
              </Button>
            )}
          </div>
        </ModalFooter>
      </AppModal>

      {walkthroughVideo && (
        <VideoFeedView
          videos={[
            {
              id: walkthroughVideo,
              name: active?.videoName ?? null,
              captionsUrl: feedCaptionsUrl,
            },
          ]}
          openId={watching ? walkthroughVideo : null}
          onClose={() => setWatching(false)}
        />
      )}
    </>
  );
};
