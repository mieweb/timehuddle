/**
 * TimesheetSourceFilter — narrows the timesheet to the tickets of some sources,
 * each named by its registered identifier (`TH`, `RM0`). "All" picks every
 * source; picking each one by hand turns it back on.
 *
 * The choices look like a multiple `Select`'s options (the GitHub account
 * picker in Settings): the label, and a tick at the far end when it is on.
 * The menu stays open while choices are toggled; Escape or a click outside
 * closes it.
 */
import { Button, cn, Dropdown, DropdownContent, DropdownItem, DropdownSeparator } from '@mieweb/ui';
import { Check, Funnel } from 'lucide-react';
import React, { useState } from 'react';

import { timeLogText } from '../timers/timeLogStrings';

import type { TimesheetSource } from './timesheetSources';

interface Props {
  sources: TimesheetSource[];
  /** The picked source keys; null for all of them. */
  picked: ReadonlySet<string> | null;
  onChange: (picked: Set<string> | null) => void;
}

/** A choice that can be on with others, ticked at its far end like a `Select` option. */
const SourceChoice: React.FC<{ label: string; on: boolean; onToggle: () => void }> = ({
  label,
  on,
  onToggle,
}) => (
  <DropdownItem
    role="menuitemcheckbox"
    aria-checked={on}
    onClick={onToggle}
    // The library greys a focused item like a hovered one, so a clicked item
    // would stay grey: the grey is kept for keyboard focus only.
    className={cn(
      'relative pe-9',
      on
        ? 'bg-primary-50 text-primary-900 focus:bg-primary-50 dark:bg-primary-950 dark:text-primary-100 dark:focus:bg-primary-950'
        : 'focus:bg-transparent dark:focus:bg-transparent',
      'focus-visible:bg-neutral-100 dark:focus-visible:bg-neutral-700',
    )}
  >
    {label}
    {on && (
      <Check
        className="text-primary-800 absolute end-3 top-1/2 h-4 w-4 -translate-y-1/2"
        aria-hidden="true"
      />
    )}
  </DropdownItem>
);

/** `key` toggled in `picked`; every source, or none, is all of them. */
function toggled(
  picked: ReadonlySet<string> | null,
  key: string,
  sources: TimesheetSource[],
): Set<string> | null {
  const next = new Set(picked ?? sources.map((source) => source.key));
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next.size === 0 || next.size === sources.length ? null : next;
}

export const TimesheetSourceFilter: React.FC<Props> = ({ sources, picked, onChange }) => {
  const [open, setOpen] = useState(false);
  const labels = picked
    ? sources.filter((source) => picked.has(source.key)).map((source) => source.label)
    : null;

  return (
    <Dropdown
      open={open}
      onOpenChange={setOpen}
      placement="bottom-end"
      trigger={
        <Button
          variant="ghost"
          size="sm"
          className="timesheet-source-filter"
          leftIcon={<Funnel className="h-4 w-4" aria-hidden="true" />}
          aria-label={timeLogText.sourceFilterLabel(labels)}
        >
          {timeLogText.sourceFilter(labels)}
        </Button>
      }
    >
      <DropdownContent className="timesheet-source-choices">
        <SourceChoice
          label={timeLogText.sourceFilterAll}
          on={picked === null}
          onToggle={() => onChange(null)}
        />
        <DropdownSeparator />
        {sources.map((source) => (
          <SourceChoice
            key={source.key}
            label={source.label}
            on={!picked || picked.has(source.key)}
            onToggle={() => onChange(toggled(picked, source.key, sources))}
          />
        ))}
      </DropdownContent>
    </Dropdown>
  );
};
