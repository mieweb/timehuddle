/**
 * NoticeActions — Approve / Decline / Clock out buttons inside a notification topic in the
 * Huddle inbox, so a request is answered where it is read. Each answer uses the same method
 * the page that normally holds it uses.
 *
 * Whether to offer the buttons comes from the request itself, never from the
 * notification's `read` flag: opening a topic reads its messages, and a request waits for an
 * answer regardless. Once it is answered (here or elsewhere) the outcome shows instead.
 *
 * SuperChat only lets the host draw inside a message through `renderMessageMedia`, so a
 * message that needs buttons carries a placeholder attachment (`noticeActionsMedia`) for it.
 */
import { Button, ButtonGroup, Text, Textarea } from '@mieweb/ui';
import type { SuperChatMediaAttachment } from '@mieweb/ui/components/SuperChat';
import React, { useCallback, useEffect, useState } from 'react';

import {
  clockApi,
  notificationApi,
  timesheetApprovalApi,
  type ClockEvent,
  type Notification,
  type TimesheetChangeRequest,
} from '../../lib/api';
import { useTeam } from '../../lib/TeamContext';
import { TimesheetChangeDetails } from '../teams/TimesheetChangeDetails';
import { useNotificationInbox } from './NotificationInboxContext';
import { answerShiftReminder, shiftReminderAnswerOf } from './shiftReminderAnswer';

const ACTION_TEXT = {
  group: 'Answer this notification',
  approve: 'Approve',
  decline: 'Decline',
  cancel: 'Cancel',
  reason: 'Why is it declined?',
  clockOut: 'Clock out',
  keepWorking: 'Keep working',
  approved: 'Approved',
  declined: 'Declined',
  answered: 'Already answered',
  clockedOutAt8h: 'You agreed to clock out at 8 hours',
  keptWorking: 'You kept working',
  sessionEnded: 'That shift has ended',
  failed: 'Could not record that answer.',
  lookupFailed: 'Could not check whether this was already answered.',
} as const;

const MEDIA_PREFIX = 'notice-actions:';
const ACTION_TYPES = new Set([
  'timesheet-change-request',
  'team-join-request',
  'shift-end-reminder',
]);

/** The placeholder attachment for a notification that takes an answer, else undefined. */
export function noticeActionsMedia(n: Notification): SuperChatMediaAttachment[] | undefined {
  return ACTION_TYPES.has(String(n.data?.type))
    ? [{ id: `${MEDIA_PREFIX}${n.id}`, kind: 'image', src: '' }]
    : undefined;
}

export const isNoticeActionsMedia = (attachment: SuperChatMediaAttachment) =>
  attachment.id.startsWith(MEDIA_PREFIX);

interface Action {
  label: string;
  variant: 'primary' | 'outline';
  onClick: () => void;
}

const isNotFound = (e: unknown) => e instanceof Error && /not[-\s]?found/i.test(e.message);

/** One button's call at a time, with the error it ended in. */
function useAnswer() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = useCallback(async (call: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await call();
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : ACTION_TEXT.failed);
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, answer };
}

interface BarProps {
  /** Null while the request's status is still loading. */
  pending: boolean | null;
  /** What to say once it is no longer pending. */
  outcome: string;
  actions: Action[];
  busy: boolean;
  error: string | null;
  children?: React.ReactNode;
}

const ActionBar: React.FC<BarProps> = ({ pending, outcome, actions, busy, error, children }) => (
  <div className="notice-actions mt-2 space-y-2 p-1">
    {pending === false && (
      <Text size="sm" variant="muted" role="status">
        {outcome}
      </Text>
    )}
    {pending &&
      (children ?? (
        <ButtonGroup aria-label={ACTION_TEXT.group} className="justify-start">
          {actions.map(({ label, variant, onClick }) => (
            <Button key={label} size="sm" variant={variant} onClick={onClick} disabled={busy}>
              {label}
            </Button>
          ))}
        </ButtonGroup>
      ))}
    {error && (
      <Text size="sm" variant="destructive" role="alert">
        {error}
      </Text>
    )}
  </div>
);

const TimesheetRequestActions: React.FC<{ requestId: string }> = ({ requestId }) => {
  const [request, setRequest] = useState<TimesheetChangeRequest | null>(null);
  const [gone, setGone] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const { reload } = useNotificationInbox();
  const [declining, setDeclining] = useState(false);
  const [note, setNote] = useState('');
  const { busy, error, answer } = useAnswer();

  useEffect(() => {
    timesheetApprovalApi
      .get(requestId)
      .then(setRequest)
      // Gone is an outcome; a failed lookup is not, so the buttons stay and the error shows.
      .catch((e) => (isNotFound(e) ? setGone(true) : setLookupError(ACTION_TEXT.lookupFailed)));
  }, [requestId]);

  const decide = (status: 'approved' | 'rejected') =>
    answer(async () => {
      const decided =
        status === 'approved'
          ? await timesheetApprovalApi.approve(requestId)
          : await timesheetApprovalApi.reject(requestId, note.trim());
      setRequest(decided);
      // The server deletes the request's notification, so the inbox drops its row.
      await reload();
    });

  const pending = gone ? false : request ? request.status === 'pending' : lookupError ? true : null;
  const outcome =
    request?.status === 'approved'
      ? ACTION_TEXT.approved
      : request?.status === 'rejected'
        ? ACTION_TEXT.declined
        : ACTION_TEXT.answered;
  const actions: Action[] = [
    { label: ACTION_TEXT.approve, variant: 'primary', onClick: () => void decide('approved') },
    { label: ACTION_TEXT.decline, variant: 'outline', onClick: () => setDeclining(true) },
  ];
  // Declining needs a reason, as in the timesheet approvals panel.
  const reasonForm = (
    <div className="notice-actions-reason space-y-2">
      <Textarea
        label={ACTION_TEXT.reason}
        rows={2}
        value={note}
        disabled={busy}
        onChange={(e) => setNote(e.target.value)}
      />
      <ButtonGroup aria-label={ACTION_TEXT.group} className="justify-start">
        <Button size="sm" variant="outline" onClick={() => setDeclining(false)} disabled={busy}>
          {ACTION_TEXT.cancel}
        </Button>
        <Button
          size="sm"
          variant="primary"
          onClick={() => void decide('rejected')}
          disabled={busy || note.trim().length === 0}
        >
          {ACTION_TEXT.decline}
        </Button>
      </ButtonGroup>
    </div>
  );
  return (
    <>
      {/* The reviewer sees what is being asked, and why, before deciding. */}
      {request && (
        <div className="mt-2 p-1">
          <TimesheetChangeDetails request={request} />
        </div>
      )}
      <ActionBar
        pending={pending}
        outcome={outcome}
        actions={actions}
        busy={busy}
        error={error ?? lookupError}
      >
        {declining ? reasonForm : undefined}
      </ActionBar>
    </>
  );
};

