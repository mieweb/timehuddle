import {
  Alert,
  Badge,
  Button,
  ButtonGroup,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Select,
  Text,
} from '@mieweb/ui';
import { CircleHelp } from 'lucide-react';
import React, { useCallback, useEffect, useState } from 'react';

import {
  ApiError,
  repoLinksApi,
  type LinkableRepo,
  type RepoLink,
  type RepoLinksAnswer,
  type RepoSyncResult,
} from '../../lib/api';
import { DOCS_SITE_URL, LEGAL_TEXT } from '../../ui/legal';

import { LinkConfirmDialog, UnlinkDialog, shareWarning } from './RepoLinkDialogs';

/** The setup and linking guide (docs/github-connect.md), published from main by GitHub Pages. */
const REPO_LINKS_GUIDE_URL = `${DOCS_SITE_URL}/github-connect.html#linking-repositories-to-teams`;

export const REPO_LINKS_STRINGS = {
  title: 'GitHub repositories',
  description:
    "Link a repository to a team, and its open issues become that team's tickets. Everyone on the team sees them, with or without GitHub of their own.",
  guide: 'How linking works',
  notSetUp:
    "GitHub repositories aren't set up on this TimeHuddle yet. Whoever runs it adds a GitHub App.",
  installHelp:
    'A repository can be linked once the TimeHuddle GitHub App is installed on it. Its owner installs it on GitHub.',
  install: 'Install the GitHub App',
  noLinks: 'No repositories linked yet.',
  linkHeading: 'Link a repository',
  repoLabel: 'Repository',
  repoPlaceholder: 'Choose a repository',
  teamLabel: 'Team',
  teamPlaceholder: 'Choose a team',
  noRepos:
    'No repositories to link: the app isn’t installed on any repository your GitHub account can read.',
  link: 'Link',
  linking: 'Linking…',
  syncNow: 'Sync now',
  unlink: 'Unlink',
  unlinked: (fullName: string) => `${fullName} unlinked.`,
  unlinkBusy: (fullName: string) => `${fullName} is syncing. Try again in a moment.`,
  syncing: 'Syncing…',
  linkedTo: (team: string | null) => `→ ${team ?? 'a team that no longer exists'}`,
  tickets: (count: number) => (count === 1 ? '1 ticket' : `${count} tickets`),
  lastSynced: (when: string | null) =>
    when ? `Last synced ${new Date(when).toLocaleString()}` : 'Not synced yet',
  accessRemoved: 'GitHub access removed',
  accessRemovedHelp:
    'TimeHuddle can no longer read this repository on GitHub, so sync is paused. Its tickets stay as they are. Reinstall the app on it to carry on.',
  madePrivate: 'Now private',
  madePrivateHelp:
    'This repository became private on GitHub after it was linked, so sync is paused. An owner who can read it on GitHub confirms the team may see its issues.',
  confirmPrivate: 'Review sharing',
  unlinkUnfinished: 'Unlink not finished',
  unlinkUnfinishedHelp: 'An unlink stopped partway, so sync is off. Unlink again to finish it.',
  synced: (result: RepoSyncResult, fullName: string) => {
    if ('paused' in result) return `${fullName}: GitHub access removed. Sync is paused.`;
    if ('madePrivate' in result)
      return `${fullName} is now private on GitHub. Sync is paused until an owner confirms sharing it.`;
    if ('busy' in result) return `${fullName} is already syncing.`;
    if ('teamGone' in result) return `${fullName}: its team was deleted. Unlink it.`;
    if ('failed' in result)
      return `${fullName} is linked, but the first sync failed. Try Sync now.`;
    return `${fullName} synced: ${result.created} new, ${result.updated} renamed.`;
  },
  loadFailed: 'The linked repositories could not be loaded.',
  actionFailed: 'That didn’t work. Try again.',
} as const;

const errorText = (err: unknown) =>
  err instanceof ApiError ? err.message : REPO_LINKS_STRINGS.actionFailed;

