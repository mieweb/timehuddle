import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type ClockEvent } from '../../lib/api';
import { RouterContext } from '../../ui/router';
import { TimesheetRow } from './TimesheetRow';

/** What useMediaQuery answers: true = the table scrolls sideways (phone, tablet). */
let mediaQueryMatches = false;

afterEach(() => {
  cleanup();
  mediaQueryMatches = false;
});

vi.mock('@fortawesome/react-fontawesome', () => ({
  FontAwesomeIcon: () => null,
}));

vi.mock('@mieweb/ui', () => ({
  Badge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  Button: ({
    children,
    onClick,
    ...rest
  }: {
    children: ReactNode;
    onClick?: () => void;
    [key: string]: unknown;
  }) => (
    <button type="button" onClick={onClick} {...rest}>
      {children}
    </button>
  ),
  TableCell: ({ children, ...rest }: { children: ReactNode; [key: string]: unknown }) => (
    <td {...rest}>{children}</td>
  ),
  TableRow: ({ children, ...rest }: { children: ReactNode; [key: string]: unknown }) => (
    <tr {...rest}>{children}</tr>
  ),
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(' '),
  useMediaQuery: () => mediaQueryMatches,
}));

function buildSession(): ClockEvent {
  const originalStart = new Date('2026-05-19T10:00:00').getTime();
  return {
    id: 'session-1',
    userId: 'u1',
    teamId: 'team-1',
    startTime: new Date('2026-05-19T10:30:00').getTime(),
    originalStartTime: originalStart,
    endTime: new Date('2026-05-19T11:00:00').getTime(),
    accumulatedTime: 50 * 60,
    breaks: [
      {
        startTime: new Date('2026-05-19T10:20:00').getTime(),
        endTime: new Date('2026-05-19T10:30:00').getTime(),
      },
    ],
  };
}

function buildCrossMidnightSession(): ClockEvent {
  return {
    id: 'session-midnight',
    userId: 'u1',
    teamId: 'team-1',
    // Clocked in 7:49 PM May 20, clocked out 2:49 AM May 21
    startTime: new Date('2026-05-20T19:49:00').getTime(),
    endTime: new Date('2026-05-21T02:49:00').getTime(),
    accumulatedTime: 7 * 3600,
    breaks: [],
  };
}

