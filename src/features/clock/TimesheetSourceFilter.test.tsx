import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TimesheetSourceFilter } from './TimesheetSourceFilter';

const sources = [
  { key: 'huddle:TH', label: 'TH' },
  { key: 'redmine', label: 'RM0' },
];

function open(picked: Set<string> | null, onChange = vi.fn()) {
  render(<TimesheetSourceFilter sources={sources} picked={picked} onChange={onChange} />);
  fireEvent.click(screen.getByRole('button', { name: /Filter the timesheet by source/ }));
  return onChange;
}

afterEach(cleanup);

describe('TimesheetSourceFilter', () => {
  it('starts with every source ticked under All', () => {
    open(null);
    for (const name of ['All', 'TH', 'RM0']) {
      expect(screen.getByRole('menuitemcheckbox', { name }).getAttribute('aria-checked')).toBe(
        'true',
      );
    }
  });

  it('unticking one source keeps the others', () => {
    const onChange = open(null);
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'TH' }));
    expect(onChange).toHaveBeenCalledWith(new Set(['redmine']));
  });

  it('ticking the last source back turns All on', () => {
    const onChange = open(new Set(['redmine']));
    expect(screen.getByRole('menuitemcheckbox', { name: 'All' }).getAttribute('aria-checked')).toBe(
      'false',
    );
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'TH' }));
    expect(onChange).toHaveBeenCalledWith(null);
  });
});
