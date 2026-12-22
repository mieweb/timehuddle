/**
 * The app's "Send work entries to Redmine" dialog (`RedminePushPanel`), reused
 * for the session's time: the same `AppModal`, the same `RedmineEntryCard` per
 * entry with its Activity and Comment fields, the same permanence warning, and
 * the same "Sent to Redmine" view afterwards. Only the data is the prototype's:
 * nothing is fetched or sent. "Never send" is left out, because here every
 * minute of the session goes to some ticket.
 */
import {
  Badge,
  Button,
  ButtonGroup,
  ModalBody,
  ModalClose,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  Input,
  Select,
  Text,
} from '@mieweb/ui';
import { AppModal } from '../../src/ui/AppModal';
import React, { useState } from 'react';

import { RedmineEntryCard, RedmineEntryField } from '../../src/features/clock/RedmineEntryCard';
import {
  entryCardText,
  hoursLabel,
  REDMINE_COMMENT_MAX_LENGTH,
} from '../../src/features/clock/redminePushStrings';
import { text } from './strings';

export interface SendEntry {
  key: string;
  redmineId: number;
  subject: string;
  minutes: number;
  /** Minutes of this ticket already sent earlier in the session. */
  alreadySent: number;
  /** Starts as the ticket's GitHub split, if it has one. */
  comment: string;
}

const ACTIVITY_OPTIONS = text.activities.map((label, i) => ({ value: String(i + 1), label }));

/** `YYYY-MM-DD` as a local day, as the entry card expects. */
const isoDay = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export const RedmineSendDialog: React.FC<{
  open: boolean;
  entries: SendEntry[];
  /** The day the time was worked. */
  day: number;
  onClose: () => void;
  /** Records the send; the dialog then shows what went. */
  onSend: () => void;
}> = ({ open, entries, day, onClose, onSend }) => {
  const [decimalHours, setDecimalHours] = useState(false);
  const [activities, setActivities] = useState<Record<string, string>>({});
  const [comments, setComments] = useState<Record<string, string>>({});
  // The entries as sent: the card behind the dialog moves on once they are.
  const [sentEntries, setSentEntries] = useState<SendEntry[] | null>(null);
  const date = isoDay(day);
  const shown = sentEntries ?? entries;
  const totalHours = shown.reduce((a, e) => a + e.minutes, 0) / 60;
  const commentOf = (e: SendEntry) => comments[e.key] ?? e.comment;

  const close = () => {
    setSentEntries(null);
    setActivities({});
    setComments({});
    onClose();
  };

  return (
    <AppModal
      open={open}
      onOpenChange={(next) => !next && close()}
      size="lg"
      aria-labelledby="push-title"
    >
      <ModalHeader>
        <ModalTitle id="push-title">{sentEntries ? text.pushSentTitle : text.pushTitle}</ModalTitle>
        <ModalClose />
      </ModalHeader>

      <ModalBody>
        {!sentEntries && (
          <Text variant="muted" size="xs" className="mb-3 block">
            {text.pushPermanent}
          </Text>
        )}
        <ul aria-label={text.pushEntries} className="redmine-push-entries flex flex-col gap-2">
          {shown.map((e) => (
            <li key={e.key} className="redmine-push-entry">
              <RedmineEntryCard
                ticketId={String(e.redmineId)}
                subject={e.subject}
                date={date}
                hours={e.minutes / 60}
                decimalHours={decimalHours}
                onToggleHours={() => setDecimalHours((on) => !on)}
              >
                {e.alreadySent > 0 && (
                  <Text variant="muted" size="xs">
                    {text.newTimeOnly(hoursLabel(e.alreadySent / 60, decimalHours))}
                  </Text>
                )}
                {sentEntries ? (
                  <div className="redmine-push-entry-sent flex flex-col gap-1">
                    <Text size="xs">
                      {ACTIVITY_OPTIONS.find((a) => a.value === (activities[e.key] ?? '1'))?.label}
                    </Text>
                    {commentOf(e).trim() && (
                      <Text variant="muted" size="xs">
                        {commentOf(e).trim()}
                      </Text>
                    )}
                    <Badge variant="success" className="self-start">
                      {text.sent}
                    </Badge>
                  </div>
                ) : (
                  <>
                    <RedmineEntryField label={entryCardText.activity}>
                      <Select
                        label={text.activityFor(e.redmineId, date)}
                        hideLabel
                        size="sm"
                        options={ACTIVITY_OPTIONS}
                        value={activities[e.key] ?? '1'}
                        onValueChange={(v) => setActivities((prev) => ({ ...prev, [e.key]: v }))}
                        searchable
                        searchPlaceholder={text.searchActivities}
                        noResultsText={text.noActivity}
                      />
                    </RedmineEntryField>
                    <RedmineEntryField label={entryCardText.comment}>
                      <Input
                        label={text.commentFor(e.redmineId, date)}
                        hideLabel
                        size="sm"
                        placeholder={entryCardText.commentPlaceholder}
                        maxLength={REDMINE_COMMENT_MAX_LENGTH}
                        value={commentOf(e)}
                        onChange={(ev) => {
                          const v = ev.target.value;
                          setComments((prev) => ({ ...prev, [e.key]: v }));
                        }}
                      />
                    </RedmineEntryField>
                  </>
                )}
              </RedmineEntryCard>
            </li>
          ))}
        </ul>
        <Text variant="muted" size="xs" className="mt-3 block">
          {text.pushPrototype}
        </Text>
      </ModalBody>

      <ModalFooter>
        {sentEntries ? (
          <Button variant="primary" onClick={close}>
            {text.done}
          </Button>
        ) : (
          <ButtonGroup>
            <Button variant="outline" onClick={close}>
              {text.cancel}
            </Button>
            <Button
              variant="primary"
              disabled={entries.length === 0}
              onClick={() => {
                setSentEntries(entries);
                onSend();
              }}
            >
              {text.pushSend(entries.length, hoursLabel(totalHours, decimalHours))}
            </Button>
          </ButtonGroup>
        )}
      </ModalFooter>
    </AppModal>
  );
};
