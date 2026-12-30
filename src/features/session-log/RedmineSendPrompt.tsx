/**
 * RedmineSendPrompt — "Send time to Redmine" for a session period (#981).
 *
 * Opens after clock-out (and again from the Clock page after Later) for a day,
 * and for a cut from Send time so far. A day is every clocked-out session of
 * it not sent yet, each rounded once and added up, its tickets merged; a cut
 * is the time up to it. That time is shared across the tickets worked, with
 * one Redmine entry per ticket and work date under the activity, comment and
 * Billable status chosen here. Tickets with no Redmine issue keep
 * their share in TimeHuddle and send nothing.
 *
 * Nothing is sent until Send is pressed, and a sent entry is permanent. The
 * first send freezes the split; anything Redmine refused stays here to fix and
 * send again, which sends only what didn't go.
 *
 * From the keyboard: Cmd/Ctrl+Enter sends from anywhere in the prompt, and Esc
 * dismisses. Plain Enter does not send: a sent entry is permanent.
 */
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  ButtonGroup,
  Input,
  ModalBody,
  ModalClose,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  Select,
  Text,
  useToast,
} from '@mieweb/ui';
import { AppModal } from '@ui/AppModal';
import React, { useEffect, useRef, useState } from 'react';

import { ApiError, type RedmineBillable, type TimeLogPeriod } from '../../lib/api';
import { RedmineEntryCard, RedmineEntryField } from '../clock/RedmineEntryCard';
import { billableMissing } from '../clock/redmineBillable';
import {
  BLOCKED_TEXT,
  REDMINE_COMMENT_MAX_LENGTH,
  REDMINE_TIME_SENT_EVENT,
  entryCardText,
  failureText,
  hoursLabel,
  refreshTicketTimes,
} from '../clock/redminePushStrings';
import { ticketTimerText } from '../timers/ticketTimerStrings';
import {
  LinkedGithubWork,
  LogSummary,
  OverAlert,
  type RetrySend,
  ShareControls,
} from './SessionLogParts';
import { sessionLogText as text } from './sessionLogStrings';
import type { SessionLog, SessionLogRow } from './useSessionLog';

/** What the user chose for one ticket's entry. */
interface Choice {
  activityId?: number;
  /** What the user typed; until then the comment is the ticket's GitHub split. */
  comment?: string;
  billableValue?: RedmineBillable['value'];
}

/** The preview checks hours first. A zero-minute share can hide a second
 * blocker that still applies after the user moves time onto this issue. */
function blockedOf({ redmine }: SessionLogRow) {
  if (!redmine) return null;
  if (redmine.issueMissing) return 'issue-unavailable';
  if (redmine.activityId == null) return 'no-activity';
  return redmine.blockedReason === 'too-short' ? null : redmine.blockedReason;
}

interface RedmineSendPromptProps {
  log: SessionLog;
  /** The prompt is finished with: `sent` once nothing is left to send. */
  onDone: (sent: boolean) => void;
  /** Picks which unsent day the prompt shows, when there is more than one. */
  dayPicker?: React.ReactNode;
  /** Reopens an earlier mid-session send that didn't finish. */
  onRetrySend?: RetrySend;
}

/** How the budget was reached: each session rounded once, less what was sent before it. */
function budgetLine(period: TimeLogPeriod): string {
  if (!period.step)
    return period.tickets.some((ticket) => ticket.redmineDays?.length)
      ? text.overnight
      : text.explainRedmine;
  if (period.date) {
    return text.roundedDay(
      period.sessionWorkedMinutes,
      period.sessions ?? 1,
      period.step,
      period.sentMinutes,
      period.budget,
    );
  }
  if (!period.sentMinutes) {
    return text.rounded(period.sessionWorkedMinutes, period.budget, period.step);
  }
  return text.roundedRunning(
    period.sessionWorkedMinutes,
    period.budget + period.sentMinutes,
    period.sentMinutes,
    period.budget,
    period.step,
  );
}

