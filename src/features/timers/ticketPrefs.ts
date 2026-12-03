/**
 * The signed-in person's own ticket preferences (#915), and what they add up
 * to with their team's settings.
 */
import { useCallback, useEffect, useState } from 'react';

import { ticketPrefsApi, type Team, type TicketPrefs } from '../../lib/api';

// Read on each mount and shared, so the Clock page and Settings agree.
let cached: TicketPrefs | null = null;
const listeners = new Set<(prefs: TicketPrefs) => void>();

function publish(prefs: TicketPrefs): void {
  cached = prefs;
  for (const listener of listeners) listener(prefs);
}

/** The person's ticket preferences (null until read), and a way to change them. */
export function useTicketPrefs() {
  const [prefs, setPrefs] = useState<TicketPrefs | null>(cached);
  useEffect(() => {
    listeners.add(setPrefs);
    ticketPrefsApi
      .get()
      .then(publish)
      .catch(() => {});
    return () => {
      listeners.delete(setPrefs);
    };
  }, []);
  const update = useCallback(
    async (patch: TicketPrefs) => publish(await ticketPrefsApi.update(patch)),
    [],
  );
  return { prefs, update };
}

/**
 * Whether clocking in with a plan starts its first ticket: the person's own
 * choice, else their team's setting. A lock from the organization or
 * enterprise wins over the person's choice.
 */
export function autoStartFirstTicketFor(
  team: Team | null | undefined,
  prefs: TicketPrefs | null,
): boolean {
  const setting = team?.resolvedSettings.autoStartFirstTicket;
  if (setting?.locked) return setting.value;
  return prefs?.autoStartFirstTicket ?? setting?.value ?? false;
}
