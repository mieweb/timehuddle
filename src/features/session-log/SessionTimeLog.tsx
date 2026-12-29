/** A session without timed Redmine work can still have missed tickets. */
import { Alert, AlertDescription, Button } from '@mieweb/ui';
import React, { useState } from 'react';

import { GithubTimeLogCard } from './GithubTimeLogCard';
import { RedmineSendPrompt } from './RedmineSendPrompt';
import { sessionLogText as text } from './sessionLogStrings';
import { useSessionLog } from './useSessionLog';

export const SessionTimeLog: React.FC<{ clockEventId: string }> = ({ clockEventId }) => {
  const log = useSessionLog({ clockEventId, cutAt: null });
  const [reviewing, setReviewing] = useState(false);
  if (log.loadFailed) {
    return (
      <Alert variant="warning">
        <AlertDescription>
          {text.sessionLoadFailed}{' '}
          <Button variant="link" size="sm" aria-label={text.retrySessionLabel} onClick={log.reload}>
            {text.retrySession}
          </Button>
        </AlertDescription>
      </Alert>
    );
  }

  // Timed Redmine sessions are already included in the day's prompt. Adding
  // an issue here reviews only this session, without changing the day's list.
  if (
    !log.period ||
    log.period.clockEventId !== clockEventId ||
    log.period.sentToRedmineAt != null ||
    (!log.locked && log.period.canAddTickets === false) ||
    log.rows.some((row) => row.redmine && !row.manual)
  )
    return null;

  const hasIssue = log.rows.some((row) => row.redmine);
  if (reviewing) {
    return (
      <RedmineSendPrompt
        log={log}
        onDone={(sent) => {
          setReviewing(false);
          if (sent) log.reload();
        }}
      />
    );
  }
  return <GithubTimeLogCard log={log} onReview={hasIssue ? () => setReviewing(true) : undefined} />;
};
