/**
 * The plan post as the day's launching point (M4, #886): in your own plan
 * post for the session you're clocked in to, each ticket chip gets its timer
 * button — ▶ to start it, ⏸ while it runs. In every post, only the ticket
 * ID belongs in the chip. Its title wraps with the rest of the message.
 *
 * Which posts qualify and how a start runs come from `PlanStartProvider`,
 * read by each link through context, so the render plugins stay stable
 * while the feed changes underneath them.
 */
import { ReferenceChip } from '@mieweb/ui';
import { useTextRenderContext, type SuperChatRenderPlugin } from '@mieweb/ui/components/SuperChat';
import React, { createContext, useContext } from 'react';

import { TimerControl } from '../../ui/TimerControl';

export interface PlanStart {
  /** Ids of the posts whose ticket chips start timers. */
  postIds: ReadonlySet<string>;
  /** Start the ticket, or stop it when it's the one running. */
  toggle: (ticketId: string, title: string) => void;
  isBusy: (ticketId: string) => boolean;
  /** Any start or stop is in flight: one at a time, app-wide. */
  busy: boolean;
  /** Whether the ticket's timer is running. */
  isRunning: (ticketId: string) => boolean;
  startLabel: (title: string) => string;
  stopLabel: (title: string) => string;
}

const PlanStartContext = createContext<PlanStart | null>(null);

export const PlanStartProvider = PlanStartContext.Provider;

// A Huddle ticket's page; a Redmine issue's is under /app/tickets/redmine/.
const TICKET_PATH = /^\/app\/tickets\/(?!redmine\/)([^/?#\s]+)$/;

/** The ticket a link opens, or null when it isn't a Huddle ticket's page. */
export function ticketIdOfHref(href: unknown): string | null {
  const match = typeof href === 'string' ? TICKET_PATH.exec(href) : null;
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

interface HastNode {
  type?: string;
  value?: string;
  children?: HastNode[];
}

/** The plain text of a rendered link, its label. */
function textOf(node: HastNode | undefined): string {
  if (!node) return '';
  if (node.type === 'text') return node.value ?? '';
  return (node.children ?? []).map(textOf).join('');
}

// The labels written by planTicketName and the server's ticketName. Leave
// hand-written link text alone, even if it contains a colon.
const TICKET_LABEL = /^([\w.-]+-\d+|#[\w-]+)(?:: (.+))?$/s;

/** Compact ticket links in Huddle posts, with a timer in the author's active plan. */
export function withPlanStart(plugin: SuperChatRenderPlugin): SuperChatRenderPlugin {
  const found = plugin.components?.a;
  if (!found) return plugin;
  const Link: React.ComponentType<Record<string, unknown>> = found;

  function PlanTicketLink(props: Record<string, unknown>) {
    const plan = useContext(PlanStartContext);
    const { messageId } = useTextRenderContext();
    const href = typeof props.href === 'string' ? props.href : '';
    const ticketId = ticketIdOfHref(href);
    if (!ticketId) return <Link {...props} />;

    const name = textOf(props.node as HastNode | undefined) || ticketId;
    const [, ref, title] = (typeof props.children === 'string' && TICKET_LABEL.exec(name)) || [];
    // Huddle routes in-app anchors on click capture. Keep the original name
    // for the link and timer, including the repository and the full title.
    let chip = ref ? (
      <ReferenceChip
        href={href}
        kind="ticket"
        variant="default"
        label={ref.replace(/^timehuddle-(\d+)$/i, '#$1')}
        aria-label={name}
        title={name}
      />
    ) : (
      <Link {...props} />
    );

    if (plan?.postIds.has(messageId)) {
      const running = plan.isRunning(ticketId);
      chip = (
        <span className="plan-ticket-start inline-flex max-w-full items-center gap-1 align-middle">
          <TimerControl
            isRunning={running}
            isLoading={plan.isBusy(ticketId)}
            disabled={plan.busy}
            onClick={() => plan.toggle(ticketId, name)}
            ariaLabel={running ? plan.stopLabel(name) : plan.startLabel(name)}
            className="h-6 w-6"
          />
          <span className="flex min-w-0">{chip}</span>
        </span>
      );
    }

    // The link already announces the title. Only the timer and ID stay together.
    return (
      <>
        {chip}
        {title && <span aria-hidden="true"> {title}</span>}
      </>
    );
  }

  return { ...plugin, components: { ...plugin.components, a: PlanTicketLink } };
}
