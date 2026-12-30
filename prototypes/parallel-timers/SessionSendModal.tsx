/**
 * The app's "Send time to Redmine" prompt (`RedmineSendPrompt`, #688), grown
 * from one ticket to a whole period: the same `AppModal`, title, permanence
 * note, keyboard shortcuts and Later / Send, with one `RedmineEntryCard` per
 * ticket. Each card's hours are the ticket's share of the period, set with
 * its slider or typed; its linked GitHub work sits in a dropdown under it,
 * then Activity and Comment, as in the prompt.
 *
 * Opens after clock-out, and from "Send time so far" while clocked in. The
 * Clock page's "Send work entries to Redmine" dialog is not touched.
 */
import {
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
import React, { useState } from 'react';

import { RedmineEntryCard, RedmineEntryField } from '../../src/features/clock/RedmineEntryCard';
import {
  entryCardText,
  hoursLabel,
  REDMINE_COMMENT_MAX_LENGTH,
} from '../../src/features/clock/redminePushStrings';
import { AppModal } from '../../src/ui/AppModal';
import type { ViewProps } from './App';
import { sendPeriod, type Period } from './model';
import { GithubDropdown, LogSummary, OverAlert, ShareControls } from './ShareControls';
import { fmt, text } from './strings';
import { useTimeLog } from './useTimeLog';

const ACTIVITY_OPTIONS = text.activities.map((label, i) => ({ value: String(i + 1), label }));

/** `YYYY-MM-DD` as a local day, as the entry card expects. */
const isoDay = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

interface SessionSendModalProps extends ViewProps {
  period: Period;
  open: boolean;
  /** Later, Esc or the close button: the time stays unsent. */
  onLater: () => void;
}

export const SessionSendModal: React.FC<SessionSendModalProps> = ({
  period,
  open,
  onLater,
  ...props
}) => {
  const { team, t, act } = props;
  const toast = useToast();
  const log = useTimeLog(team, t, act, period);
  const [decimalHours, setDecimalHours] = useState(false);
  const [activities, setActivities] = useState<Record<string, string>>({});
  // A comment the user typed; until then it is the ticket's GitHub split.
  const [comments, setComments] = useState<Record<string, string>>({});
  const date = isoDay(period.start);
  const canSend = !log.blocked && !log.locked && log.entries.length > 0;

  const send = () => {
    if (!canSend) return;
    const minutes = Object.fromEntries(log.entries.map((r) => [r.key, r.minutes]));
    log.save();
    act((x, at) => sendPeriod(x, period, minutes, at));
    // As the prompt does: close, and say what went.
    toast.success(text.sessionSent(fmt.hmm(log.total), log.entries.length));
    onLater();
  };

  return (
    <AppModal
      open={open}
      onOpenChange={(next) => !next && onLater()}
      size="xl"
      aria-labelledby="session-send-title"
    >
      <ModalHeader>
        <ModalTitle id="session-send-title">{text.redmineSendTitle}</ModalTitle>
        <ModalClose />
      </ModalHeader>
      <ModalBody>
        <div
          className="session-send-body flex flex-col gap-4"
          onKeyDown={(e) => {
            // Cmd/Ctrl+Enter sends from anywhere in the prompt, as it does today.
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              send();
            }
          }}
        >
          <div className="session-send-period flex flex-col gap-1">
            <Text size="sm" weight="medium" className="font-mono tabular-nums">
              {log.header}
            </Text>
            {log.rounding && (
              <Text size="sm" variant="muted" className="tabular-nums">
                {log.rounding}
              </Text>
            )}
            {!period.final && (
              <Text size="xs" variant="muted">
                {text.explainDraft}
              </Text>
            )}
          </div>

          <LogSummary log={log} />

          <ul aria-label={text.sessionEntries} className="session-send-entries flex flex-col gap-2">
            {log.rows.map((r) => (
              <li key={r.key} className="session-send-entry">
                <RedmineEntryCard
                  ticketId={String(r.ticket.redmineId)}
                  subject={r.ticket.title}
                  date={date}
                  hours={r.minutes / 60}
                  decimalHours={decimalHours}
                  onToggleHours={() => setDecimalHours((on) => !on)}
                >
                  <RedmineEntryField label={text.shareLabel}>
                    <ShareControls log={log} row={r} />
                  </RedmineEntryField>
                  <GithubDropdown log={log} row={r} />
                  <RedmineEntryField label={entryCardText.activity}>
                    <Select
                      label={text.activityFor(r.ticket.redmineId!, date)}
                      hideLabel
                      size="sm"
                      options={ACTIVITY_OPTIONS}
                      value={activities[r.key] ?? '1'}
                      onValueChange={(v) => setActivities((prev) => ({ ...prev, [r.key]: v }))}
                      searchable
                      searchPlaceholder={text.searchActivities}
                      noResultsText={text.noActivity}
                    />
                  </RedmineEntryField>
                  <RedmineEntryField label={entryCardText.comment}>
                    <Input
                      label={text.commentFor(r.ticket.redmineId!, date)}
                      hideLabel
                      size="sm"
                      placeholder={entryCardText.commentPlaceholder}
                      maxLength={REDMINE_COMMENT_MAX_LENGTH}
                      value={comments[r.key] ?? r.githubComment}
                      onChange={(e) => {
                        const v = e.target.value;
                        setComments((prev) => ({ ...prev, [r.key]: v }));
                      }}
                    />
                  </RedmineEntryField>
                </RedmineEntryCard>
              </li>
            ))}
          </ul>

          <OverAlert log={log} />
          <Text size="xs" variant="muted">
            {text.redmineSendPermanent} {text.pushPrototype}
          </Text>
        </div>
      </ModalBody>
      <ModalFooter>
        <Text as="span" size="xs" variant="muted" className="me-auto pointer-coarse:hidden">
          {text.redmineSendShortcuts}
        </Text>
        <ButtonGroup>
          <Button variant="outline" onClick={log.resetSplit}>
            {text.splitEvenly}
          </Button>
          <Button variant="outline" onClick={onLater}>
            {text.redmineSendLater}
          </Button>
          <Button
            variant="primary"
            disabled={!canSend}
            onClick={send}
            aria-keyshortcuts="Meta+Enter Control+Enter"
          >
            {text.sessionSend(log.entries.length, hoursLabel(log.total / 60, decimalHours))}
          </Button>
        </ButtonGroup>
      </ModalFooter>
    </AppModal>
  );
};
