/**
 * The prototype's data and rules, as pure functions over one team's state.
 * Every action reads the time once (`now`) and stamps everything it writes
 * with it, as the server does.
 */

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const SHORT_STINT = 2 * MIN;
export const AUTO_CLOCK_OUT = 8 * HOUR;
/** Breaks at least this long are deducted from worked time. */
export const MEAL_BREAK = 20 * MIN;

export const at = (h: number, m: number) => new Date(2026, 11, 21, h, m).getTime();

export type TeamId = 'platform' | 'web';
export type Interface = 'redmine' | 'github';

export interface GithubItem {
  url: string;
  /** owner/repo#123 */
  label: string;
  isPR: boolean;
}

export interface Ticket {
  key: string;
  title: string;
  /** Redmine issue id (Redmine tickets). */
  redmineId?: number;
  /** The GitHub item the ticket is (GitHub tickets). */
  github?: GithubItem;
  /** The TimeHuddle ticket's description and the Redmine issue's. */
  descriptions?: string[];
}

export interface TeamConfig {
  id: TeamId;
  name: string;
  iface: Interface;
  /** Redmine rounding step in minutes; 0 = exact. */
  roundStep: number;
  dayStart: number;
}

const gh = (repo: string, kind: 'pull' | 'issues', n: number) =>
  `https://github.com/${repo}/${kind}/${n}`;

export function githubItem(url: string): GithubItem | null {
  const m = url.match(/github\.com\/([^/\s]+\/[^/\s]+)\/(pull|issues)\/(\d+)/);
  return m ? { url, label: `${m[1]}#${m[3]}`, isPR: m[2] === 'pull' } : null;
}

/** The GitHub PRs and issues a Redmine ticket's descriptions link, each once. */
export function githubWork(ticket: Ticket): GithubItem[] {
  const urls = (ticket.descriptions ?? []).join('\n').match(/https:\/\/github\.com\/\S+/g) ?? [];
  const seen = new Set<string>();
  return urls
    .map((u) => githubItem(u.replace(/[).,]+$/, '')))
    .filter((g): g is GithubItem => !!g && !seen.has(g.url) && !!seen.add(g.url));
}

const TH = 'mieweb/timehuddle';

export const TEAMS: Record<TeamId, TeamConfig> = {
  platform: {
    id: 'platform',
    name: 'Platform Team',
    iface: 'redmine',
    roundStep: 15,
    dayStart: at(8, 12),
  },
  web: { id: 'web', name: 'Web Team', iface: 'github', roundStep: 0, dayStart: at(9, 0) },
};

export const TICKETS: Record<TeamId, Ticket[]> = {
  platform: [
    {
      key: 'rm4512',
      redmineId: 4512,
      title: 'Parallel ticket timers',
      descriptions: [
        `Timers run side by side. PR: ${gh(TH, 'pull', 981)}`,
        `Work: ${gh(TH, 'pull', 981)} and the bug ${gh(TH, 'issues', 975)}`,
      ],
    },
    {
      key: 'rm4513',
      redmineId: 4513,
      title: 'Session time log on clock-out',
      descriptions: ['', `Implemented in ${gh(TH, 'pull', 982)}`],
    },
    {
      key: 'rm4520',
      redmineId: 4520,
      title: 'Huddle combined working post',
      descriptions: [
        `First part: ${gh(TH, 'pull', 984)}`,
        `${gh(TH, 'pull', 984)}\n${gh(TH, 'pull', 985)}\nSee also ${gh(TH, 'pull', 984)}.`,
      ],
    },
    {
      key: 'rm4531',
      redmineId: 4531,
      title: 'Team standup notes',
      descriptions: ['', 'Weekly notes.'],
    },
  ],
  web: [
    { key: 'gh990', title: 'Fix login redirect loop', github: githubItem(gh(TH, 'issues', 990))! },
    {
      key: 'gh991',
      title: 'Add dark-mode toggle to settings',
      github: githubItem(gh(TH, 'pull', 991))!,
    },
    {
      key: 'gh612',
      title: 'Button group wraps on mobile',
      github: githubItem(gh('mieweb/ui', 'issues', 612))!,
    },
    { key: 'gh993', title: 'Upgrade Vite to 8.1', github: githubItem(gh(TH, 'pull', 993))! },
  ],
};

