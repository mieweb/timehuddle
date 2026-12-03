/**
 * The one place a setting is declared: its type, system default and the levels
 * it may be set at. No Meteor imports, so it is unit-testable.
 *
 * `personalExempt` settings resolve to `exemptValue` on a Personal team no
 * matter what a higher level says.
 */
export const SETTINGS = {
  requirePlanForClock: {
    type: 'boolean',
    default: true,
    levels: ['enterprise', 'org', 'team'],
    personalExempt: true,
    exemptValue: false,
  },
  // #915: off means members clock in and out with no timer on any ticket.
  // A Personal team always keeps its timers: the setting is for managed teams.
  ticketTimers: {
    type: 'boolean',
    default: true,
    levels: ['enterprise', 'org', 'team'],
    personalExempt: true,
    exemptValue: true,
  },
  autoAcceptJoins: {
    type: 'boolean',
    default: false,
    levels: ['enterprise', 'org', 'team'],
    personalExempt: false,
  },
  allowAutoJoin: {
    type: 'boolean',
    default: true,
    levels: ['enterprise', 'org'],
    personalExempt: false,
  },
  // How long a closed Huddle workday still takes new posts (#866), in hours.
  // Team-level only, and one of `allowed` (48 hours, 1 week, 2 weeks, 30 days);
  // the system default is two weeks.
  huddleClosedWorkdayHours: {
    type: 'number',
    default: 336,
    allowed: [48, 168, 336, 720],
    levels: ['team'],
    personalExempt: false,
  },
  // Notifications (#784). Off means the notification isn't sent at all; a lock
  // also stops each person from turning it off for themselves.
  notifyAdminsOnClock: {
    type: 'boolean',
    default: true,
    levels: ['enterprise', 'org', 'team'],
    personalExempt: false,
  },
  shiftEndReminders: {
    type: 'boolean',
    default: true,
    levels: ['enterprise', 'org', 'team'],
    personalExempt: false,
  },
};

export const SETTING_KEYS = Object.keys(SETTINGS);
