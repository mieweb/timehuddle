/** Where a clock notice leads: a Huddle post when there is one, else the team's Huddle. */
export function huddleUrl({ teamId, postId }) {
  return postId ? `/app/huddle?postId=${postId}&teamId=${teamId}` : `/app/huddle?team=${teamId}`;
}