export const RedmineSendPrompt: React.FC<RedmineSendPromptProps> = ({
  log,
  onDone,
  dayPicker,
  onRetrySend,
}) => {
  const toast = useToast();
  const period = log.period!;
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const busyRef = useRef(false);
  const [decimalHours, setDecimalHours] = useState(false);

  // Another day picked: what was chosen and refused belongs to the last one.
  const unit = period.date ?? `${period.clockEventId}|${period.cutAt}`;
  useEffect(() => {
    setChoices({});
    setFailures({});
    setError(null);
  }, [unit]);

  const choose = (key: string, choice: Choice) =>
    setChoices((all) => ({ ...all, [key]: { ...all[key], ...choice } }));

  // Re-adding a ticket starts a fresh review, without an old comment or
  // billable choice that might have been for a different linked issue.
  const removeTicket = (key: string) => {
    log.removeTicket(key);
    setChoices((all) => {
      const next = { ...all };
      delete next[key];
      return next;
    });
  };

  // The entries this Send would create: Redmine tickets with time, not sent yet.
  const toSend = log.rows.filter((row) => row.redmine && row.minutes > 0 && !row.sent);
  const pending = toSend.flatMap(
    (row) =>
      row.redmineDays?.filter((day) => !day.sent && day.minutes > 0).map((day) => day.minutes) ?? [
        row.minutes,
      ],
  );
  const minutesToSend = pending.reduce((sum, minutes) => sum + minutes, 0);
  const localOnly =
    period.sentToRedmineAt == null &&
    log.rows.every((row) => !row.redmine || row.minutes === 0) &&
    log.rows.some((row) => !row.redmine && row.minutes > 0);
  // A disconnect after the final receipt can leave only bookkeeping to finish.
  const finishOnly =
    log.locked &&
    period.sentToRedmineAt == null &&
    !toSend.length &&
    log.rows.some((row) => row.redmine && row.minutes > 0 && row.sent);
  const canSend =
    !sending &&
    !log.blocked &&
    (toSend.length > 0 || finishOnly || localOnly) &&
    !toSend.some(
      (row) => blockedOf(row) || billableMissing(row.redmine, choices[row.key]?.billableValue),
    );
  const canSendRef = useRef(canSend);
  canSendRef.current = canSend;

  const finish = (sent = false) => {
    // The push dialog's summary and tickets' logged time are now out of date.
    window.dispatchEvent(new CustomEvent(REDMINE_TIME_SENT_EVENT));
    refreshTicketTimes();
    // The session card can stay mounted after Later. Never return it to an
    // editable pre-send state if we still couldn't establish what happened.
    if (!sent && log.needsSendCheck) log.reload();
    onDone(sent);
  };

  const reconcile = async (knownPartial: boolean, cause?: unknown) => {
    const state = await log.checkSendStatus(knownPartial);
    if (state === 'complete') {
      // The status confirms completion, but cannot reconstruct per-entry warnings.
      if (localOnly) toast.success(text.savedLocalSplit);
      else toast.warning(text.sendCompleted);
      finish(true);
    } else if (state === 'partial') {
      setError(knownPartial ? text.someNotSent : text.sendIncomplete);
    } else if (state === 'not-started') {
      setError(cause instanceof ApiError && cause.code ? cause.message : text.sendNotStarted);
    }
  };

  const send = async (checkOnly = false) => {
    // The ref is the guard: two key presses can land before the state does,
    // and a sent entry is permanent.
    if (busyRef.current || (checkOnly ? !log.needsSendCheck : !canSendRef.current)) return;
    busyRef.current = true;
    setSending(true);
    setError(null);
    try {
      if (checkOnly) return await reconcile(false);
      const { results, sentToRedmineAt } = await log.sendToRedmine(
        toSend.map((row) => {
          const choice = choices[row.key] ?? {};
          return {
            key: row.key,
            // An untouched overnight total needs a different comment per date.
            // Explicit edits (including clearing the field) remain free text.
            ...(row.redmineDays && choice.comment === undefined
              ? { generatedGithubComment: true }
              : { comment: (choice.comment ?? row.githubComment).trim() || undefined }),
            // The activity shown, even the default: the server checks it is still allowed.
            activityId: choice.activityId ?? row.redmine?.activityId ?? undefined,
            // The Billable value shown, null for none: refused if it moved since.
            billable: row.redmine?.billable ?? null,
            ...(choice.billableValue !== undefined ? { billableValue: choice.billableValue } : {}),
          };
        }),
        localOnly,
      );
      const failed = results.filter((result) => !result.ok && result.entryId == null);
      if (sentToRedmineAt) {
        // Nothing left to retry, but not every entry is as sent: say which.
        const checks = results
          .filter((result) => !result.ok)
          .map((result) => {
            const label = log.rows.find((row) => row.key === result.key)?.label ?? result.key;
            return `${label}: ${failureText(result)}`;
          });
        if (checks.length) toast.warning(text.sentToCheck(checks));
        else if (localOnly) toast.success(text.savedLocalSplit);
        else if (finishOnly) toast.warning(text.sendCompleted);
        else toast.success(text.sent(minutesToSend, results.length));
        finish(true);
        return;
      }
      setFailures(Object.fromEntries(failed.map((result) => [result.key, failureText(result)])));
      await reconcile(true);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'day-changed') {
        setError(err.message);
        log.reload();
      } else {
        await reconcile(false, err);
      }
    } finally {
      busyRef.current = false;
      setSending(false);
    }
  };

  // Cmd/Ctrl+Enter sends, but only from inside this dialog: the same keys
  // pressed anywhere else on the page must never send a permanent entry.
  const bodyRef = useRef<HTMLDivElement>(null);
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.isComposing) return;
      const dialog = bodyRef.current?.closest('[role="dialog"]');
      if (!(event.target instanceof Node) || !dialog?.contains(event.target)) return;
      event.preventDefault();
      void sendRef.current();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <AppModal
      open
      onOpenChange={(open) => {
        if (!open && !sending) finish();
      }}
      size="xl"
      aria-labelledby="redmine-send-title"
    >
      <ModalHeader>
        <ModalTitle id="redmine-send-title">{ticketTimerText.redmineSendTitle}</ModalTitle>
        <ModalClose />
      </ModalHeader>
      <ModalBody>
        <div ref={bodyRef} className="redmine-send-body flex flex-col gap-4">
          {!sending && !log.needsSendCheck && dayPicker}
          <div className="redmine-send-period flex flex-col gap-1">
            <Text size="sm" weight="medium" className="tabular-nums">
              {period.date
                ? text.dayHeader(period.date, period.sessions ?? 1, period.workedMinutes)
                : text.header(period.start, period.end, period.workedMinutes)}
            </Text>
            <Text size="sm" variant="muted" className="tabular-nums">
              {budgetLine(period)}
            </Text>
            {!period.final && (
              <Text size="xs" variant="muted">
                {text.explainDraft}
              </Text>
            )}
          </div>

          {log.needsSendCheck && (
            <Alert variant={log.checkingSend ? 'default' : 'warning'}>
              <AlertDescription>
                {log.checkingSend ? text.checkingSend : text.unknownSend}
              </AlertDescription>
            </Alert>
          )}
          <LogSummary log={log} onRetry={sending || log.needsSendCheck ? undefined : onRetrySend} />

          <ul aria-label={text.entriesLabel} className="redmine-send-entries flex flex-col gap-2">
            {log.rows.map((row) => (
              <li key={row.key} className="redmine-send-entry">
                {row.redmine ? (
                  <RedmineEntryCard
                    ticketId={row.redmine.ticketId}
                    subject={row.redmine.subject ?? row.label}
                    date={row.redmineDays?.length ? null : row.redmine.date}
                    hours={Math.round((row.minutes / 60) * 100) / 100}
                    decimalHours={decimalHours}
                    onToggleHours={() => setDecimalHours((on) => !on)}
                    billable={row.redmine.billable}
                    billableField={row.redmine.billableField}
                    billableValue={choices[row.key]?.billableValue}
                    onBillableChange={(billableValue) => choose(row.key, { billableValue })}
                    disabled={sending || !log.ready || row.sent}
                  >
                    {row.redmineDays?.map((day) => (
                      <Text key={day.date} size="sm" className="tabular-nums">
                        {text.datedMinutes(day.date, day.minutes, day.sent)}
                      </Text>
                    ))}
                    <RedmineEntryField label={text.share} hideLabelOnMobile>
                      <ShareControls log={log} row={row} onRemove={removeTicket} />
                    </RedmineEntryField>
                    <LinkedGithubWork log={log} row={row} />
                    {row.sent ? (
                      <Badge variant="success" className="redmine-send-sent self-start">
                        {text.sentBadge}
                      </Badge>
                    ) : (
                      <EntryChoices
                        row={row}
                        choice={choices[row.key] ?? {}}
                        onChange={(choice) => choose(row.key, choice)}
                        disabled={sending || !log.ready}
                      />
                    )}
                    {failures[row.key] && !row.sent && (
                      <Text size="xs" className="text-danger" role="alert">
                        {failures[row.key]}
                      </Text>
                    )}
                  </RedmineEntryCard>
                ) : (
                  <div className="redmine-send-other flex flex-col gap-2 rounded-lg border border-border p-3">
                    <Text size="sm" weight="medium">
                      {row.label}
                    </Text>
                    <ShareControls log={log} row={row} onRemove={removeTicket} />
                    <Text size="xs" variant="muted">
                      {text.notRedmine}
                    </Text>
                  </div>
                )}
              </li>
            ))}
          </ul>

          <OverAlert log={log} />
          <Text size="xs" variant="muted" className="redmine-send-permanent">
            {localOnly ? text.localSplitHint : ticketTimerText.redmineSendPermanent}
          </Text>
          {finishOnly && !log.needsSendCheck ? (
            <Alert>
              <AlertDescription>{text.finishSendHint}</AlertDescription>
            </Alert>
          ) : (
            error && (
              <Text size="xs" className="text-danger" role="alert">
                {error}
              </Text>
            )
          )}
        </div>
      </ModalBody>
      {/* Wraps on a phone, so all three buttons stay on screen. */}
      <ModalFooter className="redmine-send-footer flex-wrap">
        {/* The keys, beside the buttons they stand for. Not on touch, where there are none. */}
        <Text
          as="span"
          size="xs"
          variant="muted"
          className="redmine-send-shortcuts me-auto pointer-coarse:hidden"
        >
          {!log.needsSendCheck &&
            (localOnly ? text.saveShortcuts : ticketTimerText.redmineSendShortcuts)}
        </Text>
        <ButtonGroup className="flex-wrap justify-end">
          {!log.needsSendCheck && !log.locked && log.rows.length > 1 && (
            <Button
              variant="outline"
              onClick={log.splitEvenly}
              disabled={!log.ready || sending || log.adding}
            >
              {text.splitEvenly}
            </Button>
          )}
          <Button variant="outline" onClick={() => finish()} disabled={sending}>
            {ticketTimerText.redmineSendLater}
          </Button>
          {log.needsSendCheck ? (
            <Button
              variant="primary"
              onClick={() => void send(true)}
              isLoading={log.checkingSend}
              disabled={sending}
            >
              {text.checkSendStatus}
            </Button>
          ) : (
            <Button
              variant="primary"
              onClick={() => void send()}
              isLoading={sending}
              disabled={!canSend}
              aria-keyshortcuts="Meta+Enter Control+Enter"
            >
              {localOnly
                ? text.saveSplit
                : finishOnly
                  ? text.finishSend
                  : text.send(pending.length, hoursLabel(minutesToSend / 60, decimalHours))}
            </Button>
          )}
        </ButtonGroup>
      </ModalFooter>
    </AppModal>
  );
};

