/**
 * The manual push of ticket time into Redmine.
 *
 * Lives on the Clock page because that is where a day ends: clocking out is
 * already the "I'm done" action, so the push belongs beside it rather than on a
 * settings screen the user would have to remember to visit.
 *
 * Two rules shape every decision here:
 *   - What is sent is **permanent**. Huddle never edits or deletes a Redmine
 *     entry, so the dialog is the last moment anything can be corrected.
 *     That is why the activity is shown and overridable, why each row takes
 *     a comment about the work, and why the confirmation states the
 *     consequence in words.
 *   - The push is **manual**. Huddle holds the time until the user says so,
 *     which is what makes "is the day finished?" answerable at all.
 *
 * While clocked-out sessions are waiting to go by day (#981), the card's
 * main button opens their Send time to Redmine prompt (`onSendDays`). When idle,
 * independent ticket-days remain available through Review other entries.
 *
 * A row can also be marked **Never send** (e.g. one Redmine keeps rejecting):
 * nothing goes to Redmine, the time stays in TimeHuddle, and the row stops
 * being offered. Only time tracked on that day later comes back.
 */
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  ButtonGroup,
  Card,
  CardContent,
  Input,
  ModalBody,
  ModalClose,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  Select,
  Text,
} from '@mieweb/ui';
import { AppModal } from '@ui/AppModal';
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

import {
  redmineApi,
  type RedmineBillable,
  type RedmineTimeEntryPreview,
  type RedmineTimeEntryPushOutcome,
  type RedmineTimeEntryRow,
} from '../../lib/api';
import { sessionLogText } from '../session-log/sessionLogStrings';

import { RedmineEntryCard, RedmineEntryField } from './RedmineEntryCard';
import { billableMissing } from './redmineBillable';
import {
  BLOCKED_TEXT,
  REDMINE_COMMENT_MAX_LENGTH,
  REDMINE_TIME_SENT_EVENT,
  refreshTicketTimes,
  asClock,
  entryCardText,
  failureText,
  hoursLabel,
  pushPanelText,
} from './redminePushStrings';

/** Stable row identity; mirrors the server's `{ticketId, date}` grain. */
const rowKey = (row: { ticketId: string; date: string }) => `${row.ticketId}@${row.date}`;

interface RedminePushPanelProps {
  isClockedIn: boolean;
  /** The days with clocked-out time not sent yet, oldest first (#981). */
  unsentDays?: string[];
  /** Ticket-days accounted for by pending session logs, including frozen retries. */
  reservedEntries?: { ticketId: string; date: string }[];
  /** Opens the Send time to Redmine prompt for those days. */
  onSendDays?: () => void;
}

