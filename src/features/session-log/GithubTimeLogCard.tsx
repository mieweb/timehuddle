/** Review a session on the Clock page. Only the Redmine dialog can send entries. */
import {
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
import { useRouter } from '@ui/router';
import React from 'react';

import { refreshTicketTimes } from '../clock/redminePushStrings';
import { LogSummary, OverAlert, ShareControls } from './SessionLogParts';
import { sessionLogText as text } from './sessionLogStrings';
import type { SessionLog, SessionLogRow } from './useSessionLog';

/** The ticket's title, linking to its page: in the app, or out to its source. */
const TicketLink: React.FC<{ row: SessionLogRow }> = ({ row }) => {
  const { navigate } = useRouter();
  const className = 'min-w-0 flex-1 basis-48 font-medium hover:underline';
  if (!row.url) return <span className={className}>{row.label}</span>;
  const inApp = row.url.startsWith('/');
  return (
    <a
      href={row.url}
      className={className}
      {...(inApp
        ? {
            onClick: (e: React.MouseEvent) => {
              e.preventDefault();
              navigate(row.url!);
            },
          }
        : { target: '_blank', rel: 'noreferrer' })}
    >
      {row.label}
    </a>
  );
};

export const GithubTimeLogCard: React.FC<{ log: SessionLog; onReview?: () => void }> = ({
  log,
  onReview,
}) => {
  const toast = useToast();
  const period = log.period!;
  const saved =
    period.savedAt &&
    period.entries.length === log.entries.length &&
    period.entries.every(
      (entry, i) => entry.key === log.entries[i].key && entry.minutes === log.entries[i].minutes,
    );

  const save = () =>
    log.save().then(
      () => {
        refreshTicketTimes();
        toast.success(text.saved);
      },
      () => toast.error(text.saveFailed),
    );

  return (
    <Card className="session-log-card shrink-0">
      <CardHeader className="flex flex-col gap-1">
        <CardTitle as="h2">{text.title}</CardTitle>
        <CardDescription className="tabular-nums">
          {text.header(period.start, period.end, period.workedMinutes)}
        </CardDescription>
      </CardHeader>

      <CardContent className="flex flex-col gap-4">
        <LogSummary log={log} />

        {log.rows.length > 0 && (
          <ul className="session-log-rows flex flex-col divide-y divide-border border-y border-border">
            {log.rows.map((row) => (
              <li key={row.key} className="session-log-row flex flex-col gap-3 py-3">
                <div className="session-log-ticket flex flex-wrap items-center gap-x-3 gap-y-2">
                  <TicketLink row={row} />
                  {!row.manual && (
                    <Text variant="muted" size="sm" className="tabular-nums">
                      {text.timerRef(row.timerSeconds)}
                    </Text>
                  )}
                </div>
                <ShareControls log={log} row={row} />
              </li>
            ))}
          </ul>
        )}
        <OverAlert log={log} />
      </CardContent>

      {log.rows.length > 0 && (
        <CardFooter className="flex flex-wrap items-center gap-3">
          <ButtonGroup role="group" aria-label={text.title}>
            {!log.locked && log.rows.length > 1 && (
              <Button
                variant="outline"
                disabled={log.saving || log.adding}
                onClick={log.splitEvenly}
              >
                {text.splitEvenly}
              </Button>
            )}
            <Button
              variant="primary"
              disabled={log.blocked}
              isLoading={log.saving}
              onClick={onReview ?? (() => void save())}
            >
              {onReview ? text.review : text.save}
            </Button>
          </ButtonGroup>
          <Text variant="muted" size="sm" aria-live="polite">
            {onReview
              ? text.reviewHint
              : period.savedAt
                ? saved
                  ? text.savedAt(period.savedAt)
                  : text.notSaved
                : text.explainGithub}
          </Text>
        </CardFooter>
      )}
    </Card>
  );
};