describe('TimesheetRow', () => {
  it('renders work/break rows and does not render marker row text', () => {
    const session = buildSession();

    render(
      <table>
        <tbody>
          <TimesheetRow
            session={session}
            teams={[{ id: 'team-1', name: 'Mobile test' }]}
            onEdit={vi.fn()}
          />
        </tbody>
      </table>,
    );

    expect(screen.getByText('Break Period')).toBeTruthy();
    expect(screen.getAllByText('Completed')).toHaveLength(2);
    expect(screen.getByText('30m')).toBeTruthy();
    expect(screen.getByText('20m')).toBeTruthy();
    expect(screen.getByText('10m')).toBeTruthy();
    expect(screen.queryByText('Break / Resumed')).toBeNull();
  });

  it('shows one edit action and passes the session back on click', () => {
    const session = buildSession();
    const onEdit = vi.fn();

    render(
      <table>
        <tbody>
          <TimesheetRow
            session={session}
            teams={[{ id: 'team-1', name: 'Mobile test' }]}
            onEdit={onEdit}
          />
        </tbody>
      </table>,
    );

    const editButtons = screen.getAllByRole('button', { name: 'Edit session' });
    expect(editButtons).toHaveLength(1);

    fireEvent.click(editButtons[0]);
    expect(onEdit).toHaveBeenCalledWith(session);
  });

  it('splits a cross-midnight session into two rows with --- markers', () => {
    const session = buildCrossMidnightSession();

    render(
      <table>
        <tbody>
          <TimesheetRow
            session={session}
            teams={[{ id: 'team-1', name: 'Night Crew' }]}
            onEdit={vi.fn()}
          />
        </tbody>
      </table>,
    );

    const rows = screen.getAllByRole('row');
    expect(rows).toHaveLength(2);

    // Two "---" markers: one for clock-in (May 21 continuation) and one for clock-out (May 20 continued)
    const dashes = screen.getAllByText('---');
    expect(dashes).toHaveLength(2);

    // "Completed" status only on the newest row (May 21); May 20 is isContinued so no status
    expect(screen.getAllByText('Completed')).toHaveLength(1);

    // Team name on the oldest row (May 20, the original clock-in day)
    expect(screen.getByText('Night Crew')).toBeTruthy();
  });

  it('shows the edit action on the newest row for a cross-midnight session', () => {
    const session = buildCrossMidnightSession();
    const onEdit = vi.fn();

    render(
      <table>
        <tbody>
          <TimesheetRow
            session={session}
            teams={[{ id: 'team-1', name: 'Night Crew' }]}
            onEdit={onEdit}
          />
        </tbody>
      </table>,
    );

    const editButtons = screen.getAllByRole('button', { name: 'Edit session' });
    expect(editButtons).toHaveLength(1);

    fireEvent.click(editButtons[0]);
    expect(onEdit).toHaveBeenCalledWith(session);
  });

  it('renders a shift with no ticket sessions exactly as before — no disclosure', () => {
    render(
      <table>
        <tbody>
          <TimesheetRow
            session={buildSession()}
            teams={[{ id: 'team-1', name: 'Mobile test' }]}
            onEdit={vi.fn()}
          />
        </tbody>
      </table>,
    );

    expect(screen.queryByRole('button', { name: /tickets? for this shift/i })).toBeNull();
  });

  it('nests ticket sessions under the shift they ran inside', () => {
    const session: ClockEvent = {
      ...buildSession(),
      ticketSessions: [
        {
          id: 'ts1',
          workItemId: 'wi1',
          source: 'huddle',
          ticketId: 'tkt1',
          title: 'Fix the thing',
          url: '/app/tickets/tkt1',
          startTime: new Date('2026-05-19T10:30:00').getTime(),
          endTime: new Date('2026-05-19T10:45:00').getTime(),
          durationSeconds: 900,
        },
        {
          id: 'ts2',
          workItemId: 'wi2',
          source: 'redmine',
          ticketId: '4242',
          title: 'Upstream bug',
          url: 'https://redmine.example.com/issues/4242',
          startTime: new Date('2026-05-19T10:45:00').getTime(),
          endTime: null,
          durationSeconds: null,
        },
      ],
    };

    render(
      <table>
        <tbody>
          <TimesheetRow
            session={session}
            teams={[{ id: 'team-1', name: 'Mobile test' }]}
            onEdit={vi.fn()}
          />
        </tbody>
      </table>,
    );

    // Collapsed by default — the shift reads the same until it is expanded.
    expect(screen.queryByText('Fix the thing')).toBeNull();

    const toggle = screen.getByRole('button', { name: /Show 2 tickets for this shift/i });
    fireEvent.click(toggle);

    // Both open the ticket's page inside TimeHuddle; a Redmine issue's page
    // links on to Redmine itself.
    const huddleLink = screen.getByText('Fix the thing') as HTMLAnchorElement;
    expect(huddleLink.getAttribute('href')).toBe('/app/tickets/tkt1');
    expect(huddleLink.getAttribute('target')).toBeNull();

    const redmineLink = screen.getByText('Upstream bug') as HTMLAnchorElement;
    expect(redmineLink.getAttribute('href')).toBe('/app/tickets/redmine/4242');
    expect(redmineLink.getAttribute('target')).toBeNull();

    expect(screen.getByText('15m')).toBeTruthy();
    expect(screen.getByText('Redmine')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Hide 2 tickets/i }));
    expect(screen.queryByText('Fix the thing')).toBeNull();
  });

  it('gives each ticket one row with its time and what reached Redmine (#916)', () => {
    const at = (time: string) => new Date(`2026-05-19T${time}`).getTime();
    const receipt = {
      issueId: '42',
      date: '2026-05-19',
      url: 'https://rm.example/issues/42/time_entries?set_filter=1&user_id=me&spent_on=2026-05-19',
      entries: [{ id: 7, hours: 0.5 }],
      discarded: false,
      unsentSeconds: 0,
    };
    const run = (id: string, start: string, end: string, seconds: number) => ({
      id,
      workItemId: 'wi1',
      source: 'huddle' as const,
      ticketId: 'tkt1',
      title: 'Fix the thing',
      url: null,
      startTime: at(start),
      endTime: at(end),
      durationSeconds: seconds,
      redmine: receipt,
    });
    render(
      <table>
        <tbody>
          <TimesheetRow
            session={{
              ...buildSession(),
              ticketSessions: [
                run('a', '10:00:00', '10:20:00', 1200),
                run('b', '11:00:00', '11:10:00', 600),
              ],
            }}
            teams={[{ id: 'team-1', name: 'Mobile test' }]}
            onEdit={vi.fn()}
          />
        </tbody>
      </table>,
    );

    fireEvent.click(screen.getByRole('button', { name: /Show 1 ticket for this shift/i }));
    expect(screen.getAllByText('Fix the thing')).toHaveLength(1);
    expect(document.querySelector('.timesheet-ticket-duration')?.textContent).toBe('30m');
    expect(screen.getByText(/Sent 0.5 h to Redmine/)).toBeTruthy();
    const link = screen.getByRole('link', {
      name: /View the time sent on May 19, 2026 in Redmine/,
    });
    expect(link.getAttribute('href')).toBe(
      'https://rm.example/issues/42/time_entries?set_filter=1&user_id=me&spent_on=2026-05-19',
    );
  });

  it('rounds duration display to match minute-level timestamps', () => {
    const session: ClockEvent = {
      id: 'session-rounded',
      userId: 'u1',
      teamId: 'team-1',
      startTime: new Date('2026-05-19T10:04:30').getTime(),
      endTime: new Date('2026-05-19T13:04:29').getTime(),
      accumulatedTime: 0,
      breaks: [],
    };

    render(
      <table>
        <tbody>
          <TimesheetRow
            session={session}
            teams={[{ id: 'team-1', name: 'Rounded Crew' }]}
            onEdit={vi.fn()}
          />
        </tbody>
      </table>,
    );

    expect(screen.getByText('10:04 AM')).toBeTruthy();
    expect(screen.getByText('1:04 PM')).toBeTruthy();
    expect(screen.getByText('3h 0m')).toBeTruthy();
  });

  it('replaces the completed status with the pending-approval badge', () => {
    render(
      <table>
        <tbody>
          <TimesheetRow
            session={buildSession()}
            teams={[{ id: 'team-1', name: 'Mobile test' }]}
            onEdit={vi.fn()}
            changeStatus="pending"
          />
        </tbody>
      </table>,
    );

    expect(screen.getAllByText('Pending approval').length).toBeGreaterThan(0);
    expect(screen.queryByText('Completed')).toBeNull();
  });

  it('gives the walkthrough its own line while the table scrolls sideways', () => {
    const pending = {
      session: buildSession(),
      teams: [{ id: 'team-1', name: 'Mobile test' }],
      onEdit: vi.fn(),
      changeStatus: 'pending' as const,
      pendingAction: <button type="button">Walkthrough chips</button>,
    };
    const { rerender, container } = render(
      <table>
        <tbody>
          <TimesheetRow {...pending} />
        </tbody>
      </table>,
    );
    // Wide screen: beside "Pending approval", no extra row.
    expect(container.querySelector('.pending-walkthrough-row')).toBeNull();
    expect(screen.getAllByText('Walkthrough chips')).toHaveLength(1);

    mediaQueryMatches = true;
    rerender(
      <table>
        <tbody>
          <TimesheetRow {...pending} />
        </tbody>
      </table>,
    );
    // Phone or tablet: once, on a full-width row of its own.
    const ownLine = container.querySelector('.pending-walkthrough-row');
    expect(ownLine?.textContent).toContain('Walkthrough chips');
    expect(screen.getAllByText('Walkthrough chips')).toHaveLength(1);
  });

  it('reports a declined change in place of the status', () => {
    render(
      <table>
        <tbody>
          <TimesheetRow
            session={buildSession()}
            teams={[{ id: 'team-1', name: 'Mobile test' }]}
            onEdit={vi.fn()}
            changeStatus="rejected"
            changeNote="Times do not match the roster: https://wiki.example.com/roster"
          />
        </tbody>
      </table>,
    );

    expect(screen.getAllByText('Change declined').length).toBeGreaterThan(0);
    expect(screen.queryByText('Pending approval')).toBeNull();
    // The reviewer's note is on the page, not in a tooltip, and its link works.
    expect(screen.getAllByText(/Times do not match the roster/).length).toBeGreaterThan(0);
    expect(
      screen
        .getAllByRole('link', { name: 'https://wiki.example.com/roster' })[0]
        .getAttribute('href'),
    ).toBe('https://wiki.example.com/roster');
  });

  it("offers the session's videos only where the host passes onVideos", () => {
    const session = buildSession();
    const onVideos = vi.fn();
    const { rerender } = render(
      <table>
        <tbody>
          <TimesheetRow
            session={session}
            teams={[{ id: 'team-1', name: 'Mobile test' }]}
            onEdit={vi.fn()}
          />
        </tbody>
      </table>,
    );
    expect(screen.queryByRole('button', { name: 'Videos for this session' })).toBeNull();

    rerender(
      <table>
        <tbody>
          <TimesheetRow
            session={session}
            teams={[{ id: 'team-1', name: 'Mobile test' }]}
            onEdit={vi.fn()}
            onVideos={onVideos}
          />
        </tbody>
      </table>,
    );
    const videos = screen.getAllByRole('button', { name: 'Videos for this session' });
    expect(videos).toHaveLength(1);
    fireEvent.click(videos[0]);
    expect(onVideos).toHaveBeenCalledWith(session);
  });

  it('opens a Redmine ticket session on its TimeHuddle page, not in Redmine', () => {
    const navigate = vi.fn();
    const session: ClockEvent = {
      ...buildSession(),
      ticketSessions: [
        {
          id: 'ts2',
          workItemId: 'wi2',
          source: 'redmine',
          ticketId: '4242',
          title: 'Upstream bug',
          url: 'https://redmine.example.com/issues/4242',
          startTime: new Date('2026-05-19T10:45:00').getTime(),
          endTime: new Date('2026-05-19T11:00:00').getTime(),
          durationSeconds: 900,
        },
      ],
    };

    render(
      <RouterContext.Provider value={{ pathname: '/app', search: '', navigate, replace: vi.fn() }}>
        <table>
          <tbody>
            <TimesheetRow
              session={session}
              teams={[{ id: 'team-1', name: 'Mobile test' }]}
              onEdit={vi.fn()}
            />
          </tbody>
        </table>
      </RouterContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Show 1 ticket for this shift/i }));

    const link = screen.getByText('Upstream bug');
    // Cmd-click is left to the browser (new tab); a plain click routes in-app.
    fireEvent.click(link, { metaKey: true });
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.click(link);
    expect(navigate).toHaveBeenCalledWith('/app/tickets/redmine/4242');
  });
});
