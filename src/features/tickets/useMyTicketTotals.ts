/**
 * The viewer's own time on each TimeHuddle ticket in a list, in seconds by
 * ticket id (#916), so a row's timer can offer to resume that time. Read again
 * when a timer starts or stops (`tickets:refetch`).
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import { timerApi } from '../../lib/api';

import type { UnifiedTicket } from './sources';

/** The most ids one `timers.getTicketTotals` call takes. */
const CHUNK = 500;

export function useMyTicketTotals(tickets: UnifiedTicket[]): Record<string, number> {
  const [totals, setTotals] = useState<Record<string, number>>({});
  const latestRead = useRef(0);
  // A stable key, so a re-render with the same tickets doesn't read again.
  const idsKey = useMemo(
    () =>
      [...new Set(tickets.filter((t) => t.sourceId === 'huddle').map((t) => t.id))]
        .sort()
        .join(','),
    [tickets],
  );

  useEffect(() => {
    const ids = idsKey ? idsKey.split(',') : [];
    const load = () => {
      const read = ++latestRead.current;
      if (!ids.length) {
        setTotals({});
        return;
      }
      const chunks = Array.from({ length: Math.ceil(ids.length / CHUNK) }, (_, i) =>
        ids.slice(i * CHUNK, (i + 1) * CHUNK),
      );
      void Promise.all(chunks.map((chunk) => timerApi.getTicketTotals(chunk)))
        .then((parts) => {
          if (read === latestRead.current) setTotals(Object.assign({}, ...parts));
        })
        // Without totals the buttons read "Start", as before.
        .catch(() => {});
    };
    load();
    window.addEventListener('tickets:refetch', load);
    return () => window.removeEventListener('tickets:refetch', load);
  }, [idsKey]);

  return totals;
}
