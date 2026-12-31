/**
 * Huddle conversation topics (#866) — the rules, with no Meteor or database.
 *
 * A conversation is a stable record a post points at (`huddlePosts.conversationId`):
 *   - `workday`: opened when a team starts its huddle, closed when the next one
 *     starts. Open to the whole team. Its name is its `dateKey`.
 *   - `group`:   a named team conversation with a fixed member list.
 *   - `direct`:  two people. Each sees the other's name.
 * Anyone can also give a conversation a personal name that only they see.
 */

/** A plain calendar date, e.g. "2026-11-12" — the same shape as a post's `postDate`. */
export const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Longest shared or personal name, in characters. */
export const LABEL_MAX = 80;

/** Whether `userId` is on `team`, as a member or an admin. */
export function isTeamMember(team, userId) {
  if (!team || !userId) return false;
  return (team.members ?? []).includes(userId) || (team.admins ?? []).includes(userId);
}

/** Organization roles that run every team they are on (#957). */
const TEAM_RUNNING_ORG_ROLES = new Set(['owner', 'admin']);

/**
 * Whether `userId` runs `team` (#957): may start its standup and rename its
 * conversations. A team admin, an owner or admin of its organization who is
 * on the team, or any member of a team that has no admins.
 *
 * @param {object} team
 * @param {string} userId
 * @param {string} orgRole  the caller's role in the team's organization
 */
export function runsTeam(team, userId, orgRole) {
  if (!isTeamMember(team, userId)) return false;
  const admins = team.admins ?? [];
  return admins.includes(userId) || TEAM_RUNNING_ORG_ROLES.has(orgRole) || admins.length === 0;
}

/**
 * How long a just-started standup absorbs another start (#957): two admins
 * pressing Start together get one standup, not two empty ones.
 */
export const RESTART_GUARD_MS = 60_000;

/** A manual or scheduled start absorbs another press, unlike a first clock-in. */
export function isFreshStart(workday, now) {
  if (!workday?.startedAt || (!workday.startedBy && !workday.scheduled)) return false;
  return now.getTime() - new Date(workday.startedAt).getTime() < RESTART_GUARD_MS;
}

/**
 * How long the person who started a standup, team conversation or direct
 * conversation by hand may undo it (#967). The server also allows
 * UNDO_GRACE_MS for a slow network, and holds the standup announcement for
 * both, so an undone standup is never announced.
 */
export const UNDO_WINDOW_MS = 15_000;
export const UNDO_GRACE_MS = 5_000;

/** Who started `conversation` by hand: a standup's starter, else its creator. */
export function startedBy(conversation) {
  return (conversation.kind === 'workday' ? conversation.startedBy : conversation.createdBy) ?? null;
}

/** Whether `conversation` was started less than the undo window (and grace) before `now`. */
export function withinUndoWindow(conversation, now) {
  const startedAt = conversation.kind === 'workday' ? conversation.startedAt : conversation.createdAt;
  const at = startedAt ? new Date(startedAt).getTime() : Number.NaN;
  return Number.isFinite(at) && now.getTime() - at <= UNDO_WINDOW_MS + UNDO_GRACE_MS;
}

/**
 * The key that makes a pair's direct conversation unique within a team: the
 * team id and both user ids, sorted, so Cindy→Bob and Bob→Cindy land on the
 * same key while the same two people get one conversation per team.
 */
export function directKey(teamId, userA, userB) {
  if (!teamId || !userA || !userB || userA === userB) {
    throw new Error('A direct conversation needs a team and two different people');
  }
  return [String(teamId), ...[String(userA), String(userB)].sort()].join(':');
}

/** Whether new posts may go into `conversation`. Only a workday ever closes. */
export function isOpen(conversation) {
  if (!conversation) return false;
  return conversation.kind !== 'workday' || !conversation.closedAt;
}

/**
 * Whether new posts may go into `conversation` now: an open one, or a closed
 * workday that closed no more than `windowHours` ago (the team's setting, so a
 * follow-up to yesterday's stand-up still has somewhere to go).
 */
export function acceptsPosts(conversation, { windowHours, now = new Date() } = {}) {
  if (!conversation) return false;
  if (isOpen(conversation)) return true;
  const closedAt = conversation.closedAt ? new Date(conversation.closedAt).getTime() : Number.NaN;
  return Number.isFinite(closedAt) && now.getTime() - closedAt <= windowHours * 3_600_000;
}

/**
 * Whether `userId` may see `conversation`: they must be on its team, and for a
 * group or direct conversation also one of its members. A personal name never
 * changes this.
 */
export function canSee(conversation, userId, team) {
  if (!conversation || !isTeamMember(team, userId)) return false;
  if (String(conversation.teamId) !== String(team._id)) return false;
  if (conversation.kind === 'workday') return true;
  return (conversation.memberIds ?? []).includes(userId);
}

/**
 * A name as typed, trimmed and checked. `{ label }` when usable; `{ label: null }`
 * for an empty name (which clears a personal name); `{ error }` otherwise.
 */