export const ticketOf = (team: TeamId, key: string) => TICKETS[team].find((t) => t.key === key)!;
/** RM-4512 / timehuddle#990 */
export const shortLabel = (t: Ticket) =>
  t.redmineId ? `RM-${t.redmineId}` : t.github!.label.replace(/^[^/]+\//, '');
export const longLabel = (t: Ticket) => `${shortLabel(t)}: ${t.title}`;
export const ticketUrl = (t: Ticket) =>
  t.github ? t.github.url : `https://redmine.example.org/issues/${t.redmineId}`;
export const ticketPath = (key: string) => `/app/tickets/${key}`;

// ─── State ──────────────────────────────────────────────────────────────────

export interface Timer {
  id: string;
  key: string;
  sessionId: string;
  start: number;
  end: number | null;
  huddlePostId: string;
}

export interface Post {
  id: string;
  at: number;
  authorId: string;
  /** A teammate's own words. */
  text?: string;
  /** The timer a "Working on …" update shows. */
  timerId?: string;
}

export interface Break {
  start: number;
  end: number;
}

export interface Session {
  id: string;
  start: number;
  end: number;
  breaks: Break[];
}

export interface OpenSession {
  id: string;
  start: number;
  breaks: Break[];
  breakStart: number | null;
  pausedKeys: string[];
}

export interface TimeLog {
  /** Typed text per ticket key; parsed to minutes on save. */
  entries: Record<string, string>;
  github: Record<string, Record<string, string>>;
  savedAt: number | null;
  sentToRedmineAt: number | null;
}

/** Time sent to Redmine partway through a session: everything up to `at`. */
export interface Checkpoint {
  id: string;
  sessionId: string;
  /** The cut-off: time before it was sent; time after it is still to log. */
  at: number;
  /** Minutes sent per ticket key. */
  entries: Record<string, number>;
  sentAt: number;
}

export interface TeamState {
  /** Prototype time minus real time. */
  offset: number;
  clock: OpenSession | null;
  timers: Timer[];
  posts: Post[];
  sessions: Session[];
  /** Keyed by period id (see `Period`). */
  logs: Record<string, TimeLog>;
  checkpoints: Checkpoint[];
  /** "Send time so far" was pressed at this time and the send is being prepared. */
  draftCut: number | null;
  seq: number;
}

const nextId = (t: TeamState, prefix: string) => `${prefix}${++t.seq}`;

const TEAMMATE_POSTS: Record<TeamId, Post[]> = {
  platform: [
    {
      id: 'y1',
      at: at(8, 0) - 3 * 24 * HOUR,
      authorId: 'jordan',
      text: 'Redmine export is green again. Thanks for the quick review!',
    },
    {
      id: 'y2',
      at: at(7, 58),
      authorId: 'jordan',
      text: 'Morning! I’m reviewing the Redmine export today, ping me with questions.',
    },
  ],
  web: [
    {
      id: 'y1',
      at: at(9, 0) - 3 * 24 * HOUR,
      authorId: 'alex',
      text: 'Shipped the settings page polish. Screenshots are in the PR.',
    },
    {
      id: 'y2',
      at: at(8, 50),
      authorId: 'alex',
      text: 'Heads up: CI is slow this morning, builds take about 20 minutes.',
    },
  ],
};

export function freshTeam(team: TeamId): TeamState {
  return {
    offset: TEAMS[team].dayStart - Date.now(),
    clock: null,
    timers: [],
    posts: TEAMMATE_POSTS[team].map((p) => ({ ...p })),
    sessions: [],
    logs: {},
    checkpoints: [],
    draftCut: null,
    seq: 0,
  };
}

export const nowOf = (t: TeamState) => Date.now() + t.offset;
export const runningTimers = (t: TeamState) => t.timers.filter((x) => x.end === null);
const timerById = (t: TeamState, id: string) => t.timers.find((x) => x.id === id);

// ─── Actions (mutate a clone) ───────────────────────────────────────────────

export function clockIn(t: TeamState, now: number) {
  t.clock = { id: nextId(t, 's'), start: now, breaks: [], breakStart: null, pausedKeys: [] };
}

/**
 * Starts timers on `keys`; never stops another. Each start posts its own
 * "Working on …" update, so Huddle reads in time order.
 */
export function startTimers(t: TeamState, keys: string[], now: number) {
  if (!t.clock || t.clock.breakStart !== null) return;
  for (const key of keys) {
    if (runningTimers(t).some((x) => x.key === key)) continue; // already running: no-op
    const post: Post = { id: nextId(t, 'p'), at: now, authorId: 'me', timerId: '' };
    const timer: Timer = {
      id: nextId(t, 't'),
      key,
      sessionId: t.clock.id,
      start: now,
      end: null,
      huddlePostId: post.id,
    };
    post.timerId = timer.id;
    t.posts.push(post);
    t.timers.push(timer);
  }
}

/** Stops one ticket's timer. Returns it when the stint was short enough to ask about. */
export function stopTimer(t: TeamState, key: string, now: number): Timer | null {
  const timer = runningTimers(t).find((x) => x.key === key);
  if (!timer) return null;
  timer.end = now;
  return now - timer.start < SHORT_STINT ? timer : null;
}

/** Drops a short stint and its Huddle update. */
export function discardStint(t: TeamState, timerId: string) {
  const timer = timerById(t, timerId);
  if (!timer) return;
  t.timers = t.timers.filter((x) => x.id !== timerId);
  t.posts = t.posts.filter((p) => p.id !== timer.huddlePostId);
}

export function takeBreak(t: TeamState, now: number) {
  if (!t.clock || t.clock.breakStart !== null) return;
  const running = runningTimers(t);
  running.forEach((x) => (x.end = now));
  t.clock.pausedKeys = running.map((x) => x.key);
  t.clock.breakStart = now;
}

/** Ends the break and restarts every timer it paused, each with its own update. */
export function resume(t: TeamState, now: number) {
  if (!t.clock || t.clock.breakStart === null) return;
  t.clock.breaks.push({ start: t.clock.breakStart, end: now });
  t.clock.breakStart = null;
  const keys = t.clock.pausedKeys;
  t.clock.pausedKeys = [];
  startTimers(t, keys, now);
}

/** Clock-out (manual or automatic) stops every running timer. */
export function clockOut(t: TeamState, now: number) {
  if (!t.clock) return;
  runningTimers(t).forEach((x) => (x.end = now));
  const breaks = [...t.clock.breaks];
  if (t.clock.breakStart !== null) breaks.push({ start: t.clock.breakStart, end: now });
  t.sessions.push({ id: t.clock.id, start: t.clock.start, end: now, breaks });
  t.clock = null;
  // A send still being prepared is dropped: the clock-out log covers its time.
  if (t.draftCut !== null) delete t.logs[`draft@${t.draftCut}`];
  t.draftCut = null;
}

/** "Send time so far": freezes the cut-off at now. Timers and the clock keep running. */
export function startDraft(t: TeamState, now: number) {
  if (t.clock && t.clock.breakStart === null) t.draftCut = now;
}

export function cancelDraft(t: TeamState) {
  if (t.draftCut !== null) delete t.logs[`draft@${t.draftCut}`];
  t.draftCut = null;
}

/** Records a send. A mid-session send becomes a checkpoint the next period starts from. */
export function sendPeriod(t: TeamState, p: Period, entries: Record<string, number>, now: number) {
  const log = t.logs[p.id];
  if (log) log.savedAt = log.sentToRedmineAt = now;
  if (p.final) return;
  t.checkpoints.push({
    id: nextId(t, 'c'),
    sessionId: p.sessionId,
    at: p.end,
    entries,
    sentAt: now,
  });
  delete t.logs[p.id];
  t.draftCut = null;
}

// ─── Read-time values ───────────────────────────────────────────────────────

/**
 * A stretch of one session that is logged in one go: from the session's start
 * or its last mid-session send, to clock-out (`final`) or to the moment "Send
 * time so far" was pressed.
 */
export interface Period {
  id: string;
  sessionId: string;
  sessionStart: number;
  start: number;
  end: number;
  breaks: Break[];
  final: boolean;
}

/** Time from `from` to `to`, less the meal breaks inside it, in ms. */
function workedMs(from: number, to: number, breaks: Break[]) {
  const meals = breaks
    .filter((b) => b.end - b.start >= MEAL_BREAK)
    .reduce((a, b) => a + Math.max(0, Math.min(b.end, to) - Math.max(b.start, from)), 0);
  return Math.max(0, to - from - meals);
}

const sessionCheckpoints = (t: TeamState, sessionId: string) =>
  t.checkpoints.filter((c) => c.sessionId === sessionId).sort((a, b) => a.at - b.at);

/** Where the next period of a session starts: its last mid-session send, else its start. */
const periodStart = (t: TeamState, sessionId: string, sessionStart: number) =>
  sessionCheckpoints(t, sessionId).at(-1)?.at ?? sessionStart;

/** The rest of an ended session, from its last send to clock-out. */
export function finalPeriod(t: TeamState, s: Session): Period {
  return {
    id: s.id,
    sessionId: s.id,
    sessionStart: s.start,
    start: periodStart(t, s.id, s.start),
    end: s.end,
    breaks: s.breaks,
    final: true,
  };
}

/** The send being prepared mid-session, if any. */
export function draftPeriod(t: TeamState): Period | null {
  const c = t.clock;
  if (!c || t.draftCut === null) return null;
  return {
    id: `draft@${t.draftCut}`,
    sessionId: c.id,
    sessionStart: c.start,
    start: periodStart(t, c.id, c.start),
    end: t.draftCut,
    breaks: c.breaks,
    final: false,
  };
}

/** The open session as it stands now, for "Send time so far". */
export function openPeriod(t: TeamState, now: number): Period | null {
  const c = t.clock;
  if (!c) return null;
  return {
    id: 'open',
    sessionId: c.id,
    sessionStart: c.start,
    start: periodStart(t, c.id, c.start),
    end: now,
    breaks: c.breaks,
    final: false,
  };
}

// Mirror the server's wholeMinutes for both the displayed duration and
// the budget. No work is zero. Any positive duration counts at least once.
const wholeMinutes = (ms: number) => (ms <= 0 ? 0 : Math.max(1, Math.round(ms / MIN)));
export const periodWorked = (p: Period) => wholeMinutes(workedMs(p.start, p.end, p.breaks));
export const sessionWorked = (p: Period) => wholeMinutes(workedMs(p.sessionStart, p.end, p.breaks));

/** Redmine rounds up to the org's step; GitHub keeps it exact. */
export function roundUp(team: TeamId, worked: number) {
  const step = TEAMS[team].roundStep;
  return step ? Math.ceil(worked / step) * step : worked;
}

/** Minutes already sent from this session before the period. */
export const sentBefore = (t: TeamState, p: Period) =>
  sessionCheckpoints(t, p.sessionId)
    .filter((c) => c.at <= p.start)
    .reduce((a, c) => a + Object.values(c.entries).reduce((x, m) => x + m, 0), 0);

/**
 * The minutes a period shares out. The session's running total is rounded,
 * and what was already sent comes off it, so however often time is sent the
 * session never logs more than one step above what was worked.
 */
export const budgetMinutes = (team: TeamId, t: TeamState, p: Period) =>
  Math.max(0, roundUp(team, sessionWorked(p)) - sentBefore(t, p));

/** Earlier sends of this session, oldest first. */
export const earlierSends = (t: TeamState, p: Period) =>
  sessionCheckpoints(t, p.sessionId).filter((c) => c.at <= p.start);

/** Minutes of a ticket already sent from this session. */
export const ticketSent = (t: TeamState, sessionId: string, key: string) =>
  sessionCheckpoints(t, sessionId).reduce((a, c) => a + (c.entries[key] ?? 0), 0);

/** Equal shares, the leftover minutes going to the first tickets. */
export function evenSplit(total: number, n: number) {
  const base = Math.floor(total / n);
  return Array.from({ length: n }, (_, i) => base + (i < total - base * n ? 1 : 0));
}

/**
 * Sets one ticket's minutes from its slider and shares the rest of `total`
 * across the others in proportion to what they had (equally if they had
 * none), in whole minutes, so the tickets always add up to `total`.
 */
export function rebalance(
  current: number[],
  index: number,
  value: number,
  total: number,
): number[] {
  if (current.length < 2) return [total];
  const own = Math.max(0, Math.min(total, Math.round(value)));
  const rest = total - own;
  const othersSum = current.reduce((a, m, i) => (i === index ? a : a + Math.max(0, m)), 0);
  const share = current.map((m, i) =>
    i === index
      ? 0
      : othersSum > 0
        ? (Math.max(0, m) / othersSum) * rest
        : rest / (current.length - 1),
  );
  const out = share.map(Math.floor);
  // Hand out the leftover minutes to the largest fractions (largest remainder).
  let left = rest - out.reduce((a, m) => a + m, 0);
  share
    .map((s, i) => ({ i, frac: s - Math.floor(s) }))
    .filter(({ i }) => i !== index)
    .sort((a, b) => b.frac - a.frac)
    .forEach(({ i }) => left-- > 0 && out[i]++);
  out[index] = own;
  return out;
}

const inPeriod = (p: Period) => (x: Timer) =>
  x.sessionId === p.sessionId && x.start < p.end && (x.end ?? Infinity) > p.start;

/** Tickets whose timers ran in the period, in the order first worked. */
export function periodTickets(t: TeamState, p: Period) {
  return [
    ...new Set(
      t.timers
        .filter(inPeriod(p))
        .sort((a, b) => a.start - b.start)
        .map((x) => x.key),
    ),
  ];
}

/** A ticket's own timer time inside the period (overlap and all). */
export function periodTicketTime(t: TeamState, p: Period, key: string) {
  return t.timers
    .filter((x) => x.key === key && inPeriod(p)(x))
    .reduce((a, x) => a + Math.min(x.end ?? p.end, p.end) - Math.max(x.start, p.start), 0);
}

/** A ticket's own timer time in a session (overlap and all). */
export function ticketTime(
  t: TeamState,
  sessionId: string,
  key: string,
  now: number,
  before?: number,
) {
  return t.timers
    .filter(
      (x) =>
        x.sessionId === sessionId && x.key === key && (before === undefined || x.start < before),
    )
    .reduce((a, x) => a + ((x.end ?? now) - x.start), 0);
}

/** The clock-out log: the latest ended session with tickets left to log. */
export const logPeriod = (t: TeamState) =>
  [...t.sessions]
    .reverse()
    .map((s) => finalPeriod(t, s))
    .find((p) => periodTickets(t, p).length > 0) ?? null;

export function defaultLog(t: TeamState, team: TeamId, p: Period): TimeLog {
  const keys = periodTickets(t, p);
  const split = evenSplit(budgetMinutes(team, t, p), keys.length);
  return {
    entries: Object.fromEntries(keys.map((k, i) => [k, hmm(split[i])])),
    github: {},
    savedAt: null,
    sentToRedmineAt: null,
  };
}

const hmm = (min: number) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;

/** `1:30`, `1.5`, `90m`, `1h 30m`, `2h` → minutes; '' → null; anything else → NaN. */
export function parseDuration(input: string): number | null {
  const s = input.trim().toLowerCase();
  if (!s) return null;
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d+):([0-5]\d)$/))) return +m[1] * 60 + +m[2];
  if ((m = s.match(/^(\d+(?:\.\d+)?)$/))) return Math.round(+m[1] * 60);
  if ((m = s.match(/^(\d+)\s*m$/))) return +m[1];
  if ((m = s.match(/^(\d+(?:\.\d+)?)\s*h(?:\s*(\d+)\s*m)?$/)))
    return Math.round(+m[1] * 60) + (m[2] ? +m[2] : 0);
  return NaN;
}

