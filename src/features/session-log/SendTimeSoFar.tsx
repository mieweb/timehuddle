/**
 * "Send time so far" on the Clock page while clocked in (#981), for users with
 * Redmine linked: freezes a cut at now (`timeLog.cut`) and opens the Send time
 * to Redmine prompt for the time up to it. The clock and timers keep running.
 * Closing the prompt without sending drops the cut. The session's earlier sends
 * are listed under the button, and one that didn't finish can be sent again.
 */
import { Alert, AlertDescription, Button, ButtonGroup, Text, useToast } from '@mieweb/ui';
import React, { useEffect, useState } from 'react';

import { timeLogApi, type TimeLogPeriod } from '../../lib/api';
import { useRedmineStatus } from '../../lib/useRedmineStatus';
import { ticketTimerText } from '../timers/ticketTimerStrings';
import { RedmineSendPrompt } from './RedmineSendPrompt';
import { EarlierSends, type RetrySend } from './SessionLogParts';
import { sessionLogText as text } from './sessionLogStrings';
import { useSessionLog } from './useSessionLog';

export const SendTimeSoFar: React.FC<{ clockEventId: string; onBreak: boolean }> = ({
  clockEventId,
  onBreak,
}) => {
  const toast = useToast();
  const connected = useRedmineStatus()?.connected === true;
  const [cutAt, setCutAt] = useState<number | null>(null);
  const [starting, setStarting] = useState(false);
  const [sends, setSends] = useState<TimeLogPeriod['earlierSends']>([]);
  const [reads, setReads] = useState(0);
  const log = useSessionLog(cutAt == null ? null : { clockEventId, cutAt });

  useEffect(() => {
    if (!connected) return;
    let current = true;
    timeLogApi
      .sends(clockEventId)
      .then((result) => current && setSends(result.sends))
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [clockEventId, connected, reads]);

  if (!connected) return null;

  // A new cut replaces any unsent draft. Keep this one selected until the
  // user reviews it or chooses Later, even if its preview cannot load.
  const draft = cutAt != null && !sends.some((send) => send.cutAt === cutAt);
  const start = async () => {
    setStarting(true);
    try {
      setCutAt((await timeLogApi.cut(clockEventId)).cutAt);
    } catch {
      toast.error(text.sendSoFarFailed);
    } finally {
      setStarting(false);
    }
  };

  const retry: RetrySend = (send) => {
    if (starting || log.period) return;
    if (send.cutAt !== cutAt) setCutAt(send.cutAt);
    else if (log.loadFailed) log.reload();
  };

  const done = (sent: boolean) => {
    // A new cut closed unsent is dropped; one whose send started stays to retry.
    if (!sent && draft && !log.locked) {
      void timeLogApi.cancelCut(clockEventId, cutAt).catch(() => {});
    }
    setCutAt(null);
    setReads((n) => n + 1);
  };

  return (
    <div className="session-send-so-far flex shrink-0 flex-col gap-2">
      <div className="session-send-so-far-action flex flex-wrap items-center gap-3">
        <Button
          variant="outline"
          size="sm"
          onClick={() => void start()}
          isLoading={starting || (draft && !log.period && !log.loadFailed)}
          disabled={onBreak || cutAt != null}
        >
          {text.sendSoFar}
        </Button>
        {onBreak && (
          <Text size="xs" variant="muted">
            {text.sendSoFarOnBreak}
          </Text>
        )}
      </div>
      {cutAt != null && log.loadFailed && (
        <Alert variant="warning">
          <AlertDescription>
            {text.cutLoadFailed(cutAt)} {draft && text.cutLaterHint}
          </AlertDescription>
          <ButtonGroup className="mt-2">
            <Button variant="outline" size="sm" onClick={() => done(false)}>
              {ticketTimerText.redmineSendLater}
            </Button>
            <Button size="sm" aria-label={text.retryCutLabel(cutAt)} onClick={log.reload}>
              {text.retrySession}
            </Button>
          </ButtonGroup>
        </Alert>
      )}
      <EarlierSends sends={sends} onRetry={starting || draft ? undefined : retry} />
      {cutAt != null && log.period && <RedmineSendPrompt log={log} onDone={done} />}
    </div>
  );
};
