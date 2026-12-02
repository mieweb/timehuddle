import { cleanup, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TicketTimersOnContext } from '../lib/ticketTimersOn';
import { TimerToggleButton } from './TimerToggleButton';

afterEach(cleanup);

const renderWith = (timersOn: boolean, isRunning: boolean) =>
  render(
    <TicketTimersOnContext.Provider value={timersOn}>
      <TimerToggleButton isRunning={isRunning} onClick={vi.fn()} ariaLabel="Timer" />
    </TicketTimersOnContext.Provider>,
  );

describe('TimerToggleButton with ticket timers off (#915)', () => {
  it('shows the start button while ticket timers are on', () => {
    renderWith(true, false);
    expect(screen.getByRole('button', { name: 'Timer' })).toBeTruthy();
  });

  it('shows no start button while they are off', () => {
    renderWith(false, false);
    expect(screen.queryByRole('button', { name: 'Timer' })).toBeNull();
  });

  it('still lets a running timer be stopped', () => {
    renderWith(false, true);
    expect(screen.getByRole('button', { name: 'Timer' })).toBeTruthy();
  });
});