export const RedminePushPanel: React.FC<RedminePushPanelProps> = ({
  isClockedIn,
  unsentDays = [],
  reservedEntries,
  onSendDays,
}) => {
  const [preview, setPreview] = useState<RedmineTimeEntryPreview | null>(null);
  // Refreshes may remove entries during review. Never add a new entry to a
  // permanent send just because a preview or a session reservation changed.
  const [reviewKeys, setReviewKeys] = useState<Set<string> | null>(null);
  const open = reviewKeys != null;
  const [overrides, setOverrides] = useState<Record<string, number>>({});
  // Each row's comment about the work. A row without one is sent as logged by TimeHuddle.
  const [comments, setComments] = useState<Record<string, string>>({});
  const [billableValues, setBillableValues] = useState<Record<string, RedmineBillable['value']>>(
    {},
  );
  // Hours read as time worked (0:09) or as Redmine stores them (0.15 h); a
  // press on any row's hours switches every figure in the dialog.
  const [decimalHours, setDecimalHours] = useState(false);
  const hoursText = (hours: number) => hoursLabel(hours, decimalHours);
  const [pushing, setPushing] = useState(false);
  const [results, setResults] = useState<RedmineTimeEntryPushOutcome[] | null>(null);
  // The rows as they were when sent. The preview is reloaded after a push and
  // sent rows drop out of it, so results must not be rendered from the live list.
  const [pushedRows, setPushedRows] = useState<RedmineTimeEntryRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  // The row waiting for "Never send" to be confirmed, and one being discarded.
  const [discardKey, setDiscardKey] = useState<string | null>(null);
  const [discarding, setDiscarding] = useState(false);
  // The Never send button that asked, so "Keep it" can hand focus back to it.
  const discardTrigger = useRef<HTMLElement | null>(null);
  const discardPromptId = useId();

  const load = useCallback(async () => {
    try {
      setPreview(await redmineApi.timeEntries.preview());
      setError(null);
    } catch {
      // The independently loaded day queue can still be reviewed.
      setPreview(null);
    }
  }, []);

  // Clocking in or out changes both the idle gate and what is eligible.
  useEffect(() => {
    void load();
  }, [load, isClockedIn]);

  // So does time sent as a ticket timer ends (#688): what it sent is no longer
  // unsent, and what it could not send is now waiting here.
  useEffect(() => {
    const reload = () => void load();
    window.addEventListener(REDMINE_TIME_SENT_EVENT, reload);
    return () => window.removeEventListener(REDMINE_TIME_SENT_EVENT, reload);
  }, [load]);

  const rows = useMemo(() => {
    // Older servers only identify the dates. Keep the entire date in the
    // session prompt until exact reservations are available.
    const reserved = reservedEntries && new Set(reservedEntries.map(rowKey));
    return (preview?.rows ?? []).filter((row) => {
      const key = rowKey(row);
      if (reviewKeys && !reviewKeys.has(key)) return false;
      return reserved ? !reserved.has(key) : !unsentDays.includes(row.date);
    });
  }, [preview, reservedEntries, reviewKeys, unsentDays]);
  const sendable = useMemo(() => rows.filter((row) => row.blockedReason === null), [rows]);
  // New time Redmine already covers has nothing to send: it stays unsent and
  // accumulates, so it neither summons the panel nor counts as blocked.
  const blocked = useMemo(
    () => rows.filter((row) => row.blockedReason !== null && row.blockedReason !== 'too-short'),
    [rows],
  );
  const offeredRows = useMemo(
    () => rows.filter((row) => row.blockedReason !== 'too-short'),
    [rows],
  );
  const offeredByKey = useMemo(
    () => new Map(offeredRows.map((row) => [rowKey(row), row])),
    [offeredRows],
  );
  const confirmDiscard = discardKey && offeredByKey.get(discardKey);
  const totalHours = useMemo(() => sendable.reduce((sum, row) => sum + row.hours, 0), [sendable]);
  // Rows Redmine will refuse until a Billable status is picked for them (#786).
  const needBillable = sendable.filter((row) => billableMissing(row, billableValues[rowKey(row)]));

  const resultByKey = useMemo(
    () => new Map((results ?? []).map((r) => [`${r.ticketId}@${r.date}`, r])),
    [results],
  );

  const handlePush = async () => {
    setPushing(true);
    setPushedRows(offeredRows);
    try {
      const { results: outcome } = await redmineApi.timeEntries.push(
        sendable.map((row) => ({
          ticketId: row.ticketId,
          date: row.date,
          activityId: overrides[rowKey(row)] ?? row.activityId ?? undefined,
          comment: comments[rowKey(row)]?.trim() || undefined,
          billable: row.billable,
          ...(billableValues[rowKey(row)] !== undefined
            ? { billableValue: billableValues[rowKey(row)] }
            : {}),
          hours: row.hours,
        })),
      );
      setResults(outcome);
      setError(null);
      // Successful rows drop out of the next preview; failures stay eligible.
      await load();
      refreshTicketTimes();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send time to Redmine.');
    } finally {
      setPushing(false);
    }
  };

  const discardRow = async (row: RedmineTimeEntryRow) => {
    setDiscarding(true);
    try {
      await redmineApi.timeEntries.discard(row.ticketId, row.date);
      setPushedRows((prev) => prev.filter((r) => rowKey(r) !== rowKey(row)));
      setDiscardKey(null);
      setError(null);
      await load();
      refreshTicketTimes();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not discard that time.');
    } finally {
      setDiscarding(false);
    }
  };

  const keepRow = () => {
    setDiscardKey(null);
    discardTrigger.current?.focus();
  };

  const closeModal = () => {
    setReviewKeys(null);
    setResults(null);
    setOverrides({});
    setComments({});
    setBillableValues({});
    setError(null);
    setDiscardKey(null);
  };

  // Nothing to offer: not linked, or nothing unsent beyond a few seconds. Kept
  // mounted while the dialog is open so a push that sends everything can still
  // show its results.
  const byDay = unsentDays.length > 0 && !!onSendDays;
  const hasSomethingToShow = byDay || sendable.length > 0 || blocked.length > 0;
  if (!open && !byDay && (!preview?.connected || !hasSomethingToShow)) return null;

  const tableRows = results ? pushedRows : offeredRows;

  const idle = !!preview?.idle && !isClockedIn;
  // Opens with only blocked rows too, so one can still be marked Never send;
  // the Send button inside needs a sendable row.
  const canOpen = idle && offeredRows.length > 0;
  const reviewEntries = () => {
    setReviewKeys(new Set(offeredByKey.keys()));
    // Re-read the hours in case the organization changed its rounding.
    void load();
  };

  return (
    <Card padding="lg" className="redmine-push-panel mb-4 shrink-0">
      <CardContent>
        <div className="redmine-push-summary flex flex-wrap items-center justify-between gap-3">
          <div className="redmine-push-copy">
            <Text weight="medium">Redmine time ready to send</Text>
            <Text variant="muted" size="xs" aria-live="polite">
              {byDay ? (
                sessionLogText.notSentYet(unsentDays)
              ) : (
                <>
                  {sendable.length} ticket-day{sendable.length === 1 ? '' : 's'} ·{' '}
                  {asClock(totalHours)}
                  {blocked.length > 0 && ` · ${blocked.length} can’t be sent`}
                  {!idle && ' · clock out and stop all timers first'}
                </>
              )}
            </Text>
          </div>

          <ButtonGroup className="max-w-full flex-wrap justify-start">
            {byDay && canOpen && (
              <Button variant="outline" onClick={reviewEntries}>
                {pushPanelText.reviewOther}
              </Button>
            )}
            <Button
              variant="primary"
              onClick={byDay ? onSendDays : reviewEntries}
              disabled={!byDay && !canOpen}
              title={idle || byDay ? undefined : pushPanelText.requiresIdle}
            >
              {pushPanelText.send}
            </Button>
          </ButtonGroup>
        </div>
      </CardContent>

      <AppModal open={open} onOpenChange={(next) => !next && closeModal()} size="lg">
        <ModalHeader>
          <ModalTitle>{results ? 'Sent to Redmine' : pushPanelText.send}</ModalTitle>
          <ModalClose />
        </ModalHeader>

        <ModalBody>
          {!results && !tableRows.length && (
            <Alert>
              <AlertDescription>{pushPanelText.noneLeft}</AlertDescription>
            </Alert>
          )}
          {!results && tableRows.length > 0 && (
            <Text variant="muted" size="xs" className="mb-3 block">
              These become permanent Redmine time entries. They cannot be edited or deleted from
              TimeHuddle afterwards, so check the hours and activity now, and add a comment about
              the work if you want one.
            </Text>
          )}

          {/* One card per entry, its facts stacked: the issue in full, then the
              activity, the comment and the way out. Columns squeezed all of
              them at this width. */}
          <ul
            aria-label="Time entries to send to Redmine"
            className="redmine-push-entries flex flex-col gap-2"
          >
            {tableRows.map((row) => {
              const key = rowKey(row);
              const outcome = resultByKey.get(key);
              return (
                <li key={key} className="redmine-push-entry">
                  <RedmineEntryCard
                    ticketId={row.ticketId}
                    subject={row.subject ?? 'Unavailable'}
                    date={row.date}
                    hours={row.hours}
                    decimalHours={decimalHours}
                    onToggleHours={() => setDecimalHours((on) => !on)}
                    billable={row.billable}
                    billableField={row.billableField}
                    billableValue={billableValues[key]}
                    onBillableChange={
                      !results && !row.blockedReason
                        ? (value) => setBillableValues((prev) => ({ ...prev, [key]: value }))
                        : undefined
                    }
                    disabled={pushing}
                    rounding={row.rounding}
                    runSeconds={row.runSeconds}
                  >
                    {row.alreadySentSeconds > 0 && (
                      <Text variant="muted" size="xs">
                        new time only · {hoursText(row.alreadySentSeconds / 3600)} already sent
                      </Text>
                    )}

                    {row.blockedReason ? (
                      <Badge variant="outline" className="self-start">
                        {BLOCKED_TEXT[row.blockedReason]}
                      </Badge>
                    ) : results ? (
                      <div className="redmine-push-entry-sent">
                        {/* The activity it went under: the one picked, not the default. */}
                        <Text size="xs">
                          {row.activityOptions.find((a) => a.id === overrides[key])?.name ??
                            row.activityName}
                        </Text>
                        {comments[key]?.trim() && (
                          <Text variant="muted" size="xs" className="redmine-push-comment-sent">
                            {comments[key].trim()}
                          </Text>
                        )}
                      </div>
                    ) : (
                      <>
                        <RedmineEntryField label={entryCardText.activity}>
                          <Select
                            label={`Activity for issue ${row.ticketId} on ${row.date}`}
                            hideLabel
                            size="sm"
                            value={String(overrides[key] ?? row.activityId ?? '')}
                            // Only what this issue's project allows.
                            options={row.activityOptions.map((a) => ({
                              value: String(a.id),
                              label: a.name,
                            }))}
                            onValueChange={(v) =>
                              setOverrides((prev) => ({ ...prev, [key]: Number(v) }))
                            }
                            aria-label={`Activity for issue ${row.ticketId} on ${row.date}`}
                            // A project may allow dozens of activities.
                            searchable
                            searchPlaceholder="Search activities"
                            noResultsText="No activity matches"
                            // The push has already read the activity it sends.
                            disabled={pushing}
                          />
                        </RedmineEntryField>
                        <RedmineEntryField label={entryCardText.comment}>
                          <Input
                            label={`Comment for issue ${row.ticketId} on ${row.date}`}
                            hideLabel
                            size="sm"
                            placeholder={entryCardText.commentPlaceholder}
                            maxLength={REDMINE_COMMENT_MAX_LENGTH}
                            value={comments[key] ?? ''}
                            onChange={(e) =>
                              setComments((prev) => ({ ...prev, [key]: e.target.value }))
                            }
                            disabled={pushing}
                          />
                        </RedmineEntryField>
                      </>
                    )}

                    {results &&
                      (!outcome ? (
                        <Text variant="muted" size="xs">
                          Not sent
                        </Text>
                      ) : outcome.ok ? (
                        <Badge variant="success" className="self-start">
                          Sent
                        </Badge>
                      ) : (
                        // Text, not a badge: Redmine's reason can be a sentence.
                        <Text size="xs" variant="destructive" className="redmine-push-failure">
                          {failureText(outcome)}
                        </Text>
                      ))}

                    {/* Anything not sent can be discarded; a sent row is permanent. */}
                    {!outcome?.ok && offeredByKey.has(key) && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="redmine-push-entry-discard self-end"
                        aria-label={`Never send #${row.ticketId} on ${row.date} to Redmine`}
                        title="Never send this time to Redmine"
                        disabled={pushing || discarding}
                        onClick={(event) => {
                          discardTrigger.current = event.currentTarget;
                          setDiscardKey(key);
                        }}
                      >
                        Never send
                      </Button>
                    )}
                  </RedmineEntryCard>
                </li>
              );
            })}
          </ul>

          {confirmDiscard && (
            <Alert
              variant="warning"
              className="redmine-push-discard-confirm mt-3"
              role="alertdialog"
              aria-labelledby={discardPromptId}
            >
              <AlertDescription>
                <Text size="sm" id={discardPromptId}>
                  Never send #{confirmDiscard.ticketId} on {confirmDiscard.date} (
                  {hoursText(confirmDiscard.hours)}) to Redmine? The time stays in TimeHuddle; it
                  just won&apos;t be offered here again.
                </Text>
                <ButtonGroup className="mt-2">
                  <Button
                    variant="outline"
                    size="sm"
                    // Focus moves into the prompt, so keyboard and screen-reader
                    // users land on it; the safe choice takes it.
                    autoFocus
                    onClick={keepRow}
                    disabled={discarding}
                  >
                    Keep it
                  </Button>
                  <Button
                    variant="danger"
                    size="sm"
                    onClick={() => void discardRow(confirmDiscard)}
                    isLoading={discarding}
                  >
                    Never send
                  </Button>
                </ButtonGroup>
              </AlertDescription>
            </Alert>
          )}

          {error && (
            <Text size="xs" variant="destructive" className="mt-3 block" aria-live="polite">
              {error}
            </Text>
          )}
        </ModalBody>

        <ModalFooter>
          {results ? (
            <Button variant="primary" onClick={closeModal}>
              Done
            </Button>
          ) : (
            <>
              {/* Why Send waits, beside it. */}
              {needBillable.length > 0 && (
                <Text size="xs" variant="muted" className="redmine-push-billable-needed me-auto">
                  {entryCardText.billableNeeded}
                </Text>
              )}
              <ButtonGroup>
                <Button variant="outline" onClick={closeModal} disabled={pushing}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  onClick={handlePush}
                  isLoading={pushing}
                  loadingText="Sending…"
                  disabled={!idle || sendable.length === 0 || needBillable.length > 0}
                >
                  Send {sendable.length} {sendable.length === 1 ? 'entry' : 'entries'} ·{' '}
                  {hoursText(totalHours)}
                </Button>
              </ButtonGroup>
            </>
          )}
        </ModalFooter>
      </AppModal>
    </Card>
  );
};
