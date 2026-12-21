/**
 * Unit tests for post-revisions-core (server/post-revisions-core.js): a post's
 * earlier wording and its author's reconfirmations (mieweb/ui#887).
 */
import { describe, it, expect } from 'vitest';

import {
  MAX_REVIEWED_EDITS,
  editUpdate,
  parseReviewedEdits,
  postVersion,
  reconfirmUpdate,
  reconfirmationOut,
  revisionsOut,
} from '../server/post-revisions-core';

const isId = (id: string) => /^[0-9a-f]{24}$/.test(id);
const ID = '6b2562d67ccc292c882a7daa';
const AT = new Date('2026-12-18T17:04:13.000Z');

describe('editUpdate', () => {
  const base = { set: {}, text: 'new', editedAt: AT, metadataChanged: false, reconfirmEdits: [] };
  const textChanged = { $ne: [{ $ifNull: ['$content.text', ''] }, { $literal: 'new' }] };

  it('records the replaced version and moves updatedAt only when something changes', () => {
    const [first] = editUpdate(base);
    // Changed: the text differs, or the caller changed attachments/tickets.
    expect(first.$set._editChanged).toEqual({ $or: [textChanged, false] });
    expect(editUpdate({ ...base, metadataChanged: true })[0].$set._editChanged).toEqual({
      $or: [textChanged, true],
    });
    const [when, append, keep] = first.$set.revisions.$cond;
    // Not while a scheduled post is still undelivered.
    expect(when.$and[0]).toEqual(first.$set._editChanged);
    expect(keep).toBe('$revisions');
    // Stamped when that version was first seen.
    expect(append.$concatArrays[1]).toEqual([
      {
        text: { $ifNull: ['$content.text', ''] },
        time: { $max: ['$updatedAt', '$deliveredAt', '$createdAt'] },
      },
    ]);
    // A save that changes nothing leaves updatedAt, so no version time drifts;
    // a change moves it past the replaced version, even if it landed late.
    const outgoing = { $max: ['$updatedAt', '$deliveredAt', '$createdAt'] };
    expect(first.$set.updatedAt).toEqual({
      $cond: [
        first.$set._editChanged,
        { $max: [{ $literal: AT }, { $add: [outgoing, 1] }] },
        '$updatedAt',
      ],
    });
  });

  it('writes every field as a literal, so text like "$x" is not a field path', () => {
    const [, fields] = editUpdate({ ...base, set: { content: { text: '$price' } }, text: '$price' });
    expect(fields.$set).toEqual({ content: { $literal: { text: '$price' } } });
  });

  it('confirms the new version with reviewed edits, else clears a confirmation a change made stale', () => {
    const edits = [{ messageId: ID, editedAt: AT }];
    const confirmed = editUpdate({ ...base, reconfirmEdits: edits })[2].$set.reconfirmation;
    // Stamped no earlier than the version it confirms.
    expect(confirmed.time).toEqual({ $max: [{ $literal: AT }, confirmed.replyVersion] });
    expect(confirmed.edits).toEqual({ $literal: edits });
    expect(confirmed.replyVersion.$cond[1]).toBe('$updatedAt');
    expect(editUpdate(base)[2].$set.reconfirmation).toEqual({
      $cond: ['$_editChanged', '$$REMOVE', '$reconfirmation'],
    });
    expect(editUpdate(base).at(-1)).toEqual({ $unset: '_editChanged' });
  });
});

describe('postVersion', () => {
  const sent = new Date('2026-12-18T10:00:00.000Z');
  it('is the last edit, or when the post went out', () => {
    expect(postVersion({ createdAt: sent, updatedAt: sent })).toEqual(sent);
    expect(postVersion({ createdAt: sent, updatedAt: AT })).toEqual(AT);
    expect(postVersion({ createdAt: sent })).toEqual(sent);
    // A scheduled post goes out when it is delivered.
    expect(postVersion({ createdAt: sent, updatedAt: sent, deliverAt: AT, deliveredAt: AT })).toEqual(AT);
  });

  it('treats an in-place wrap-up as no edit, but not an edit made after it', () => {
    const later = new Date(AT.getTime() + 60_000);
    expect(postVersion({ createdAt: sent, updatedAt: AT, wrapUpAt: AT })).toEqual(sent);
    expect(postVersion({ createdAt: sent, updatedAt: later, wrapUpAt: AT })).toEqual(later);
  });
});

