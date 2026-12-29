import { Meteor } from 'meteor/meteor';
import { rawDb, isValidId } from './collections';
import { requireIdentity } from './auth-bridge';
import { requireProfileAccess } from './profile-access';
import { resolveSince } from './huddle-window-core';
import { priorSeconds } from './timer-updates-core';
import { optionalRedmineBaseUrl } from './redmine-client';
import { hostOf, ticketIdsForTeams } from './ticket-ids';
import { huddleTicketLabel, ticketName } from './ticket-label';
import {
  discardMedia,
  discardUnusedMedia,
  isUploadInUse,
  keepReferencedUploads,
  keepReferencedVideos,
  removeMediaFile,
} from './uploads';
import { removeVideoArtifacts } from './pulsevault';
import { uploadUrlsIn } from './media-library-core';
import { discardUnreferencedInlineImages, externalizeInlineImages } from './inline-images';
import {
  editUpdate,
  parseReviewedEdits,
  postVersion,
  reconfirmUpdate,
  reconfirmationOut,
  revisionsOut,
} from './post-revisions-core';
import { createNotification } from './notify-core';
import { GROUP_MENTIONS, deliverScheduledPost, huddlePostUrl, notifyPostRecipients } from './huddle-delivery';
import {
  isAwaitingDelivery,
  isHiddenFrom,
  isOutsideWindow,
  inWindowOrPending,
  parseSchedule,
  visibleTo,
} from './huddle-schedule-core';
import { cancelPostDelivery, scheduleMentionRetry, schedulePostDelivery } from './agenda';
import { videoIdOf, videoNamesFor } from './video-names.js';
import { captionsUrlOf } from './pulse-captions-core.js';
import { publicVideoMarks } from './pulse-clock-core.js';
import {
  AttachmentError,
  cleanPostAttachments,
  dueDiscards,
  keepForPost,
  sweepDiscardedUploads,
} from './post-attachments-core.js';
import { BSON, ObjectId } from 'mongodb';
import { conversationExists, resolvePostConversation } from './conversations';
import { audienceFilter, audienceOf, isOpen, isOutsideAudience } from './conversations-core';

// Where a clock session's post is found lives with the clock (clock-core), so
// the Agenda jobs can use it without importing this module.
import { SESSION_POST_FILTER, SESSION_POST_SORT } from './clock-core';
import { pendingPostTime } from './clock-time-core.js';
import { settleSessionPost } from './session-post-settle';

const METEOR_BASE_URL = process.env.ROOT_URL?.replace(/\/$/, '') ?? 'http://localhost:3100';

// Safe ObjectId conversion — only converts 24-char hex strings
function toId(id) {
  return /^[a-f0-9]{24}$/i.test(id) ? new ObjectId(id) : id;
}

// postDate is a plain calendar date string (client-local), e.g. "2026-07-22"
export const POST_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Drafts (status: 'draft') can no longer be created, but rows saved before
// they were removed still exist — keep them out of every feed. Absent status =
// published (legacy posts included).
const PUBLISHED = { status: { $ne: 'draft' } };

// Every feed read is `teamId`/`userId` + a createdAt window, newest first.
Meteor.startup(async () => {
  try {
    const posts = rawDb().collection('huddlePosts');
    await posts.createIndex({ teamId: 1, createdAt: -1 });
    await posts.createIndex({ userId: 1, createdAt: -1, _id: -1 });
    await posts.createIndex(
      { clockEventId: 1, createdAt: 1, _id: 1 },
      { partialFilterExpression: { clockEventId: { $exists: true } } },
    );
    await rawDb().collection('teams').createIndex({ members: 1 });
    // agenda.js's overdue-delivery sweep: undelivered posts by due time.
    await posts.createIndex(
      { deliveredAt: 1, deliverAt: 1 },
      { partialFilterExpression: { deliverAt: { $exists: true } } }
    );
    // A "Working on …" update's timer, looked up by the post (postTimer).
    await rawDb()
      .collection('timers')
      .createIndex({ huddlePostId: 1 }, { partialFilterExpression: { huddlePostId: { $exists: true } } });
  } catch (error) {
    console.error('[huddle] failed to create feed indexes:', error);
  }
  try {
    // sweepUnusedUploads: only the few uploads marked to go.
    await rawDb().collection('mediaitems').createIndex({ discardAt: 1 }, { sparse: true });
  } catch (error) {
    console.error('[huddle] failed to create the upload discard index:', error);
  }
  try {
    // media.list's gallery cursor: one owner's uploads, newest id first.
    await rawDb().collection('mediaitems').createIndex({ userId: 1, _id: -1 });
  } catch (error) {
    console.error('[huddle] failed to create the media library index:', error);
  }
  Meteor.setInterval(() => {
    sweepUnusedUploads().catch((err) => console.error('[huddle] failed to sweep unused uploads:', err));
  }, DISCARD_SWEEP_INTERVAL_MS);
  // #723: posts used to link one `ticketId`; move it into the `ticketIds` list.
  try {
    await rawDb().collection('huddlePosts').updateMany({ ticketId: { $exists: true } }, [
      {
        $set: {
          ticketIds: {
            $cond: [{ $eq: [{ $type: '$ticketId' }, 'string'] }, ['$ticketId'], []],
          },
        },
      },
      { $unset: 'ticketId' },
    ]);
  } catch (error) {
    console.error('[huddle] failed to migrate ticketId to ticketIds:', error);
  }
});

/**
 * The deduped ticket list a write sends — `ticketIds`, or an older client's
 * single `ticketId` as a one-item list. `undefined` when neither is sent.
 */
function resolveTicketIds({ ticketIds, ticketId }) {
  if (ticketIds !== undefined) {
    if (!Array.isArray(ticketIds) || ticketIds.some((id) => typeof id !== 'string' || !id)) {
      throw new Meteor.Error('bad-request', 'ticketIds must be an array of ticket ids');
    }
    return [...new Set(ticketIds)];
  }
  if (ticketId !== undefined) return ticketId ? [ticketId] : [];
  return undefined;
}

/** Throws unless every ticket in `ticketIds` exists in `teamId`. */
async function requireTeamTickets(ticketIds, teamId) {
  if (!ticketIds?.length) return;
  const tickets = await rawDb()
    .collection('tickets')
    .find({ _id: { $in: ticketIds.map(toId) } }, { projection: { teamId: 1 } })
    .toArray();
  if (tickets.length !== ticketIds.length) {
    throw new Meteor.Error('not-found', 'Ticket not found');
  }
  if (tickets.some((ticket) => ticket.teamId !== teamId)) {
    throw new Meteor.Error('bad-request', 'Ticket does not belong to this team');
  }
}

/**
 * `{ id, title, label }` for each of a post's tickets, given a lookup from
 * `fetchPostTickets`. A deleted ticket has no title. `label` is how the feed
 * names it (ticket-label.js, #788): `TH-7: Fix login`, or `RMX-656` alone.
 */
function toPostTickets(post, ticketsById) {
  return (post.ticketIds ?? []).map((id) => {
    const found = ticketsById.get(String(id));
    return { id, title: found?.title ?? null, label: found?.label ?? null };
  });
}

async function fetchPostTickets(ticketIds) {
  if (!ticketIds.length) return new Map();
  const tickets = await rawDb()
    .collection('tickets')
    .find(
      { _id: { $in: ticketIds.map(toId) } },
      { projection: { teamId: 1, title: 1, number: 1, github: 1, linkIsIssue: 1, linkedIssue: 1 } },
    )
    .toArray();
  const idsByTeam = await ticketIdsForTeams(
    rawDb(),
    tickets.map((t) => t.teamId),
  );
  const redmineHost = hostOf(optionalRedmineBaseUrl());
  return new Map(
    tickets.map((t) => [
      String(t._id),
      {
        title: t.title,
        label: ticketName(huddleTicketLabel(t, idsByTeam.get(String(t.teamId)), redmineHost)),
      },
    ]),
  );
}

/** The window start for a feed read, or a bad-request when `since` isn't a date. */
function requireSince(since) {
  const sinceDate = resolveSince(since);
  if (!sinceDate) throw new Meteor.Error('bad-request', 'since must be an ISO date string');
  return sinceDate;
}

// Older replies can lack sessionUpdate. A session's plan is its first eligible
// post among the ones `visible` allows, wherever that post sits in the feed.
async function sessionPlanPostIds(visible, sessions) {
  if (!sessions.length) return new Set();
  const plans = await rawDb().collection('huddlePosts').aggregate([
    { $match: { ...visible, ...SESSION_POST_FILTER, clockEventId: { $in: sessions } } },
    { $sort: { clockEventId: 1, createdAt: 1, _id: 1 } },
    {
      $group: {
        _id: { team: { $toString: '$teamId' }, session: '$clockEventId' },
        postId: { $first: '$_id' },
      },
    },
  ]).toArray();
  return new Set(plans.map((plan) => String(plan.postId)));
}

// A profile can span several teams and years. Page by creation time with the
// post id breaking ties, preserving BSON types across the REST boundary.
function profileCursorFilter(cursor) {
  if (cursor === undefined) return {};
  if (typeof cursor === 'string' && cursor.length <= 512) {
    try {
      const { createdAt, _id } = BSON.EJSON.parse(cursor);
      if (createdAt instanceof Date && Number.isFinite(createdAt.getTime()) &&
          (_id instanceof ObjectId || typeof _id === 'string')) {
        // An expression compares string and ObjectId keys in BSON sort order,
        // including when older posts used a different id type on the same date.
        return { $or: [
          { createdAt: { $lt: createdAt } },
          { createdAt, $expr: { $lt: ['$_id', { $literal: _id }] } },
        ] };
      }
    } catch {
      // A malformed cursor gets the same client error over REST and DDP.
    }
  }
  throw new Meteor.Error('bad-request', 'Invalid profile posts cursor');
}

/** Whether `filter` matches any post created before the window — i.e. there is more to load. */
async function hasPostsBefore(filter, sinceDate) {
  const older = await rawDb()
    .collection('huddlePosts')
    .findOne({ ...filter, createdAt: { $lt: sinceDate } }, { projection: { _id: 1 } });
  return older !== null;
}

