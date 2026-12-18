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
 * A reconfirmation names this version; the client derives the same value
 * (superChatFeed: `editedAt ?? time`).
 */
export function postVersion(post) {
  const time = (value) => new Date(value).getTime();
  if (post.updatedAt && time(post.updatedAt) !== time(post.createdAt)) {
    return new Date(post.updatedAt);
  }
  return new Date(post.deliveredAt ?? post.deliverAt ?? post.createdAt);
}

/** postVersion as an aggregation expression, read after the edit's writes. */
const VERSION_EXPR = {
  $cond: [
    { $ne: ['$updatedAt', '$createdAt'] },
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
  return parsed;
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