function LinkRow({
  link,
  busy,
  onSync,
  onConfirmPrivate,
  onUnlink,
}: {
  link: RepoLink;
  busy: boolean;
  /** Left out when the server has no GitHub App: the link can still be unlinked. */
  onSync?: () => void;
  onConfirmPrivate?: () => void;
  onUnlink: () => void;
}) {
  const paused = Boolean(link.accessRemovedAt);
  const madePrivate = Boolean(link.madePrivateAt);
  const unfinished = Boolean(link.unlinkingSince);
  return (
    <li className="org-repo-link-row flex flex-wrap items-start justify-between gap-2 py-3">
      <div className="org-repo-link-summary min-w-0 space-y-0.5">
        <div className="org-repo-link-names flex flex-wrap items-center gap-2">
          <Text size="sm" weight="medium">
            {link.fullName}
          </Text>
          <Text size="sm" variant="muted">
            {REPO_LINKS_STRINGS.linkedTo(link.teamName)}
          </Text>
          {paused && <Badge variant="danger">{REPO_LINKS_STRINGS.accessRemoved}</Badge>}
          {madePrivate && <Badge variant="warning">{REPO_LINKS_STRINGS.madePrivate}</Badge>}
          {unfinished && <Badge variant="danger">{REPO_LINKS_STRINGS.unlinkUnfinished}</Badge>}
        </div>
        <Text size="xs" variant="muted">
          {REPO_LINKS_STRINGS.tickets(link.ticketCount)} ·{' '}
          {REPO_LINKS_STRINGS.lastSynced(link.lastSyncedAt)}
        </Text>
        <Text size="xs" variant="muted">
          {shareWarning(link.isPrivate)}
        </Text>
        {paused && (
          <Text size="xs" variant="muted">
            {REPO_LINKS_STRINGS.accessRemovedHelp}
          </Text>
        )}
        {madePrivate && (
          <Text size="xs" variant="muted">
            {REPO_LINKS_STRINGS.madePrivateHelp}
          </Text>
        )}
        {unfinished && (
          <Text size="xs" variant="muted">
            {REPO_LINKS_STRINGS.unlinkUnfinishedHelp}
          </Text>
        )}
      </div>
      <ButtonGroup>
        {onConfirmPrivate && madePrivate && !unfinished && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            aria-label={`${REPO_LINKS_STRINGS.confirmPrivate}: ${link.fullName}`}
            onClick={onConfirmPrivate}
          >
            {REPO_LINKS_STRINGS.confirmPrivate}
          </Button>
        )}
        {onSync && !unfinished && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            aria-label={`${REPO_LINKS_STRINGS.syncNow}: ${link.fullName}`}
            onClick={onSync}
          >
            {busy ? REPO_LINKS_STRINGS.syncing : REPO_LINKS_STRINGS.syncNow}
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          aria-label={`${REPO_LINKS_STRINGS.unlink}: ${link.fullName}`}
          onClick={onUnlink}
        >
          {REPO_LINKS_STRINGS.unlink}
        </Button>
      </ButtonGroup>
    </li>
  );
}

/**
 * The organization's GitHub repositories, each linked to a team whose tickets
 * its open issues become (#939). Shown to org owners only.
 */
