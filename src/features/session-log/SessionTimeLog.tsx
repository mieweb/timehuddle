/**
 * The session time log on the Clock page (#981), for the session just clocked
 * out: the GitHub card, or for a session with Redmine tickets, whether its time
 * went to Redmine and the Send time to Redmine prompt. The prompt opens by
 * itself right after clock-out (`prompt`); after Later, the button reopens it.
 */
import { Button, Text } from '@mieweb/ui';
import React, { useEffect, useRef, useState } from 'react';

import { ticketTimerText } from '../timers/ticketTimerStrings';
import { GithubTimeLogCard } from './GithubTimeLogCard';
import { RedmineSendPrompt } from './RedmineSendPrompt';
import { sessionLogText as text } from './sessionLogStrings';
import { useSessionLog } from './useSessionLog';

export const SessionTimeLog: React.FC<{ clockEventId: string; prompt: boolean }> = ({
  clockEventId,
  prompt,
}) => {
  const log = useSessionLog(clockEventId);
  const { period } = log;
  const [open, setOpen] = useState(false);
  const isRedmine = period?.interface === 'redmine' && log.rows.some((row) => row.redmine);
  const sentAt = period?.sentToRedmineAt ?? null;

  // Once per session, as soon as its period has loaded.
  const prompted = useRef<string | null>(null);
  useEffect(() => {
    if (!prompt || !isRedmine || sentAt || prompted.current === clockEventId) return;
    prompted.current = clockEventId;
    setOpen(true);
  }, [prompt, isRedmine, sentAt, clockEventId]);

  if (!period || log.rows.length === 0) return null;
  if (!isRedmine) return <GithubTimeLogCard log={log} />;

  return (
    <div className="session-time-log flex shrink-0 flex-wrap items-center gap-3" aria-live="polite">
      {sentAt ? (
        <Text size="sm" variant="muted">
          {text.sentToRedmineAt(sentAt)}
        </Text>
      ) : (
        <>
          <Text size="sm" variant="muted">
            {text.notSentYet}
          </Text>
          <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
            {ticketTimerText.redmineSendTitle}
          </Button>
        </>
      )}
      {open && (
        <RedmineSendPrompt
          log={log}
          onDone={() => {
            setOpen(false);
            log.reload();
          }}
        />
      )}
    </div>
  );
};
