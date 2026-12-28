/**
 * Where a Huddle notice leads: a post when there is one, else a conversation
 * (#957), else the team's Huddle.
 */
export function huddleUrl({ teamId, postId, conversationId }) {
  if (postId) return `/app/huddle?postId=${postId}&teamId=${teamId}`;
  if (conversationId) return `/app/huddle?team=${teamId}&conversation=conversation:${conversationId}`;
  return `/app/huddle?team=${teamId}`;
}
