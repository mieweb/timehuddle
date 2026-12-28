import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ResolvedSetting } from '../../lib/api';
import { TeamChoiceSettingRow } from './TeamChoiceSettingRow';

const options = [
  { value: 48, label: '48 hours' },
  { value: 336, label: '2 weeks' },
];
const setting = (overrides: Partial<ResolvedSetting<number>> = {}): ResolvedSetting<number> => ({
  value: 336,
  source: 'system',
  locked: false,
  ...overrides,
});

function renderRow(s: ResolvedSetting<number>, onReset = vi.fn()) {
  render(
    <TeamChoiceSettingRow
      className="team-setting-test"
      title="Posting in a closed workday"
      description="How long"
      selectLabel="How long a closed workday takes posts"
      setting={s}
      names={{}}
      options={options}
      value={s.value}
      saving={false}
      onChange={vi.fn()}
      onReset={onReset}
    />,
  );
  return onReset;
}

describe('TeamChoiceSettingRow', () => {
  afterEach(cleanup);

  it('says the value is the default, with nothing to reset', () => {
    renderRow(setting());
    expect(screen.getByText('Default')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reset to inherited' })).toBeNull();
  });

  it("offers a reset for a value the team set, and not for one it can't change", () => {
    const onReset = renderRow(setting({ value: 48, source: 'team' }));
    screen.getByRole('button', { name: 'Reset to inherited' }).click();
    expect(onReset).toHaveBeenCalledOnce();
    cleanup();
    renderRow(setting({ value: 48, source: 'team', locked: true }));
    expect(screen.queryByRole('button', { name: 'Reset to inherited' })).toBeNull();
  });
});
