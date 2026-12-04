/**
 * CatchUp — walk through a team's unread conversations one card at a time.
 *
 * "Mark read" is not sent at once: the card is held back for UNDO_WINDOW_MS, and the
 * request goes out when that passes or the dialog closes. So Undo only has to put the card
 * back, and nothing ever has to be marked unread (a read time is the first one, #804).
 */
import {
  Badge,
  Button,
  ButtonGroup,
  ModalBody,
  ModalClose,
  ModalHeader,
  ModalTitle,
  Text,
} from '@mieweb/ui';
import { AppModal } from '@ui/AppModal';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { NoticeActions, noticeActionsMedia } from '../notifications/NoticeActions';
import { useNotificationInbox } from '../notifications/NotificationInboxContext';
import type { CatchUpCard } from './useNotificationTopics';

export const UNDO_WINDOW_MS = 5000;
const ITEMS_PER_CARD = 3;

/** User-facing text of Catch up, kept in one place for translation. */
export const CATCH_UP_TEXT = {
  button: 'Catch up',
  title: 'Catch up',
  sortLabel: 'Sort',
  mentionsFirst: 'Mentions first',
  recent: 'Recent',
  teamsLabel: 'Team',
  unread: (n: number) => `${n} unread`,
  more: (n: number) => `and ${n} more`,
  markRead: 'Mark read',
  open: 'Open conversation',
  openNotifications: 'Open notifications',
  elsewhere: (n: number) =>
    `${n} unread ${n === 1 ? 'notification' : 'notifications'} not tied to a team`,
  undo: 'Undo',
  markedRead: (title: string) => `${title} marked read`,
  restored: (title: string) => `${title} is back`,
  pickTeam: 'Choose a team to catch up on',
  teamCaughtUp: (team: string) => `${team} is all caught up`,
  next: (team: string, n: number) => `Next: ${team} (${n})`,
  allCaughtUp: 'You’re all caught up',
  buttonLabel: (n: number) => `Catch up, ${n} unread`,
} as const;

type SortBy = 'mentions' | 'recent';

interface Props {
  /** Owned by the page: the controls the button sits in move when the feed loads, and the dialog must not close with them. */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The picked team's conversations with something unread. */
  cards: CatchUpCard[];
  teams: { id: string; name: string }[];
  teamId: string | null;
  onTeamChange: (teamId: string) => void;
  onOpenConversation: (conversationId: string) => void;
  onOpenNotifications: () => void;
}

/** Conversations first, as the sort says; the card for what isn't in a conversation comes last. */
export function sortCards(cards: CatchUpCard[], by: SortBy): CatchUpCard[] {
  const newest = (a: CatchUpCard, b: CatchUpCard) => b.newestAt.localeCompare(a.newestAt);
  return [...cards].sort(
    (a, b) =>
      Number(!!a.page) - Number(!!b.page) ||
      // Those cards keep the order they came in: the team's first, then the ones with no team.
      (a.page
        ? 0
        : by === 'mentions'
          ? Number(b.mention) - Number(a.mention) || newest(a, b)
          : newest(a, b)),
  );
}

