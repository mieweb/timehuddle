import {
  Button,
  ButtonGroup,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  Text,
} from '@mieweb/ui';
import React from 'react';

import { AppModal } from '../../ui/AppModal';

export const REPO_LINK_DIALOG_STRINGS = {
  linkTitle: (repo: string, team: string) => `Link ${repo} to ${team}?`,
  /** Private, or not known: GitHub may hide it from some of the team. */
  sharePrivate:
    "Everyone with access to this team's tickets in TimeHuddle can see the synced issue titles, numbers, and links, including people who cannot access this private repository on GitHub.",
  sharePublic:
    "Everyone with access to this team's tickets in TimeHuddle can see the synced issue titles, numbers, and links.",
  shareMore:
    'Titles can reveal customer names or sensitive work. Future title changes will also appear in TimeHuddle. Opening the original issue still requires GitHub access.',
  confirmLink: 'Link repository and sync tickets',
  cancel: 'Cancel',
  unlinkTitle: (repo: string) => `Unlink ${repo}?`,
  unlinkSummary: (repo: string, team: string, tickets: number) =>
    `${repo} is linked to ${team}, with ${tickets === 1 ? '1 ticket' : `${tickets} tickets`}. Either way, sync stops.`,
  keepExplained: 'Keep ticket details: the tickets stay as they are.',
  removeExplained:
    'Remove ticket details: each ticket keeps its time, but shows only its issue number, such as #482. Its title, repository name and GitHub link are cleared from the ticket, its past time and timesheet requests, Huddle updates, activity, and notifications about it.',
  keep: 'Unlink and keep ticket details',
  remove: 'Unlink and remove ticket details',
} as const;

const text = REPO_LINK_DIALOG_STRINGS;

/** What linking `repo` shares with the team: the private wording unless it is known to be public. */
export function shareWarning(isPrivate: boolean | null) {
  return isPrivate === false ? text.sharePublic : text.sharePrivate;
}

interface LinkConfirmDialogProps {
  repo: string;
  team: string;
  isPrivate: boolean | null;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Before a repository is linked: who will see its issues, by name. Cancel leaves it unlinked. */
export function LinkConfirmDialog({
  repo,
  team,
  isPrivate,
  busy,
  onConfirm,
  onCancel,
}: LinkConfirmDialogProps) {
  return (
    <AppModal open onOpenChange={(open) => !open && !busy && onCancel()} size="md">
      <ModalHeader>
        <ModalTitle>{text.linkTitle(repo, team)}</ModalTitle>
      </ModalHeader>
      <ModalBody className="org-repo-link-confirm space-y-3">
        <Text size="sm">{shareWarning(isPrivate)}</Text>
        <Text size="sm" variant="muted">
          {text.shareMore}
        </Text>
      </ModalBody>
      <ModalFooter>
        <ButtonGroup>
          <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>
            {text.cancel}
          </Button>
          <Button type="button" disabled={busy} onClick={onConfirm}>
            {text.confirmLink}
          </Button>
        </ButtonGroup>
      </ModalFooter>
    </AppModal>
  );
}

interface UnlinkDialogProps {
  repo: string;
  team: string;
  tickets: number;
  busy: boolean;
  onUnlink: (removeDetails: boolean) => void;
  onCancel: () => void;
}

/** Unlinking: the team, repository and ticket count, then keep or remove the details. */
export function UnlinkDialog({ repo, team, tickets, busy, onUnlink, onCancel }: UnlinkDialogProps) {
  return (
    <AppModal open onOpenChange={(open) => !open && !busy && onCancel()} size="md">
      <ModalHeader>
        <ModalTitle>{text.unlinkTitle(repo)}</ModalTitle>
      </ModalHeader>
      <ModalBody className="org-repo-unlink space-y-3">
        <Text size="sm">{text.unlinkSummary(repo, team, tickets)}</Text>
        <Text size="sm" variant="muted">
          {text.keepExplained}
        </Text>
        <Text size="sm" variant="muted">
          {text.removeExplained}
        </Text>
      </ModalBody>
      <ModalFooter>
        <ButtonGroup orientation="vertical" className="w-full">
          <Button type="button" disabled={busy} onClick={() => onUnlink(false)}>
            {text.keep}
          </Button>
          <Button type="button" variant="danger" disabled={busy} onClick={() => onUnlink(true)}>
            {text.remove}
          </Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>
            {text.cancel}
          </Button>
        </ButtonGroup>
      </ModalFooter>
    </AppModal>
  );
}
