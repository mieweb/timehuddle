/**
 * "Log your session's time" for GitHub users: after clock-out, the session's
 * exact worked time shared across its tickets and saved in TimeHuddle.
 * Redmine users log and send the same way in `SessionSendModal`.
 */
import {
  Badge,
  Button,
  ButtonGroup,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Text,
  useToast,
} from '@mieweb/ui';
import React from 'react';

import type { ViewProps } from './App';
import { MIN, periodTicketTime, ticketUrl, type Period } from './model';
import { GithubIcon, LogSummary, OverAlert, ShareControls } from './ShareControls';
import { text } from './strings';
import { useTimeLog } from './useTimeLog';

export const TimeLogCard: React.FC<ViewProps & { period: Period }> = ({ team, t, act, period }) => {
  const toast = useToast();
  const log = useTimeLog(team, t, act, period);

  return (
    <Card className="time-log-card">
      <CardHeader className="flex flex-col gap-1">
        <CardTitle as="h2">{text.logTitle}</CardTitle>
        <CardDescription className="font-mono tabular-nums">{log.header}</CardDescription>
      </CardHeader>

      <CardContent className="flex flex-col gap-4">
        <Text variant="muted" size="sm" className="max-w-prose">
          {text.explainGithub}
        </Text>
        <LogSummary log={log} />

        <ul className="time-log-rows flex flex-col divide-y divide-border border-y border-border">
          {log.rows.map((r) => (
            <li key={r.key} className="time-log-row flex flex-col gap-3 py-3">
              <div className="time-log-ticket flex flex-wrap items-center gap-x-3 gap-y-2">
                <span className="time-log-github flex items-center gap-2">
                  <Badge variant="secondary" size="sm" className="inline-flex items-center gap-1">
                    <GithubIcon item={r.ticket.github!} className="h-3 w-3" />
                    {text.github}
                  </Badge>
                  <a
                    href={r.ticket.github!.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-sm text-primary hover:underline"
                  >
                    {r.ticket.github!.label}
                  </a>
                </span>
                <a
                  href={ticketUrl(r.ticket)}
                  target="_blank"
                  rel="noreferrer"
                  className="min-w-0 flex-1 basis-48 font-medium hover:underline"
                >
                  {r.ticket.title}
                </a>
                <Text variant="muted" size="sm" className="tabular-nums">
                  {text.timerRef(Math.round(periodTicketTime(t, period, r.key) / MIN))}
                </Text>
              </div>
              <ShareControls log={log} row={r} />
            </li>
          ))}
        </ul>
        <OverAlert log={log} />
      </CardContent>

      <CardFooter className="flex flex-wrap items-center gap-3">
        <ButtonGroup role="group" aria-label={text.logTitle}>
          <Button variant="outline" onClick={log.resetSplit}>
            {text.splitEvenly}
          </Button>
          <Button
            variant="primary"
            disabled={log.blocked}
            onClick={() => {
              log.save();
              toast.success(text.logSaved);
            }}
          >
            {text.saveLog}
          </Button>
        </ButtonGroup>
        <Text variant="muted" size="sm" aria-live="polite">
          {log.log.savedAt ? text.savedAt(log.log.savedAt) : text.notSaved}
        </Text>
      </CardFooter>
    </Card>
  );
};
