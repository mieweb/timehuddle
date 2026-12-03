/**
 * The signed-in person's own ticket preferences (#915), and what they add up
 * to with their team's settings. Each screen reads its own copy, so nothing
 * carries over to the next account signed in.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { ticketPrefsApi, type Team, type TicketPrefs } from '../../lib/api';

/** The person's ticket preferences (null until read), and a way to change them. */
export function useTicketPrefs() {
  const [prefs, setPrefs] = useState<TicketPrefs | null>(null);
  // Bumped by each save, so a read that started before it can't undo it.
  const saves = useRef(0);
  useEffect(() => {
    let live = true;
    const savesBefore = saves.current;
    ticketPrefsApi
      .get()
      .then((read) => {
        if (live && saves.current === savesBefore) setPrefs(read);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  const update = useCallback(async (patch: TicketPrefs) => {
    saves.current += 1;
    setPrefs(await ticketPrefsApi.update(patch));
  }, []);
  return { prefs, update };
}

/**
 * Whether clocking in with a plan starts its first ticket: the person's own
 * choice, else their team's setting. A lock from the organization or
 * enterprise wins over the person's choice. With their preferences unread
 * (`null`), only a lock turns it on: they may have turned it off.
 */
export function autoStartFirstTicketFor(
  team: Team | null | undefined,
  prefs: TicketPrefs | null,
): boolean {
  const setting = team?.resolvedSettings.autoStartFirstTicket;
  if (setting?.locked) return setting.value;
  if (!prefs) return false;
  return prefs.autoStartFirstTicket ?? setting?.value ?? false;
}

/** Reads the person's preferences now; null when they can't be read. */
export function readTicketPrefs(): Promise<TicketPrefs | null> {
  return ticketPrefsApi.get().catch(() => null);
}