export function cleanLabel(label) {
  if (label === null || label === undefined) return { label: null };
  if (typeof label !== 'string') return { error: 'A name must be text' };
  const trimmed = label.trim();
  if (!trimmed) return { label: null };
  if (trimmed.length > LABEL_MAX) return { error: `A name can be at most ${LABEL_MAX} characters` };
  return { label: trimmed };
}

/**
 * The name `viewerId` sees for `conversation`: their personal name, else the
 * shared name (group), else the other person's name (direct). A workday has
 * no stored name — null here, and the client formats its `dateKey`.
 *
 * @param {object} conversation
 * @param {string} viewerId
 * @param {{ personalLabel?: string | null, nameOf?: (userId: string) => string | null }} [context]
 */
export function displayLabel(conversation, viewerId, { personalLabel = null, nameOf = () => null } = {}) {
  if (personalLabel) return personalLabel;
  if (conversation.kind === 'group') return conversation.label ?? null;
  if (conversation.kind === 'direct') {
    const other = (conversation.memberIds ?? []).find((id) => id !== viewerId);
    return other ? nameOf(other) : null;
  }
  return null;
}

// ─── Who may see a post (#866 R21) ─────────────────────────────────────────
//
// A post in a team or direct conversation carries that conversation's members
// as `audienceIds`. Members are fixed when the conversation is made, so the
// copy never goes stale, and every read filters on the post itself: a
// conversation created after a page loaded can't slip past a list worked out
// when it loaded. Workday posts carry no `audienceIds`: the whole team sees them.

/** The `audienceIds` a post in `conversation` carries, or null for a team-wide workday. */
export function audienceOf(conversation) {
  if (!conversation || conversation.kind === 'workday') return null;
  return [...(conversation.memberIds ?? [])];
}

/** Whether `post` is private to people other than `userId`. */
export function isOutsideAudience(post, userId) {
  return Array.isArray(post?.audienceIds) && !post.audienceIds.includes(userId);
}

/** Mongo filter: posts `userId` is in the audience of — the query form of `isOutsideAudience`. */
export function audienceFilter(userId) {
  return { $or: [{ audienceIds: { $exists: false } }, { audienceIds: userId }] };
}

/**
 * `team` narrowed to the people a post with `audienceIds` reaches, for
 * notification fan-out: followers, @team / @here and @mentions all draw on
 * the team's members, so narrowing them once covers every kind.
 */
export function teamForAudience(team, audienceIds) {
  if (!Array.isArray(audienceIds)) return team;
  const inAudience = (id) => audienceIds.includes(String(id));
  return {
    ...team,
    members: (team.members ?? []).filter(inAudience),
    admins: (team.admins ?? []).filter(inAudience),
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Why `dateKey` can't start a huddle, or null if it can. It is the starter's
 * local date, so it must be a real YYYY-MM-DD within a day of the server's UTC
 * date (every time zone is), and not earlier than the open workday's — a
 * device with the wrong date must not close today's workday (#866 R9).
 *
 * @param {unknown} dateKey
 * @param {string | null} openDateKey  the open workday's date, if one is open
 * @param {Date} now
 */
export function checkStartDateKey(dateKey, openDateKey, now) {
  if (typeof dateKey !== 'string' || !DATE_KEY_RE.test(dateKey)) {
    return 'dateKey must be a YYYY-MM-DD date';
  }
  const ms = Date.parse(`${dateKey}T00:00:00Z`);
  if (Number.isNaN(ms) || utcDateKey(ms) !== dateKey) return 'dateKey is not a real date';
  const today = Date.parse(`${utcDateKey(now)}T00:00:00Z`);
  if (Math.abs(ms - today) > DAY_MS) return "dateKey must be within a day of today's date";
  if (openDateKey && dateKey < openDateKey) {
    return 'dateKey is earlier than the standup already open';
  }
  return null;
}

/** "2026-11-12" for `date`, in UTC — the server has no team timezone to use. */
export function utcDateKey(date) {
  return new Date(date).toISOString().slice(0, 10);
}

/**
 * The calendar day an existing post belongs to, for mapping old posts onto
 * workdays: the UTC day a scheduled post was delivered (it keeps the `postDate`
 * it was scheduled with), else its `postDate` (the sender's local date), else
 * the UTC date it went out. Mirrors the client's `getPostDateKey`, minus the
 * local timezone the server doesn't know.
 */
export function legacyDateKeyFor(post) {
  if (post.deliverAt && post.deliveredAt) return utcDateKey(post.deliveredAt);
  if (typeof post.postDate === 'string' && DATE_KEY_RE.test(post.postDate)) return post.postDate;
  return utcDateKey(post.deliveredAt ?? post.createdAt);
}

/**
 * When an existing post became visible: its delivery for a scheduled post
 * (written long before it was delivered), else when it was written. A legacy
 * workday closes at the latest of these, so a month-old scheduled post can't
 * make yesterday's day look closed a month ago.
 */
export function visibleAtOf(post) {
  return post.deliveredAt ?? post.createdAt;
}
