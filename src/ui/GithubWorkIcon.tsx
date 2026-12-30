/** A GitHub pull request's or issue's icon, named for screen readers. */
import { CircleDotIcon } from '@mieweb/ui';
// @mieweb/ui has an issue icon but no pull request one.
import { GitPullRequest } from 'lucide-react';
import React from 'react';

/** The icon's names (the translation seam for this component). */
export const githubWorkIconText = { pullRequest: 'Pull request', issue: 'Issue' };

export const GithubWorkIcon: React.FC<{ isPR: boolean }> = ({ isPR }) => {
  const Icon = isPR ? GitPullRequest : CircleDotIcon;
  return (
    <Icon
      aria-label={isPR ? githubWorkIconText.pullRequest : githubWorkIconText.issue}
      className="size-4 shrink-0 text-muted-foreground"
    />
  );
};
