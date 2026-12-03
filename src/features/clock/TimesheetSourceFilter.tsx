/**
 * TimesheetSourceFilter — narrows the timesheet to the tickets of some sources,
 * each named by its registered identifier (`TH`, `RM0`). "All" picks every
 * source; picking each one by hand turns it back on.
 */
import { Button, Dropdown, DropdownItem } from '@mieweb/ui';
import { ListFilter } from 'lucide-react';
import React, { useState } from 'react';

import { timeLogText } from '../timers/timeLogStrings';

import type { TimesheetSource } from './timesheetSources';

interface Props {
  sources: TimesheetSource[];
  /** The picked source keys; null for all of them. */
  picked: ReadonlySet<string> | null;
  onChange: (picked: Set<string> | null) => void;
}

export const TimesheetSourceFilter: React.FC<Props> = ({ sources, picked, onChange }) => {
  const [open, setOpen] = useState(false);
  const selected = sources.filter((source) => !picked || picked.has(source.key));
  const labels = picked ? selected.map((source) => source.label) : null;

  const change = (values: string[]) => {
    // Every source, or none (the last one unticked), is the whole sheet.
    const all = values.length === 0 || sources.every((source) => values.includes(source.key));
    onChange(all ? null : new Set(values));
  };

  return (
    <Dropdown
      open={open}
      onOpenChange={setOpen}
      placement="bottom-end"
      multiSelect
      showSelectAll
      selectAllLabel={timeLogText.sourceFilterAll}
      selectedValues={selected.map((source) => source.key)}
      onSelectedValuesChange={change}
      trigger={
        <Button
          variant={picked ? 'secondary' : 'outline'}
          size="sm"
          className="timesheet-source-filter ms-auto gap-1.5"
          aria-label={timeLogText.sourceFilterLabel(labels)}
        >
          <ListFilter className="h-3.5 w-3.5" aria-hidden="true" />
          {timeLogText.sourceFilter(labels)}
        </Button>
      }
    >
      {sources.map((source) => (
        <DropdownItem key={source.key} value={source.key} className="font-mono">
          {source.label}
        </DropdownItem>
      ))}
    </Dropdown>
  );
};
