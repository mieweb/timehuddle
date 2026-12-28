/**
 * Unit tests for huddle-url-core (server/huddle-url-core.js): where a clock notice opens.
 */
import { describe, it, expect } from 'vitest';

import { huddleUrl } from '../server/huddle-url-core';

describe('huddleUrl', () => {
  it('opens the Huddle post when there is one', () => {
    expect(huddleUrl({ teamId: 't1', postId: 'abc123' })).toBe(
      '/app/huddle?postId=abc123&teamId=t1',
    );
  });

  it("opens the team's Huddle, never the profile Work tab, without a post", () => {
    expect(huddleUrl({ teamId: 't1' })).toBe('/app/huddle?team=t1');
  });

  it('opens a conversation when there is no post (#957)', () => {
    expect(huddleUrl({ teamId: 't1', conversationId: 'c1' })).toBe(
      '/app/huddle?team=t1&conversation=conversation:c1',
    );
  });
});
