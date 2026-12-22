/**
 * Shares one period's time across its tickets: the session's rest at clock-out
 * ("Log your session's time"), or the time so far when sent mid-session.
 */
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  ButtonGroup,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Input,
  Progress,
  Slider,
  Text,
  Tooltip,
  useToast,
} from '@mieweb/ui';
import { CircleDot, GitPullRequest } from 'lucide-react';
import React from 'react';

import type { ViewProps } from './App';
import {
  budgetMinutes,
  defaultLog,
  earlierSends,
  githubWork,
  longLabel,
  MIN,
  parseDuration,
  periodTickets,
  periodTicketTime,
  periodWorked,
  rebalance,
  roundUp,
  sentBefore,
  sessionWorked,
  shortLabel,
  TEAMS,
  ticketOf,
  ticketSent,
  ticketUrl,
  type GithubItem,
  type Period,
  type TimeLog,
} from './model';
import type { SendEntry } from './RedmineSendDialog';
import { fmt, text } from './strings';

const GithubIcon: React.FC<{ item: GithubItem; className?: string }> = ({
  item,
  className = 'h-3.5 w-3.5',
}) =>
  item.isPR ? (
    <GitPullRequest className={`${className} text-purple-400`} role="img" aria-label={text.pr} />
  ) : (
    <CircleDot className={`${className} text-green-400`} role="img" aria-label={text.issue} />
  );

interface TimeLogCardProps extends ViewProps {
  period: Period;
  /** Mid-session only: drops the send being prepared. */
  onCancel?: () => void;
  /** Opens the Redmine send dialog with these entries. */
  onSend: (entries: SendEntry[]) => void;
}