const JoinRequestActions: React.FC<{ notificationId: string }> = ({ notificationId }) => {
  const [processed, setProcessed] = useState<boolean | null>(null);
  const [outcome, setOutcome] = useState<string>(ACTION_TEXT.answered);
  const { busy, error, answer } = useAnswer();
  const { reload } = useNotificationInbox();

  useEffect(() => {
    notificationApi
      .getJoinRequestPreview(notificationId)
      .then((preview) => setProcessed(preview.alreadyProcessed))
      // Gone (answered, and its row deleted) is an outcome; any other failure is not, so the
      // buttons stay and the answer is tried.
      .catch((e) => setProcessed(isNotFound(e)));
  }, [notificationId]);

  const respond = (action: 'approve' | 'decline') =>
    answer(async () => {
      await notificationApi.respondToJoinRequest(notificationId, action);
      setOutcome(action === 'approve' ? ACTION_TEXT.approved : ACTION_TEXT.declined);
      setProcessed(true);
      // The server deletes the request's notification, so the inbox drops its row.
      await reload();
    });

  const actions: Action[] = [
    { label: ACTION_TEXT.approve, variant: 'primary', onClick: () => void respond('approve') },
    { label: ACTION_TEXT.decline, variant: 'outline', onClick: () => void respond('decline') },
  ];
  const pending = processed === null ? null : !processed;
  return (
    <ActionBar pending={pending} outcome={outcome} actions={actions} busy={busy} error={error} />
  );
};

const ShiftReminderActions: React.FC<{ reminder: Notification }> = ({ reminder }) => {
  const { activeClockEvent } = useTeam();
  const [answered, setAnswered] = useState<'agree' | 'disagree' | null>(null);
  const [ownShift, setOwnShift] = useState<ClockEvent | null | undefined>(undefined);
  const { busy, error, answer } = useAnswer();
  const clockEventId = reminder.data?.clockEventId;
  const teamId = typeof reminder.data?.teamId === 'string' ? reminder.data.teamId : null;

  // The shared clock state follows the picked team, so for another team's reminder ask that
  // team's own status. undefined = not known yet (also when the lookup failed), null = ended.
  const sharedShift = activeClockEvent?.id === clockEventId ? activeClockEvent : null;
  useEffect(() => {
    if (sharedShift || !teamId) return;
    let cancelled = false;
    clockApi
      .getStatus(teamId)
      .then((status) => {
        const event = status?.event;
        if (!cancelled) setOwnShift(event && event.id === clockEventId ? event : null);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [sharedShift, teamId, clockEventId]);

  const respond = (action: 'agree' | 'disagree') =>
    answer(async () => {
      await answerShiftReminder(reminder, action);
      setAnswered(action);
    });

  const shift = sharedShift ?? (teamId ? ownShift : null);
  // The shift's own answer wins over this click's.
  const clicked = answered === 'agree' ? 'agreed' : answered && 'disagreed';
  const response = (shift && shiftReminderAnswerOf(shift)) || clicked || null;
  const pending = shift === undefined ? null : !!shift && !response;
  const outcome =
    response === 'agreed'
      ? ACTION_TEXT.clockedOutAt8h
      : response === 'disagreed'
        ? ACTION_TEXT.keptWorking
        : ACTION_TEXT.sessionEnded;
  const actions: Action[] = [
    { label: ACTION_TEXT.clockOut, variant: 'primary', onClick: () => void respond('agree') },
    { label: ACTION_TEXT.keepWorking, variant: 'outline', onClick: () => void respond('disagree') },
  ];
  return (
    <ActionBar pending={pending} outcome={outcome} actions={actions} busy={busy} error={error} />
  );
};

/** The buttons (or the outcome) for the notification a message in a topic stands for. */
export const NoticeActions: React.FC<{ notificationId: string }> = ({ notificationId }) => {
  const { notifications } = useNotificationInbox();
  const notification = notifications.find((n) => n.id === notificationId);
  if (!notification) return null;
  switch (notification.data?.type) {
    case 'timesheet-change-request':
      return <TimesheetRequestActions requestId={String(notification.data.requestId)} />;
    case 'team-join-request':
      return <JoinRequestActions notificationId={notification.id} />;
    case 'shift-end-reminder':
      return <ShiftReminderActions reminder={notification} />;
    default:
      return null;
  }
};
