/**
 * usePulseUpload — one Pulse link for one `destination`, from reserving it to
 * learning where the video ended up.
 *
 * Pulse is "one link, one upload": the link's token says where the video goes,
 * and the server puts it there the moment it lands (see
 * meteor-backend/server/pulse-destinations.js). This hook hands out the link
 * (a QR on a computer, an Open Pulse link on a phone, the Pulse app itself from
 * the TimeHuddle app) and asks the server where the
 * video stands until it has landed, the link has expired, or the host has
 * moved on to another destination. The link is Pulse's https pairing link (see
 * pulseLinks.ts): the phone's OS opens Pulse from it, or Pulse's own page sends
 * the person to the store. Nothing is kept across a reload: a video
 * that lands after that is delivered all the same, it just isn't announced.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  videoApi,
  type PulseDestination,
  type PulseReservation,
  type PulseUploadStatus,
} from '../../lib/api';
import { isMobileBrowser, isNativeApp, openExternalUrl } from '../../lib/device';
import { absoluteAppUrl } from '../../lib/useCopyLink';
import { buildPulseLink, pulseReturnPath } from './pulseLinks';
import { uploadVideoFile, videoFileProblem } from './videoFile';

/** How often to ask whether the upload landed, while the page is visible. */
const STATUS_POLL_MS = 3000;
/** How long one such question may take before it's given up on. */
const STATUS_TIMEOUT_MS = 10_000;
/** How long the modal shows a delivered video before closing itself. */
const LANDED_CLOSE_MS = 1500;
/**
 * How long a link prepared ahead of a phone's tap is used before a fresh one
 * replaces it: well inside the token's 30 minutes (UPLOAD_LINK_SECONDS).
 */
const PREPARED_FRESH_MS = 20 * 60 * 1000;

/** The link handed out: one video id, the token that authorizes it, and the pairing link. */
export interface PulseLink {
  videoid: string;
  uploadToken: string;
  /**
   * Pulse's https pairing link: the QR's target, and what a phone opens. On a
   * phone (its browser, or the TimeHuddle app) it also names this page as the
   * way back; a QR is scanned from another screen, so it doesn't.
   */
  url: string;
}

export interface PulseUpload {
  destination: PulseDestination;
  /**
   * Hand out the link: a new one, or the live one this hook already has.
   * `afterTap`: called once the tap is over (a question answered first), so a
   * phone opens the window's "Open Pulse" instead of leaving for Pulse itself.
   */
  start: (options?: { afterTap?: boolean }) => Promise<void>;
  /** Send a video file from this device through a new link instead of the Pulse app. */
  upload: (file: File) => Promise<void>;
  reserving: boolean;
  /** Sent fraction (0–1) of a file on its way up; null otherwise. */
  progress: number | null;
  /** A file's bytes are in and the server is converting and delivering it. */
  processing: boolean;
  error: string | null;
  /** The current link, while there is one for this destination. */
  link: PulseLink | null;
  /** Where the current link's video stands; null before there is one. */
  status: PulseUploadStatus | null;
  modalOpen: boolean;
  closeModal: () => void;
}

interface Options {
  /**
   * Called once per link when its video has landed — delivered (`done`) or
   * kept (`kept`) — and the person has seen the result: after the window
   * closes, or at once in the TimeHuddle app (no window).
   */
  onSettled?: (status: PulseUploadStatus) => void;
  /**
   * Changes whenever a link prepared earlier would now be refused (a clock-in
   * plan reserved before a shift that has since started): the prepared link is
   * dropped and a new one prepared. A link already handed out is untouched.
   */
  prepareKey?: string;
  /**
   * In a phone's browser, have a link ready before the tap (the default), so
   * one tap opens Pulse. A list with a button per row passes whether its row
   * is on screen, so only those reserve a link (and again every 20 minutes);
   * a link stays ready while the row is off screen, and is used again when it
   * comes back. A tap with no link ready reserves first, then offers "Open
   * Pulse" in the window: a second tap, since a browser opens another app
   * only within one.
   */
  prepare?: boolean;
}

type LiveLink = PulseLink & { destinationKey: string; fromFile: boolean };
type Reservation = PulseReservation;
type Prepared = {
  key: string;
  at: number;
  request: Promise<Reservation>;
  reservation?: Reservation;
};

const isSettled = (status: PulseUploadStatus | null) =>
  status?.state === 'done' || status?.state === 'kept';

