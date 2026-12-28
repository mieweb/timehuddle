import { describe, expect, it } from 'vitest';

import type { ResolvedSetting, Team } from '../../lib/api';
import { autoStartFirstTicketFor } from './ticketPrefs';

const teamWith = (setting: ResolvedSetting) =>
  ({ resolvedSettings: { autoStartFirstTicket: setting } }) as unknown as Team;

describe('autoStartFirstTicketFor (#915)', () => {
  it("follows the team's setting until the person chooses", () => {
    const on = teamWith({ value: true, source: 'team', locked: false });
    expect(autoStartFirstTicketFor(on, { autoStartFirstTicket: null })).toBe(true);
    expect(autoStartFirstTicketFor(on, { autoStartFirstTicket: false })).toBe(false);
  });

  it("a lock above the team wins over the person's choice", () => {
    const locked = teamWith({ value: false, source: 'org', locked: true });
    expect(autoStartFirstTicketFor(locked, { autoStartFirstTicket: true })).toBe(false);
  });

  it('is off with no team or no setting from the server, unless the person chose it', () => {
    expect(autoStartFirstTicketFor(null, { autoStartFirstTicket: null })).toBe(false);
    const noSetting = { resolvedSettings: {} } as unknown as Team;
    expect(autoStartFirstTicketFor(noSetting, { autoStartFirstTicket: null })).toBe(false);
    expect(autoStartFirstTicketFor(null, { autoStartFirstTicket: true })).toBe(true);
  });

  it('with the preferences unread, only a lock turns it on: the person may have turned it off', () => {
    const on = teamWith({ value: true, source: 'team', locked: false });
    expect(autoStartFirstTicketFor(on, null)).toBe(false);
    const lockedOn = teamWith({ value: true, source: 'org', locked: true });
    expect(autoStartFirstTicketFor(lockedOn, null)).toBe(true);
  });
});
