/**
 * TicketBulkActionBar — shown above a `TicketList` once at least one row is
 * selected. Delete removes Huddle tickets for good and takes Redmine issues
 * out of TimeHuddle only (never out of Redmine); Close Issues closes them, or
 * reopens them as Open Issues on the Closed view. Archive is a static
 * placeholder (no backend/model support yet, always disabled) reserved for
 * a later milestone. The primary action is context-sensitive: "Move to My
 * Board" on All Sources, "Remove from My Board" on the My Board tab.
 */
import { faTrash } from '@fortawesome/free-solid-svg-icons';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { Button, Text } from '@mieweb/ui';
import React from 'react';

import { bulkStatusText } from './bulkStatus';
import { removalText } from './ticketRemovalStrings';

export interface TicketBulkActionBarProps {
  selectedCount: number;
  onDeselectAll: () => void;
  canDeleteSelected: boolean;
  onDelete: () => void;
  primaryLabel: string;
  onPrimaryAction: () => void;
  /** The list shows closed tickets, so the status action reopens them. */
  showClosed: boolean;
  statusLoading: boolean;
  onSetClosed: (close: boolean) => void;
}

export const TicketBulkActionBar: React.FC<TicketBulkActionBarProps> = ({
  selectedCount,
  onDeselectAll,
  canDeleteSelected,
  onDelete,
  primaryLabel,
  onPrimaryAction,
  showClosed,
  statusLoading,
  onSetClosed,
}) => (
  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 px-4 py-2 dark:border-neutral-800">
    <div className="flex items-center gap-3">
      <Text size="sm" weight="medium">
        {selectedCount} selected
      </Text>
      <Button variant="ghost" size="sm" onClick={onDeselectAll}>
        Deselect all
      </Button>
    </div>
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="danger"
        size="sm"
        onClick={onDelete}
        disabled={!canDeleteSelected}
        aria-label="Delete selected tickets"
        title={canDeleteSelected ? undefined : removalText.deleteDisabled}
      >
        <FontAwesomeIcon icon={faTrash} className="mr-1.5 text-xs" />
        Delete
      </Button>
      <Button
        variant="secondary"
        size="sm"
        disabled
        title="Archiving is coming in a future milestone"
      >
        Archive
      </Button>
      <Button
        variant="secondary"
        size="sm"
        isLoading={statusLoading}
        onClick={() => onSetClosed(!showClosed)}
      >
        {showClosed ? bulkStatusText.reopen : bulkStatusText.close}
      </Button>
      <Button variant="primary" size="sm" onClick={onPrimaryAction}>
        {primaryLabel}
      </Button>
    </div>
  </div>
);
