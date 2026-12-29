/**
 * The days whose clocked-out time hasn't gone to Redmine yet (#981), and the
 * Send time to Redmine prompt for them, one day at a time. Several sessions on
 * one day are one log: a ticket worked in more than one is one entry with
 * their time added up.
 *
 * The Clock page's Redmine card opens the prompt (`open`) while any day is
 * unsent. It also opens once for the latest clock-out, including one that
 * happened while away, on that session's day. With more than one day unsent it has
 * a day picker, and once a day has gone it moves on to the next. A mid-session
 * send that didn't finish can be reopened from the day's prompt and sent
 * again; with no day left it is what the card opens.
 */
import { Alert, AlertDescription, Button, Select } from '@mieweb/ui';
import React, { useEffect, useMemo, useRef, useState } from 'react';

import { timeLogApi } from '../../lib/api';
import { useRedmineStatus } from '../../lib/useRedmineStatus';
import { useSession } from '../../lib/useSession';
import { RedmineSendPrompt } from './RedmineSendPrompt';
import { sessionLogText as text } from './sessionLogStrings';
import { useSessionLog } from './useSessionLog';

type Days = Awaited<ReturnType<typeof timeLogApi.days>>;
type Selection = { date: string; automaticFor?: string };

function seenSessions(key: string): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/** Undefined until the initial clock and history reads settle, null for no automatic review. */
export function useUnsentRedmineDays(promptFor: string | null | undefined) {
  const userId = useSession().user?.id;
  const connected = useRedmineStatus()?.connected === true;
  const [reads, setReads] = useState(0);
  // Reservations and automatic reviews must come from the same person's read
  // after this clock-out. A failed read never exposes unreserved push entries.
  const request = useMemo(
    () => ({ userId, connected, promptFor, reads }),
    [userId, connected, promptFor, reads],
  );
  const [loaded, setLoaded] = useState<{ request: typeof request; result: Days | null } | null>(
    null,
  );
  const result = loaded?.request === request ? loaded.result : undefined;
  const days = result?.days ?? [];
  const cuts = result?.cuts ?? [];
  const [selected, setSelected] = useState<Selection | null>(null);
  const date = selected?.date ?? null;
  // An earlier mid-session send that didn't finish, reopened to send again:
  // from the day's prompt (the day comes back once it closes), or on its own.
  const [retrying, setRetrying] = useState<{ clockEventId: string; cutAt: number | null } | null>(
    null,
  );
  const log = useSessionLog(retrying ?? (date ? { date } : null));
  // Only a deliberate card click can fall back to a different pending day.
  const reopening = useRef<{ date: string | null; retrying: typeof retrying } | null>(null);
  useEffect(() => {
    reopening.current = null;
  }, [userId, connected, promptFor]);

  useEffect(() => {
    setSelected(null);
    setRetrying(null);
  }, [userId, connected]);

  useEffect(() => {
    if (!request.connected || !request.userId || request.promptFor === undefined) return;
    let current = true;
    timeLogApi
      .days()
      .then((result) => {
        if (!current) return;
        setLoaded({ request, result });
        const previous = reopening.current;
        if (!previous) return;
        reopening.current = null;

        // Retry the failed read if it's still pending. Another device may
        // have finished it, leaving only older days or an unfinished cut.
        const sameCut = result.cuts?.find(
          (cut) =>
            cut.clockEventId === previous.retrying?.clockEventId &&
            cut.cutAt === previous.retrying?.cutAt,
        );
        const sameDay = result.days.find((day) => day.date === previous.date);
        const day = sameDay ?? (sameCut ? null : result.days.at(-1));
        const cut = sameCut ?? (day ? null : result.cuts?.[0]);
        if (day) setSelected({ date: day.date });
        if (cut) setRetrying({ clockEventId: cut.clockEventId, cutAt: cut.cutAt });
      })
      .catch(() => current && setLoaded({ request, result: null }));
    return () => {
      current = false;
    };
  }, [request]);

  // A day groups sessions by their work dates, which can differ from the
  // clock-out date. Never substitute another pending day for this session.
  const seenKey = 'timehuddle:redmine-reviewed:' + userId;
  const requested = useRef<string | null>(null);
  useEffect(() => {
    if (selected?.automaticFor && selected.automaticFor !== promptFor) {
      setSelected(null);
      return;
    }
    if (!promptFor || !result || retrying || selected) return;
    const match = result.days.find((day) => day.clockEventIds?.includes(promptFor));
    const key = seenKey + ':' + promptFor;
    if (!match || requested.current === key || seenSessions(seenKey).includes(promptFor)) return;
    requested.current = key;
    setSelected({ date: match.date, automaticFor: promptFor });
  }, [promptFor, result, selected, retrying, seenKey]);

  // Recheck after forDay: another device may have sent this session since
  // days() ran, leaving different sessions under the same date.
  const period = log.period;
  const automaticFor = selected?.automaticFor;
  const showing =
    !!result &&
    period != null &&
    period.sentToRedmineAt == null &&
    (retrying
      ? period.clockEventId === retrying.clockEventId && period.cutAt === retrying.cutAt
      : period.date === date &&
        (!automaticFor ||
          (automaticFor === promptFor && period.clockEventIds?.includes(automaticFor))));
  useEffect(() => {
    if (!showing || !period?.clockEventIds?.length) return;
    // Only a displayed review counts. Later can be reopened from the card.
    const ids = new Set([...period.clockEventIds, ...seenSessions(seenKey)]);
    try {
      localStorage.setItem(seenKey, JSON.stringify([...ids].slice(0, 100)));
    } catch {
      // Storage can be disabled. The in-memory guard still covers this visit.
    }
  }, [showing, period?.clockEventIds, seenKey]);

  const pickDay = (date: string | null) => setSelected(date ? { date } : null);

  const done = (sent: boolean) => {
    if (retrying) {
      setRetrying(null);
      setReads((n) => n + 1);
      return;
    }
    // A day sent: on to the next one left, newest first.
    const rest = sent ? days.filter((day) => day.date !== date) : [];
    pickDay(rest.at(-1)?.date ?? null);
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
        onValueChange={pickDay}
      />
    ) : null;

  return {
    ready: !!result,
    reservedEntries: result?.reservedEntries,
    /** The unsent days' dates, an unfinished send's day among them, oldest first. */
    dates: [
      ...new Set([...days.map((day) => day.date), ...cuts.flatMap((cut) => cut.date ?? [])]),
    ].sort(),
    /** Opens the prompt on the latest unsent day, else on an unfinished send. */
    open: () => {
      if (!result || reopening.current) return;
      // Clear the old reference while refreshing. Even choosing the same
      // date again after an outage now starts exactly one fresh log read.
      reopening.current = { date, retrying };
      setSelected(null);
      setRetrying(null);
      setReads((n) => n + 1);
    },
    prompt:
      result === null ? (
        <Alert variant="warning">
          <AlertDescription>
            {text.daysLoadFailed}{' '}
            <Button variant="link" size="sm" onClick={() => setReads((n) => n + 1)}>
              {text.retryDays}
            </Button>
          </AlertDescription>
        </Alert>
      ) : showing ? (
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
