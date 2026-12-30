import {
  Badge,
  Button,
  ButtonGroup,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Text,
  useToast,
} from '@mieweb/ui';
import { Clock } from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';

import { useNow } from '../../src/lib/useNow';
import { BoardView } from './BoardView';
import { ClockView } from './ClockView';
import { HuddleView } from './HuddleView';
import {
  AUTO_CLOCK_OUT,
  clockOut,
  finishedDay,
  freshTeam,
  HOUR,
  MIN,
  nowOf,
  TEAMS,
  type TeamId,
  type TeamState,
} from './model';
import { text } from './strings';

export type Act = <R>(fn: (t: TeamState, now: number) => R) => R;

export interface ViewProps {
  team: TeamId;
  t: TeamState;
  now: number;
  act: Act;
  goTo: (tab: Tab) => void;
}

type Tab = 'clock' | 'tickets' | 'huddle';
const fresh = () => ({ platform: freshTeam('platform'), web: freshTeam('web') });

export const App: React.FC = () => {
  const toast = useToast();
  const [teams, setTeams] = useState<Record<TeamId, TeamState>>(fresh);
  const [team, setTeam] = useState<TeamId>('platform');
  const [tab, setTab] = useState<Tab>('clock');
  useNow(1000); // re-render each second: session clock, badges, board times
  const t = teams[team];
  const now = nowOf(t);

  // One read of the time per action; the action writes everything with it.
  // Reads the latest state, not the last render's, so quick clicks all land.
  const latest = useRef(teams);
  latest.current = teams;
  const act: Act = useCallback(
    (fn) => {
      const next = structuredClone(latest.current[team]);
      const result = fn(next, nowOf(next));
      latest.current = { ...latest.current, [team]: next };
      setTeams(latest.current);
      return result;
    },
    [team],
  );

  // A forgotten session closes itself 8 hours after it started.
  useEffect(() => {
    (Object.keys(teams) as TeamId[]).forEach((id) => {
      const s = teams[id];
      if (s.clock && nowOf(s) - s.clock.start >= AUTO_CLOCK_OUT) {
        const next = structuredClone(s);
        clockOut(next, s.clock.start + AUTO_CLOCK_OUT);
        setTeams((prev) => ({ ...prev, [id]: next }));
        toast.warning(text.autoClockOut(TEAMS[id].name));
      }
    });
  });

  const skip = (ms: number) => act((x) => void (x.offset += ms));
  const view: ViewProps = { team, t, now, act, goTo: setTab };

  return (
    <div className="prototype-shell flex min-h-screen flex-col bg-background text-foreground">
      <header className="prototype-guide-bar flex flex-wrap items-center gap-x-4 gap-y-3 border-b border-border bg-card px-4 py-3 sm:px-6">
        <div className="prototype-brand flex items-center gap-2">
          <Clock className="h-5 w-5 text-primary" aria-hidden />
          <Text weight="semibold">{text.appName}</Text>
          <Badge variant="outline" size="sm">
            {text.prototype}
          </Badge>
        </div>
        <ButtonGroup role="group" aria-label={text.teamSwitchLabel} className="team-switch">
          {(['platform', 'web'] as TeamId[]).map((id) => (
            <Button
              key={id}
              size="sm"
              variant={team === id ? 'primary' : 'outline'}
              aria-pressed={team === id}
              onClick={() => setTeam(id)}
            >
              {id === 'platform' ? text.platformTeam : text.webTeam}
            </Button>
          ))}
        </ButtonGroup>
        <ButtonGroup role="group" aria-label={text.guideLabel} className="guide-actions">
          <Button size="sm" variant="outline" onClick={() => skip(15 * MIN)}>
            {text.skip15}
          </Button>
          <Button size="sm" variant="outline" onClick={() => skip(HOUR)}>
            {text.skip60}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setTeams((prev) => ({ ...prev, [team]: finishedDay(team) }));
              setTab('clock');
              toast.info(text.loadedDay(TEAMS[team].name));
            }}
          >
            {text.loadDay}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setTeams(fresh());
              setTab('clock');
              toast.info(text.startedOver);
            }}
          >
            {text.startOver}
          </Button>
        </ButtonGroup>
        <Text variant="muted" size="sm" className="prototype-time ms-auto font-mono tabular-nums">
          {text.prototypeTime(now)}
        </Text>
      </header>

      <main className="prototype-main mx-auto flex w-full max-w-5xl flex-1 flex-col px-4 py-4 sm:px-6">
        <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)} variant="underline">
          <TabsList aria-label={text.pagesLabel}>
            <TabsTrigger value="clock">{text.tabClock}</TabsTrigger>
            <TabsTrigger value="tickets">{text.tabTickets}</TabsTrigger>
            <TabsTrigger value="huddle">{text.tabHuddle}</TabsTrigger>
          </TabsList>
          <TabsContent value="clock" className="pt-6">
            <ClockView {...view} />
          </TabsContent>
          <TabsContent value="tickets" className="pt-6">
            <BoardView {...view} />
          </TabsContent>
          <TabsContent value="huddle" className="pt-6">
            <HuddleView {...view} />
          </TabsContent>
        </Tabs>
        <Text variant="muted" size="xs" className="prototype-note mt-8">
          {text.dataNote}
        </Text>
      </main>
    </div>
  );
};
