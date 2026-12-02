/**
 * Unit tests for the ticket timers setting (#915): its registry entry, how a
 * settings change is checked before it's written, and the message naming who
 * still has a ticket timer running.
 */
import { describe, it, expect } from 'vitest';

import { SETTINGS } from '../server/settings/registry';
import { resolveFromChain } from '../server/settings/resolve';
import { buildSettingsUpdate, toMongoUpdate, touchesSetting, withUpdateApplied } from '../server/settings/write';
import { runningTimersMessage, teamsTurningTimersOff } from '../server/ticket-timers-core';

describe('ticketTimers setting', () => {
  it('is on by default and settable at every level', () => {
    expect(SETTINGS.ticketTimers).toMatchObject({
      type: 'boolean',
      default: true,
      levels: ['enterprise', 'org', 'team'],
    });
  });

  it('resolves on for a team nobody set it for', () => {
    expect(resolveFromChain([{ level: 'team', id: 't1' }]).ticketTimers).toEqual({
      value: true,
      source: 'system',
      locked: false,
    });
  });

  it('keeps a Personal team timing tickets whatever the org says', () => {
    const resolved = resolveFromChain(
      [
        { level: 'team', id: 't1' },
        { level: 'org', id: 'o1', settings: { ticketTimers: false }, settingsLocks: { ticketTimers: true } },
      ],
      { isPersonal: true },
    );
    expect(resolved.ticketTimers.value).toBe(true);
  });

  it('follows an org lock over the team', () => {
    const resolved = resolveFromChain([
      { level: 'team', id: 't1', settings: { ticketTimers: true } },
      { level: 'org', id: 'o1', settings: { ticketTimers: false }, settingsLocks: { ticketTimers: true } },
    ]);
    expect(resolved.ticketTimers).toMatchObject({ value: false, source: 'org', locked: true });
  });
});

describe('withUpdateApplied', () => {
  const entity = { _id: 'o1', name: 'Org', settings: { autoAcceptJoins: true, ticketTimers: true } };

  it('applies sets, resets and locks to a copy', () => {
    const update = toMongoUpdate(
      buildSettingsUpdate({
        level: 'org',
        current: entity,
        settings: { ticketTimers: false, autoAcceptJoins: null },
        locks: { ticketTimers: true },
      }),
      new Date(0),
    );
    expect(withUpdateApplied(entity, update)).toEqual({
      _id: 'o1',
      name: 'Org',
      settings: { ticketTimers: false },
      settingsLocks: { ticketTimers: true },
    });
    expect(entity.settings).toEqual({ autoAcceptJoins: true, ticketTimers: true });
  });

  it('leaves fields other than settings and locks alone', () => {
    const applied = withUpdateApplied(entity, { $set: { updatedAt: new Date(0), name: 'New' } });
    expect(applied.name).toBe('Org');
  });
});

describe('touchesSetting', () => {
  it('sees a set, a reset and a lock of the key', () => {
    expect(touchesSetting({ $set: { 'settings.ticketTimers': false } }, 'ticketTimers')).toBe(true);
    expect(touchesSetting({ $unset: { 'settings.ticketTimers': '' } }, 'ticketTimers')).toBe(true);
    expect(touchesSetting({ $set: { 'settingsLocks.ticketTimers': true } }, 'ticketTimers')).toBe(true);
    expect(touchesSetting({ $set: { 'settings.autoAcceptJoins': true } }, 'ticketTimers')).toBe(false);
  });
});

describe('teamsTurningTimersOff', () => {
  const on = { ticketTimers: { value: true } };
  const off = { ticketTimers: { value: false } };

  it('keeps only the teams going from on to off', () => {
    const teams = ['a', 'b', 'c', 'd'];
    expect(teamsTurningTimersOff(teams, [on, on, off, off], [off, on, off, on])).toEqual(['a']);
  });
});

describe('runningTimersMessage', () => {
  it.each([
    [['Grace'], 'Grace has a ticket timer running.'],
    [['Grace', 'Alex'], 'Grace and Alex have ticket timers running.'],
    [['Grace', 'Alex', 'Lynn'], 'Grace, Alex and Lynn have ticket timers running.'],
    [['Grace', 'Alex', 'Lynn', 'Sam', 'Kim'], 'Grace, Alex, Lynn and 2 more have ticket timers running.'],
  ])('names %j', (names, start) => {
    expect(runningTimersMessage(names)).toBe(
      `${start} Ticket timers can be turned off once they stop them.`,
    );
  });
});
