/**
 * The sign-out warning for unsent Pulse videos (PLAN §5.1 Sign-out; TH-9),
 * and the notice a shared phone shows after its session ended.
 *
 * - `SignOutPulseDialog` only shows: a variant, a count, a step and the
 *   person's choices as callbacks.
 * - `usePulseSignOut` is what the user menu and Settings call instead of the
 *   session's `signOut`: it reads this account's unsent count, signs out at
 *   once when there is nothing to ask (no Pulse, nothing unsent), and
 *   otherwise runs the dialog. It also keeps signOut.ts's snapshot fresh, so
 *   a session that ends on its own still knows whether this phone is shared.
 * - `PulseSignOutNotice` is mounted by the session, outside the app, so it
 *   shows on the sign-in screen.
 */
import {
  Alert,
  AlertDescription,
  Button,
  ButtonGroup,
  ModalBody,
  ModalClose,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  Text,
} from '@mieweb/ui';
import type { PulseClient } from '@mieweb/pulse-embed';
import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';

import { AppModal } from '../../ui/AppModal';
import {
  anyTeamSharedDevice,
  decideSignOut,
  deleteUnsent,
  dismissPulseSignOutNotice,
  pulseSignOutNotice,
  readSharedPolicy,
  rememberPulseForSignOut,
  saveSharedPolicy,
  sendNowMode,
  sendUnsent,
  SIGN_OUT_TEXT,
  subscribePulseSignOutNotice,
} from './signOut';
import { namespaceOf, owePurge, settlePurge } from './namespaces';
import { usePulseEmbed } from './usePulseEmbed';

// ─── The dialog ───────────────────────────────────────────────────────────────

export type SignOutDialogStep =
  /** The person chooses. */
  | 'choose'
  /** Pulse is queuing the videos. */
  | 'sending'
  /** Delete is removing them. */
  | 'deleting'
  /** On a shared phone, signing out must wait for delivery or explicit deletion. */
  | 'waiting'
  /** Tried to send while offline. Only personal phones can keep videos and sign out. */
  | 'offline'
  /** A shared phone, Pulse still starting: nothing can be counted, sent or deleted yet. */
  | 'starting';

export interface SignOutPulseDialogProps {
  open: boolean;
  variant: 'personal' | 'shared';
  /** Unsent videos on this phone for this account; null when Pulse couldn't count them. */
  unsent: number | null;
  step: SignOutDialogStep;
  /** What went wrong with the last choice (announced), or null. */
  error: string | null;
  onSendNow: () => void;
  /** Personal: Keep for next sign-in. Offline step: Sign out (the videos are kept). */
  onKeep: () => void;
  onDelete: () => void;
  onCancel: () => void;
}

