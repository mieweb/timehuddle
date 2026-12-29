/**
 * "Send time so far" on the Clock page while clocked in (#981), for users with
 * Redmine linked: freezes a cut at now (`timeLog.cut`) and opens the Send time
 * to Redmine prompt for the time up to it. The clock and timers keep running.
 * Closing the prompt without sending drops the cut. The session's earlier sends
 * are listed under the button, and one that didn't finish can be sent again.
 */
import { Button, Text, useToast } from '@mieweb/ui';
import React, { useEffect, useState } from 'react';

import { timeLogApi, type TimeLogPeriod } from '../../lib/api';
import { useRedmineStatus } from '../../lib/useRedmineStatus';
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
    const started = sends.some((send) => send.cutAt === cutAt);
    if (!sent && !started && cutAt != null) {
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
          isLoading={starting}
          disabled={onBreak}
        >
          {text.sendSoFar}
        </Button>
        {onBreak && (
          <Text size="xs" variant="muted">
            {text.sendSoFarOnBreak}
          </Text>
        )}
      </div>
      <EarlierSends sends={sends} onRetry={retry} />
      {cutAt != null && log.period && <RedmineSendPrompt log={log} onDone={done} />}
    </div>
  );
};