// ─── Demo: a finished day ───────────────────────────────────────────────────

export function finishedDay(team: TeamId): TeamState {
  const t = freshTeam(team);
  const sid = nextId(t, 's');
  // Each stint posted its own "Working on …" update when it started.
  const stint = (key: string, from: number, to: number) => {
    const id = nextId(t, 't');
    const postId = nextId(t, 'p');
    t.timers.push({ id, key, sessionId: sid, start: from, end: to, huddlePostId: postId });
    t.posts.push({ id: postId, at: from, authorId: 'me', timerId: id });
  };
  if (team === 'platform') {
    // 8:12–4:47 with a 30-minute lunch → 8h 5m worked → 8:15 at 15-minute steps.
    stint('rm4512', at(8, 20), at(12, 0));
    stint('rm4520', at(8, 40), at(12, 0));
    stint('rm4512', at(12, 30), at(16, 0));
    stint('rm4520', at(12, 30), at(16, 10));
    stint('rm4513', at(13, 0), at(15, 35));
    t.sessions.push({
      id: sid,
      start: at(8, 12),
      end: at(16, 47),
      breaks: [{ start: at(12, 0), end: at(12, 30) }],
    });
    // Sent the morning at lunch: 3h 48m worked → 4:00 on the running total.
    t.checkpoints.push({
      id: nextId(t, 'c'),
      sessionId: sid,
      at: at(12, 0),
      entries: { rm4512: 120, rm4520: 120 },
      sentAt: at(12, 0),
    });
    t.offset = at(16, 47) - Date.now();
  } else {
    // 9:00–5:20 with a 20-minute lunch → 8h 0m worked, exact.
    stint('gh990', at(9, 5), at(12, 0));
    stint('gh991', at(9, 30), at(12, 0));
    stint('gh990', at(12, 20), at(14, 0));
    stint('gh991', at(12, 20), at(17, 0));
    stint('gh612', at(13, 0), at(16, 30));
    t.sessions.push({
      id: sid,
      start: at(9, 0),
      end: at(17, 20),
      breaks: [{ start: at(12, 0), end: at(12, 20) }],
    });
    t.offset = at(17, 20) - Date.now();
  }
  return t;
}
