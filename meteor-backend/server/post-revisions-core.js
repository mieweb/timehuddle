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
 * The update an edit runs, as a pipeline so the outgoing text joins
 * `revisions` in the same write that replaces it: a concurrent edit can't
 * slip between the read and the write and lose a version. `set` is the
 * fields to write; every value goes in as a literal, so text such as `$x`
 * is never read as a field path. An edit that keeps the text (tickets or
 * attachments only) adds no version. `reconfirmation` is the reply's new
 * confirmation, or null to clear one the edit made stale.
 */
export function editUpdate({ set, text, reconfirmation }) {
  const currentText = { $ifNull: ['$content.text', ''] };
  const literals = Object.fromEntries(
    Object.entries(set).map(([key, value]) => [key, { $literal: value }]),
  );
  // A scheduled post nobody has received yet has no version anyone saw.
  const undelivered = {
    $and: [{ $gt: ['$deliverAt', null] }, { $not: [{ $gt: ['$deliveredAt', null] }] }],
  };
  return [
    {
      $set: {
        revisions: {
          $cond: [
            { $or: [{ $eq: [currentText, { $literal: text }] }, undelivered] },
            '$revisions',
            {
              $concatArrays: [
                { $ifNull: ['$revisions', []] },
                // When this wording was first seen: its last edit, or when the
                // post went out (a scheduled post's delivery, else its creation),
                // whichever is later. The original's time is the post's send
                // time, which is how the history tells it apart.
                [{ text: currentText, time: { $max: ['$updatedAt', '$deliveredAt', '$createdAt'] } }],
              ],
            },
          ],
        },
      },
    },
    { $set: literals },
    reconfirmation
      ? { $set: { reconfirmation: { $literal: reconfirmation } } }
      : { $unset: 'reconfirmation' },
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