export const CatchUp: React.FC<Props> = ({
  open,
  onOpenChange,
  cards,
  teams,
  teamId,
  onTeamChange,
  onOpenConversation,
  onOpenNotifications,
}) => {
  const { unread, markRead } = useNotificationInbox();
  const [sortBy, setSortBy] = useState<SortBy>('mentions');
  // Cards marked read whose request has not gone out yet, by card id.
  const held = useRef(new Map<string, { ids: string[]; title: string; timer: number }>());
  const [heldIds, setHeldIds] = useState<string[]>([]);
  const [lastHeld, setLastHeld] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const markReadRef = useRef(markRead);
  markReadRef.current = markRead;

  const release = useCallback((cardId: string, send: boolean) => {
    const entry = held.current.get(cardId);
    if (!entry) return;
    window.clearTimeout(entry.timer);
    held.current.delete(cardId);
    setHeldIds([...held.current.keys()]);
    if (send) markReadRef.current(entry.ids).catch((e) => console.error('[CatchUp] mark read:', e));
  }, []);
  const flushAll = useCallback(() => {
    for (const id of [...held.current.keys()]) release(id, true);
    setLastHeld(null);
  }, [release]);
  useEffect(() => flushAll, [flushAll]);

  const close = () => {
    flushAll();
    onOpenChange(false);
  };

  const visible = useMemo(
    () =>
      sortCards(
        cards.filter((c) => !heldIds.includes(c.id)),
        sortBy,
      ),
    [cards, heldIds, sortBy],
  );
  const card = visible[0];

  const hold = (c: CatchUpCard) => {
    const timer = window.setTimeout(() => {
      release(c.id, true);
      setLastHeld((current) => (current === c.id ? null : current));
    }, UNDO_WINDOW_MS);
    held.current.set(c.id, { ids: c.unread.map((n) => n.id), title: c.title, timer });
    setHeldIds([...held.current.keys()]);
    setLastHeld(c.id);
    setAnnouncement(CATCH_UP_TEXT.markedRead(c.title));
  };
  const undo = () => {
    if (!lastHeld) return;
    setAnnouncement(CATCH_UP_TEXT.restored(held.current.get(lastHeld)?.title ?? ''));
    release(lastHeld, false);
    setLastHeld(null);
  };
  const openConversation = (c: CatchUpCard) => {
    markRead(c.unread.map((n) => n.id)).catch((e) => console.error('[CatchUp] mark read:', e));
    onOpenChange(false);
    flushAll();
    if (c.page) onOpenNotifications();
    else onOpenConversation(c.id);
  };
  const switchTeam = (id: string) => {
    flushAll();
    onTeamChange(id);
  };

  const countOf = (id: string) => unread.byTeam[id] ?? 0;
  const teamName = teams.find((t) => t.id === teamId)?.name ?? '';
  // Unread notifications that name no team at all, so no team's cards hold them.
  const noTeamCount = unread.total - Object.values(unread.byTeam).reduce((sum, n) => sum + n, 0);
  const nextTeam = teams.find((t) => t.id !== teamId && countOf(t.id) > 0);
  const shownTeams = teams.filter((t) => t.id === teamId || countOf(t.id) > 0);

  return (
    <>
      <AppModal
        open={open}
        onOpenChange={(next) => !next && close()}
        size="lg"
        className="max-sm:mx-0 max-sm:h-dvh max-sm:max-h-dvh max-sm:w-full max-sm:rounded-none max-sm:pt-[env(safe-area-inset-top,0px)] max-sm:pb-[env(safe-area-inset-bottom,0px)]"
      >
        <ModalHeader>
          <ModalTitle>{CATCH_UP_TEXT.title}</ModalTitle>
          <ModalClose />
        </ModalHeader>
        <ModalBody className="catch-up space-y-4">
          <div className="catch-up-controls flex flex-wrap items-center gap-2">
            <ButtonGroup aria-label={CATCH_UP_TEXT.teamsLabel} className="flex-wrap justify-start">
              {shownTeams.map((t) => (
                <Button
                  key={t.id}
                  size="sm"
                  variant={t.id === teamId ? 'primary' : 'outline'}
                  aria-pressed={t.id === teamId}
                  onClick={() => switchTeam(t.id)}
                >
                  {t.name} ({countOf(t.id)})
                </Button>
              ))}
            </ButtonGroup>
            <ButtonGroup aria-label={CATCH_UP_TEXT.sortLabel} className="flex-wrap justify-start">
              {(['mentions', 'recent'] as const).map((by) => (
                <Button
                  key={by}
                  size="sm"
                  variant={sortBy === by ? 'primary' : 'outline'}
                  aria-pressed={sortBy === by}
                  onClick={() => setSortBy(by)}
                >
                  {by === 'mentions' ? CATCH_UP_TEXT.mentionsFirst : CATCH_UP_TEXT.recent}
                </Button>
              ))}
            </ButtonGroup>
          </div>

          {card ? (
            <section className="catch-up-card space-y-3" aria-label={card.title}>
              <div className="flex items-center justify-between gap-2">
                <Text weight="semibold">{card.title}</Text>
                <Badge variant="warning" size="sm">
                  {CATCH_UP_TEXT.unread(card.unread.length)}
                </Badge>
              </div>
              <ul className="catch-up-items space-y-3">
                {card.unread.slice(0, ITEMS_PER_CARD).map((n) => (
                  <li key={n.id} className="catch-up-item">
                    <Text size="sm">{n.body || n.title}</Text>
                    {noticeActionsMedia(n) && <NoticeActions notificationId={n.id} />}
                  </li>
                ))}
              </ul>
              {card.unread.length > ITEMS_PER_CARD && (
                <Text size="xs" variant="muted">
                  {CATCH_UP_TEXT.more(card.unread.length - ITEMS_PER_CARD)}
                </Text>
              )}
              <ButtonGroup>
                <Button variant="primary" onClick={() => hold(card)}>
                  {CATCH_UP_TEXT.markRead}
                </Button>
                <Button variant="outline" onClick={() => openConversation(card)}>
                  {card.page ? CATCH_UP_TEXT.openNotifications : CATCH_UP_TEXT.open}
                </Button>
              </ButtonGroup>
            </section>
          ) : (
            <div className="catch-up-empty space-y-3">
              <Text>
                {nextTeam
                  ? teamId
                    ? CATCH_UP_TEXT.teamCaughtUp(teamName)
                    : CATCH_UP_TEXT.pickTeam
                  : noTeamCount > 0
                    ? CATCH_UP_TEXT.elsewhere(noTeamCount)
                    : CATCH_UP_TEXT.allCaughtUp}
              </Text>
              {nextTeam && (
                <Button variant="primary" onClick={() => switchTeam(nextTeam.id)}>
                  {CATCH_UP_TEXT.next(nextTeam.name, countOf(nextTeam.id))}
                </Button>
              )}
              {!nextTeam && noTeamCount > 0 && (
                <Button
                  variant="primary"
                  onClick={() => {
                    onOpenChange(false);
                    onOpenNotifications();
                  }}
                >
                  {CATCH_UP_TEXT.openNotifications}
                </Button>
              )}
            </div>
          )}

          {lastHeld && (
            <div className="catch-up-undo flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2">
              <Text size="sm" variant="muted" className="min-w-0 truncate">
                {CATCH_UP_TEXT.markedRead(held.current.get(lastHeld)?.title ?? '')}
              </Text>
              <Button variant="link" size="sm" onClick={undo}>
                {CATCH_UP_TEXT.undo}
              </Button>
            </div>
          )}
          <div className="sr-only" role="status" aria-live="polite">
            {announcement}
          </div>
        </ModalBody>
      </AppModal>
    </>
  );
};

/** The button that opens Catch up, with the unread total. */
export const CatchUpButton: React.FC<{ onClick: () => void }> = ({ onClick }) => {
  const { unread } = useNotificationInbox();
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={onClick}
      aria-label={CATCH_UP_TEXT.buttonLabel(unread.total)}
    >
      {CATCH_UP_TEXT.button}
      {unread.total > 0 && (
        <Badge variant="warning" size="sm" className="ms-1.5">
          {unread.total}
        </Badge>
      )}
    </Button>
  );
};
