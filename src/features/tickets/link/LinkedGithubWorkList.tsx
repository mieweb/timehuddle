/**
 * The open GitHub pull requests and issues a Redmine-linked ticket links to,
 * under its linked issue (#981): read by the server from the ticket's own
 * description and its Redmine issue's, less those GitHub says are closed.
 * Shows nothing while loading, on failure, or when there are none.
 */
import { Text } from '@mieweb/ui';
import { GithubWorkIcon } from '@ui/GithubWorkIcon';
import React from 'react';

import type { GithubWorkItem } from '../../../lib/api';
import { ticketLinkText } from './ticketLinkStrings';

export const LinkedGithubWorkList: React.FC<{ items: GithubWorkItem[] }> = ({ items }) => {
  if (!items.length) return null;
  return (
    <section
      className="ticket-linked-github-work flex flex-col gap-1 pt-1"
      aria-label={ticketLinkText.linkedGithubWork}
    >
      <Text size="xs" variant="muted" weight="medium">
        {ticketLinkText.linkedGithubWork}
      </Text>
      <ul className="ticket-linked-github-work-items flex flex-col gap-1">
        {items.map((item) => (
          <li key={item.url} className="ticket-linked-github-work-item flex items-center gap-2">
            <GithubWorkIcon isPR={item.isPR} />
            <a
              href={item.url}
              target="_blank"
              rel="noopener noreferrer"
              className="min-w-0 truncate text-sm text-primary hover:underline"
            >
              {item.label}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
};
