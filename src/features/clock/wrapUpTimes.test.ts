import { describe, expect, it } from 'vitest';

import { sessionSecondsByTicket, withTicketTimes } from './wrapUpTimes';

import type { SessionPlanItem } from '../../lib/api';

const A = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const B = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const line = (id: string, name: string, checked = true) =>
  `- [${checked ? 'x' : ' '}] [${name}](/app/tickets/${id})`;

describe('sessionSecondsByTicket', () => {
  it("adds a running ticket's stint up to clock-out, and skips text lines", () => {
    const items: SessionPlanItem[] = [
      { id: '1', ticketId: A, title: 'TH-1', checked: true, seconds: 600, runningSince: null },
      { id: '2', ticketId: B, title: 'TH-2', checked: false, seconds: 60, runningSince: 1_000 },
      { id: '3', text: 'Write notes', checked: false },
    ];
    expect(sessionSecondsByTicket(items, 121_000)).toEqual(
      new Map([
        [A, 600],
        [B, 180],
      ]),
    );
  });
});

describe('withTicketTimes', () => {
  it("ends each ticket's line with its time this session", () => {
    const text = [
      line(A, 'TH-1: Fix login'),
      line(B, 'TH-2: Docs', false),
      '',
      'Done for today.',
    ].join('\n');
    expect(
      withTicketTimes(
        text,
        new Map([
          [A, 4800],
          [B, 300],
        ]),
      ),
    ).toBe(
      [
        `${line(A, 'TH-1: Fix login')} \`1h 20m\``,
        `${line(B, 'TH-2: Docs', false)} \`5m\``,
        '',
        'Done for today.',
      ].join('\n'),
    );
  });

  it('leaves a ticket with under a minute, or none, as it is', () => {
    const text = line(A, 'TH-1: Fix login');
    expect(withTicketTimes(text, new Map([[A, 30]]))).toBe(text);
    expect(withTicketTimes(text, new Map())).toBe(text);
  });

  it('replaces chips an earlier write left, rather than adding more', () => {
    const text = `${line(A, 'TH-1: Fix login')} \`10m\``;
    expect(withTicketTimes(text, new Map([[A, 900]]))).toBe(
      `${line(A, 'TH-1: Fix login')} \`15m\``,
    );
  });
});