export function RepoLinksCard({ orgId }: { orgId: string }) {
  const [answer, setAnswer] = useState<RepoLinksAnswer | null>(null);
  const [repos, setRepos] = useState<LinkableRepo[] | null>(null);
  const [repoId, setRepoId] = useState('');
  const [teamId, setTeamId] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<LinkableRepo | null>(null);
  const [unlinking, setUnlinking] = useState<RepoLink | null>(null);
  const [reconfirming, setReconfirming] = useState<RepoLink | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await repoLinksApi.list(orgId);
      setAnswer(next);
      if (next.configured) {
        setRepos(
          await repoLinksApi.available(orgId).catch((err) => {
            setError(errorText(err));
            return [];
          }),
        );
      }
    } catch {
      setError(REPO_LINKS_STRINGS.loadFailed);
    }
  }, [orgId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Back from installing the app on GitHub (another tab), the new repos show.
  useEffect(() => {
    const reload = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', reload);
    return () => document.removeEventListener('visibilitychange', reload);
  }, [load]);

  const act = async (key: string, task: () => Promise<string>) => {
    setBusy(key);
    setError(null);
    setStatus(null);
    try {
      setStatus(await task());
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const teamName = (id: string) => answer?.teams.find((team) => team.id === id)?.name ?? '';

  // Nothing is saved until the owner confirms who will see the issues.
  const askToLink = (event: React.FormEvent) => {
    event.preventDefault();
    const repo = repos?.find((each) => String(each.id) === repoId);
    if (repo && teamId) setConfirming(repo);
  };

  const linkRepo = (repo: LinkableRepo) =>
    void act('link', async () => {
      const { sync } = await repoLinksApi.create(orgId, teamId, repo.id, repo.private);
      setRepoId('');
      setConfirming(null);
      return REPO_LINKS_STRINGS.synced(sync, repo.fullName);
    });

  const unlink = (link: RepoLink, removeDetails: boolean) =>
    void act(link.id, async () => {
      const result = await repoLinksApi.remove(orgId, link.id, removeDetails);
      setUnlinking(null);
      return 'busy' in result
        ? REPO_LINKS_STRINGS.unlinkBusy(link.fullName)
        : REPO_LINKS_STRINGS.unlinked(link.fullName);
    });

  const confirmPrivate = (link: RepoLink) =>
    void act(link.id, async () => {
      const result = await repoLinksApi.confirmPrivate(orgId, link.id);
      setReconfirming(null);
      return REPO_LINKS_STRINGS.synced(result, link.fullName);
    });

  const syncNow = (link: RepoLink) =>
    void act(link.id, async () =>
      REPO_LINKS_STRINGS.synced(await repoLinksApi.syncNow(orgId, link.id), link.fullName),
    );

  return (
    <Card padding="lg" className="org-repo-links space-y-4">
      <CardHeader>
        <CardTitle>{REPO_LINKS_STRINGS.title}</CardTitle>
        <Text variant="muted" size="sm">
          {REPO_LINKS_STRINGS.description}{' '}
          <a
            className="org-repo-links-guide inline-flex items-center gap-1 underline"
            href={REPO_LINKS_GUIDE_URL}
            target="_blank"
            rel="noreferrer"
          >
            {REPO_LINKS_STRINGS.guide}
            <CircleHelp className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="sr-only"> {LEGAL_TEXT.opensInNewTab}</span>
          </a>
        </Text>
      </CardHeader>
      <CardContent className="space-y-4">
        {error && <Alert variant="danger">{error}</Alert>}
        <Text variant="muted" size="sm" role="status" aria-live="polite">
          {status}
        </Text>
        {answer && !answer.configured && (
          <Text variant="muted" size="sm">
            {REPO_LINKS_STRINGS.notSetUp}
          </Text>
        )}
        {answer && (
          <>
            {answer.links.length === 0 ? (
              answer.configured && (
                <Text variant="muted" size="sm">
                  {REPO_LINKS_STRINGS.noLinks}
                </Text>
              )
            ) : (
              <ul
                className="org-repo-link-list divide-y divide-border"
                aria-label={REPO_LINKS_STRINGS.title}
              >
                {answer.links.map((link) => (
                  <LinkRow
                    key={link.id}
                    link={link}
                    busy={busy === link.id}
                    onSync={answer.configured ? () => syncNow(link) : undefined}
                    onConfirmPrivate={answer.configured ? () => setReconfirming(link) : undefined}
                    onUnlink={() => setUnlinking(link)}
                  />
                ))}
              </ul>
            )}

            {answer.configured && (
              <form
                className="org-repo-link-form space-y-3"
                aria-labelledby="org-repo-link-heading"
                onSubmit={askToLink}
              >
                <Text id="org-repo-link-heading" size="sm" weight="medium">
                  {REPO_LINKS_STRINGS.linkHeading}
                </Text>
                {repos?.length === 0 && (
                  <Text variant="muted" size="xs">
                    {REPO_LINKS_STRINGS.noRepos}
                  </Text>
                )}
                <div className="org-repo-link-fields flex flex-wrap items-end gap-3">
                  <div className="org-repo-link-repo min-w-0 flex-1 basis-64">
                    <Select
                      label={REPO_LINKS_STRINGS.repoLabel}
                      placeholder={REPO_LINKS_STRINGS.repoPlaceholder}
                      options={(repos ?? []).map((repo) => ({
                        value: String(repo.id),
                        label: repo.fullName,
                      }))}
                      value={repoId}
                      disabled={!repos?.length || busy !== null}
                      onValueChange={setRepoId}
                    />
                  </div>
                  <div className="org-repo-link-team w-56">
                    <Select
                      label={REPO_LINKS_STRINGS.teamLabel}
                      placeholder={REPO_LINKS_STRINGS.teamPlaceholder}
                      options={answer.teams.map((team) => ({ value: team.id, label: team.name }))}
                      value={teamId}
                      disabled={busy !== null}
                      onValueChange={setTeamId}
                    />
                  </div>
                  <Button type="submit" disabled={!repoId || !teamId || busy !== null}>
                    {busy === 'link' ? REPO_LINKS_STRINGS.linking : REPO_LINKS_STRINGS.link}
                  </Button>
                </div>
                <Text variant="muted" size="xs">
                  {REPO_LINKS_STRINGS.installHelp}{' '}
                  {answer.installUrl && (
                    <a
                      className="org-repo-link-install underline"
                      href={answer.installUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {REPO_LINKS_STRINGS.install}
                    </a>
                  )}
                </Text>
              </form>
            )}
          </>
        )}
        {confirming && (
          <LinkConfirmDialog
            repo={confirming.fullName}
            team={teamName(teamId)}
            isPrivate={confirming.private}
            busy={busy === 'link'}
            onConfirm={() => linkRepo(confirming)}
            onCancel={() => setConfirming(null)}
          />
        )}
        {reconfirming && (
          <LinkConfirmDialog
            repo={reconfirming.fullName}
            team={reconfirming.teamName ?? ''}
            isPrivate
            busy={busy === reconfirming.id}
            onConfirm={() => confirmPrivate(reconfirming)}
            onCancel={() => setReconfirming(null)}
          />
        )}
        {unlinking && (
          <UnlinkDialog
            repo={unlinking.fullName}
            team={unlinking.teamName ?? ''}
            tickets={unlinking.ticketCount}
            busy={busy === unlinking.id}
            onUnlink={(removeDetails) => unlink(unlinking, removeDetails)}
            onCancel={() => setUnlinking(null)}
          />
        )}
      </CardContent>
    </Card>
  );
}
