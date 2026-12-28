/**
 * RedmineReceiptNote — one line saying what of a day's time reached Redmine,
 * with a link to that day's time there (#916). Shared by the ticket page's Activity
 * and the timesheet's ticket rows.
 */
import { ExternalLink } from 'lucide-react';
import React from 'react';

import type { ReceiptLine } from './redmineReceipt';

const STATE_CLASS: Record<ReceiptLine['state'], string> = {
  sent: 'text-success',
  waiting: 'text-amber-600 dark:text-amber-400',
  never: 'text-muted-foreground',
};

export const RedmineReceiptNote: React.FC<{ line: ReceiptLine; className?: string }> = ({
  line,
  className = '',
}) => (
  <span
    className={`redmine-receipt-note text-xs ${STATE_CLASS[line.state]} ${className}`}
    data-receipt-state={line.state}
  >
    {line.text}
    {line.link && (
      <>
        {' · '}
        <a
          href={line.link.href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={line.link.label}
          className="redmine-receipt-link inline-flex items-center gap-0.5 underline hover:text-primary"
        >
          {line.link.text}
          <ExternalLink className="h-3 w-3" aria-hidden="true" />
        </a>
      </>
    )}
  </span>
);
