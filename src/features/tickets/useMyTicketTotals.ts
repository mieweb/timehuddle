/**
 * The viewer's own time on each ticket in a list, of every source, in seconds
 * by row key (`source:id`, #916): shown on the row, and its timer offers to
 * resume it. Read again when a timer starts or stops (`tickets:refetch`).
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import { timerApi } from '../../lib/api';

import { ticketKey, type UnifiedTicket } from './sources/types';

/** The most ids one `timers.getTicketTotals` call takes. */
const CHUNK = 500;

export function useMyTicketTotals(tickets: UnifiedTicket[]): Record<string, number> {
  const [totals, setTotals] = useState<Record<string, number>>({});
  const latestRead = useRef(0);
  // A stable key, so a re-render with the same tickets doesn't read again.
  const refsKey = useMemo(() => {
    const refs = new Map(
      tickets.map((t) => [ticketKey(t.sourceId, t.id), { source: t.sourceId, ticketId: t.id }]),
    );
    return JSON.stringify([...refs].sort(([a], [b]) => a.localeCompare(b)).map(([, ref]) => ref));
  }, [tickets]);

  useEffect(() => {
    const ids: { source: string; ticketId: string }[] = JSON.parse(refsKey);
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
  }, [refsKey]);

  return totals;
}
