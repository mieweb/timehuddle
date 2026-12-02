import { cleanup, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { TicketTimersOnContext } from '../lib/ticketTimersOn';
import { TimePill } from './TimePill';

afterEach(cleanup);

const renderWith = (timersOn: boolean, runningSince: number | null) =>
  render(
    <TicketTimersOnContext.Provider value={timersOn}>
      <TimePill runningSince={runningSince} seconds={600} label="Time" />
    </TicketTimersOnContext.Provider>,
  );

describe('TimePill with ticket timers off (#915)', () => {
  it('shows logged time while ticket timers are on', () => {
    renderWith(true, null);
    expect(screen.getByRole('timer', { name: 'Time' })).toBeTruthy();
  });

  it('hides logged time while they are off', () => {
    renderWith(false, null);
    expect(screen.queryByRole('timer', { name: 'Time' })).toBeNull();
  });

  it('still shows a timer that is running', () => {
    renderWith(false, Date.now());
    expect(screen.getByRole('timer', { name: 'Time' })).toBeTruthy();
  });
});