/** One entry's activity and comment, or why the server won't send it. */
const EntryChoices: React.FC<{
  row: SessionLogRow;
  choice: Choice;
  onChange: (choice: Choice) => void;
  disabled: boolean;
}> = ({ row, choice, onChange, disabled }) => {
  const blocked = blockedOf(row);
  const options = (row.redmine?.activityOptions ?? []).map((activity) => ({
    value: String(activity.id),
    label: activity.name,
  }));
  return (
    <>
      <RedmineEntryField label={entryCardText.activity}>
        {blocked ? (
          <Badge variant="outline" className="redmine-send-blocked">
            {BLOCKED_TEXT[blocked]}
          </Badge>
        ) : (
          <Select
            label={text.activityFor(row.label)}
            hideLabel
            size="sm"
            options={options}
            value={String(choice.activityId ?? row.redmine?.activityId ?? '')}
            onValueChange={(value) => onChange({ activityId: Number(value) })}
            placeholder={options.length === 0 ? ticketTimerText.redmineSendActivityAuto : undefined}
            disabled={disabled || options.length === 0}
            searchable
            searchPlaceholder={ticketTimerText.redmineSendActivitySearch}
            noResultsText={ticketTimerText.redmineSendActivityNoMatch}
          />
        )}
      </RedmineEntryField>
      <RedmineEntryField label={entryCardText.comment}>
        <Input
          label={text.commentFor(row.label)}
          hideLabel
          size="sm"
          placeholder={entryCardText.commentPlaceholder}
          maxLength={REDMINE_COMMENT_MAX_LENGTH}
          value={choice.comment ?? row.githubComment}
          onChange={(e) => onChange({ comment: e.target.value })}
          disabled={disabled}
        />
      </RedmineEntryField>
    </>
  );
};
