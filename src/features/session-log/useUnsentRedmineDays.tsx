/**
 * The days whose clocked-out time hasn't gone to Redmine yet (#981), and the
 * Send time to Redmine prompt for them, one day at a time. Several sessions on
 * one day are one log: a ticket worked in more than one is one entry with
 * their time added up.
 *
 * The Clock page's Redmine card opens the prompt (`open`) while any day is
 * unsent. It also opens by itself right after clock-out (`promptFor`, the
 * session just ended) on the latest day. With more than one day unsent it has
 * a day picker, and once a day has gone it moves on to the next. A mid-session
 * send that didn't finish can be reopened from the day's prompt and sent
 * again; with no day left it is what the card opens.
 */
import { Select } from '@mieweb/ui';
import React, { useEffect, useRef, useState } from 'react';

import { timeLogApi, type UnfinishedTimeLogCut, type UnsentTimeLogDay } from '../../lib/api';
import { useRedmineStatus } from '../../lib/useRedmineStatus';
import { RedmineSendPrompt } from './RedmineSendPrompt';
import { sessionLogText as text } from './sessionLogStrings';
import { useSessionLog } from './useSessionLog';

export function useUnsentRedmineDays(promptFor: string | null) {
  const connected = useRedmineStatus()?.connected === true;
  // The days, and the clock-out they were read after: the prompt opens on
  // days read after its clock-out, never on a list from before it.
  const [loaded, setLoaded] = useState<{
    after: string | null;
    days: UnsentTimeLogDay[];
    cuts: UnfinishedTimeLogCut[];
  }>({ after: null, days: [], cuts: [] });
  const [reads, setReads] = useState(0);
  // The day the prompt shows; null while it is closed.
  const [date, setDate] = useState<string | null>(null);
  // An earlier mid-session send that didn't finish, reopened to send again:
  // from the day's prompt (the day comes back once it closes), or on its own.
  const [retrying, setRetrying] = useState<{ clockEventId: string; cutAt: number | null } | null>(
    null,
  );
  const log = useSessionLog(retrying ?? (date ? { date } : null));
  const days = connected ? loaded.days : [];
  const cuts = connected ? loaded.cuts : [];
  const latest = days.at(-1)?.date ?? null;

  useEffect(() => {
    if (!connected) return;
    let current = true;
    timeLogApi
      .days()
      .then(
        (result) =>
          current && setLoaded({ after: promptFor, days: result.days, cuts: result.cuts ?? [] }),
      )
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [connected, promptFor, reads]);

  // Once per clock-out, as soon as the days after it have loaded.
  const prompted = useRef<string | null>(null);
  useEffect(() => {
    if (!promptFor || loaded.after !== promptFor || prompted.current === promptFor) return;
    prompted.current = promptFor;
    setDate(latest);
  }, [promptFor, loaded.after, latest]);

  const done = (sent: boolean) => {
    if (retrying) {
      setRetrying(null);
      setReads((n) => n + 1);
      return;
    }
    // A day sent: on to the next one left, newest first.
    const rest = sent ? days.filter((day) => day.date !== date) : [];
    setDate(rest.at(-1)?.date ?? null);
    setReads((n) => n + 1);
  };

  const dayPicker =
    days.length > 1 && date && !retrying ? (
      <Select
        label={text.dayLabel}
        size="sm"
        className="redmine-send-day"
        options={[...days].reverse().map((day) => ({
          value: day.date,
          label: text.dayOption(day.date, day.sessions),
        }))}
        value={date}
        onValueChange={setDate}
      />
    ) : null;

  return {
    /** The unsent days' dates, an unfinished send's day among them, oldest first. */
    dates: [
      ...new Set([...days.map((day) => day.date), ...cuts.flatMap((cut) => cut.date ?? [])]),
    ].sort(),
    /** Opens the prompt on the latest unsent day, else on an unfinished send. */
    open: () => {
      if (latest || !cuts[0]) return setDate(latest);
      setRetrying({ clockEventId: cuts[0].clockEventId, cutAt: cuts[0].cutAt });
    },
    prompt:
      (date || retrying) && log.period ? (
        <RedmineSendPrompt
          log={log}
          onDone={done}
          dayPicker={dayPicker}
          onRetrySend={
            retrying ? undefined : ({ clockEventId, cutAt }) => setRetrying({ clockEventId, cutAt })
          }
        />
      ) : null,
  };
}
