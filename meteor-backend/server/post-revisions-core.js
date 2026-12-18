/**
 * A post's earlier wording and its author's confirmations that a reply still
 * stands (#887 in mieweb/ui). Pure: no database, so it unit-tests on its own.
 *
 * - `revisions`: past text versions, oldest first, each with the time it was
 *   written (the post's send time, then each edit's). The current text stays
 *   in `content.text`. SuperChat shows them from "(edited)".
 * - `reconfirmation`: on a reply, the author's word that it still stands after
 *   earlier posts changed, naming the versions they reviewed. SuperChat stops
 *   flagging the reply once every edit since it was sent is covered.
 */

/** The most edits one confirmation may name: a conversation's worth. */
export const MAX_REVIEWED_EDITS = 200;

const toDate = (value) => {
  const date = value instanceof Date ? value : new Date(typeof value === 'string' ? value : NaN);
  return Number.isNaN(date.getTime()) ? null : date;
};

const iso = (value) => (value instanceof Date ? value.toISOString() : String(value));

/**
 * A post's current version, as SuperChat reads it: its last edit, or when it
 * went out if never edited (a scheduled post's delivery, else its creation).
 * A plan post whose last change was its in-place wrap-up (before #957, and
 * from older apps) counts as never edited. A reconfirmation names this
 * version; the client derives the same value (superChatFeed: `postEditedAt`,
 * then `editedAt ?? time`).
 */
export function postVersion(post) {
  const time = (value) => (value ? new Date(value).getTime() : NaN);
  const updated = time(post.updatedAt);
  if (post.updatedAt && updated !== time(post.createdAt) && updated !== time(post.wrapUpAt)) {
    return new Date(post.updatedAt);
  }
  return new Date(post.deliveredAt ?? post.deliverAt ?? post.createdAt);
}

/** postVersion as an aggregation expression, read after the edit's writes. */
const VERSION_EXPR = {
  $cond: [
    { $and: [{ $ne: ['$updatedAt', '$createdAt'] }, { $ne: ['$updatedAt', '$wrapUpAt'] }] },
    '$updatedAt',
    { $ifNull: ['$deliveredAt', { $ifNull: ['$deliverAt', '$createdAt'] }] },
  ],
};

/**
 * The update an edit runs, as a pipeline so the outgoing version joins
 * `revisions` in the same write that replaces it: a concurrent edit can't
 * slip between the read and the write and lose a version.
 *
 * Every save that changes the post, its text or only its attachments,
 * tickets or wrap-up (`metadataChanged`), records the version it replaces,
 * as SuperChat's own `applyMessageEdit` does, and moves `updatedAt` to
 * `editedAt`. A save that changes nothing touches neither. So each
 * version's time stays the time it appeared: no save moves `updatedAt`
 * without leaving the version before it in the history.
 *
 * `set` is the fields to write (not `updatedAt`); every value goes in as a
 * literal, so text such as `$x` is never read as a field path.
 * `reconfirmEdits` are the earlier posts' versions the author reviewed, which
 * confirm this post's new version; without them, a change clears any
 * confirmation it made stale.
 */
export function editUpdate({ set, text, editedAt, metadataChanged, reconfirmEdits }) {
  const currentText = { $ifNull: ['$content.text', ''] };
  const changed = { $or: [{ $ne: [currentText, { $literal: text }] }, metadataChanged === true] };
  // A scheduled post nobody has received yet has no version anyone saw.
  const undelivered = {
    $and: [{ $gt: ['$deliverAt', null] }, { $not: [{ $gt: ['$deliveredAt', null] }] }],
  };
  const literals = Object.fromEntries(
    Object.entries(set).map(([key, value]) => [key, { $literal: value }]),
  );
  // When the version being replaced was first seen: its last edit, or when the
  // post went out (a scheduled post's delivery, else its creation), whichever
  // is later. The original's time is the post's send time, which is how the
  // history tells it apart.
  const outgoingTime = { $max: ['$updatedAt', '$deliveredAt', '$createdAt'] };
  return [
    {
      $set: {
        _editChanged: changed,
        revisions: {
          $cond: [
            { $and: [changed, { $not: [undelivered] }] },
            {
              $concatArrays: [
                { $ifNull: ['$revisions', []] },
                [{ text: currentText, time: outgoingTime }],
              ],
            },
            '$revisions',
          ],
        },
        // `editedAt` is read before the write, so an edit that started first
        // can land second. Always later than the version it replaces, so
        // version times only ever increase whatever order edits land in.
        updatedAt: {
          $cond: [
            changed,
            { $max: [{ $literal: editedAt }, { $add: [outgoingTime, 1] }] },
            '$updatedAt',
          ],
        },
      },
    },
    { $set: literals },
    {
      $set: {
        reconfirmation: reconfirmEdits?.length
          ? {
              replyVersion: VERSION_EXPR,
              // Never before the version it confirms: a late edit's version can
              // land after `editedAt`, and SuperChat ignores a confirmation
              // older than its reply's version.
              time: { $max: [{ $literal: editedAt }, VERSION_EXPR] },
              edits: { $literal: reconfirmEdits },
            }
          : { $cond: ['$_editChanged', '$$REMOVE', '$reconfirmation'] },
      },
    },
    { $unset: '_editChanged' },
  ];
}