// Permission helpers
/** `@team` / `@here` on a post (#784): validated, deduped, never user ids. */
function validGroupMentions(groupMentions) {
  if (groupMentions === undefined || groupMentions === null) return [];
  if (!Array.isArray(groupMentions) || groupMentions.some((g) => !GROUP_MENTIONS.includes(g))) {
    throw new Meteor.Error('bad-request', `groupMentions must be a list of: ${GROUP_MENTIONS.join(', ')}`);
  }
  return [...new Set(groupMentions)];
}

async function getTeam(teamId) {
  // Try plain string first (Meteor-created teams)
  let team = await rawDb().collection('teams').findOne({ _id: teamId });
  if (team) return team;
  // Fall back to ObjectId (legacy Fastify-created teams)
  if (/^[a-f0-9]{24}$/i.test(teamId)) {
    team = await rawDb().collection('teams').findOne({ _id: new ObjectId(teamId) });
  }
  return team ?? null;
}

async function getOrgRole(userId, team) {
  if (!team.orgId) return 'member';
  const membership = await rawDb().collection('orgMembers').findOne({ orgId: team.orgId, userId });
  return membership?.role ?? 'member';
}

async function canModifyPost(userId, post, team) {
  const isAuthor = post.userId === userId;
  const isTeamAdmin = (team.admins ?? []).includes(userId);
  const orgRole = await getOrgRole(userId, team);
  const isOrgOwner = orgRole === 'owner';
  return isAuthor || isTeamAdmin || isOrgOwner;
}

// Enrichment helpers
function toUserInfo(user) {
  const userName = user?.profile?.name ?? 'Unknown User';
  const words = userName.trim().split(/\s+/);
  const userInitials = words.length >= 2
    ? (words[0][0] + words[words.length - 1][0]).toUpperCase()
    : userName.substring(0, 2).toUpperCase();

  return { userName, userInitials };
}

async function getUserInfo(userId) {
  // Query Meteor users collection
  const user = await rawDb().collection('users').findOne({ _id: String(userId) });
  return toUserInfo(user);
}

async function enrichPost(post) {
  // `authorInfo` / `tickets` are pre-filled by attachEnrichment for list
  // call sites; single-post call sites fall back to their own lookups.
  const { userName, userInitials } = post.authorInfo ?? (await getUserInfo(post.userId));

  const tickets =
    post.tickets ?? toPostTickets(post, await fetchPostTickets(post.ticketIds ?? []));

  const id = post._id?.toHexString ? post._id.toHexString() : String(post._id);

  // Clock-in/out times are read off the linked ClockEvent rather than copied
  // onto the post, so the session stays the single source of truth. Scoped to
  // the post's own author/team — clockEventId is client-supplied on write, so
  // an unscoped `_id`-only lookup would let a spoofed id expose another
  // user's or team's session times through this team's feed. `attachSessions`
  // pre-populates `post.session` for batch call sites; this falls back to a
  // single scoped lookup when it hasn't (single-post call sites).
  const session =
    post.session !== undefined
      ? post.session
      : post.clockEventId
        ? await fetchOwnedSession(post)
        : undefined;

  // A video's name is its media item's (video-names.js), shown on its card
  // here as everywhere else. A feed looked them all up at once
  // (attachEnrichment); a single post looks up its own, none without a video.
  const videoNames = post.videoNames ?? (await videoFactsFor(postVideoIds(post)));

  // The timer a "Working on …" update started (attachTimers).
  const timer = post.timer !== undefined ? post.timer : (await attachTimers([post]))[0].timer;

  return {
    id,
    teamId: post.teamId,
    userId: post.userId,
    userName,
    userInitials,
    content: post.content ?? { text: '', mentions: [] },
    tickets,
    attachments: (post.attachments ?? []).map((att) => ({
      ...att,
      // Its name, and who may rename it: the video's owner, not necessarily
      // whoever posted it (a post can carry a ticket's videos). A video from
      // before every video had a media item is owned by whoever PulseVault
      // says uploaded it (videoNamesFor); null when it doesn't know.
      ...(att.type === 'video'
        ? (() => {
            const video = videoNames.get(videoIdOf(att.url));
            return {
              name: video?.name ?? null,
              ownerId: video?.ownerId ?? null,
              captionsUrl: att.captionsUrl ?? video?.captionsUrl ?? null,
            };
          })()
        : {}),
      url: att.url && /^https?:\/\//i.test(att.url)
        ? att.url
        : `${METEOR_BASE_URL}${att.url?.startsWith('/') ? '' : '/'}${att.url ?? ''}`,
      thumbnailUrl: att.thumbnailUrl
        ? (/^https?:\/\//i.test(att.thumbnailUrl)
            ? att.thumbnailUrl
            : `${METEOR_BASE_URL}${att.thumbnailUrl.startsWith('/') ? '' : '/'}${att.thumbnailUrl}`)
        : undefined,
    })),
    likes: post.likes ?? [],
    commentCount: post.commentCount ?? 0,
    status: post.status ?? undefined,
    postDate: post.postDate ?? undefined,
    conversationId: post.conversationId ?? undefined,
    clockEventId: post.clockEventId ?? undefined,
    // Always a boolean: a live `changed` that left it out would keep a promoted
    // plan's stale `true` in the client cache, which merges fields.
    sessionUpdate: post.sessionUpdate === true,
    // Pulse clock videos on their way to this post, or that won't come (pulse-clock.js).
    pendingVideos: publicVideoMarks(post.pendingVideos),
    missingVideos: publicVideoMarks(post.missingVideos),
    session,
    // Always present: a live `changed` that left it out would keep a stale
    // running timer in the client cache, which merges fields.
    timer,
    wrapUpAt: post.wrapUpAt instanceof Date
      ? post.wrapUpAt.toISOString()
      : (post.wrapUpAt ? String(post.wrapUpAt) : null),
    deliverAt: post.deliverAt ? new Date(post.deliverAt).toISOString() : undefined,
    deliveredAt: post.deliveredAt ? new Date(post.deliveredAt).toISOString() : undefined,
    scheduleVersion: post.scheduleVersion ?? 0,
    // Earlier wording and the author's confirmations after others' edits.
    revisions: revisionsOut(post),
    reconfirmation: reconfirmationOut(post),
    createdAt: post.createdAt instanceof Date ? post.createdAt.toISOString() : String(post.createdAt),
    updatedAt: post.updatedAt instanceof Date ? post.updatedAt.toISOString() : String(post.updatedAt ?? post.createdAt),
  };
}

function toSessionShape(event) {
  const rawEnd = event.endTime;
  return {
    startTime: typeof event.startTime === 'number' ? event.startTime : 0,
    endTime: rawEnd instanceof Date ? rawEnd.getTime() : typeof rawEnd === 'number' ? rawEnd : null,
  };
}

/** Single-post session lookup, scoped to the post's own author/team. */
async function fetchOwnedSession(post) {
  const event = await rawDb()
    .collection('clockevents')
    .findOne(
      { _id: toId(post.clockEventId), userId: post.userId, teamId: post.teamId },
      { projection: { startTime: 1, endTime: 1 } },
    );
  return event ? toSessionShape(event) : undefined;
}

/**
 * Batch session lookup for a list of posts — one `$in` query instead of one
 * per post, since `huddlePosts.byTeam` and `huddle.getPosts` enrich an
 * unbounded team feed. Mutates each post with a `session` property that
 * `enrichPost` then just passes through.
 */
async function attachSessions(posts) {
  const withSession = posts.filter((p) => p.clockEventId);
  if (!withSession.length) return posts;
  const ids = withSession.map((p) => toId(p.clockEventId));
  const events = await rawDb()
    .collection('clockevents')
    .find({ _id: { $in: ids } }, { projection: { userId: 1, teamId: 1, startTime: 1, endTime: 1 } })
    .toArray();
  const eventsById = new Map(events.map((e) => [String(e._id), e]));
  for (const post of withSession) {
    const event = eventsById.get(String(toId(post.clockEventId)));
    // Same ownership scoping as the single-post path — a match on _id alone
    // isn't enough to trust a client-supplied clockEventId.
    if (event && event.userId === post.userId && String(event.teamId) === String(post.teamId)) {
      post.session = toSessionShape(event);
    }
  }
  return posts;
}

/** How long a timer change waits for its post to be published to a feed. */
const PENDING_TIMER_MS = 30_000;

/**
 * A timer session as a post shows it: when it started, when it stopped (null
 * while it runs), its logged time once stopped (which a correction may have
 * changed), and the time its ticket already had this clock session.
 */
function toPostTimer(timer, prior = 0) {
  const endTime = timer.endTime ?? null;
  return {
    startTime: timer.startTime,
    endTime,
    durationSeconds: endTime === null ? null : (timer.durationSeconds ?? null),
    priorSeconds: prior,
  };
}

/**
 * For each of `timers`, its ticket's time this clock session before it began
 * (`priorSeconds`), so a "Working on …" update for a ticket come back to
 * continues its time. Its ticket is its work item's; a timer outside a clock
 * session has none before it.
 * @returns {Promise<Map<string, number>>} by timer id
 */
async function priorTimes(timers) {
  const inSession = timers.filter((t) => t.clockEventId);
  if (!inSession.length) return new Map();
  const sessions = await rawDb()
    .collection('timers')
    .find(
      { $or: inSession.map((t) => ({ userId: t.userId, clockEventId: t.clockEventId })) },
      { projection: { userId: 1, clockEventId: 1, workItemId: 1, startTime: 1, endTime: 1, durationSeconds: 1 } },
    )
    .toArray();
  const itemIds = [...new Set(sessions.map((t) => t.workItemId))].filter(isValidId);
  const items = itemIds.length
    ? await rawDb()
        .collection('workitems')
        .find({ _id: { $in: itemIds.map((id) => new ObjectId(id)) } }, { projection: { source: 1, ticketId: 1 } })
        .toArray()
    : [];
  const ticketOf = new Map(items.map((item) => [item._id.toHexString(), `${item.source ?? 'huddle'}:${item.ticketId}`]));
  const ticketKey = (t) => `${t.userId}|${t.clockEventId}|${ticketOf.get(t.workItemId) ?? t.workItemId}`;
  const byTicket = new Map();
  for (const t of sessions) byTicket.set(ticketKey(t), [...(byTicket.get(ticketKey(t)) ?? []), t]);
  return new Map(
    inSession.map((t) => [String(t._id), priorSeconds(t, byTicket.get(ticketKey(t)) ?? [])]),
  );
}