export function usePulseUpload(
  destination: PulseDestination,
  { onSettled, prepareKey = '', prepare = true }: Options = {},
): PulseUpload {
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;

  // Compared as a key: hosts build the destination object on every render.
  const destinationKey = JSON.stringify(destination);
  const preparedKey = `${destinationKey}|${prepareKey}`;
  const latestKey = useRef(preparedKey);
  latestKey.current = preparedKey;
  const mounted = useRef(true);
  // Cancels an app launch still on its way (the launcher loads first), so it
  // can't open Pulse for a screen that has since changed.
  const launch = useRef<AbortController | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      launch.current?.abort();
    };
  }, []);

  const [link, setLink] = useState<LiveLink | null>(null);
  const [status, setStatus] = useState<PulseUploadStatus | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [reserving, setReserving] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const notifiedFor = useRef<string | null>(null);
  // The file upload whose progress the buttons show, by its video id. Once the
  // host moves on, an earlier upload keeps going to where it was reserved, but
  // its progress, failure and cleanup no longer touch these buttons.
  const activeFile = useRef<string | null>(null);

  // A link belongs to the destination it was reserved for. When the host
  // moves on (another ticket), the earlier link still delivers where it was meant to.
  const current = link?.destinationKey === destinationKey ? link : null;
  const waiting = !!current && status?.state === 'waiting';

  // A Universal Link / App Link needs to open within the tap, so prepare one
  // link while the button is available. A waiting upload still owns that link:
  // only prepare the next one once it lands or expires.
  const onPhoneBrowser = isMobileBrowser();
  const prepared = useRef<Prepared | null>(null);
  const [prepareRound, setPrepareRound] = useState(0);
  useEffect(() => {
    // Even if a key comes back ('' → shift → ''), a pre-shift link is invalid.
    if (prepared.current?.key !== preparedKey) prepared.current = null;
    if (!onPhoneBrowser || !prepare || waiting) return;
    const now = Date.now();
    if (!prepared.current || now - prepared.current.at >= PREPARED_FRESH_MS) {
      const next: Prepared = {
        key: preparedKey,
        at: now,
        request: videoApi.reserve(JSON.parse(destinationKey) as PulseDestination),
      };
      prepared.current = next;
      next.request.then(
        (reservation) => {
          next.reservation = reservation;
        },
        () => {
          // A failed prefetch doesn't block a fresh attempt on the tap.
          if (prepared.current === next) prepared.current = null;
        },
      );
    }
    const refresh = setTimeout(
      () => setPrepareRound((n) => n + 1),
      prepared.current.at + PREPARED_FRESH_MS - now,
    );
    return () => clearTimeout(refresh);
  }, [onPhoneBrowser, prepare, waiting, destinationKey, preparedKey, prepareRound]);

  useEffect(() => {
    // Whatever went wrong, or was opening or uploading, was for the destination before this one.
    setError(null);
    setProgress(null);
    activeFile.current = null;
    launch.current?.abort();
  }, [destinationKey]);
  useEffect(() => {
    if (!link || link.destinationKey === destinationKey) return;
    setLink(null);
    setStatus(null);
    setModalOpen(false);
  }, [link, destinationKey]);

  // Ask the server where the video stands until it lands or the link expires:
  // on a timer while the page is visible, and at once when it's shown again (a
  // phone often comes back from the Pulse app before the upload finishes).
  useEffect(() => {
    if (!current || status?.state !== 'waiting') return;
    let cancelled = false;
    // One question at a time, each with a deadline: a stalled server can't
    // pile up requests, and none outlives this link.
    let inFlight: AbortController | null = null;
    const check = async () => {
      if (cancelled || document.hidden || inFlight) return;
      const controller = new AbortController();
      inFlight = controller;
      const deadline = setTimeout(() => controller.abort(), STATUS_TIMEOUT_MS);
      try {
        const next = await videoApi.status(current.videoid, current.uploadToken, controller.signal);
        if (!cancelled && next.state !== 'waiting') setStatus(next);
      } catch {
        // transient, or aborted: try again next tick
      } finally {
        clearTimeout(deadline);
        inFlight = null;
      }
    };
    const onVisible = () => {
      if (!document.hidden) void check();
    };
    const interval = setInterval(() => void check(), STATUS_POLL_MS);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      cancelled = true;
      inFlight?.abort();
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [current, status?.state]);

  // A delivered video: show it in the modal for a moment, then close.
  const landed = status?.state === 'done';
  useEffect(() => {
    if (!landed || !modalOpen) return;
    const t = setTimeout(() => setModalOpen(false), LANDED_CLOSE_MS);
    return () => clearTimeout(t);
  }, [landed, modalOpen]);

  // Tell the host once the person has seen where the video went.
  useEffect(() => {
    if (!current || !status || !isSettled(status) || modalOpen) return;
    if (notifiedFor.current === current.videoid) return;
    notifiedFor.current = current.videoid;
    onSettledRef.current?.(status);
  }, [current, status, modalOpen]);

  // Where the link goes, all opening Pulse when it's installed and Pulse's
  // page (and from there the store) when it isn't:
  // - the TimeHuddle app hands it to the OS;
  // - a phone's browser follows it, within the tap (`inTap`): one tap, and
  //   Pulse is open;
  // - a computer shows the QR window — as does a phone whose tap was spent
  //   waiting on the server (no link was ready yet), with an "Open Pulse" link.
  const openLink = useCallback(
    async ({ url }: PulseLink, inTap: boolean) => {
      if (isNativeApp()) {
        launch.current?.abort();
        const controller = new AbortController();
        launch.current = controller;
        await openExternalUrl(url, controller.signal);
      } else if (onPhoneBrowser && inTap) window.location.assign(url);
      else setModalOpen(true);
    },
    [onPhoneBrowser],
  );

  /** Make `reservation` the destination's link, waiting for its video. */
  const adopt = useCallback(
    (reservation: Reservation, fromFile: boolean): LiveLink => {
      let returnTo: string | { nativePath: string } | undefined;
      // Back to where the video goes, which may not be the thread being read.
      const returnPath = () =>
        pulseReturnPath(window.location, JSON.parse(destinationKey) as PulseDestination);
      if (isNativeApp()) {
        returnTo = { nativePath: returnPath() };
      } else if (onPhoneBrowser) {
        returnTo = absoluteAppUrl(returnPath());
      }
      const next: LiveLink = {
        ...reservation,
        url: buildPulseLink(reservation, returnTo),
        destinationKey,
        fromFile,
      };
      setLink(next);
      setStatus({ state: 'waiting' });
      return next;
    },
    [destinationKey, onPhoneBrowser],
  );

  /** A new link for the destination on screen, or null when it failed or the host moved on. */
  const reserve = useCallback(
    async (fromFile: boolean, pending?: Promise<Reservation>): Promise<LiveLink | null> => {
      setReserving(true);
      setError(null);
      let reservation: Reservation;
      try {
        reservation = await (pending ??
          videoApi.reserve(JSON.parse(destinationKey) as PulseDestination));
      } catch (e) {
        // Not an error of the destination now on screen, if the host moved on meanwhile.
        if (mounted.current && latestKey.current === preparedKey) {
          setError(
            e instanceof Error && e.message ? e.message : 'Could not start Pulse. Try again.',
          );
        }
        return null;
      } finally {
        setReserving(false);
      }

      // The host moved on (another ticket) or went away while this was
      // reserving: nobody has seen this link, so nothing can upload with it.
      // Dropped (it expires unused) rather than used for somewhere not on screen.
      if (!mounted.current || latestKey.current !== preparedKey) return null;
      return adopt(reservation, fromFile);
    },
    [destinationKey, preparedKey, adopt],
  );

  const start = useCallback(
    async ({ afterTap = false }: { afterTap?: boolean } = {}) => {
      // One link, one upload: while the last link is still waiting, open it
      // again (a re-scan resumes it) rather than mint a second that could also land.
      if (current && waiting) {
        setError(null);
        await openLink(current, !afterTap);
        return;
      }
      // A phone with a link ready: opened before anything is awaited, so still
      // within the tap. The next video gets a fresh one.
      const held = prepared.current;
      const ready =
        held?.key === preparedKey && Date.now() - held.at < PREPARED_FRESH_MS ? held : null;
      if (ready) prepared.current = null;
      if (ready?.reservation) {
        setError(null);
        await openLink(adopt(ready.reservation, false), !afterTap);
        return;
      }
      // If the tap beat the server, finish that request instead of signing a second link.
      const next = await reserve(false, ready?.request);
      if (next) await openLink(next, false);
    },
    [current, waiting, preparedKey, adopt, reserve, openLink],
  );

  const upload = useCallback(
    async (file: File) => {
      const problem = videoFileProblem(file);
      if (problem) {
        setError(problem);
        return;
      }
      const next = await reserve(true);
      if (!next) return;
      const isActive = () => mounted.current && activeFile.current === next.videoid;
      activeFile.current = next.videoid;
      setProgress(0);
      try {
        await uploadVideoFile(file, next, (f) => isActive() && setProgress(f));
      } catch (e) {
        if (!isActive()) return;
        // Nothing landed: drop the link so the chips are free again.
        setLink((live) => (live?.videoid === next.videoid ? null : live));
        setStatus(null);
        setError((e as Error).message);
      } finally {
        if (isActive()) {
          setProgress(null);
          activeFile.current = null;
        }
      }
    },
    [reserve],
  );

  const closeModal = useCallback(() => setModalOpen(false), []);

  return {
    destination,
    start,
    upload,
    reserving,
    progress,
    processing: Boolean(current?.fromFile) && status?.state === 'waiting' && progress === null,
    error,
    link: current,
    status: current ? status : null,
    modalOpen,
    closeModal,
  };
}
