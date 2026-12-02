/**
 * RedmineReceiptNote — one line saying what of a day's time reached Redmine,
 * with a link to each entry there (#916). Shared by the ticket page's Activity
 * and the timesheet's ticket rows.
 */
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
    {line.links.map((link) => (
      <React.Fragment key={link.href}>
        {' '}
        <a
          href={link.href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={link.label}
          className="redmine-receipt-link font-mono underline hover:text-primary"
        >
          {link.text}
        </a>
      </React.Fragment>
    ))}
  </span>
);