/**
 * The timer each "Working on …" update started, read off the timer session
 * (`huddlePostId`, timer-updates.js) rather than copied onto the post, so the
 * session stays the one source of its time. Scoped to the post's author.
 * Mutates each post with a `timer`, null for a post that started none.
 */
async function attachTimers(posts) {
  if (!posts.length) return posts;
  const ids = posts.map((p) => (p._id?.toHexString ? p._id.toHexString() : String(p._id)));
  const timers = await rawDb()
    .collection('timers')
    .find(
      { huddlePostId: { $in: ids } },
      { projection: { huddlePostId: 1, userId: 1, clockEventId: 1, workItemId: 1, startTime: 1, endTime: 1, durationSeconds: 1 } },
    )
    .toArray();
  const byPost = new Map(timers.map((t) => [t.huddlePostId, t]));
  const prior = await priorTimes(timers);
  posts.forEach((post, i) => {
    const timer = byPost.get(ids[i]);
    post.timer =
      timer && timer.userId === post.userId ? toPostTimer(timer, prior.get(String(timer._id))) : null;
  });
  return posts;
}

/** The ids of a post's PulseVault videos. */
function postVideoIds(post) {
  return (post.attachments ?? []).map((att) => (att.type === 'video' ? videoIdOf(att.url) : null));
}

/**
 * videoNamesFor, with each video's captionsUrl (pulse-captions-core.js) from
 * its media item, so a post's video plays with its captions wherever it came
 * from.
 */
async function videoFactsFor(videoIds) {
  const ids = [...new Set(videoIds.filter(Boolean))];
  const [names, captioned] = await Promise.all([
    videoNamesFor(ids),
    ids.length
      ? rawDb()
          .collection('mediaitems')
          .find({ videoid: { $in: ids }, captionsId: { $type: 'string' } }, { projection: { videoid: 1, captionsId: 1 } })
          .toArray()
      : [],
  ]);
  for (const item of captioned) {
    const captionsUrl = captionsUrlOf(item);
    if (captionsUrl) names.set(item.videoid, { ...names.get(item.videoid), captionsUrl });
  }
  return names;
}

/**
 * Batch lookups for a list of posts — one `$in` query each for sessions,
 * authors and ticket titles instead of one per post, since
 * `huddlePosts.byTeam`, `huddle.getPosts` and `huddle.getMyPosts` enrich an
 * unbounded feed. Mutates each post with `session`, `authorInfo`, `tickets`
 * and `videoNames`, which `enrichPost` then just passes through.
 */
async function attachEnrichment(posts) {
  if (!posts.length) return posts;
  const userIds = [...new Set(posts.map((p) => String(p.userId)))];
  const ticketIds = [...new Set(posts.flatMap((p) => (p.ticketIds ?? []).map(String)))];
  const [users, ticketsById, videoNames] = await Promise.all([
    rawDb()
      .collection('users')
      .find({ _id: { $in: userIds } }, { projection: { 'profile.name': 1 } })
      .toArray(),
    fetchPostTickets(ticketIds),
    videoFactsFor(posts.flatMap(postVideoIds)),
    attachSessions(posts),
    attachTimers(posts),
  ]);
  const usersById = new Map(users.map((u) => [String(u._id), u]));
  for (const post of posts) {
    post.authorInfo = toUserInfo(usersById.get(String(post.userId)));
    post.tickets = toPostTickets(post, ticketsById);
    post.videoNames = videoNames;
  }
  return posts;
}

async function enrichComment(comment) {
  const { userName, userInitials } = await getUserInfo(comment.userId);
  
  const id = comment._id?.toHexString ? comment._id.toHexString() : String(comment._id);
  
  return {
    id,
    postId: comment.postId,
    userId: comment.userId,
    userName,
    userInitials,
    content: comment.content ?? '',
    mentions: comment.mentions ?? [],
    createdAt: comment.createdAt instanceof Date ? comment.createdAt.toISOString() : String(comment.createdAt),
    updatedAt: comment.updatedAt instanceof Date ? comment.updatedAt.toISOString() : (comment.updatedAt ? String(comment.updatedAt) : null),
  };
}

// Publication with real-time updates
Meteor.onConnection((conn) => {
  const opened = Date.now();
  console.log('[DEBUG-881] connection open', conn.id, conn.clientAddress);
  conn.onClose(() => console.log('[DEBUG-881] connection closed', conn.id, Date.now() - opened, new Error('closed at').stack?.split('\n').slice(1, 8).join(' | ')));
});

Meteor.publish('huddlePosts.byTeam', async function (teamId, since) {
  // Don't hold the connection's other subscriptions (teams, notifications,
  // tickets) behind this one's initial send — it is the largest on the page.
  this.unblock();
  if (!teamId || typeof teamId !== 'string') {
    throw new Meteor.Error('bad-request', 'teamId is required');
  }
  if (!this.userId) {
    throw new Meteor.Error('not-authorized', 'Authentication required');
  }
  const sinceDate = requireSince(since);
  
  const team = await getTeam(teamId);
  if (!team) {
    throw new Meteor.Error('not-found', 'Team not found');
  }
  
  const isMember = (team.members ?? []).includes(this.userId) || (team.admins ?? []).includes(this.userId);
  if (!isMember) {
    throw new Meteor.Error('forbidden', 'Not a team member');
  }
  
  const db = rawDb();
  const collection = db.collection('huddlePosts');

  // Watch from before the snapshot is read, so a post written while the
  // snapshot is being enriched and sent isn't in neither. The listener attaches
  // after the send; the stream replays everything since this operation time.
  const { operationTime } = await db.command({ ping: 1 });
  const changeStream = collection.watch([], {
    fullDocument: 'updateLookup',
    ...(operationTime ? { startAtOperationTime: operationTime } : {}),
  });
  changeStream.on('error', (err) => {
    console.error('[huddle] change stream error:', err);
  });
  // A "Working on …" update's timer is the timer session's (attachTimers): it
  // learns its post just after the post is written, and stops later. Either
  // change is sent as the post's `timer`, so its time stops live.
  const timerStream = db.collection('timers').watch(
    [
      {
        $match: {
          operationType: 'update',
          $or: [
            { 'updateDescription.updatedFields.huddlePostId': { $exists: true } },
            { 'updateDescription.updatedFields.endTime': { $exists: true } },
            { 'updateDescription.updatedFields.durationSeconds': { $exists: true } },
          ],
        },
      },
    ],
    { fullDocument: 'updateLookup', ...(operationTime ? { startAtOperationTime: operationTime } : {}) },
  );
  timerStream.on('error', (err) => {
    console.error('[huddle] timer change stream error:', err);
  });
  this.onStop(() => {
    changeStream.close().catch(err => {
      console.error('[huddle] failed to close change stream:', err);
    });
    timerStream.close().catch((err) => {
      console.error('[huddle] failed to close timer change stream:', err);
    });
  });

  // Initial fetch and send — published posts only (drafts are author-only
  // and never appear in the team feed), from the window onward (or, for a
  // scheduled post, from when it was actually delivered — and the caller's
  // own still-waiting post regardless of age). A hidden scheduled post is
  // the author's alone until it is delivered.
  const inWindow = {
    $and: [visibleTo(this.userId), inWindowOrPending(this.userId, sinceDate), audienceFilter(this.userId)],
  };
  let posts = await collection
    .find({ teamId, ...PUBLISHED, ...inWindow })
    .sort({ createdAt: -1 })
    .toArray();
  // Also fetch posts where teamId was stored as ObjectId (legacy)
  if (/^[a-f0-9]{24}$/i.test(teamId)) {
    const legacyPosts = await collection
      .find({ teamId: new ObjectId(teamId), ...PUBLISHED, ...inWindow })
      .sort({ createdAt: -1 })
      .toArray();
    // Merge, deduplicate by _id hex string
    const seen = new Set(posts.map(p => p._id.toHexString ? p._id.toHexString() : String(p._id)));
    for (const p of legacyPosts) {
      const id = p._id.toHexString ? p._id.toHexString() : String(p._id);
      if (!seen.has(id)) posts.push(p);
    }
    posts.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }
  
  // Track which ids this subscription has sent, so a draft being published
  // (an update) is delivered as `added` rather than a no-op `changed`.
  const sentIds = new Set();
  // A timer change for a post still being published: applied once it's sent.
  const pendingTimers = new Map();
  /** A stopped timer is never undone by an open snapshot of the same stint. */
  const isNewer = (next, prev) => !prev || next.endTime !== null || prev.endTime === null;
  await attachEnrichment(posts);
  for (const post of posts) {
    const enriched = await enrichPost(post);
    this.added('huddlePosts', enriched.id, enriched);
    sentIds.add(enriched.id);
  }
  
  this.ready();

  const self = this;
  changeStream.on('change', Meteor.bindEnvironment(async (change) => {
    try {
      if (change.operationType === 'insert' || change.operationType === 'update' || change.operationType === 'replace') {
        if (change.fullDocument?.teamId !== teamId) {
          // also check if teamId is stored as ObjectId
          const tdStr = change.fullDocument?.teamId?.toHexString
            ? change.fullDocument.teamId.toHexString()
            : String(change.fullDocument?.teamId ?? '');
          if (tdStr !== teamId) return;
        }
        const docId = change.fullDocument._id.toHexString
          ? change.fullDocument._id.toHexString()
          : String(change.fullDocument._id);
        // Older than the window: not this subscription's to send — unless it's a
        // scheduled post delivered within it, or the caller's own still-waiting post.
        if (isOutsideWindow(change.fullDocument, sinceDate, self.userId)) return;
        // A private post's audience is fixed when it is written, so a reader who
        // has since left the team is still on it: membership is read again for
        // each one, as this subscription only checked it when it started (#866).
        let leftTeam = false;
        if (Array.isArray(change.fullDocument.audienceIds)) {
          const current = await getTeam(teamId);
          leftTeam =
            !current ||
            !((current.members ?? []).includes(self.userId) || (current.admins ?? []).includes(self.userId));
        }
        // Drafts never reach the feed; nor does someone else's undelivered hidden
        // post, nor a post in a conversation this reader isn't in (#866 R21).
        if (
          leftTeam ||
          change.fullDocument.status === 'draft' ||
          isHiddenFrom(change.fullDocument, self.userId) ||
          isOutsideAudience(change.fullDocument, self.userId)
        ) {
          if (sentIds.has(docId)) {
            sentIds.delete(docId);
            self.removed('huddlePosts', docId);
          }
          return;
        }
        const enriched = await enrichPost(change.fullDocument);
        if (sentIds.has(docId)) {
          self.changed('huddlePosts', enriched.id, enriched);
        } else {
          // Covers both fresh inserts and drafts being published.
          sentIds.add(docId);
          self.added('huddlePosts', enriched.id, enriched);
          const timer = pendingTimers.get(docId);
          pendingTimers.delete(docId);
          if (timer && isNewer(timer, enriched.timer)) self.changed('huddlePosts', docId, { timer });
        }
      } else if (change.operationType === 'delete') {
        const deletedId = change.documentKey._id.toHexString();
        if (sentIds.has(deletedId)) {
          sentIds.delete(deletedId);
          self.removed('huddlePosts', deletedId);
        }
      }
    } catch (err) {
      console.error('[huddle] change stream error:', err);
    }
  }));

  timerStream.on('change', Meteor.bindEnvironment(async (change) => {
    try {
      const timer = change.fullDocument;
      const postId = timer?.huddlePostId;
      if (!postId) return;
      // Most changes are other teams': skip them before reading their times.
      if (!sentIds.has(postId)) {
        if (!isValidId(postId)) return;
        const post = await rawDb()
          .collection('huddlePosts')
          .findOne({ _id: new ObjectId(postId) }, { projection: { teamId: 1 } });
        if (!post || String(post.teamId) !== teamId) return;
      }
      const prior = await priorTimes([timer]);
      const postTimer = toPostTimer(timer, prior.get(String(timer._id)));
      if (sentIds.has(postId)) self.changed('huddlePosts', postId, { timer: postTimer });
      else if (isNewer(postTimer, pendingTimers.get(postId))) {
        // The stream sees every team's timers: hold one only while its post could still arrive.
        pendingTimers.set(postId, postTimer);
        Meteor.setTimeout(() => {
          if (pendingTimers.get(postId) === postTimer) pendingTimers.delete(postId);
        }, PENDING_TIMER_MS);
      }
    } catch (err) {
      console.error('[huddle] timer change stream error:', err);
    }
  }));
});