export const TimeLogCard: React.FC<TimeLogCardProps> = ({
  team,
  t,
  act,
  period,
  onCancel,
  onSend,
}) => {
  const toast = useToast();
  const config = TEAMS[team];
  const isRedmine = config.iface === 'redmine';
  const log: TimeLog = t.logs[period.id] ?? defaultLog(t, team, period);
  const locked = log.sentToRedmineAt !== null;
  const worked = periodWorked(period);
  const budget = budgetMinutes(team, t, period);
  const sent = sentBefore(t, period);
  const earlier = earlierSends(t, period);

  const rows = periodTickets(t, period).map((key, index) => {
    const ticket = ticketOf(team, key);
    const typed = log.entries[key] ?? '';
    const parsed = parseDuration(typed);
    const invalid = parsed === null || Number.isNaN(parsed);
    const minutes = invalid ? 0 : parsed;
    const github = isRedmine
      ? githubWork(ticket).map((item) => {
          const g = log.github[key]?.[item.url] ?? '';
          const p = parseDuration(g);
          const bad = p !== null && Number.isNaN(p);
          return { item, typed: g, invalid: bad, minutes: bad || p === null ? 0 : p };
        })
      : [];
    const githubSum = github.reduce((a, g) => a + g.minutes, 0);
    const percent = budget ? Math.round((minutes / budget) * 100) : 0;
    return {
      key,
      index,
      percent,
      ticket,
      typed,
      invalid,
      minutes,
      github,
      githubSum,
      githubOver: !invalid && githubSum > minutes,
    };
  });

  const total = rows.reduce((a, r) => a + r.minutes, 0);
  const over = total - budget;
  const blocked =
    over > 0 || rows.some((r) => r.invalid || r.githubOver || r.github.some((g) => g.invalid));
  const entries = rows.filter((r) => r.minutes > 0);

  const edit = (fn: (draft: TimeLog) => void) =>
    act((x) => {
      const draft = x.logs[period.id] ?? defaultLog(x, team, period);
      fn(draft);
      x.logs[period.id] = draft;
    });
  const save = () => edit((draft) => void (draft.savedAt = Date.now() + t.offset));
  const resetSplit = () =>
    edit((d) => Object.assign(d, { entries: defaultLog(t, team, period).entries }));
  // The entries the Redmine dialog lists, the GitHub split as each one's comment.
  const openSend = () => {
    save();
    onSend(
      entries.map((r) => ({
        key: r.key,
        redmineId: r.ticket.redmineId!,
        subject: r.ticket.title,
        minutes: r.minutes,
        alreadySent: ticketSent(t, period.sessionId, r.key),
        comment: r.github
          .filter((g) => g.minutes > 0)
          .map((g) => `${g.item.label} ${fmt.hmm(g.minutes)}`)
          .join(', '),
      })),
    );
  };

  // A slider sets its ticket and shares the rest across the others, so the
  // tickets always add up to the session's time.
  const slide = (index: number, value: number) => {
    const next = rebalance(
      rows.map((r) => r.minutes),
      index,
      value,
      budget,
    );
    edit((d) => rows.forEach((r, i) => void (d.entries[r.key] = fmt.hmm(next[i]))));
  };

  // A typed time is applied once it's finished (Enter or leaving the box):
  // the other tickets then adjust as they do for a slider.
  const commitTyped = (index: number, typed: string) => {
    const minutes = parseDuration(typed);
    if (minutes === null || Number.isNaN(minutes) || rows.length < 2) return;
    slide(index, Math.min(minutes, budget));
  };

  const header = text.logHeader(
    fmt.day(period.start),
    fmt.clock(period.start),
    fmt.clock(period.end),
    worked,
  );
  const sessionTotal = sessionWorked(period);
  const rounding =
    isRedmine && config.roundStep
      ? sent
        ? text.roundedRunning(
            sessionTotal,
            roundUp(team, sessionTotal),
            sent,
            budget,
            config.roundStep,
          )
        : text.roundedOnce(sessionTotal, budget, config.roundStep)
      : null;

  return (
    <Card className="time-log-card">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
        <div className="time-log-heading flex flex-col gap-1">
          <CardTitle as="h2">{period.final ? text.logTitle : text.draftTitle}</CardTitle>
          <CardDescription className="font-mono tabular-nums">{header}</CardDescription>
          {rounding && (
            <Text size="sm" className="time-log-rounding tabular-nums">
              {rounding}
            </Text>
          )}
        </div>
        {locked && (
          <Badge variant="success" size="sm">
            {text.sentAt(log.sentToRedmineAt!)}
          </Badge>
        )}
      </CardHeader>

      <CardContent className="flex flex-col gap-4">
        <Text variant="muted" size="sm" className="max-w-prose">
          {!period.final ? text.explainDraft : isRedmine ? text.explainRedmine : text.explainGithub}
        </Text>
        {earlier.length > 0 && (
          <ul className="time-log-earlier-sends flex flex-col gap-1">
            {earlier.map((c) => (
              <li key={c.id}>
                <Text variant="muted" size="sm" className="tabular-nums">
                  {text.earlierSend(
                    Object.values(c.entries).reduce((a, m) => a + m, 0),
                    fmt.clock(c.sentAt),
                  )}
                </Text>
              </li>
            ))}
          </ul>
        )}
        {budget === 0 && (
          <Alert variant="default">
            <AlertDescription>{text.nothingLeft}</AlertDescription>
          </Alert>
        )}
        <Progress
          value={Math.min(total, budget)}
          max={Math.max(budget, 1)}
          label={text.logged(total, budget)}
          valueText={text.logged(total, budget)}
          variant={over > 0 ? 'danger' : 'default'}
        />
        {/* The split at a glance: hover or focus a segment for its ticket and share. */}
        <div
          className="time-log-split flex h-7 rounded-md bg-muted"
          role="group"
          aria-label={text.splitBarLabel}
        >
          {rows.map((r) => {
            const description = text.segment(longLabel(r.ticket), r.percent, r.minutes);
            return (
              // The width is on this box; Tooltip's own wrapper is stretched to fill it.
              <div
                key={r.key}
                className="time-log-segment-slot h-full min-w-0 overflow-visible first:[&_[role=img]]:rounded-s-md last:[&_[role=img]]:rounded-e-md [&>div]:h-full [&>div]:w-full"
                style={{ width: `${Math.min(100, (r.minutes / Math.max(total, budget)) * 100)}%` }}
              >
                <Tooltip content={description} placement="top">
                  <div
                    tabIndex={0}
                    role="img"
                    aria-label={description}
                    className="time-log-segment flex h-full w-full items-center justify-center overflow-hidden border-e-2 border-card bg-muted-foreground/25 px-1 outline-none hover:bg-muted-foreground/40 focus-visible:ring-2 focus-visible:ring-foreground"
                  >
                    {/* The ticket's name, where it fits; the tooltip has it all. */}
                    <span aria-hidden className="truncate text-xs font-medium">
                      {shortLabel(r.ticket)} · {r.percent}%
                    </span>
                  </div>
                </Tooltip>
              </div>
            );
          })}
        </div>
        {!locked && rows.length > 1 && (
          <Text variant="muted" size="xs">
            {text.sliderHint}
          </Text>
        )}

        <ul className="time-log-rows flex flex-col divide-y divide-border border-y border-border">
          {rows.map((r) => (
            <li key={r.key} className="time-log-row flex flex-col gap-3 py-3">
              <div className="time-log-ticket flex flex-wrap items-center gap-x-3 gap-y-2">
                {isRedmine ? (
                  <Badge variant="default" size="sm">
                    {text.redmineIssue(r.ticket.redmineId!)}
                  </Badge>
                ) : (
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
                )}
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
                <div className="w-28">
                  <Input
                    label={text.timeFor(longLabel(r.ticket))}
                    hideLabel
                    size="sm"
                    value={r.typed}
                    disabled={locked}
                    error={r.invalid ? text.badTime : undefined}
                    onChange={(e) => {
                      const v = e.target.value;
                      edit((d) => void (d.entries[r.key] = v));
                    }}
                    onBlur={(e) => commitTyped(r.index, e.target.value)}
                    onKeyDown={(e) =>
                      e.key === 'Enter' && commitTyped(r.index, e.currentTarget.value)
                    }
                    className="text-end tabular-nums"
                  />
                </div>
              </div>
              <div className="time-log-slider flex items-center gap-3">
                <Slider
                  className="min-w-0 flex-1"
                  size="sm"
                  min={0}
                  max={budget}
                  step={5}
                  value={Math.min(r.minutes, budget)}
                  disabled={locked || rows.length < 2}
                  onValueChange={(v) => slide(r.index, v)}
                  aria-label={text.shareFor(longLabel(r.ticket))}
                />
                <Text size="sm" weight="medium" className="w-24 shrink-0 text-end tabular-nums">
                  {text.share(r.percent, r.minutes)}
                </Text>
              </div>

              {r.github.length > 0 && (
                <div className="time-log-github-items ms-6 flex flex-col gap-2 border-s-2 border-border ps-4">
                  {r.github.map((g) => (
                    <div
                      key={g.item.url}
                      className="time-log-github-item flex flex-wrap items-center gap-x-2 gap-y-1"
                    >
                      <GithubIcon item={g.item} />
                      <a
                        href={g.item.url}
                        target="_blank"
                        rel="noreferrer"
                        className="min-w-0 flex-1 basis-48 text-sm text-primary hover:underline"
                      >
                        {g.item.label}
                      </a>
                      <div className="w-28">
                        <Input
                          label={text.timeForGithub(g.item.label, shortLabel(r.ticket))}
                          hideLabel
                          size="sm"
                          placeholder="0:00"
                          value={g.typed}
                          disabled={locked}
                          error={g.invalid ? text.badTime : undefined}
                          onChange={(e) => {
                            const v = e.target.value;
                            edit((d) => {
                              d.github[r.key] = { ...d.github[r.key], [g.item.url]: v };
                            });
                          }}
                          className="text-end tabular-nums"
                        />
                      </div>
                    </div>
                  ))}
                  <Text
                    size="xs"
                    variant={r.githubOver ? 'destructive' : 'muted'}
                    className="tabular-nums"
                  >
                    {text.assigned(r.githubSum, r.minutes)}
                  </Text>
                  {r.githubOver && (
                    <Text size="sm" variant="destructive" role="alert">
                      {text.githubOver}
                    </Text>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>

        {over > 0 && (
          <Alert variant="danger" role="alert">
            <AlertDescription>{text.overSession(over)}</AlertDescription>
          </Alert>
        )}
      </CardContent>

      <CardFooter className="flex flex-wrap items-center gap-3">
        {isRedmine ? (
          <ButtonGroup role="group" aria-label={period.final ? text.logTitle : text.draftTitle}>
            <Button variant="outline" disabled={locked} onClick={resetSplit}>
              {text.splitEvenly}
            </Button>
            {period.final ? (
              <Button
                variant="outline"
                disabled={blocked || locked}
                onClick={() => {
                  save();
                  toast.success(text.logSaved);
                }}
              >
                {text.save}
              </Button>
            ) : (
              <Button variant="outline" onClick={onCancel}>
                {text.cancel}
              </Button>
            )}
            <Button
              variant="primary"
              disabled={blocked || locked || entries.length === 0}
              onClick={openSend}
            >
              {text.sendN(entries.length)}
            </Button>
          </ButtonGroup>
        ) : (
          <ButtonGroup role="group" aria-label={text.logTitle}>
            <Button variant="outline" onClick={resetSplit}>
              {text.splitEvenly}
            </Button>
            <Button
              variant="primary"
              disabled={blocked}
              onClick={() => {
                save();
                toast.success(text.logSaved);
              }}
            >
              {text.saveLog}
            </Button>
          </ButtonGroup>
        )}
        {period.final && (
          <Text variant="muted" size="sm" aria-live="polite">
            {locked ? text.alreadySent : log.savedAt ? text.savedAt(log.savedAt) : text.notSaved}
          </Text>
        )}
      </CardFooter>
    </Card>
  );
};
