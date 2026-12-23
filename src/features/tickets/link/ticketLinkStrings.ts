/**
 * User-facing text for linking a TimeHuddle ticket to an external issue.
 *
 * Kept in one module, like `../ticketRemovalStrings.ts`, as the seam a
 * translation library will plug into. Anything built from a value is a
 * function so a translation can place it.
 */
export const ticketLinkText = {
  sectionTitle: 'Linked Issue',
  notLinked: 'Not linked. This ticket is tracked in TimeHuddle only.',
  add: 'Add link',
  change: 'Change',
  remove: 'Unlink',
  from: 'from',
  save: 'Save',
  saving: 'Saving…',
  cancel: 'Cancel',
  redmine: 'Redmine',
  /** The open GitHub pull requests and issues linked in the ticket's descriptions (#981). */
  linkedGithubWork: 'Open linked GitHub work',
  github: 'GitHub',
  /** For a link to anywhere else: the badge shows the site it points at. */
  linkSource: (host: string) => host,
  openIssue: (ref: string) => `Open issue ${ref} in Redmine`,
  openGithub: (url: string) => `Open link ${url}`,
  /** "New · Assigned to Grace Oduya" — the live facts about the linked issue, as quiet text. */
  statusAndAssignee: (status: string | null, assignee: string | null) =>
    [status, assignee ? `Assigned to ${assignee}` : 'Unassigned'].filter(Boolean).join(' · '),
  /** The linked issue's own fields, listed under its source line. */
  issueFields: 'Issue fields',
  typeField: 'Type',
  labelsField: 'Labels',
  milestoneField: 'Milestone',
  goToSettings: 'Go to Settings',
  /** Under a link shown as an issue that this viewer can't read (#873); `source` is e.g. "GitHub". */
  plainConnect: (source: string) =>
    `Connect ${source} in Settings to see this issue's status, labels and comments here.`,
  plainNoAccess: (source: string) =>
    `Your ${source} account can't open this issue, so it shows as a plain link. It may be private, moved or deleted, or its organization may need to approve TimeHuddle.`,
  sourceRateLimited: (source: string) =>
    `${source}'s rate limit was hit, so this issue's details can't show right now. Try again in a few minutes.`,
  sourceUnreachable: (source: string) =>
    `Couldn't reach ${source}, so this issue's details can't show right now.`,

  linkLabel: 'Link',
  linkPlaceholder: 'Paste a link to an issue, a pull request, a doc…',
  /** "Convert to PM issue": the ticket will go by the ID the link names. */
  convertTo: (prefix: string, pullRequest: boolean) =>
    `Convert to ${prefix} ${pullRequest ? 'pull request' : 'issue'}`,
  /** A GitHub issue or pull request: the ticket shows it as one. */
  displayAsGitHub: (pullRequest: boolean) => `Display as GitHub ${pullRequest ? 'PR' : 'issue'}`,
  orKeepAsLink: 'Or save it as a plain link.',
  convertedTo: (id: string) => `This ticket will go by ${id}.`,
  keepAsLink: 'Keep as a plain link',
  useRedmine: 'Link a Redmine issue instead',
  useLink: 'Use a link instead',

  redmineModeLabel: 'Redmine issue',
  modeExisting: 'Existing issue',
  modeNew: 'New issue',
  existingLabel: 'Issue number or link',
  existingPlaceholder: '#1234 or a Redmine issue link',
  find: 'Find',
  finding: 'Finding…',
  needNumberOrLink: 'Enter an issue number or paste a link to a Redmine issue.',
  notFound: 'No issue found. It may not exist, or you may not have access to it.',
  previewLabel: 'Issue to link',
  projectLabel: 'Project',
  projectPlaceholder: 'Choose a project',
  trackerLabel: 'Tracker',
  loadingProjects: 'Loading your Redmine projects',
  newIssueHelp:
    "The issue gets this ticket's title, description and priority, and is assigned to you.",

  redmineNeeded: 'Connect your Redmine account in Settings to link a Redmine issue.',
  otherServer:
    "Your Redmine account is on a different server from the one this TimeHuddle uses, so its issues can't be linked or shown here.",
  httpsOnly: 'Enter a full link starting with https://',
  linkFailed: "Couldn't save the link. Please try again.",
  removedNotReplaced:
    "The Redmine link was removed, but the new link couldn't be saved. Save again to add it.",
  staleLink: 'Someone else changed this ticket’s link. Reload the ticket and try again.',
  createdNotLinked: (ref: string) =>
    `Redmine issue ${ref} was created, but linking it to this ticket failed. Save again to link it.`,
  ticketCreatedLinkFailed: (reason: string) =>
    `The ticket was created, but it could not be linked: ${reason} Open the ticket to try again.`,
  openTicketToLink: 'Open the ticket to link it.',

  removeConfirm:
    'Unlink this issue? The ticket stays in TimeHuddle, and nothing changes in the linked system.',
  removeAction: 'Unlink',
  removing: 'Unlinking…',
  saveFailed: "Couldn't save the ticket. Please try again.",

  warnUnsent: (duration: string, ref: string) =>
    `${duration} you logged on this ticket hasn't been sent to Redmine ${ref} yet. It stays with ${ref}: you can still send it from the Clock page, or choose "Never send" there.`,
  warnSent: (duration: string, ref: string) =>
    `${duration} you already sent stays on Redmine ${ref}.`,
  warnFutureTime: 'Time you log from now on goes to the new issue.',
  warnEarlierTime: (duration: string) =>
    `You've already logged ${duration} on this ticket. That time stays in TimeHuddle; only time logged from now on can be sent to Redmine.`,
  warnTeammates: (count: number) =>
    count === 1
      ? '1 teammate who logged time on this ticket will be notified.'
      : `${count} teammates who logged time on this ticket will be notified.`,
};

/** The `action` values a link change is recorded under in a ticket's activity. */
const LINK_ACTIVITY_LABELS: Record<string, string> = {
  linked: 'Linked ticket',
  relinked: 'Changed linked issue',
  unlinked: 'Unlinked ticket',
};

/** The activity-feed label for a link change, or null for any other action. */
export function linkActivityLabel(action: unknown): string | null {
  return typeof action === 'string' ? (LINK_ACTIVITY_LABELS[action] ?? null) : null;
}

/**
 * The sentence after the actor's name on the ticket's own timeline for a link
 * change, or null for any other event. The payload carries issue ids only.
 */
export function linkActivitySentence(payload: Record<string, unknown>): string | null {
  const ref = (id: unknown) =>
    typeof id === 'string' && id ? `Redmine #${id}` : 'a Redmine issue';
  switch (payload.action) {
    case 'linked':
      return `linked this ticket to ${ref(payload.issueId)}`;
    case 'relinked':
      return `moved this ticket's link from ${ref(payload.previousIssueId)} to ${ref(payload.issueId)}`;
    case 'unlinked':
      return `unlinked this ticket from ${ref(payload.previousIssueId)}`;
    default:
      return null;
  }
}