describe('parseReviewedEdits', () => {
  it('reads ids and edit times', () => {
    expect(parseReviewedEdits([{ messageId: ID, editedAt: AT.toISOString() }], isId)).toEqual([
      { messageId: ID, editedAt: AT },
    ]);
    expect(parseReviewedEdits([], isId)).toEqual([]);
  });

  it('keeps the newest version reviewed of each post', () => {
    const later = new Date(AT.getTime() + 1000);
    const OTHER = '6b2562d67ccc292c882a7dab';
    expect(
      parseReviewedEdits(
        [
          { messageId: ID, editedAt: AT.toISOString() },
          { messageId: OTHER, editedAt: AT.toISOString() },
          { messageId: ID, editedAt: later.toISOString() },
        ],
        isId,
      ),
    ).toEqual([
      { messageId: ID, editedAt: later },
      { messageId: OTHER, editedAt: AT },
    ]);
  });

  it('rejects anything that is not a list of valid edits', () => {
    expect(parseReviewedEdits('nope', isId)).toBeNull();
    expect(parseReviewedEdits([{ messageId: 'bad', editedAt: AT.toISOString() }], isId)).toBeNull();
    expect(parseReviewedEdits([{ messageId: ID, editedAt: 'never' }], isId)).toBeNull();
    expect(parseReviewedEdits([{ messageId: ID }], isId)).toBeNull();
    expect(parseReviewedEdits([null], isId)).toBeNull();
    const tooMany = Array.from({ length: MAX_REVIEWED_EDITS + 1 }, () => ({
      messageId: ID,
      editedAt: AT.toISOString(),
    }));
    expect(parseReviewedEdits(tooMany, isId)).toBeNull();
  });
});

describe('revisionsOut', () => {
  it('is always an array, with ISO times', () => {
    expect(revisionsOut({})).toEqual([]);
    expect(revisionsOut({ revisions: [{ text: 'first', time: AT }] })).toEqual([
      { text: 'first', time: AT.toISOString() },
    ]);
  });
});

describe('reconfirmationOut', () => {
  it('is null without one, so a cleared confirmation reaches the client', () => {
    expect(reconfirmationOut({})).toBeNull();
  });

  it('gives ISO times', () => {
    expect(
      reconfirmationOut({
        reconfirmation: { replyVersion: AT, time: AT, edits: [{ messageId: ID, editedAt: AT }] },
      }),
    ).toEqual({
      replyVersion: AT.toISOString(),
      time: AT.toISOString(),
      edits: [{ messageId: ID, editedAt: AT.toISOString() }],
    });
  });
});

describe('reconfirmUpdate', () => {
  const edits = [{ messageId: ID, editedAt: AT }];
  const [stage] = reconfirmUpdate({ replyVersion: AT, time: AT, edits });
  const { reconfirmation } = stage.$set;

  it('stamps the version, and a time after any confirmation of it it merges with', () => {
    expect(reconfirmation.replyVersion).toEqual({ $literal: AT });
    expect(reconfirmation.time).toEqual({
      $max: [
        { $literal: AT },
        {
          $cond: [
            { $eq: ['$reconfirmation.replyVersion', { $literal: AT }] },
            { $add: ['$reconfirmation.time', 1] },
            null,
          ],
        },
      ],
    });
  });

  it('merges with a stored confirmation of the same version only, capped', () => {
    const [merged, cap] = reconfirmation.edits.$slice;
    expect(cap).toBe(-200);
    const [kept, added] = merged.$concatArrays;
    // Stored edits count only when they confirm the same reply version.
    expect(kept.$filter.input.$cond[0]).toEqual({
      $eq: ['$reconfirmation.replyVersion', { $literal: AT }],
    });
    expect(added.$filter.input).toEqual({ $literal: edits });
    // A stored edit gives way to an incoming one at its version or newer; an
    // incoming one gives way only to a strictly newer stored one.
    const beats = (filter: { cond: { $not: [{ $gt: [{ $size: { $filter: { cond: { $and: object[] } } } }, number] }] } }) =>
      Object.keys(filter.cond.$not[0].$gt[0].$size.$filter.cond.$and[1])[0];
    expect(beats(kept.$filter)).toBe('$gte');
    expect(beats(added.$filter)).toBe('$gt');
  });
});
