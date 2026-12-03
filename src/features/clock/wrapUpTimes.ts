/**
 * The time chips of a posted wrap-up (#916): at clock-out, each line that links
 * a ticket ends with that ticket's time this session, the total of its timer
 * runs, as inline code — the feed draws it as a small chip. Written into the
 * post at that moment, so it reads as it was when the session ended.
 */
import { formatDuration } from '../../lib/timeUtils';
import { ticketIdsInText } from '../huddle/planItems';

import type { SessionPlanItem } from '../../lib/api';

// Chips an earlier write left at a line's end, so writing again replaces them.
const TRAILING_CHIPS = /(?:\s+`\d+h(?: \d+m)?`|\s+`\d+m`)+\s*$/;

/** Each plan ticket's seconds this session, a running stint counted up to `at`. */
export function sessionSecondsByTicket(
  items: readonly SessionPlanItem[],
  at: number,
): Map<string, number> {
  const seconds = new Map<string, number>();
  for (const item of items) {
    if (!('ticketId' in item)) continue;
    const running = item.runningSince ? Math.max(0, (at - item.runningSince) / 1000) : 0;
    seconds.set(item.ticketId, item.seconds + running);
  }
  return seconds;
}

/**
 * `text` with each line that links a ticket ending in its time chips, one per
 * ticket with a minute or more this session, in the order the line links them.
 */
export function withTicketTimes(text: string, seconds: ReadonlyMap<string, number>): string {
  return text
    .split('\n')
    .map((line) => {
      const chips = ticketIdsInText(line).flatMap((id) => {
        const worked = seconds.get(id) ?? 0;
        return worked >= 60 ? [`\`${formatDuration(worked)}\``] : [];
      });
      if (!chips.length) return line;
      return `${line.replace(TRAILING_CHIPS, '')} ${chips.join(' ')}`;
    })
    .join('\n');
}
