/** Every user-facing string of the prototype; sentences are built by functions. */

const LOCALE = 'en-US';

export const fmt = {
  /** 8h 5m */
  hm: (min: number) => `${Math.floor(min / 60)}h ${min % 60}m`,
  /** 8:05 */
  hmm: (min: number) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`,
  /** 00:42:10 */
  hms: (ms: number) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60]
      .map((n) => String(n).padStart(2, '0'))
      .join(':');
  },
  clock: (ms: number) =>
    new Date(ms).toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit' }),
  day: (ms: number) => new Date(ms).toLocaleDateString(LOCALE, { month: 'short', day: 'numeric' }),
  weekday: (ms: number) =>
    new Date(ms).toLocaleDateString(LOCALE, { weekday: 'long', month: 'short', day: 'numeric' }),
  list: (items: string[]) =>
    new Intl.ListFormat(LOCALE, { style: 'long', type: 'conjunction' }).format(items),
};

export const text = {
  appName: 'TimeHuddle',
  prototype: 'Prototype',
  prototypeTime: (ms: number) => `Prototype time: ${fmt.day(ms)}, ${fmt.clock(ms)}`,
  teamSwitchLabel: 'Team and interface',
  platformTeam: 'Platform Team (Redmine)',
  webTeam: 'Web Team (GitHub)',
  guideLabel: 'Prototype guide',
  skip15: 'Skip ahead 15 min',
  skip60: 'Skip ahead 1 hour',
  loadDay: 'Load a finished day',
  startOver: 'Start over',
  loadedDay: (team: string) => `Loaded a finished day for ${team}.`,
  startedOver: 'Started over. Both teams were reset.',
  dataNote: 'All data is fake and kept in memory. Nothing is saved after a reload.',

  pagesLabel: 'Pages',
  tabClock: 'Clock',
  tabTickets: 'Tickets',
  tabHuddle: 'Huddle',

  // Clock
  clockedIn: 'Clocked in',
  onBreak: 'On break',
  clockedOut: 'Clocked out',
  today: 'Today',
  since: (time: string) => `Since ${time}`,
  team: (clockedIn: boolean, team: string) => (clockedIn ? `On ${team}` : `Clock in to ${team}`),
  clockIn: 'Clock in',
  clockOut: 'Clock out',
  takeBreak: 'Take a break',
  resume: 'Resume',
  runningTicket: (title: string, time: string) => `${title} · ${time}`,
  openTicketLabel: (title: string) => `Open ${title} on My Board`,
  pausedForBreak: (labels: string[]) =>
    `Paused for the break: ${fmt.list(labels)}. Resume restarts them all.`,
  noTimers: 'No ticket timers are running. Start as many as you like on My Board.',
  openBoard: 'Open My Board',
  clockOutStops: (labels: string[]) =>
    labels.length === 1
      ? `Clocking out will stop the timer running on ${labels[0]}.`
      : `Clocking out will stop the ${labels.length} timers running on ${fmt.list(labels)}.`,
  clockOutTitle: 'Clock out?',
  cancel: 'Cancel',
  autoClockOut: (team: string) =>
    `Auto clocked out of ${team} after 8 hours. Your time log is ready on the Clock page.`,
  clockedOutToast: 'Clocked out. Log your session’s time below.',

  // Short stint
  keepTitle: 'Keep this update?',
  keepBody: (label: string) =>
    `You stopped ${label} after less than 2 minutes. Keep its time and its place in the Huddle update, or discard it?`,
  discard: 'Discard update',
  keep: 'Keep update',
  discarded: (label: string) => `Discarded the short stint on ${label}.`,

  // Board
  boardTitle: 'My Board',
  boardHint: 'Start as many timers as you like. They run side by side.',
  boardBreakHint: 'On break: every timer is paused.',
  clockInFirst: 'Clock in to start ticket timers.',
  startTimer: (label: string) => `Start timer on ${label}`,
  stopTimer: (label: string) => `Stop timer on ${label}`,
  timerRunning: (label: string) => `Time on ${label} this session, running`,
  timerStopped: (label: string) => `Time on ${label} this session, stopped`,
  githubInDescription: 'GitHub work in its description',
  redmineIssue: (id: number) => `Redmine #${id}`,
  github: 'GitHub',
  pr: 'Pull request',
  issue: 'Issue',

  // Huddle
  workingOn: 'Working on',
  you: 'You',
  composerOff: 'The composer is off in this prototype',

  // Time log
  logTitle: 'Log your session’s time',
  logHeader: (day: string, from: string, to: string, worked: number) =>
    `${day} · ${from}–${to} · ${fmt.hm(worked)} worked`,
  roundedOnce: (worked: number, budget: number, step: number) =>
    `${fmt.hm(worked)} worked, rounded up once to ${fmt.hmm(budget)} (${step}-minute steps).`,
  roundedRunning: (total: number, rounded: number, sent: number, budget: number, step: number) =>
    `Session so far: ${fmt.hm(total)} worked, rounded up to ${fmt.hmm(rounded)} (${step}-minute steps). ${fmt.hmm(sent)} already sent, so ${fmt.hmm(budget)} is left to share.`,
  explainRedmine:
    'Your timers overlapped, so together they add up to more than you worked. Share the session’s time across the tickets you worked, and split each ticket across its GitHub work if you like. The session was rounded up once, never per ticket.',
  explainGithub:
    'Your timers overlapped, so together they add up to more than you worked. Share the session’s exact worked time across the tickets you worked. The log stays in TimeHuddle as your record of the session.',
  logged: (total: number, budget: number) => `${fmt.hmm(total)} of ${fmt.hmm(budget)} logged`,
  timerRef: (min: number) => `Timer ${fmt.hm(min)}`,
  timeFor: (label: string) => `Time for ${label}`,
  timeForGithub: (item: string, ticket: string) => `Time on ${item} under ${ticket}`,
  badTime: 'Enter a time like 1:30',
  sliderHint:
    'Drag a ticket’s slider, or type its time, to share the session: the other tickets adjust so the total stays at the session’s time. Hover the bar to see each ticket’s share. Split evenly makes them all equal again.',
  splitBarLabel: 'How the session is split across tickets',
  segment: (label: string, percent: number, min: number) =>
    `${label}: ${percent}% · ${fmt.hmm(min)}`,
  shareFor: (label: string) => `Share of the session for ${label}`,
  share: (percent: number, min: number) => `${percent}% · ${fmt.hmm(min)}`,
  overSession: (by: number) => `The tickets add up to ${fmt.hmm(by)} more than the session.`,
  assigned: (sum: number, of: number) => `${fmt.hmm(sum)} of ${fmt.hmm(of)} assigned`,
  githubOver: 'Its GitHub items add up to more than the ticket.',
  splitEvenly: 'Split evenly',
  save: 'Save',
  saveLog: 'Save time log',
  sendN: (n: number) => (n === 1 ? 'Send 1 entry to Redmine' : `Send ${n} entries to Redmine`),
  savedAt: (ms: number) => `Saved at ${fmt.clock(ms)}`,
  notSaved: 'Not saved yet',
  sentAt: (ms: number) => `Sent to Redmine at ${fmt.clock(ms)}`,
  alreadySent: 'Already sent: Redmine entries can’t be changed.',
  logSaved: 'Time log saved.',
  sentToast: 'Prototype: the entries were not really sent to Redmine.',

  // Mid-session send
  readyTitle: 'Redmine time ready to send',
  readySummary: (tickets: number, worked: number, since: string) =>
    `${tickets} ${tickets === 1 ? 'ticket' : 'tickets'} · ${fmt.hm(worked)} worked since ${since}`,
  readyNoTickets: 'Start a ticket timer to have time to send.',
  sendSoFar: 'Send time so far',
  resumeToSend: 'Resume from your break to send time so far',
  earlierSend: (min: number, at: string) => `${fmt.hmm(min)} sent to Redmine at ${at}`,
  draftTitle: 'Send your time so far',
  explainDraft:
    'Your clock and timers keep running. This sends the time up to the moment you pressed Send time so far; whatever comes after it is logged at clock-out or in your next send.',
  nothingLeft: 'Nothing left to send: what you already sent covers this session’s rounded time.',

  // The Redmine send dialog (the app's "Send work entries to Redmine")
  pushTitle: 'Send work entries to Redmine',
  pushSentTitle: 'Sent to Redmine',
  pushPermanent:
    'These become permanent Redmine time entries. They cannot be edited or deleted from TimeHuddle afterwards, so check the hours and activity now, and add a comment about the work if you want one.',
  pushEntries: 'Time entries to send to Redmine',
  activityFor: (id: number, date: string) => `Activity for issue ${id} on ${date}`,
  commentFor: (id: number, date: string) => `Comment for issue ${id} on ${date}`,
  searchActivities: 'Search activities',
  noActivity: 'No activity matches',
  newTimeOnly: (sent: string) => `new time only · ${sent} already sent`,
  pushSend: (n: number, hours: string) => `Send ${n} ${n === 1 ? 'entry' : 'entries'} · ${hours}`,
  sending: 'Sending…',
  sent: 'Sent',
  done: 'Done',
  pushPrototype: 'Prototype: nothing really goes to Redmine.',
  activities: ['Development', 'Design', 'Testing', 'Meeting'],
};
