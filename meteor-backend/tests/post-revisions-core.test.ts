/**
 * Unit tests for post-revisions-core (server/post-revisions-core.js): a post's
 * earlier wording and its author's reconfirmations (mieweb/ui#887).
 */
import { describe, it, expect } from 'vitest';

import {
  MAX_REVIEWED_EDITS,
  editUpdate,
  parseReviewedEdits,
  reconfirmationOut,
  revisionsOut,
} from '../server/post-revisions-core';

const isId = (id: string) => /^[0-9a-f]{24}$/.test(id);
const ID = '6b2562d67ccc292c882a7daa';
const AT = new Date('2026-12-18T17:04:13.000Z');

describe('editUpdate', () => {
  it('adds the outgoing text to revisions only when the text changes', () => {
    const [revisions] = editUpdate({ set: {}, text: 'new', reconfirmation: null });
    const cond = revisions.$set.revisions.$cond;
    expect(cond[0].$or[0]).toEqual({
      $eq: [{ $ifNull: ['$content.text', ''] }, { $literal: 'new' }],
    });
    // Unchanged text (or a scheduled post not yet delivered) keeps the list as it was.
    expect(cond[1]).toBe('$revisions');
    // Changed text appends the version being replaced, stamped when it was first seen.
    expect(cond[2].$concatArrays[1]).toEqual([
      {
        text: { $ifNull: ['$content.text', ''] },
        time: { $max: ['$updatedAt', '$deliveredAt', '$createdAt'] },
      },
    ]);
  });

  it('writes every field as a literal, so text like "$x" is not a field path', () => {
    const [, fields] = editUpdate({
      set: { content: { text: '$price' }, updatedAt: AT },
      text: '$price',
      reconfirmation: null,
    });
    expect(fields.$set).toEqual({
      content: { $literal: { text: '$price' } },
      updatedAt: { $literal: AT },
    });
  });

  it('sets a new confirmation, or clears one the edit made stale', () => {
    const review = { replyVersion: AT, time: AT, edits: [{ messageId: ID, editedAt: AT }] };
    expect(editUpdate({ set: {}, text: 'x', reconfirmation: review })[2]).toEqual({
      $set: { reconfirmation: { $literal: review } },
    });
    expect(editUpdate({ set: {}, text: 'x', reconfirmation: null })[2]).toEqual({
      $unset: 'reconfirmation',
    });
  });
});

describe('parseReviewedEdits', () => {
  it('reads ids and edit times', () => {
    expect(parseReviewedEdits([{ messageId: ID, editedAt: AT.toISOString() }], isId)).toEqual([
      { messageId: ID, editedAt: AT },
    ]);
    expect(parseReviewedEdits([], isId)).toEqual([]);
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
