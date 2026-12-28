/**
 * The "Start standup" button (#957): a team admin closes the live standup and
 * opens a new one. A standup already started today asks first, since one a
 * day is the norm. The server decides who may start one; the page shows the
 * button only to them (`canStartStandup`) and shows any refusal as it says.
 */
import { AlertDialog, Button, ButtonGroup } from '@mieweb/ui';
import { Play } from 'lucide-react';
import { useState } from 'react';

import { huddleApi, type HuddleConversation } from '@lib/api';

import {
  formatClockTime,
  localDateKey,
  STANDUP_TEXT,
  topicTitle,
  type ConversationTopics,
} from './superChatFeed';
import { UNDO_TEXT, useUndoOffer } from './useUndoOffer';

/** The open standup's start time when it started today, else null. */
export function startedToday(topics: ConversationTopics, now: number = Date.now()): number | null {
  const open = topics.openWorkdayId ? topics.byId.get(topics.openWorkdayId) : undefined;
  const startedAt = open?.startedAt ? Date.parse(open.startedAt) : NaN;
  if (Number.isNaN(startedAt)) return null;
  return localDateKey(startedAt) === localDateKey(now) ? startedAt : null;
}

export function StartStandupButton({
  teamId,
  topics,
  onStarted,
  onUndone,
  onError,
}: {
  teamId: string;
  topics: ConversationTopics;
  onStarted: (standup: HuddleConversation) => void;
  onUndone: (standup: HuddleConversation) => void | Promise<void>;
  onError: (error: unknown) => void;
}) {
  const [confirmAt, setConfirmAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const offerUndo = useUndoOffer(onUndone);

  const start = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const standup = await huddleApi.startStandup(teamId, localDateKey(Date.now()));
      setAnnouncement(STANDUP_TEXT.started(topicTitle(standup)));
      offerUndo(standup, UNDO_TEXT.standupStarted);
      onStarted(standup);
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  };

  const press = () => {
    const today = startedToday(topics);
    if (today === null) void start();
    else setConfirmAt(today);
  };

  return (
    <>
      <ButtonGroup orientation="horizontal" className="huddle-start-standup w-full">
        <Button
          variant="outline"
          size="sm"
          fullWidth
          onClick={press}
          disabled={busy}
          aria-label={STANDUP_TEXT.startLabel}
          leftIcon={<Play aria-hidden className="size-3.5" />}
        >
          {STANDUP_TEXT.start}
        </Button>
      </ButtonGroup>
      <span className="sr-only" role="status" aria-live="polite">
        {announcement}
      </span>
      <AlertDialog
        open={confirmAt !== null}
        onOpenChange={(next) => {
          if (!next) setConfirmAt(null);
        }}
        title={STANDUP_TEXT.confirmTitle}
        description={confirmAt === null ? '' : STANDUP_TEXT.confirmBody(formatClockTime(confirmAt))}
        cancelLabel={STANDUP_TEXT.cancel}
        actionLabel={STANDUP_TEXT.start}
        onAction={() => {
          setConfirmAt(null);
          void start();
        }}
        onCancel={() => setConfirmAt(null)}
      />
    </>
  );
}