// Methods
/** The team, if `userId` is on it as a member or an admin; throws otherwise. */
export async function requireTeamMember(userId, teamId) {
  if (!teamId || typeof teamId !== 'string') {
    throw new Meteor.Error('bad-request', 'teamId is required');
  }
  const team = await getTeam(teamId);
  if (!team) {
    throw new Meteor.Error('not-found', 'Team not found');
  }
  const isMember = (team.members ?? []).includes(userId) || (team.admins ?? []).includes(userId);
  if (!isMember) {
    throw new Meteor.Error('forbidden', 'Not a team member');
  }
  return team;
}

/**
 * Uploads a post no longer carries (it was deleted, or an edit took them off),
 * marked to be deleted with their files (discardMark) when they're the
 * author's and nothing else uses them (uploadUseQueries): no other post
 * carries or shows them, and no ticket has them as an attachment or in its
 * description. The sweep below deletes them once the grace period is over and
 * they're still unused, so a post that checked one just before it was dropped
 * keeps it (keepForPost). Pulse videos stay (they're PulseVault's).
 * Best-effort: a failure leaves a file behind, never fails the delete or the edit.
 */
async function discardUnusedUploads(attachments, authorId) {
  try {
    const ids = attachments
      .filter((att) => !(att?.type === 'video' && videoIdOf(att.url)))
      .map((att) => att?.mediaId)
      .filter((id) => typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id));
    if (ids.length === 0) return;
    const items = await rawDb()
      .collection('mediaitems')
      .find({ _id: { $in: ids.map((id) => new ObjectId(id)) }, userId: authorId }, { projection: { url: 1 } })
      .toArray();
    await discardUnusedMedia(items);
  } catch (err) {
    console.error('[huddle] failed to clean up a post\'s unused uploads:', err);
  }
}

/**
 * The author's uploads a deleted post's earlier versions still showed, pasted
 * or uploaded: an edit that took one off kept it for the history
 * (uploadUseQueries reads `revisions.text`), so the post's delete is when it
 * goes. Same rules as discardUnusedUploads: only the author's, only when
 * nothing else uses them, and best-effort.
 */
async function discardRevisionUploads(post) {
  try {
    const urls = [...new Set((post.revisions ?? []).flatMap((revision) => uploadUrlsIn(revision.text)))];
    if (urls.length === 0) return;
    const items = await rawDb()
      .collection('mediaitems')
      .find({ url: { $in: urls }, userId: post.userId }, { projection: { url: 1 } })
      .toArray();
    await discardUnusedMedia(items);
  } catch (err) {
    console.error("[huddle] failed to clean up a deleted post's earlier uploads:", err);
  }
}

const DISCARD_SWEEP_INTERVAL_MS = 2 * 60_000;
const DISCARD_SWEEP_BATCH = 100; // items per pass; any remainder waits for the next one

/**
 * Delete the uploads discardUnusedUploads marked, once their grace period is
 * over, if nothing uses them still (sweepDiscardedUploads). Safe to run on
 * every server at once: each row's delete is conditional, and only the server
 * whose delete removed the row removes the file.
 */
async function sweepUnusedUploads() {
  const now = new Date();
  const media = rawDb().collection('mediaitems');
  const due = await media
    .find(dueDiscards(now), { projection: { url: 1, filename: 1, videoid: 1, discardAt: 1 } })
    .limit(DISCARD_SWEEP_BATCH)
    .toArray();
  await sweepDiscardedUploads(due, now, {
    isUsed: isUploadInUse,
    keep: (filter) => media.updateOne(filter, { $unset: { discardAt: '' } }),
    deleteRow: async (filter) => (await media.deleteOne(filter)).deletedCount,
    // A video's bytes are PulseVault's; anything else is a file in MEDIA_DIR.
    removeFile: (item) => (item.videoid ? removeVideoArtifacts(item.videoid) : removeMediaFile(item)),
  });
}

/**
 * `attachments` checked for a post by `userId` (post-attachments-core.js):
 * their own uploads, Pulse videos, or ones the post already has (`existing`).
 */
async function checkedAttachments(userId, attachments, existing = []) {
  // A video the post carries keeps its files, even one taken back meanwhile.
  if (Array.isArray(attachments)) await keepReferencedVideos(attachments.map((att) => att?.url));
  const ids = Array.isArray(attachments)
    ? attachments.map((att) => att?.mediaId).filter((id) => typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id))
    : [];
  if (ids.length) {
    // Before the check: an upload a post dropped stays for this one
    // (keepForPost), or is already gone and fails the check.
    const { filter, update } = keepForPost({ objectIds: ids.map((id) => new ObjectId(id)), userId });
    await rawDb().collection('mediaitems').updateMany(filter, update);
  }
  const items = ids.length
    ? await rawDb()
        .collection('mediaitems')
        .find(
          { _id: { $in: ids.map((id) => new ObjectId(id)) } },
          { projection: { userId: 1, url: 1, mimeType: 1, title: 1, filename: 1, size: 1 } },
        )
        .toArray()
    : [];
  try {
    return cleanPostAttachments({
      attachments,
      userId,
      mediaById: new Map(items.map((item) => [item._id.toHexString(), item])),
      pulseVideoOf: videoIdOf,
      existing,
    });
  } catch (err) {
    if (err instanceof AttachmentError) throw new Meteor.Error('bad-request', err.message);
    throw err;
  }
}

/** Id of `userId`'s open clock session in `teamId`, or null when clocked out. */
async function openSessionId(userId, teamId) {
  const event = await rawDb()
    .collection('clockevents')
    .findOne({ userId, teamId, endTime: null }, { projection: { _id: 1 } });
  return event ? event._id.toHexString() : null;
}

/**
 * Create a published Huddle post as `userId`, after the same checks the
 * `huddle.createPost` method makes (team membership, ticket, mentions, clock
 * session ownership). Shared with server-side callers — a Pulse upload that
 * posts itself. With `joinOpenSession`, a post that names no session joins the
 * author's open one in the team as an update. Returns `{ id, clockEventId? }`.
 */
