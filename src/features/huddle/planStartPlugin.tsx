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
import { githubTicketChip, type GitHubTicketChip } from '@timehuddle/ticket-sources';
import React, { createContext, useContext } from 'react';

import type { HuddleTicketChip } from '../../lib/api';
import { TimerControl } from '../../ui/TimerControl';

export interface PlanStart {
  /** Resolved per post, including updates that have no timer button. */
  ticketChips: ReadonlyMap<string, readonly HuddleTicketChip[]>;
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

// The flag identifies internal work. Keep custom prefixes and reserve TH
// in the displayed chip for the GitHub repository.
function internalId(ref: string) {
  return ref.replace(/^(?:TH-(?=\d+$)|#)/, '');
}

const chipText = {
  internal: (ref: string) => `⚑ ${internalId(ref)}`,
  internalName: (ref: string) => `Internal ticket ${internalId(ref)}`,
  pullRequest: (code: string, key: string) => `${code} PR ${key}`,
  issue: (code: string, key: string) => `${code} #${key}`,
};

// Keep the number visible even for a long repository without a short code.
function shortCode(code: string) {
  return code.length > 12 ? `${code.slice(0, 10)}…` : code;
}

function matchesSavedRef(item: HuddleTicketChip, ref: string) {
  // Before the client knows the team's prefix it saves the ticket ID's tail.
  return item.ref === ref || (item.kind === 'internal' && ref === `#${item.id.slice(-5)}`);
}

function ticketChipLabel(ref: string, source?: HuddleTicketChip | GitHubTicketChip) {
  // Old servers, deleted tickets and historical refs after a relink: never
  // guess the kind or apply a new number to an unrelated saved label.
  if (!source) return ref.replace(/^.+(?=-\d+$)/, shortCode);
  if (source.kind === 'internal') return chipText.internal(ref);
  const code = shortCode(source.code);
  return source.kind === 'pr'
    ? chipText.pullRequest(code, source.key)
    : chipText.issue(code, source.key);
}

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
    if (!ticketId) {
      // A post can retain the direct URL, e.g. when the sender hasn't
      // connected GitHub. Keep custom Markdown labels and code intact.
      const github = props.children === href ? githubTicketChip(href, 'direct') : null;
      if (!github) return <Link {...props} />;
      return (
        <ReferenceChip
          href={href}
          kind="ticket"
          variant="default"
          label={ticketChipLabel(github.ref, github)}
          title={typeof props.title === 'string' ? props.title : href}
          target="_blank"
          rel="noopener noreferrer"
        />
      );
    }

    const name = textOf(props.node as HastNode | undefined) || ticketId;
    const [, ref, title] = (typeof props.children === 'string' && TICKET_LABEL.exec(name)) || [];
    // SuperChat renders attached-only tickets in a separate "postId:label" slot.
    const source = plan?.ticketChips
      .get(messageId.replace(/:label$/, ''))
      ?.find((item) => item.id === ticketId && matchesSavedRef(item, ref));
    const label = ref && ticketChipLabel(ref, source);
    const spoken = source?.kind === 'internal' ? chipText.internalName(ref) : label;
    // Huddle routes in-app anchors on click capture. Keep the original name
    // for the tooltip and the timer, including the full repository name.
    let chip = ref ? (
      <ReferenceChip
        href={href}
        kind="ticket"
        variant="default"
        label={label}
        aria-label={source ? (title ? `${spoken}: ${title}` : spoken) : name}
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