export function SignOutPulseDialog({
  open,
  variant,
  unsent,
  step,
  error,
  onSendNow,
  onKeep,
  onDelete,
  onCancel,
}: SignOutPulseDialogProps) {
  const busy = step === 'sending' || step === 'deleting';
  const shared = variant === 'shared';
  const title =
    unsent === null
      ? SIGN_OUT_TEXT.sharedTitleUnknown
      : shared
        ? SIGN_OUT_TEXT.sharedTitle(unsent)
        : SIGN_OUT_TEXT.title(unsent);
  const body = shared ? SIGN_OUT_TEXT.sharedBody : SIGN_OUT_TEXT.personalBody;

  const sendLabel = shared ? SIGN_OUT_TEXT.sendNow : SIGN_OUT_TEXT.queueAndSignOut;
  const send = (
    <Button
      type="button"
      variant="primary"
      onClick={onSendNow}
      disabled={busy}
      isLoading={step === 'sending'}
      loadingText={shared ? SIGN_OUT_TEXT.sending : SIGN_OUT_TEXT.queueing}
    >
      {step === 'waiting' || step === 'starting' ? SIGN_OUT_TEXT.checkAgain : sendLabel}
    </Button>
  );
  const remove = (
    <Button
      type="button"
      variant="danger"
      onClick={onDelete}
      disabled={busy}
      isLoading={step === 'deleting'}
      loadingText={SIGN_OUT_TEXT.deleting}
    >
      {shared ? SIGN_OUT_TEXT.deleteAndSignOut : SIGN_OUT_TEXT.delete}
    </Button>
  );
  const offlineSignOut = step === 'offline' && !shared;

  // On the body: the user menu sits in the sticky header, whose layer would
  // otherwise cover the dialog.
  return createPortal(
    <AppModal
      open={open}
      onOpenChange={(next) => !next && !busy && onCancel()}
      size="md"
      className="min-w-0 overflow-y-auto [overflow-wrap:anywhere]"
      closeOnOverlayClick={!busy}
      closeOnEscape={!busy}
    >
      <ModalHeader>
        <ModalTitle>{title}</ModalTitle>
        <ModalClose aria-label={SIGN_OUT_TEXT.cancel} disabled={busy} />
      </ModalHeader>
      {/* At large text sizes, let the whole dialog scroll instead of squeezing the body away. */}
      <ModalBody className="sign-out-pulse-dialog flex flex-none flex-col gap-3">
        <Text size="sm" variant="muted">
          {body}
        </Text>
        {/* Always mounted, so a notice placed in it is announced. */}
        <div role="status" aria-live="polite" className="sign-out-pulse-status">
          {step === 'offline' && (
            <Alert variant="warning" role="none">
              <AlertDescription>
                {shared ? SIGN_OUT_TEXT.sharedOffline : SIGN_OUT_TEXT.offline}
              </AlertDescription>
            </Alert>
          )}
          {step === 'waiting' && SIGN_OUT_TEXT.sharedPending}
          {step === 'starting' && SIGN_OUT_TEXT.starting}
        </div>
        {error && (
          <Alert variant="danger" role="alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
      </ModalBody>
      <ModalFooter>
        <ButtonGroup
          orientation="vertical"
          className="w-full min-w-0 [&>button]:h-auto [&>button]:min-h-11 [&_[data-slot=button-label]]:whitespace-normal"
        >
          {offlineSignOut ? (
            <Button type="button" variant="primary" onClick={onKeep}>
              {SIGN_OUT_TEXT.signOut}
            </Button>
          ) : (
            <>
              {step !== 'starting' && remove}
              {!shared && (
                <Button type="button" variant="outline" onClick={onKeep} disabled={busy}>
                  {SIGN_OUT_TEXT.keep}
                </Button>
              )}
              {send}
            </>
          )}
          <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
            {SIGN_OUT_TEXT.cancel}
          </Button>
        </ButtonGroup>
      </ModalFooter>
    </AppModal>,
    document.body,
  );
}

// ─── The hook the sign-out buttons use ────────────────────────────────────────

export interface UsePulseSignOutOptions {
  /** The signed-in person (useSession's user id). */
  userId: string | null;
  /** The session's `signOut`. */
  signOut: () => Promise<void>;
  /** Default: `navigator.onLine`. */
  online?: () => boolean;
  /** How long Sign out waits for a fresh count before it uses the last one. Default 2 s. */
  usageWaitMs?: number;
  /** How long deleting the account waits for Pulse to start before leaving the purge owed. Default 10 s. */
  purgeWaitMs?: number;
}

export interface PulseSignOut {
  /** The person tapped Sign out: warn about unsent videos, or sign out at once. */
  requestSignOut: () => Promise<void>;
  /** The account was deleted: purge its videos from this phone (call before signing out). */
  purgeDeletedAccount: () => Promise<void>;
  /** The warning; render it next to the Sign out control. */
  dialog: React.ReactNode;
}

interface Asking {
  variant: 'personal' | 'shared';
  unsent: number | null;
  step: SignOutDialogStep;
  error: string | null;
}

const PURGE_POLL_MS = 200;

const navigatorOnline = () => (typeof navigator === 'undefined' ? true : navigator.onLine);

/** `usage().unsent`, or `fallback` when Pulse fails or doesn't answer within `waitMs`. */
function freshUnsent(
  client: PulseClient,
  fallback: number | null,
  waitMs: number,
): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    client.usage().then(
      (usage) => usage.unsent,
      () => fallback,
    ),
    new Promise<number | null>((resolve) => {
      timer = setTimeout(() => resolve(fallback), waitMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function usePulseSignOut({
  userId,
  signOut,
  online = navigatorOnline,
  usageWaitMs = 2000,
  purgeWaitMs = 10_000,
}: UsePulseSignOutOptions): PulseSignOut {
  const embed = usePulseEmbed();
  const client = embed.status === 'ready' ? embed.client : null;
  // The team settings load after Pulse is ready; until then, the policy last seen here.
  const loadedPolicy = embed.teams ? anyTeamSharedDevice(embed.teams) : null;
  const policy = loadedPolicy ?? readSharedPolicy(userId);
  // An unknown policy asks as a shared phone does: asking loses nothing.
  const shared = policy ?? true;
  const knownUnsent = embed.usage?.unsent ?? null;

  useEffect(() => {
    if (userId && loadedPolicy !== null) saveSharedPolicy(userId, loadedPolicy);
  }, [userId, loadedPolicy]);

  // For a session that ends on its own, after the app has unmounted. That
  // deletes videos, so only on a phone known to be shared.
  const knownShared = policy === true;
  useEffect(() => {
    if (userId && client) rememberPulseForSignOut({ userId, client, shared: knownShared });
  }, [userId, client, knownShared]);

  const [asking, setAsking] = useState<Asking | null>(null);
  // Pulse is on this phone but not ready yet (at launch): its videos can't be read.
  const starting = embed.status === 'starting';
  const live = useRef({
    userId,
    client,
    shared,
    starting,
    knownUnsent,
    signOut,
    online,
    usageWaitMs,
  });
  live.current = { userId, client, shared, starting, knownUnsent, signOut, online, usageWaitMs };

  const finish = useCallback(async () => {
    setAsking(null);
    await live.current.signOut();
  }, []);

  // A second tap while the count is read (up to usageWaitMs) is the same request.
  const checking = useRef(false);
  const requestSignOut = useCallback(async () => {
    if (checking.current) return;
    checking.current = true;
    try {
      const { client: c, shared: isShared, knownUnsent: known, online: isOnline } = live.current;
      // A shared phone keeps nothing back, so it waits for Pulse rather than
      // signing out with videos it couldn't see.
      if (!c && isShared && live.current.starting) {
        setAsking({ variant: 'shared', unsent: null, step: 'starting', error: null });
        return;
      }
      // A fresh count: the provider's is read a moment after each change. A
      // shared phone never falls back to it, since it may predate a new take.
      const fallback = isShared ? null : known;
      const unsent = c ? await freshUnsent(c, fallback, live.current.usageWaitMs) : fallback;
      const plan = decideSignOut({
        initiator: 'user',
        available: c !== null,
        shared: isShared,
        unsent,
        online: isOnline(),
      });
      if (plan.kind !== 'ask') {
        await finish();
        return;
      }
      setAsking({ variant: plan.variant, unsent: plan.unsent, step: 'choose', error: null });
    } finally {
      checking.current = false;
    }
  }, [finish]);

  const purgeDeletedAccount = useCallback(async () => {
    // Pulse may still be starting (at launch): give it a moment.
    for (let waited = 0; !live.current.client && live.current.starting; waited += PURGE_POLL_MS) {
      if (waited >= purgeWaitMs) break;
      await new Promise((resolve) => setTimeout(resolve, PURGE_POLL_MS));
    }
    const c = live.current.client;
    const uid = live.current.userId;
    const namespace = uid ? namespaceOf(uid) : null;
    // Owed until a purge succeeds: the account can't sign in again to do it,
    // so the next start of Pulse on this phone does (PulseEmbedProvider).
    if (namespace) owePurge(namespace);
    if (c && (await deleteUnsent(c, namespace)) && namespace) settlePurge(namespace);
  }, [purgeWaitMs]);

  const onSendNow = useCallback(async () => {
    if (asking?.step === 'starting') {
      // Check again: start over, now that Pulse may be ready.
      setAsking(null);
      return requestSignOut();
    }
    const c = live.current.client;
    if (!c) return finish();
    const checkOnly = asking?.step === 'waiting';
    if (!checkOnly && sendNowMode(live.current.online()) === 'offline') {
      setAsking((prev) => prev && { ...prev, step: 'offline', error: null });
      return;
    }
    setAsking((prev) => prev && { ...prev, step: 'sending', error: null });
    const { notSent } = checkOnly ? { notSent: 0 } : await sendUnsent(c);
    if (notSent === 0) {
      // PulseKit resolves upload() once queued. Signing out now would pause
      // the upload and leave the video on a shared phone.
      if (live.current.shared) {
        const remaining = await freshUnsent(c, null, live.current.usageWaitMs);
        if (remaining !== 0) {
          setAsking(
            (prev) => prev && { ...prev, unsent: remaining ?? prev.unsent, step: 'waiting' },
          );
          return;
        }
      }
      return finish();
    }
    setAsking(
      (prev) =>
        prev && {
          ...prev,
          step: 'choose',
          error: notSent === null ? SIGN_OUT_TEXT.sendFailed : SIGN_OUT_TEXT.notSent(notSent),
        },
    );
  }, [asking?.step, finish, requestSignOut]);

  const onDelete = useCallback(async () => {
    const c = live.current.client;
    if (!c) return finish();
    setAsking((prev) => prev && { ...prev, step: 'deleting', error: null });
    if (await deleteUnsent(c)) return finish();
    setAsking((prev) => prev && { ...prev, step: 'choose', error: SIGN_OUT_TEXT.deleteFailed });
  }, [finish]);

  const dialog = asking ? (
    <SignOutPulseDialog
      open
      variant={asking.variant}
      unsent={asking.unsent}
      step={asking.step}
      error={asking.error}
      onSendNow={() => void onSendNow()}
      onKeep={() => void finish()}
      onDelete={() => void onDelete()}
      onCancel={() => setAsking(null)}
    />
  ) : null;

  return { requestSignOut, purgeDeletedAccount, dialog };
}

// ─── The notice on the sign-in screen ─────────────────────────────────────────

/** "Signed out. The recording was deleted because this phone is shared." Mounted by the session. */
export function PulseSignOutNotice() {
  const notice = useSyncExternalStore(
    subscribePulseSignOutNotice,
    pulseSignOutNotice,
    pulseSignOutNotice,
  );
  if (!notice) return null;
  return (
    <div className="pulse-sign-out-notice fixed inset-x-4 top-[calc(env(safe-area-inset-top)+1rem)] z-50 mx-auto max-w-md">
      <Alert
        variant="warning"
        dismissible
        onDismiss={dismissPulseSignOutNotice}
        dismissLabel={SIGN_OUT_TEXT.dismiss}
      >
        <AlertDescription>{notice}</AlertDescription>
      </Alert>
    </div>
  );
}