export async function createHuddlePost(
  userId,
  {
    teamId,
    content,
    ticketIds,
    ticketId,
    attachments,
    postDate,
    clockEventId,
    wrapUp,
    deliverAt,
    conversationId: requestedConversationId,
    onClosed = 'redirect',
    joinOpenSession = false,
    pendingVideos,
  },
) {
  if (!content || typeof content.text !== 'string') {
    throw new Meteor.Error('bad-request', 'content.text is required');
  }
  if (postDate !== undefined && (typeof postDate !== 'string' || !POST_DATE_RE.test(postDate))) {
    throw new Meteor.Error('bad-request', 'postDate must be a YYYY-MM-DD string');
  }
  const { schedule, error: scheduleError } = parseSchedule({ deliverAt });
  if (scheduleError) throw new Meteor.Error('bad-request', scheduleError);
  if (schedule && (clockEventId || wrapUp === true)) {
    throw new Meteor.Error('bad-request', 'Plan and wrap-up posts cannot be scheduled');
  }
  const team = await requireTeamMember(userId, teamId);
  const postAttachments = await checkedAttachments(userId, attachments ?? []);

  const postTicketIds = resolveTicketIds({ ticketIds, ticketId }) ?? [];
  await requireTeamTickets(postTicketIds, teamId);
  
  // Validate mentions if provided
  if (content.mentions && Array.isArray(content.mentions)) {
    for (const mentionedUserId of content.mentions) {
      const user = await rawDb().collection('users').findOne({ _id: String(mentionedUserId) });
      if (!user) {
        throw new Meteor.Error('not-found', `User ${mentionedUserId} not found`);
      }
    }
  }
  const groupMentions = validGroupMentions(content.groupMentions);

  // Validate clockEventId if provided — must be the caller's own session in
  // this team, so a spoofed id can't later surface someone else's clock-in/
  // out times through the feed (enrichPost scopes its lookup the same way).
  let session = null;
  if (clockEventId) {
    if (typeof clockEventId !== 'string' || !isValidId(clockEventId)) {
      throw new Meteor.Error('bad-request', 'Invalid clockEventId');
    }
    session = await rawDb()
      .collection('clockevents')
      .findOne(
        { _id: toId(clockEventId), userId, teamId },
        { projection: { startTime: 1, endTime: 1, planPending: 1, wrapUpPending: 1 } },
      );
    if (!session) {
      throw new Meteor.Error('forbidden', 'Clock event does not belong to you in this team');
    }
  }
  // One server time for the whole post (#959). The plan or wrap-up a session
  // waits for takes its clock action's time: the two are one press.
  const now = Date.now();
  const at = new Date(pendingPostTime(session, { wrapUp: wrapUp === true }, now) ?? now);
  // The shift this post belongs to, if any: the one it names, or (for a post
  // typed in Huddle) the author's open one. Its posts go to the standup open
  // when they are posted, like every post (#957).
  const shiftId = clockEventId || (joinOpenSession && !schedule ? await openSessionId(userId, teamId) : null);

  // #866: every visible post belongs to a checked conversation. A scheduled
  // post bound for a workday gets one when it is delivered
  // (deliverScheduledPost), since the open workday may have changed by then.
  let conversationId = null;
  let audienceIds = null;
  let conversation = null;
  if (!schedule || requestedConversationId) {
    conversation = await resolvePostConversation(userId, team, {
      conversationId: requestedConversationId,
      postDate,
      onClosed,
    });
    if (!schedule || conversation.kind !== 'workday') conversationId = conversation._id.toHexString();
    // Private to the conversation's members (R21); a workday post has none.
    audienceIds = audienceOf(conversation);
  }

  // A post written in Huddle while clocked in to this team belongs to that
  // shift, so the Session view shows it there — as an update, never its plan
  // (SESSION_POST_FILTER). Only in the open standup: a post aimed at a closed
  // one, a team conversation or a direct message isn't part of the shift's day
  // (#866, #957). A scheduled post appears later, when the shift may be over,
  // so it stays unlinked.
  const inOpenStandup = conversation?.kind === 'workday' && isOpen(conversation);
  const updateSessionId =
    !clockEventId && joinOpenSession && !schedule && inOpenStandup ? shiftId : null;
  const sessionId = clockEventId || updateSessionId;

  const { text, media } = await externalizeInlineImages(content.text, userId);
  // An upload or image a post dropped, waiting to be deleted, stays for this text.
  await keepReferencedUploads([text]);
  const doc = {
    _id: new ObjectId(),
    teamId,
    userId,
    content: {
      text,
      mentions: content.mentions ?? [],
      ...(groupMentions.length ? { groupMentions } : {}),
    },
    ticketIds: postTicketIds,
    attachments: postAttachments,
    likes: [],
    commentCount: 0,
    ...(postDate ? { postDate } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(audienceIds ? { audienceIds } : {}),
    // Optionally link to a clock session (per-session gate) and/or stamp a
    // wrap-up at creation — used by the clock-out recovery path when a
    // session somehow has no plan post.
    ...(sessionId ? { clockEventId: sessionId } : {}),
    ...(updateSessionId ? { sessionUpdate: true } : {}),
    ...(wrapUp === true ? { wrapUpAt: at } : {}),
    // Pulse clock videos on their way to this post (pulse-clock.js).
    ...(pendingVideos?.length ? { pendingVideos } : {}),
    ...(schedule ?? {}),
    // Bumped on every write that changes deliverAt/deliveredAt/postDate, so a
    // client merging a cached REST snapshot against a live DDP copy can tell
    // which is actually newer — unlike updatedAt, which delivery and
    // reschedule deliberately leave alone (neither reads as an edit).
    ...(schedule ? { scheduleVersion: 1 } : {}),
    // The same instant, so a new post never reads as edited.
    createdAt: at,
    updatedAt: at,
  };
  
  try {
    await rawDb().collection('huddlePosts').insertOne(doc);
  } catch (err) {
    await discardMedia(media);
    throw err;
  }

  // An undo of the conversation's start (#967) may have removed it while this
  // post was being made: withdraw the post rather than leave it in nothing.
  if (conversationId && !(await conversationExists(conversationId))) {
    await rawDb().collection('huddlePosts').deleteOne({ _id: doc._id });
    await discardMedia(media);
    throw new Meteor.Error('forbidden', 'You cannot post to that conversation');
  }

  if (schedule) {
    // The post itself (and, since libraryItemsFilter in uploads.js reads
    // this same deliverAt/deliveredAt, its attachments too) is already
    // hidden from everyone but its author the moment it's inserted above —
    // nothing further needs holding back here, just the job to deliver it.
    try {
      await schedulePostDelivery(doc._id.toHexString(), schedule.deliverAt);
    } catch (err) {
      await rawDb().collection('huddlePosts').deleteOne({ _id: doc._id });
      await discardMedia(media);
      throw err;
    }
  } else {
    notifyPostRecipients(doc, team)
      .then((failedRecipientIds) => {
        if (failedRecipientIds?.length) {
          scheduleMentionRetry(doc._id.toHexString(), failedRecipientIds);
        }
      })
      .catch((err) => console.error('[huddle] post notifications failed:', err));
    if (session) {
      await settleSessionPost({ sessionId: session._id, userId, teamId, postId: doc._id.toHexString(), wrapUp });
    }
  }

  return {
    id: doc._id.toHexString(),
    ...(sessionId ? { clockEventId: sessionId } : {}),
    // Where it went (#866), so the composer can open it: the open workday may
    // have been made just now for this post.
    ...(conversationId ? { conversationId } : {}),
  };
}

/**
 * Post a wrap-up for `userId`'s clock session as its own post: `line` and
 * `attachment`, stamped as the session's wrap-up. A text wrap-up from the Clock
 * page updates the plan post instead; a video is its own post. Shared with
 * server-side callers — a Pulse wrap-up video that lands on its own, which
 * checks first that it isn't posted already.
 */
export async function appendWrapUp(userId, { teamId, clockEventId, postDate, line, attachment, pendingVideo }) {
  const created = await createHuddlePost(userId, {
    teamId,
    content: { text: line, mentions: [] },
    attachments: attachment ? [attachment] : [],
    pendingVideos: pendingVideo ? [pendingVideo] : undefined,
    postDate,
    clockEventId,
    wrapUp: true,
  });
  return created.id;
}

/**
 * The caller's own post that is still waiting to be delivered; throws
 * otherwise. Only the author moves or sends a schedule — not team admins.
 */
async function requireOwnScheduledPost(userId, postId) {
  if (!postId || !isValidId(postId)) {
    throw new Meteor.Error('bad-request', 'Invalid postId');
  }
  const post = await rawDb().collection('huddlePosts').findOne({ _id: toId(postId) });
  if (!post || post.userId !== userId) {
    throw new Meteor.Error('not-found', 'Post not found');
  }
  if (!isAwaitingDelivery(post)) {
    throw new Meteor.Error('conflict', 'This post is not waiting to be sent');
  }
  // Team access can be revoked after scheduling; a removed member must not be
  // able to force-send or move a post into a team they no longer belong to.
  await requireTeamMember(userId, post.teamId);
  return post;
}

Meteor.methods({
  async 'huddle.getLinkedPost'({ teamId, postId } = {}) {
    const { userId } = await requireIdentity(this);
    if (typeof teamId !== 'string' || !teamId || typeof postId !== 'string' || !postId) {
      return { post: null };
    }
    const team = await getTeam(teamId);
    if (!team?.members?.includes(userId)) return { post: null };
    const teamIds = { $in: [teamId, toId(teamId)] };
    const visible = {
      teamId: teamIds,
      ...PUBLISHED,
      ...(team.isPersonal ? { userId } : {}),
      $and: [visibleTo(userId), audienceFilter(userId)],
    };
    const post = await rawDb().collection('huddlePosts').findOne({
      _id: { $in: [postId, toId(postId)] },
      ...visible,
    });
    if (!post) return { post: null };
    // Huddle labels a session's earliest eligible post the plan; this post may
    // be shown without the rest of its session.
    const eligible = post.clockEventId && !post.sessionUpdate;
    const planIds = await sessionPlanPostIds(visible, eligible ? [post.clockEventId] : []);
    return {
      post: {
        ...(await enrichPost({ ...post, teamId })),
        isSessionPlan: planIds.has(String(post._id)),
      },
    };
  },

  async 'huddle.getPosts'({ teamId, since, withPosts = true }) {
    // requireIdentity, not this.userId: this is the REST feed refresh the
    // composer runs right after creating a post (huddle.createPost is REST for
    // the same reason — the WebView drops DDP while backgrounded). Over the
    // wormhole bridge the caller is a bearer token and `this.userId` is always
    // null, so a this.userId check rejected *every* REST refresh with
    // "Authentication required".
    const identity = await requireIdentity(this);
    if (!teamId || typeof teamId !== 'string') {
      throw new Meteor.Error('bad-request', 'teamId is required');
    }

    const team = await getTeam(teamId);
    if (!team) {
      throw new Meteor.Error('not-found', 'Team not found');
    }

    const isMember = (team.members ?? []).includes(identity.userId) || (team.admins ?? []).includes(identity.userId);
    if (!isMember) {
      throw new Meteor.Error('forbidden', 'Not a team member');
    }
    
    const sinceDate = requireSince(since);
    // Legacy posts store teamId as an ObjectId — match both forms.
    const filter = {
      teamId: { $in: [teamId, toId(teamId)] },
      ...PUBLISHED,
      $and: [visibleTo(identity.userId), audienceFilter(identity.userId)],
    };
    // `withPosts: false` answers only `hasMore` — for a client already receiving
    // the window's posts from the huddlePosts.byTeam subscription.
    if (withPosts === false) {
      return { posts: [], hasMore: await hasPostsBefore(filter, sinceDate) };
    }
    const posts = await rawDb().collection('huddlePosts')
      .find({
        teamId: { $in: [teamId, toId(teamId)] },
        ...PUBLISHED,
        $and: [
          visibleTo(identity.userId),
          inWindowOrPending(identity.userId, sinceDate),
          audienceFilter(identity.userId),
        ],
      })
      .sort({ createdAt: -1 })
      .toArray();
    const hasMore = await hasPostsBefore(filter, sinceDate);
    
    await attachEnrichment(posts);
    const enriched = await Promise.all(
      posts.map(post => enrichPost({ ...post, teamId: String(post.teamId) })),
    );
    return { posts: enriched, hasMore };
  },

  /**
   * The caller's posts in their personal team — the Huddle inbox's Personal
   * view. Personal reads like its own private team: a post written in a
   * shared team stays in that team and doesn't show here. Defaults to the
   * last 30 days so an account with years of history doesn't return an
   * unbounded feed.
   */
  async 'huddle.getMyPosts'({ since } = {}) {
    const identity = await requireIdentity(this);
    const sinceDate = requireSince(since);

    const personalTeam = await rawDb()
      .collection('teams')
      .findOne({ isPersonal: true, members: identity.userId }, { projection: { _id: 1 } });
    if (!personalTeam) return { posts: [], hasMore: false };
    // Legacy posts store teamId as an ObjectId — match both forms.
    const teamIds = [String(personalTeam._id), toId(String(personalTeam._id))];

    const mine = { userId: identity.userId, teamId: { $in: teamIds }, ...PUBLISHED };
    const posts = await rawDb()
      .collection('huddlePosts')
      .find({ ...mine, ...inWindowOrPending(identity.userId, sinceDate) })
      .sort({ createdAt: -1 })
      .toArray();
    const hasMore = await hasPostsBefore(mine, sinceDate);

    await attachEnrichment(posts);
    const enriched = await Promise.all(
      posts.map((post) => enrichPost({ ...post, teamId: String(post.teamId) })),
    );
    return { posts: enriched, hasMore };
  },

  async 'huddle.getProfilePosts'({ userId, cursor } = {}) {
    const { userId: viewerId } = await requireIdentity(this);
    if (typeof userId !== 'string' || !userId) {
      throw new Meteor.Error('bad-request', 'userId is required');
    }
    const before = profileCursorFilter(cursor);
    await requireProfileAccess(viewerId, userId);

    // The Huddle page opens a team only after the viewer has joined it.
    const teamScope = { members: viewerId };
    if (userId !== viewerId) teamScope.isPersonal = { $ne: true };
    const teams = await rawDb().collection('teams')
      .find(teamScope, { projection: { name: 1, isPersonal: 1 } }).toArray();
    const teamsById = new Map(teams.map((team) => [String(team._id), team]));
    // Team references on legacy posts can be ObjectIds instead of strings.
    const teamIds = [...teamsById.keys()].flatMap((id) =>
      /^[a-f0-9]{24}$/i.test(id) ? [id, toId(id)] : [id],
    );
    const limit = 20;
    const collection = rawDb().collection('huddlePosts');
    const visiblePosts = {
      userId,
      teamId: { $in: teamIds },
      ...PUBLISHED,
      $and: [visibleTo(viewerId), audienceFilter(viewerId)],
    };
    const docs = await collection
      .find(
        { ...visiblePosts, ...before },
        { projection: {
          teamId: 1, userId: 1, content: 1, ticketIds: 1, ticketId: 1, createdAt: 1,
          'attachments.mediaId': 1, 'attachments.url': 1, 'attachments.type': 1, 'attachments.filename': 1,
          clockEventId: 1, sessionUpdate: 1, wrapUpAt: 1, deliverAt: 1, deliveredAt: 1,
        } },
      )
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .toArray();
    const page = docs.slice(0, limit);
    const last = page.at(-1);
    const nextCursor = docs.length > limit
      ? BSON.EJSON.stringify({ createdAt: last.createdAt, _id: last._id })
      : null;
    // Including when the plan is on another page.
    const candidates = page.filter((post) => post.clockEventId && !post.sessionUpdate);
    const planIds = await sessionPlanPostIds(
      visiblePosts,
      [...new Set(candidates.map((post) => post.clockEventId))],
    );
    const posts = page.map((post) => {
      const teamId = String(post.teamId);
      const team = teamsById.get(teamId);
      return {
        id: String(post._id),
        userId: post.userId,
        teamId,
        teamName: team.name,
        isPersonal: team.isPersonal === true,
        content: post.content ?? { text: '', mentions: [] },
        attachments: post.attachments ?? [],
        ticketCount: post.ticketIds?.length ?? (post.ticketId ? 1 : 0),
        createdAt: new Date(post.createdAt).toISOString(),
        clockEventId: post.clockEventId,
        sessionUpdate: post.sessionUpdate === true,
        isSessionPlan: planIds.has(String(post._id)),
        wrapUpAt: post.wrapUpAt ? new Date(post.wrapUpAt).toISOString() : undefined,
        deliverAt: post.deliverAt ? new Date(post.deliverAt).toISOString() : undefined,
        deliveredAt: post.deliveredAt ? new Date(post.deliveredAt).toISOString() : undefined,
      };
    });
    return { posts, nextCursor };
  },

  async 'huddle.createPost'({ teamId, content, ticketIds, ticketId, attachments, postDate, clockEventId, wrapUp, draft, deliverAt, conversationId }) {
    // requireIdentity: reachable via wormhole REST (bearer) and DDP alike.
    // REST matters on mobile — WKWebView tears down the DDP socket whenever the
    // app is backgrounded (e.g. to record a Pulse video), so a DDP-only write
    // silently strands the post until the socket reconnects.
    const identity = await requireIdentity(this);
    // Drafts were removed, but an older client (e.g. an installed mobile build)
    // may still send `draft: true`. Reject it rather than publishing text the
    // author meant to keep private.
    if (draft === true) {
      throw new Meteor.Error('bad-request', 'Drafts are no longer supported; update the app to post');
    }
    return createHuddlePost(identity.userId, {
      teamId,
      content,
      ticketIds,
      ticketId,
      attachments,
      postDate,
      clockEventId,
      wrapUp,
      deliverAt,
      conversationId,
      // The composer keeps its draft and says why when the workday it showed
      // has closed meanwhile (#866 R5), rather than posting somewhere else.
      onClosed: 'refuse',
      joinOpenSession: true,
    });
  },

  /** Deliver one of the caller's scheduled posts right away. */
  async 'huddle.sendScheduledNow'({ postId } = {}) {
    const identity = await requireIdentity(this);
    await requireOwnScheduledPost(identity.userId, postId);
    const { delivered, failedRecipientIds } = await deliverScheduledPost(postId, { force: true });
    if (!delivered) {
      throw new Meteor.Error('conflict', 'This post has already been sent');
    }
    if (failedRecipientIds?.length) {
      scheduleMentionRetry(postId, failedRecipientIds);
    }
    // Best-effort: delivery and notifications already completed above, so a
    // thrown cancellation must not fail the whole method — the frontend would
    // treat an already-sent post as failed and skip its refresh, and a retry
    // would then hit the "already sent" conflict above. A leftover job
    // safely no-ops once the post shows deliveredAt.
    try {
      await cancelPostDelivery(postId);
    } catch (err) {
      console.error('[huddle] failed to cancel a sent scheduled post\'s delivery job:', err);
    }
    return { id: postId };
  },

  /** Move one of the caller's scheduled posts to a new time (and its local date). */
  async 'huddle.reschedulePost'({ postId, deliverAt, postDate } = {}) {
    const identity = await requireIdentity(this);
    const post = await requireOwnScheduledPost(identity.userId, postId);
    if (postDate !== undefined && (typeof postDate !== 'string' || !POST_DATE_RE.test(postDate))) {
      throw new Meteor.Error('bad-request', 'postDate must be a YYYY-MM-DD string');
    }
    const { schedule, error } = parseSchedule({ deliverAt });
    if (error || !schedule) throw new Meteor.Error('bad-request', error ?? 'deliverAt is required');
    const { matchedCount } = await rawDb()
      .collection('huddlePosts')
      .updateOne(
        { _id: post._id, deliveredAt: null },
        { $set: { ...schedule, ...(postDate ? { postDate } : {}) }, $inc: { scheduleVersion: 1 } },
      );
    if (!matchedCount) throw new Meteor.Error('conflict', 'This post has already been sent');
    try {
      await schedulePostDelivery(postId, schedule.deliverAt);
    } catch (err) {
      // The post's new time already committed above; if the job write then
      // fails, put it back rather than leave a schedule with no job behind it.
      await rawDb()
        .collection('huddlePosts')
        .updateOne(
          { _id: post._id, deliveredAt: null },
          {
            $set: { deliverAt: post.deliverAt, ...(postDate ? { postDate: post.postDate } : {}) },
            $inc: { scheduleVersion: 1 },
          },
        );
      throw err;
    }
    // Two concurrent reschedules can each pass the update above (neither
    // conflicts with the other — both are valid writes to an undelivered
    // post), then race scheduling the job: whichever writes it last wins,
    // which need not be the same request whose time is the post's current
    // value. Re-check after our own job write and, if someone else's write
    // landed on the post after ours, bring the job back in line with
    // whatever the post currently says rather than leave the two
    // disagreeing — converges once nothing else is still racing.
    for (;;) {
      const latest = await rawDb()
        .collection('huddlePosts')
        .findOne({ _id: post._id }, { projection: { deliverAt: 1, deliveredAt: 1 } });
      if (!latest || latest.deliveredAt || !latest.deliverAt) break;
      if (latest.deliverAt.getTime() === schedule.deliverAt.getTime()) break;
      schedule.deliverAt = latest.deliverAt;
      await schedulePostDelivery(postId, schedule.deliverAt);
    }
    return { id: postId };
  },
  
  async 'huddle.updatePost'({ postId, content, wrapUp, attachments, ticketIds, ticketId, reconfirmEdits }) {
    // requireIdentity: reachable via wormhole REST (bearer) and DDP alike.
    const identity = await requireIdentity(this);
    if (!postId || !isValidId(postId)) {
      throw new Meteor.Error('bad-request', 'Invalid postId');
    }
    if (!content || typeof content.text !== 'string') {
      throw new Meteor.Error('bad-request', 'content.text is required');
    }
    
    const post = await rawDb().collection('huddlePosts').findOne({ _id: toId(postId) });
    if (!post) {
      throw new Meteor.Error('not-found', 'Post not found');
    }
    
    const team = await getTeam(post.teamId);
    if (!team) {
      throw new Meteor.Error('not-found', 'Team not found');
    }
    
    const canModify = await canModifyPost(identity.userId, post, team);
    if (!canModify) {
      throw new Meteor.Error('forbidden', 'Cannot modify this post');
    }
    
    // Validate mentions if provided
    if (content.mentions && Array.isArray(content.mentions)) {
      for (const mentionedUserId of content.mentions) {
        const user = await rawDb().collection('users').findOne({ _id: String(mentionedUserId) });
        if (!user) {
          throw new Meteor.Error('not-found', `User ${mentionedUserId} not found`);
        }
      }
    }

    const groupMentions = validGroupMentions(content.groupMentions);

    // Versions of earlier posts the author had in view when they began this
    // edit: saving the reply confirms it against them. Only the author can
    // confirm their own reply; an admin's edit just clears a stale one.
    const reviewedEdits =
      reconfirmEdits === undefined ? [] : parseReviewedEdits(reconfirmEdits, isValidId);
    if (!reviewedEdits) {
      throw new Meteor.Error('bad-request', 'Invalid reconfirmEdits');
    }

    // Omitted keeps the post's tickets; `[]` (or a legacy `ticketId: null`) clears them.
    const postTicketIds = resolveTicketIds({ ticketIds, ticketId });
    await requireTeamTickets(postTicketIds, post.teamId);
    // An edit by an admin keeps the author's uploads it already carries.
    // Omitted keeps the post's attachments; `null` clears them, as `[]` does.
    const postAttachments =
      attachments === undefined
        ? undefined
        : await checkedAttachments(identity.userId, attachments, post.attachments ?? []);

    const { text, media } = await externalizeInlineImages(content.text, identity.userId);
    // An upload or image a post dropped, waiting to be deleted, stays for this text.
    await keepReferencedUploads([text]);
    let replacedPost;
    // One server time for the edit (#959).
    const editedAt = new Date();
    try {
      replacedPost = await rawDb().collection('huddlePosts').findOneAndUpdate(
        { _id: toId(postId) },
        // The outgoing text joins the post's revisions in this same write.
        editUpdate({
          text,
          set: {
            content: {
              text,
              mentions: content.mentions ?? [],
              ...(groupMentions.length ? { groupMentions } : {}),
            },
            // Only touch attachments/tickets when the editor sends them, so the
            // plan-first clock flow (which omits them) leaves them untouched.
            ...(postAttachments !== undefined ? { attachments: postAttachments } : {}),
            ...(postTicketIds !== undefined ? { ticketIds: postTicketIds } : {}),
            ...(wrapUp === true ? { wrapUpAt: editedAt } : {}),
          },
          editedAt,
          // The editor sends attachments and tickets only when they change.
          metadataChanged:
            postAttachments !== undefined || postTicketIds !== undefined || wrapUp === true,
          // Only the author can confirm their own post; an admin's edit just
          // clears a confirmation it made stale.
          reconfirmEdits: post.userId === identity.userId ? reviewedEdits : [],
        }),
        { returnDocument: 'before' },
      );
    } catch (err) {
      await discardMedia(media);
      throw err;
    }
    // Deleted since it was read: nothing references the new files.
    if (!replacedPost) {
      await discardMedia(media);
      throw new Meteor.Error('not-found', 'Post not found');
    }
    await discardUnreferencedInlineImages(replacedPost.content?.text);
    if (postAttachments) {
      const kept = new Set(postAttachments.map((att) => att.url));
      await discardUnusedUploads(
        (replacedPost.attachments ?? []).filter((att) => !kept.has(att.url)),
        replacedPost.userId,
      );
    }

    return { id: postId };
  },

  /**
   * The author confirms their post still stands after earlier posts in its
   * conversation were edited. `replyVersion` is the version they confirm (the
   * post's edit time, or its send time if unedited); `edits` are the versions
   * of the earlier posts they reviewed. Doesn't touch `updatedAt`: the post's
   * wording is unchanged, so it must not read as edited.
   */
  async 'huddle.reconfirmPost'({ postId, replyVersion, edits }) {
    const identity = await requireIdentity(this);
    if (!postId || !isValidId(postId)) {
      throw new Meteor.Error('bad-request', 'Invalid postId');
    }
    const version = typeof replyVersion === 'string' ? new Date(replyVersion) : null;
    const reviewed = parseReviewedEdits(edits, isValidId);
    if (!version || Number.isNaN(version.getTime()) || !reviewed?.length) {
      throw new Meteor.Error('bad-request', 'replyVersion and edits are required');
    }

    const posts = rawDb().collection('huddlePosts');
    const post = await posts.findOne(
      { _id: toId(postId) },
      { projection: { userId: 1, teamId: 1, createdAt: 1, updatedAt: 1, wrapUpAt: 1, deliverAt: 1, deliveredAt: 1 } },
    );
    if (!post) {
      throw new Meteor.Error('not-found', 'Post not found');
    }
    if (post.userId !== identity.userId) {
      throw new Meteor.Error('forbidden', 'Only the author can reconfirm a post');
    }
    // A request for a version the post has since moved past (an edit from
    // another tab) must not replace that version's own confirmation.
    const stale = () =>
      new Meteor.Error('conflict', 'This post changed since you reviewed it. Review it again.');
    if (postVersion(post).getTime() !== version.getTime()) throw stale();
    // Only posts of the reply's own team can be the ones it was reviewed
    // against. Legacy posts store teamId as an ObjectId: match both forms.
    const teamId = String(post.teamId);
    const reviewedIds = [...new Set(reviewed.map((edit) => edit.messageId))];
    const sameTeam = await posts.countDocuments({
      _id: { $in: reviewedIds.map(toId) },
      teamId: { $in: [teamId, toId(teamId)] },
    });
    if (sameTeam !== reviewedIds.length) {
      throw new Meteor.Error('bad-request', 'Reviewed posts must be in the same team');
    }

    // Written only if the post is still at the version just checked, merged
    // with any confirmation of the same version (reconfirmUpdate).
    const { matchedCount } = await posts.updateOne(
      { _id: post._id, updatedAt: post.updatedAt ?? null, deliveredAt: post.deliveredAt ?? null },
      reconfirmUpdate({ replyVersion: version, time: new Date(), edits: reviewed }),
    );
    if (matchedCount === 0) throw stale();
    return { id: postId };
  },

  /** The caller's own post for a given calendar date in a team, or null. */
  async 'huddle.getMyPostForDate'({ teamId, postDate }) {
    // requireIdentity: reachable via wormhole REST (bearer) and DDP alike.
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    if (!teamId || typeof teamId !== 'string') {
      throw new Meteor.Error('bad-request', 'teamId is required');
    }
    if (typeof postDate !== 'string' || !POST_DATE_RE.test(postDate)) {
      throw new Meteor.Error('bad-request', 'postDate must be a YYYY-MM-DD string');
    }

    const team = await getTeam(teamId);
    if (!team) {
      throw new Meteor.Error('not-found', 'Team not found');
    }
    const isMember = (team.members ?? []).includes(userId) || (team.admins ?? []).includes(userId);
    if (!isMember) {
      throw new Meteor.Error('forbidden', 'Not a team member');
    }

    const post = await rawDb().collection('huddlePosts').findOne(
      { teamId, userId, postDate, ...PUBLISHED },
      { sort: { createdAt: -1 } }
    );
    return { post: post ? await enrichPost(post) : null };
  },

  /** The caller's post linked to a clock session (by clockEventId), or null. */
  async 'huddle.getMyPostForSession'({ teamId, clockEventId }) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    if (!teamId || typeof teamId !== 'string') {
      throw new Meteor.Error('bad-request', 'teamId is required');
    }
    if (!clockEventId || typeof clockEventId !== 'string') {
      throw new Meteor.Error('bad-request', 'clockEventId is required');
    }

    const post = await rawDb().collection('huddlePosts').findOne(
      { teamId, userId, clockEventId, status: { $ne: 'draft' }, ...SESSION_POST_FILTER },
      { sort: SESSION_POST_SORT }
    );
    return { post: post ? await enrichPost(post) : null };
  },

  async 'huddle.deletePost'({ postId }) {
    const __t = Date.now();
    console.log('[DEBUG-881] deletePost start', postId);
    if (!this.userId) {
      throw new Meteor.Error('not-authorized', 'Authentication required');
    }
    if (!postId || !isValidId(postId)) {
      throw new Meteor.Error('bad-request', 'Invalid postId');
    }
    
    const post = await rawDb().collection('huddlePosts').findOne({ _id: toId(postId) });
    console.log('[DEBUG-881] deletePost', postId, 'const post = await rawDb().collection(h', Date.now() - __t);
    if (!post) {
      throw new Meteor.Error('not-found', 'Post not found');
    }
    
    const team = await getTeam(post.teamId);
    console.log('[DEBUG-881] deletePost', postId, 'const team = await getTeam(post.teamId);', Date.now() - __t);
    if (!team) {
      throw new Meteor.Error('not-found', 'Team not found');
    }
    
    const canModify = await canModifyPost(this.userId, post, team);
    console.log('[DEBUG-881] deletePost', postId, 'const canModify = await canModifyPost(th', Date.now() - __t);
    if (!canModify) {
      throw new Meteor.Error('forbidden', 'Cannot delete this post');
    }
    
    // Delete all comments for this post
    await rawDb().collection('huddleComments').deleteMany({ postId });
    console.log('[DEBUG-881] deletePost', postId, 'await rawDb().collection(huddleComments', Date.now() - __t);
    
    // Delete and capture the latest version atomically, including any edits
    // that landed after the authorization read above.
    const deletedPost = await rawDb()
      .collection('huddlePosts')
      .findOneAndDelete({ _id: toId(postId) });
    console.log('[DEBUG-881] deletePost', postId, '.findOneAndDelete({ _id: toId(postId) })', Date.now() - __t);
    if (deletedPost) {
      await rawDb().collection('inlineImageBackups').deleteOne({ _id: deletedPost._id });
    console.log('[DEBUG-881] deletePost', postId, 'await rawDb().collection(inlineImageBac', Date.now() - __t);
      // Pasted images in any version, whoever pasted them (an admin's edit
      // stores its pastes as the admin's), then the author's other uploads
      // only its earlier versions still showed.
      await discardUnreferencedInlineImages(
        [deletedPost.content?.text, ...(deletedPost.revisions ?? []).map((r) => r.text)].join('\n'),
      );
    console.log('[DEBUG-881] deletePost', postId, 'inline images', Date.now() - __t);
      await discardUnusedUploads(deletedPost.attachments ?? [], deletedPost.userId);
    console.log('[DEBUG-881] deletePost', postId, 'await discardUnusedUploads(deletedPost.a', Date.now() - __t);
      await discardRevisionUploads(deletedPost);
    console.log('[DEBUG-881] deletePost', postId, 'await discardRevisionUploads(deletedPost', Date.now() - __t);
      if (isAwaitingDelivery(deletedPost)) {
        // Best-effort: the post is already gone either way — a stale job
        // will simply find no post to publish and no-op.
        try {
          await cancelPostDelivery(postId);
        } catch (err) {
          console.error('[huddle] failed to cancel a deleted scheduled post\'s delivery job:', err);
        }
      }
    }
    
    console.log('[DEBUG-881] deletePost end', postId, Date.now() - __t);
    return 'ok';
  },
  
  async 'huddle.toggleLike'({ postId }) {
    if (!this.userId) {
      throw new Meteor.Error('not-authorized', 'Authentication required');
    }
    if (!postId || !isValidId(postId)) {
      throw new Meteor.Error('bad-request', 'Invalid postId');
    }
    
    const post = await rawDb().collection('huddlePosts').findOne({ _id: toId(postId) });
    if (!post) {
      throw new Meteor.Error('not-found', 'Post not found');
    }
    
    const team = await getTeam(post.teamId);
    if (!team) {
      throw new Meteor.Error('not-found', 'Team not found');
    }
    
    const isMember = (team.members ?? []).includes(this.userId) || (team.admins ?? []).includes(this.userId);
    if (!isMember) {
      throw new Meteor.Error('forbidden', 'Not a team member');
    }
    
    const likes = post.likes ?? [];
    const hasLiked = likes.includes(this.userId);
    
    // Not updatedAt: it is the post's edit version (post-revisions-core), and a
    // like changes no wording.
    let result;
    if (hasLiked) {
      result = await rawDb().collection('huddlePosts').updateOne(
        { _id: toId(postId) },
        { $pull: { likes: this.userId } }
      );
    } else {
      result = await rawDb().collection('huddlePosts').updateOne(
        { _id: toId(postId) },
        { $addToSet: { likes: this.userId } }
      );
    }
    
    // Fetch updated post to get correct like count
    const updated = await rawDb().collection('huddlePosts').findOne({ _id: toId(postId) });
    
    return { count: updated.likes?.length ?? 0 };
  },
  
  async 'huddle.addComment'({ postId, content, mentions }) {
    if (!this.userId) {
      throw new Meteor.Error('not-authorized', 'Authentication required');
    }
    if (!postId || !isValidId(postId)) {
      throw new Meteor.Error('bad-request', 'Invalid postId');
    }
    
    // Normalize content — accept plain string or { text } object
    const text = typeof content === 'string' ? content : content?.text;
    if (!text || !text.trim()) {
      throw new Meteor.Error('bad-request', 'content is required');
    }
    
    const post = await rawDb().collection('huddlePosts').findOne({ _id: toId(postId) });
    if (!post) {
      throw new Meteor.Error('not-found', 'Post not found');
    }
    
    const team = await getTeam(post.teamId);
    if (!team) {
      throw new Meteor.Error('not-found', 'Team not found');
    }
    
    const isMember = (team.members ?? []).includes(this.userId) || (team.admins ?? []).includes(this.userId);
    if (!isMember) {
      throw new Meteor.Error('forbidden', 'Not a team member');
    }
    // A still-pending scheduled post is hidden from the feed, but this method
    // has no visibility check of its own — without this, a comment (with its
    // own mention notification, carrying the text and a link to the post)
    // would leak it before delivery, through a side channel the "hidden until
    // delivered" guarantee was never meant to have.
    if (isAwaitingDelivery(post)) {
      throw new Meteor.Error('forbidden', 'This post is still scheduled and cannot be commented on yet');
    }

    // One server time for the comment (#959), so it never reads as edited.
    const commentedAt = new Date();
    const commentDoc = {
      _id: new ObjectId(),
      postId,
      userId: this.userId,
      content: text,
      mentions: mentions ?? [],
      createdAt: commentedAt,
      updatedAt: commentedAt,
    };
    
    await rawDb().collection('huddleComments').insertOne(commentDoc);
    
    // Increment comment count on post. Not updatedAt: it is the post's edit
    // version (post-revisions-core), and a comment changes no wording.
    await rawDb().collection('huddlePosts').updateOne(
      { _id: toId(postId) },
      { $inc: { commentCount: 1 } }
    );
    
    // Send notifications
    const commenterInfo = await getUserInfo(this.userId);
    const commenterName = commenterInfo.userName;
    
    const commentData = {
      postId,
      teamId: String(post.teamId),
      url: huddlePostUrl(String(post.teamId), postId),
    };
    const sends = [];

    // Notify post author (if not the commenter)
    if (post.userId !== this.userId) {
      sends.push(createNotification({
        userId: post.userId,
        title: `${commenterName} commented on your post`,
        body: text.substring(0, 100),
        data: { type: 'huddle-comment', ...commentData },
      }));
    }

    // Notify mentioned users (skip commenter and post author). Their own type,
    // so a mention and a reply to your post are separate preferences (#784).
    const mentionedIds = [...new Set(Array.isArray(mentions) ? mentions : [])].filter(
      (id) => id !== this.userId && id !== post.userId,
    );
    for (const mentionedUserId of mentionedIds) {
      sends.push(createNotification({
        userId: mentionedUserId,
        title: `${commenterName} mentioned you in a comment`,
        body: text.substring(0, 100),
        data: { type: 'huddle-comment-mention', ...commentData },
      }));
    }

    const failed = (await Promise.allSettled(sends)).filter((r) => r.status === 'rejected');
    for (const { reason } of failed) console.error('[huddle] comment notification failed:', reason);
    
    return { id: commentDoc._id.toHexString() };
  },
  
  async 'huddle.getComments'({ postId }) {
    if (!this.userId) {
      throw new Meteor.Error('not-authorized', 'Authentication required');
    }
    if (!postId || !isValidId(postId)) {
      throw new Meteor.Error('bad-request', 'Invalid postId');
    }
    
    const post = await rawDb().collection('huddlePosts').findOne({ _id: toId(postId) });
    if (!post) {
      throw new Meteor.Error('not-found', 'Post not found');
    }
    
    const team = await getTeam(post.teamId);
    if (!team) {
      throw new Meteor.Error('not-found', 'Team not found');
    }
    
    const isMember = (team.members ?? []).includes(this.userId) || (team.admins ?? []).includes(this.userId);
    if (!isMember) {
      throw new Meteor.Error('forbidden', 'Not a team member');
    }
    
    const comments = await rawDb().collection('huddleComments')
      .find({ postId })
      .sort({ createdAt: 1 })
      .toArray();
    
    const enriched = await Promise.all(comments.map(comment => enrichComment(comment)));
    
    return { comments: enriched };
  },
  
  async 'huddle.deleteComment'({ commentId }) {
    if (!this.userId) {
      throw new Meteor.Error('not-authorized', 'Authentication required');
    }
    if (!commentId || !isValidId(commentId)) {
      throw new Meteor.Error('bad-request', 'Invalid commentId');
    }
    
    const comment = await rawDb().collection('huddleComments').findOne({ _id: toId(commentId) });
    if (!comment) {
      throw new Meteor.Error('not-found', 'Comment not found');
    }
    
    const post = await rawDb().collection('huddlePosts').findOne({ _id: toId(comment.postId) });
    if (!post) {
      throw new Meteor.Error('not-found', 'Post not found');
    }
    
    const team = await getTeam(post.teamId);
    if (!team) {
      throw new Meteor.Error('not-found', 'Team not found');
    }
    
    // Check if user can modify (using comment's userId for authorship check)
    const isAuthor = comment.userId === this.userId;
    const isTeamAdmin = (team.admins ?? []).includes(this.userId);
    const orgRole = await getOrgRole(this.userId, team);
    const isOrgOwner = orgRole === 'owner';
    const canModify = isAuthor || isTeamAdmin || isOrgOwner;
    
    if (!canModify) {
      throw new Meteor.Error('forbidden', 'Cannot delete this comment');
    }
    
    // Delete the comment
    await rawDb().collection('huddleComments').deleteOne({ _id: toId(commentId) });
    
    // Decrement comment count on post (not updatedAt, as in addComment).
    await rawDb().collection('huddlePosts').updateOne(
      { _id: toId(comment.postId) },
      { $inc: { commentCount: -1 } }
    );
    
    return 'ok';
  },

  async 'huddle.getPostsByTicket'({ ticketId } = {}) {
    const identity = await requireIdentity(this);
    if (!ticketId) throw new Meteor.Error('bad-request', 'ticketId is required');
    // Only teams the caller is on now: a post's audience is fixed when it is
    // written, so someone who has left a team must not read its private posts.
    const teams = await rawDb()
      .collection('teams')
      .find({ $or: [{ members: identity.userId }, { admins: identity.userId }] }, { projection: { _id: 1 } })
      .toArray();
    const teamIds = teams.flatMap((t) => [String(t._id), toId(String(t._id))]);
    const posts = await rawDb()
      .collection('huddlePosts')
      .find({
        ticketIds: ticketId,
        teamId: { $in: teamIds },
        ...PUBLISHED,
        $and: [visibleTo(identity.userId), audienceFilter(identity.userId)],
      })
      .sort({ createdAt: -1 })
      .toArray();
    const enriched = await Promise.all(posts.map(enrichPost));
    return { posts: enriched };
  },
});
