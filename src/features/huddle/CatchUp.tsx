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
  Card,
  CardContent,
  CardHeader,
  CheckIcon,
  ModalBody,
  ModalClose,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  Progress,
  Spinner,
  Text,
} from '@mieweb/ui';
import { AppModal } from '@ui/AppModal';
import { ListChecks } from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { NoticeActions, noticeActionsMedia } from '../notifications/NoticeActions';
import { formatReceivedTime } from '../notifications/notificationTimes';
import { useNotificationInbox, type UnreadCount } from '../notifications/NotificationInboxContext';
import { NO_TEAM_CARD_ID, type CatchUpCard } from './useNotificationTopics';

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
  position: (n: number, of: number) => `${n} of ${of}`,
  progress: 'Catch up progress',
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
  failed: (title: string) => `Could not mark ${title} read. It is back in Catch up.`,
  loading: 'Loading your notifications',
  loadFailed: 'Could not load your notifications',
  retry: 'Try again',
  buttonLabel: (n: number) => `Catch up, ${n} unread`,
} as const;

type SortBy = 'mentions' | 'recent';

/**
 * Unread that no team chip holds: it names no team, or a team the user has no chip for.
 * The "Not tied to a team" card carries it, and the Catch up button counts it.
 */
export const unreadOutsideTeams = (unread: UnreadCount, teamIds: string[]) =>
  unread.total - teamIds.reduce((sum, id) => sum + (unread.byTeam[id] ?? 0), 0);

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
  const { unread, markRead, loading, loadError, reload } = useNotificationInbox();
  const [sortBy, setSortBy] = useState<SortBy>('mentions');
  // A card's id says what it is (`notice:requests`), not whose: every team has one. Held and
  // in-flight cards are therefore kept by team and id, so one team's must not hide another's.
  // The card of unread that no team holds is the same in every team's view, so it is global.
  const keyOf = (cardId: string) =>
    cardId === NO_TEAM_CARD_ID ? cardId : `${teamId ?? ''}|${cardId}`;
  // Cards marked read whose request has not gone out yet, by key.
  const held = useRef(new Map<string, { ids: string[]; title: string; timer: number }>());
  const [heldKeys, setHeldKeys] = useState<string[]>([]);
  // Cards whose request is on its way: they stay hidden until it answers, and come back if it fails.
  const [sendingKeys, setSendingKeys] = useState<string[]>([]);
  const [sendError, setSendError] = useState<string | null>(null);
  const [lastHeld, setLastHeld] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  // Cards dealt with this sitting, so the header can say "3 of 12".
  const [handled, setHandled] = useState(0);
  const markReadRef = useRef(markRead);
  markReadRef.current = markRead;

  const release = useCallback((key: string, send: boolean) => {
    const entry = held.current.get(key);
    if (!entry) return;
    window.clearTimeout(entry.timer);
    held.current.delete(key);
    setHeldKeys([...held.current.keys()]);
    if (!send) return;
    setSendingKeys((keys) => [...keys, key]);
    markReadRef
      .current(entry.ids)
      .catch((e) => {
        console.error('[CatchUp] mark read:', e);
        setSendError(CATCH_UP_TEXT.failed(entry.title));
        setHandled((n) => Math.max(0, n - 1));
      })
      .finally(() => setSendingKeys((keys) => keys.filter((k) => k !== key)));
  }, []);
  const flushAll = useCallback(() => {
    for (const id of [...held.current.keys()]) release(id, true);
    setLastHeld(null);
  }, [release]);
  useEffect(() => flushAll, [flushAll]);

  const close = () => {
    flushAll();
    setHandled(0);
    onOpenChange(false);
  };

  const visible = useMemo(
    () =>
      sortCards(
        cards.filter((c) => !heldKeys.includes(keyOf(c.id)) && !sendingKeys.includes(keyOf(c.id))),
        sortBy,
      ),
    [cards, heldKeys, sendingKeys, sortBy, teamId],
  );
  const card = visible[0];

  const hold = (c: CatchUpCard) => {
    const key = keyOf(c.id);
    const timer = window.setTimeout(() => {
      release(key, true);
      setLastHeld((current) => (current === key ? null : current));
    }, UNDO_WINDOW_MS);
    held.current.set(key, { ids: c.unread.map((n) => n.id), title: c.title, timer });
    setHeldKeys([...held.current.keys()]);
    setHandled((n) => n + 1);
    setSendError(null);
    setLastHeld(key);
    setAnnouncement(CATCH_UP_TEXT.markedRead(c.title));
  };
  const undo = () => {
    if (!lastHeld) return;
    setAnnouncement(CATCH_UP_TEXT.restored(held.current.get(lastHeld)?.title ?? ''));
    release(lastHeld, false);
    setLastHeld(null);
    setHandled((n) => Math.max(0, n - 1));
  };
  const openConversation = (c: CatchUpCard) => {
    // A conversation is read by opening it; the Notifications page card shows only three
    // summaries, so it leaves its rows unread and Mark read is the way to clear them.
    if (!c.page) {
      markRead(c.unread.map((n) => n.id)).catch((e) => console.error('[CatchUp] mark read:', e));
    }
    onOpenChange(false);
    flushAll();
    setHandled(0);
    if (c.page) onOpenNotifications();
    else onOpenConversation(c.id);
  };
  const switchTeam = (id: string) => {
    flushAll();
    setHandled(0);
    onTeamChange(id);
  };

  const countOf = (id: string) => unread.byTeam[id] ?? 0;
  const teamName = teams.find((t) => t.id === teamId)?.name ?? '';
  // Unread notifications that name no team at all, so no team's cards hold them.
  const noTeamCount = unreadOutsideTeams(
    unread,
    teams.map((t) => t.id),
  );
  const nextTeam = teams.find((t) => t.id !== teamId && countOf(t.id) > 0);
  const shownTeams = teams.filter((t) => t.id === teamId || countOf(t.id) > 0);

  const total = handled + visible.length;

  return (
    <AppModal
      open={open}
      onOpenChange={(next) => !next && close()}
      size="lg"
      className="catch-up-modal max-sm:mx-0 max-sm:h-dvh max-sm:max-h-dvh max-sm:w-full max-sm:rounded-none max-sm:pt-[env(safe-area-inset-top,0px)] max-sm:pb-[env(safe-area-inset-bottom,0px)]"
    >
      <ModalHeader>
        <ModalTitle>{CATCH_UP_TEXT.title}</ModalTitle>
        {card && (
          <Text size="sm" variant="muted" className="ms-auto me-2 tabular-nums">
            {CATCH_UP_TEXT.position(handled + 1, total)}
          </Text>
        )}
        <ModalClose />
      </ModalHeader>
      {card && (
        <Progress
          value={handled}
          max={total}
          size="sm"
          srLabel={CATCH_UP_TEXT.progress}
          className="catch-up-progress"
        />
      )}
      <ModalBody className="catch-up flex min-h-0 flex-1 flex-col gap-4">
        <div className="catch-up-controls -mx-1 space-y-3">
          <div
            role="group"
            aria-label={CATCH_UP_TEXT.teamsLabel}
            className="catch-up-teams flex snap-x gap-2 overflow-x-auto px-1 pb-1 [scrollbar-width:none]"
          >
            {shownTeams.map((t) => (
              <Button
                key={t.id}
                size="sm"
                variant={t.id === teamId ? 'primary' : 'outline'}
                aria-pressed={t.id === teamId}
                onClick={() => switchTeam(t.id)}
                className="shrink-0 snap-start rounded-full"
              >
                {t.name}
                <Badge
                  variant={t.id === teamId ? 'secondary' : 'warning'}
                  size="sm"
                  className="ms-1.5"
                >
                  {countOf(t.id)}
                </Badge>
              </Button>
            ))}
          </div>
          <div className="flex items-center gap-2 px-1">
            <Text size="xs" variant="muted">
              {CATCH_UP_TEXT.sortLabel}
            </Text>
            <ButtonGroup aria-label={CATCH_UP_TEXT.sortLabel} className="justify-start">
              {(['mentions', 'recent'] as const).map((by) => (
                <Button
                  key={by}
                  size="sm"
                  variant={sortBy === by ? 'secondary' : 'ghost'}
                  aria-pressed={sortBy === by}
                  onClick={() => setSortBy(by)}
                >
                  {by === 'mentions' ? CATCH_UP_TEXT.mentionsFirst : CATCH_UP_TEXT.recent}
                </Button>
              ))}
            </ButtonGroup>
          </div>
        </div>

        {card ? (
          <Card
            as="section"
            aria-label={card.title}
            className="catch-up-card min-h-0 overflow-y-auto"
          >
            <CardHeader className="flex flex-row items-center justify-between gap-3 pb-2">
              <Text weight="semibold" size="lg" className="min-w-0 truncate">
                {card.title}
              </Text>
              <Badge variant="warning" size="sm" className="shrink-0">
                {CATCH_UP_TEXT.unread(card.unread.length)}
              </Badge>
            </CardHeader>
            <CardContent>
              <ul className="catch-up-items divide-y divide-border">
                {card.unread.slice(0, ITEMS_PER_CARD).map((n) => (
                  <li key={n.id} className="catch-up-item flex gap-3 py-3 first:pt-0">
                    <span
                      aria-hidden="true"
                      className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-primary-600"
                    />
                    <div className="min-w-0 flex-1 space-y-1">
                      <Text size="sm">{n.body || n.title}</Text>
                      <Text size="xs" variant="muted">
                        {formatReceivedTime(n.createdAt)}
                      </Text>
                      {noticeActionsMedia(n) && <NoticeActions notificationId={n.id} />}
                    </div>
                  </li>
                ))}
              </ul>
              {card.unread.length > ITEMS_PER_CARD && (
                <Text size="xs" variant="muted" className="pt-2">
                  {CATCH_UP_TEXT.more(card.unread.length - ITEMS_PER_CARD)}
                </Text>
              )}
            </CardContent>
          </Card>
        ) : (
          <div className="catch-up-empty flex flex-1 flex-col items-center justify-center gap-4 text-center">
            {loading ? (
              // The first load is still out: nothing is known yet, so not "all caught up".
              <Spinner size="lg" label={CATCH_UP_TEXT.loading} />
            ) : loadError ? (
              // The rows may be missing, so "all caught up" would be a guess.
              <>
                <Text weight="semibold" size="lg" role="alert">
                  {CATCH_UP_TEXT.loadFailed}
                </Text>
                <Button variant="primary" onClick={() => void reload()}>
                  {CATCH_UP_TEXT.retry}
                </Button>
              </>
            ) : (
              <>
                <span className="flex h-14 w-14 items-center justify-center rounded-full bg-success-100 text-success-700 dark:bg-success-900/40 dark:text-success-300">
                  <CheckIcon className="h-7 w-7" aria-hidden="true" />
                </span>
                <Text weight="semibold" size="lg">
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
              </>
            )}
          </div>
        )}

        {sendError && (
          <Text size="sm" variant="destructive" role="alert">
            {sendError}
          </Text>
        )}
        <div className="sr-only" role="status" aria-live="polite">
          {announcement}
        </div>
      </ModalBody>
      {lastHeld && (
        <div className="catch-up-undo mx-4 mb-2 flex shrink-0 items-center justify-between gap-3 rounded-lg bg-neutral-100 px-3 py-2 dark:bg-neutral-800">
          <Text size="sm" className="min-w-0 truncate">
            {CATCH_UP_TEXT.markedRead(held.current.get(lastHeld)?.title ?? '')}
          </Text>
          <Button variant="link" size="sm" onClick={undo}>
            {CATCH_UP_TEXT.undo}
          </Button>
        </div>
      )}
      {card && (
        <ModalFooter className="catch-up-actions">
          <ButtonGroup orientation="vertical" className="w-full">
            <Button variant="primary" size="lg" fullWidth onClick={() => hold(card)}>
              {CATCH_UP_TEXT.markRead}
            </Button>
            <Button variant="outline" size="lg" fullWidth onClick={() => openConversation(card)}>
              {card.page ? CATCH_UP_TEXT.openNotifications : CATCH_UP_TEXT.open}
            </Button>
          </ButtonGroup>
        </ModalFooter>
      )}
    </AppModal>
  );
};

/** The button that opens Catch up: the picked team's unread plus what is in no team (all of it in Personal). */
export const CatchUpButton: React.FC<{
  onClick: () => void;
  teamId: string | null;
  teamIds: string[];
}> = ({ onClick, teamId, teamIds }) => {
  const { unread: all } = useNotificationInbox();
  const unread = {
    total: teamId ? (all.byTeam[teamId] ?? 0) + unreadOutsideTeams(all, teamIds) : all.total,
  };
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={onClick}
      aria-label={CATCH_UP_TEXT.buttonLabel(unread.total)}
      className="max-sm:gap-1 max-sm:px-2"
    >
      <ListChecks className="h-4 w-4" aria-hidden="true" />
      {/* Phones keep just the icon and the count, so the conversation title still fits. */}
      <span className="max-sm:sr-only">{CATCH_UP_TEXT.button}</span>
      {unread.total > 0 && (
        <Badge variant="warning" size="sm" className="sm:ms-1.5">
          {unread.total}
        </Badge>
      )}
    </Button>
  );
};
