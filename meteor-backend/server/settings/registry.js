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
  // #915: clocking in with a plan starts the timer on its first ticket. Each
  // person can choose for themselves (ticket-prefs.js) unless a level locks it.
  autoStartFirstTicket: {
    type: 'boolean',
    default: false,
    levels: ['enterprise', 'org', 'team'],
    personalExempt: false,
  },
  autoAcceptJoins: {
    type: 'boolean',
    default: false,
    levels: ['enterprise', 'org', 'team'],
    personalExempt: false,
  },
  // #981: several ticket timers may run at once. Off, starting one stops the other.
  parallelTimers: {
    type: 'boolean',
    default: false,
    levels: ['org'],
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
  // Pulse in the iPhone app, off unless a team, org or enterprise turns it on.
  // pulseInApp off hides the record buttons only: videos already on a phone still send.
  pulseInApp: {
    type: 'boolean',
    default: false,
    levels: ['enterprise', 'org', 'team'],
    personalExempt: false,
  },
  // The clock page's "with a Pulse video" clock-in and clock-out buttons.
  pulseClockInOut: {
    type: 'boolean',
    default: false,
    levels: ['enterprise', 'org', 'team'],
    personalExempt: false,
  },
  // Shared phones: unsent videos are deleted at sign-out instead of kept for the next sign-in.
  pulseSharedDevice: {
    type: 'boolean',
    default: false,
    levels: ['enterprise', 'org', 'team'],
    personalExempt: false,
  },
};

export const SETTING_KEYS = Object.keys(SETTINGS);