/**
 * The versions of earlier posts a reply's author reviewed, checked, or null
 * when `edits` isn't a usable list. `isId` validates a post id.
 */
export function parseReviewedEdits(edits, isId) {
  if (!Array.isArray(edits) || edits.length > MAX_REVIEWED_EDITS) return null;
  const parsed = [];
  for (const edit of edits) {
    const editedAt = toDate(edit?.editedAt);
    if (!editedAt || typeof edit.messageId !== 'string' || !isId(edit.messageId)) return null;
    parsed.push({ messageId: edit.messageId, editedAt });
  }
  return newestPerPost(parsed);
}

/** One edit per post: the newest version reviewed of each, in first-seen order. */
function newestPerPost(edits) {
  const newest = new Map();
  for (const edit of edits) {
    const seen = newest.get(edit.messageId);
    if (!seen || edit.editedAt > seen.editedAt) newest.set(edit.messageId, edit);
  }
  return [...newest.values()];
}

/**
 * The update a reconfirmation runs, as a pipeline so it merges with the one
 * already stored in the same write. A confirmation of the same `replyVersion`
 * keeps the posts the new one doesn't name (another Huddle grouping can show
 * the reply against different posts) and, per post, the newer version
 * reviewed: a delayed request can't undo a later one. A confirmation of
 * another version is replaced. `edits` comes from parseReviewedEdits.
 */
export function reconfirmUpdate({ replyVersion, time, edits }) {
  const incoming = { $literal: edits };
  const sameVersion = { $eq: ['$reconfirmation.replyVersion', { $literal: replyVersion }] };
  const stored = { $cond: [sameVersion, { $ifNull: ['$reconfirmation.edits', []] }, []] };
  // Whether `list` names `edit`'s post at a version that `beats` it.
  const named = (list, edit, beats) => ({
    $gt: [
      {
        $size: {
          $filter: {
            input: list,
            as: 'other',
            cond: {
              $and: [
                { $eq: ['$$other.messageId', `${edit}.messageId`] },
                { [beats]: ['$$other.editedAt', `${edit}.editedAt`] },
              ],
            },
          },
        },
      },
      0,
    ],
  });
  return [
    {
      $set: {
        reconfirmation: {
          replyVersion: { $literal: replyVersion },
          // Always after the confirmation it merges with: the merged edits keep
          // reviews newer than `time` can be (a delayed request), and SuperChat
          // and the client cache both go by the confirmation's time.
          time: {
            $max: [
              { $literal: time },
              { $cond: [sameVersion, { $add: ['$reconfirmation.time', 1] }, null] },
            ],
          },
          edits: {
            $slice: [
              {
                $concatArrays: [
                  // Stored edits no incoming one matches or passes...
                  {
                    $filter: {
                      input: stored,
                      as: 'kept',
                      cond: { $not: [named(incoming, '$$kept', '$gte')] },
                    },
                  },
                  // ...then incoming ones no stored edit passes.
                  {
                    $filter: {
                      input: incoming,
                      as: 'added',
                      cond: { $not: [named(stored, '$$added', '$gt')] },
                    },
                  },
                ],
              },
              -MAX_REVIEWED_EDITS,
            ],
          },
        },
      },
    },
  ];
}

/** A post's `revisions` for the client, oldest first: ISO times, always an array. */
export function revisionsOut(post) {
  return (post.revisions ?? []).map((revision) => ({
    text: typeof revision.text === 'string' ? revision.text : '',
    time: iso(revision.time),
  }));
}

/**
 * A post's `reconfirmation` for the client, or null. Always present: a live
 * `changed` that left it out would keep a cleared one in the client cache,
 * which merges fields.
 */
export function reconfirmationOut(post) {
  const review = post.reconfirmation;
  if (!review) return null;
  return {
    replyVersion: iso(review.replyVersion),
    time: iso(review.time),
    edits: (review.edits ?? []).map((edit) => ({
      messageId: edit.messageId,
      editedAt: iso(edit.editedAt),
    })),
  };
}
