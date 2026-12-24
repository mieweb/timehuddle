/**
 * Huddle, drawn by SuperChatInbox as the real page is. Each timer start is its
 * own "Working on …" post, in time order, its ticket chip carrying a TimePill:
 * ticking while the timer runs, frozen once it stops (no "Stopped …" post).
 */
import type { ReferenceTrigger } from '@mieweb/ui';
import {
  SuperChatInbox,
  useTextRenderContext,
  type SuperChatConversation,
  type SuperChatRenderPlugin,
} from '@mieweb/ui/components/SuperChat';
import { createReferencesPlugin } from '@mieweb/ui/components/SuperChat/plugins';
import React, { createContext, useContext, useMemo } from 'react';

import { TimePill } from '../../src/ui/TimePill';
import type { ViewProps } from './App';
import { at, longLabel, ticketOf, ticketPath, ticketTime, type TeamState } from './model';
import { fmt, text } from './strings';

interface Pill {
  runningSince: number | null;
  seconds: number;
  label: string;
}

/** Each timer update's pill, by post id, then by ticket path. */
const PillsContext = createContext<Map<string, Map<string, Pill>>>(new Map());

const TICKET_LINKS: ReferenceTrigger = {
  kind: 'ticket',
  char: '#',
  label: text.tabTickets,
  search: () => [],
  toHref: ticketPath,
  fromHref: (href) => href.match(/^\/app\/tickets\/([^/?#]+)$/)?.[1] ?? null,
};

/** The references plugin, with each ticket chip's pill beside it. */
function withPills(plugin: SuperChatRenderPlugin): SuperChatRenderPlugin {
  const Link = plugin.components!.a;
  function TicketWithPill(props: Record<string, unknown>) {
    const pills = useContext(PillsContext);
    const { messageId } = useTextRenderContext();
    const pill = pills.get(messageId)?.get(String(props.href));
    const link = <Link {...props} />;
    if (!pill) return link;
    return (
      <span className="working-on-ticket inline-flex max-w-full flex-wrap items-center gap-1 align-middle not-italic">
        <span className="flex min-w-0">{link}</span>
        <TimePill runningSince={pill.runningSince} seconds={pill.seconds} label={pill.label} />
      </span>
    );
  }
  return { ...plugin, components: { ...plugin.components, a: TicketWithPill } };
}

const escape = (s: string) => s.replace(/([\\`*_[\]()<>])/g, '\\$1');

const PEOPLE = {
  me: { id: 'me', kind: 'human' as const, name: text.you, color: '#f5841f' },
  jordan: { id: 'jordan', kind: 'human' as const, name: 'Jordan Lee', color: '#60a5fa' },
  alex: { id: 'alex', kind: 'human' as const, name: 'Alex Chen', color: '#4ade80' },
};

function feed(team: ViewProps['team'], t: TeamState, now: number) {
  const pills = new Map<string, Map<string, Pill>>();
  const byDay = new Map<string, SuperChatConversation>();
  const participants = [PEOPLE.me, team === 'platform' ? PEOPLE.jordan : PEOPLE.alex];

  for (const post of [...t.posts].sort((a, b) => a.at - b.at)) {
    let body = post.text ?? '';
    const timer = post.timerId ? t.timers.find((x) => x.id === post.timerId) : undefined;
    if (timer) {
      const ticket = ticketOf(team, timer.key);
      // The pill counts on from the ticket's earlier time this session.
      const prior = ticketTime(t, timer.sessionId, timer.key, now, timer.start);
      const stint = (timer.end ?? now) - timer.start;
      const label = longLabel(ticket);
      pills.set(
        post.id,
        new Map([
          [
            ticketPath(timer.key),
            {
              runningSince: timer.end === null ? timer.start - prior - t.offset : null,
              seconds: (prior + stint) / 1000,
              label: timer.end === null ? text.timerRunning(label) : text.timerStopped(label),
            },
          ],
        ]),
      );
      body = `*${text.workingOn} [${escape(label)}](${ticketPath(timer.key)})*`;
    }
    const dayKey = new Date(post.at).toDateString();
    const day =
      byDay.get(dayKey) ??
      byDay
        .set(dayKey, {
          id: `day-${dayKey}`,
          title: fmt.weekday(post.at),
          participants,
          thread: [],
        })
        .get(dayKey)!;
    // No editedAt: rewriting a timer update is not an edit by the user.
    day.thread.push({
      id: post.id,
      participantId: post.authorId,
      text: body,
      time: new Date(post.at),
    });
    day.lastActivity = new Date(post.at);
  }
  return { pills, conversations: [...byDay.values()].reverse() };
}

export const HuddleView: React.FC<ViewProps> = ({ team, t, now, goTo }) => {
  const { pills, conversations } = feed(team, t, now);
  const renderPlugins = useMemo(
    () => [
      withPills(
        createReferencesPlugin({ triggers: [TICKET_LINKS], onOpen: () => goTo('tickets') }),
      ),
    ],
    [goTo],
  );
  const today = conversations.find((c) => c.title === fmt.weekday(at(12, 0))) ?? conversations[0];

  return (
    <section
      className="huddle-page h-[640px] overflow-hidden rounded-xl border border-border"
      aria-label={text.tabHuddle}
    >
      <PillsContext.Provider value={pills}>
        <SuperChatInbox
          key={team}
          conversations={conversations}
          defaultActiveConversationId={today?.id}
          currentParticipantId="me"
          renderPlugins={renderPlugins}
          readOnly
          composerProps={{ placeholder: text.composerOff }}
          defaultMobileView="chat"
        />
      </PillsContext.Provider>
    </section>
  );
};
