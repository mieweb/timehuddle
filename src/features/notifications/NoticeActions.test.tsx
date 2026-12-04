import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { notificationApi, timesheetApprovalApi, type Notification } from '../../lib/api';
import { NoticeActions, noticeActionsMedia } from './NoticeActions';
import { answerShiftReminder } from './shiftReminderAnswer';

const team = vi.hoisted(() => ({
  activeClockEvent: null as { id: string; shiftReminderResponse?: string | null } | null,
}));
const inbox = vi.hoisted(() => ({ notifications: [] as unknown[] }));

vi.mock('../../lib/TeamContext', () => ({ useTeam: () => team }));
vi.mock('./NotificationInboxContext', () => ({ useNotificationInbox: () => inbox }));
vi.mock('./shiftReminderAnswer', () => ({ answerShiftReminder: vi.fn() }));
vi.mock('../../lib/api', () => ({
  notificationApi: { getJoinRequestPreview: vi.fn(), respondToJoinRequest: vi.fn() },
  timesheetApprovalApi: { get: vi.fn(), approve: vi.fn(), reject: vi.fn() },
}));
vi.mock('@mieweb/ui', () => ({
  Button: ({ children, ...props }: React.ComponentProps<'button'>) => (
    <button {...props}>{children}</button>
  ),
  ButtonGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Text: ({ children, role }: { children: React.ReactNode; role?: string }) => (
    <p role={role}>{children}</p>
  ),
  Textarea: ({ label, ...props }: React.ComponentProps<'textarea'> & { label: string }) => (
    <textarea aria-label={label} {...props} />
  ),
}));

const note = (data: Record<string, unknown>) =>
  ({ id: 'n1', data: { teamId: 't1', ...data } }) as unknown as Notification;
const show = (n: Notification) => {
  inbox.notifications = [n];
  return render(<NoticeActions notificationId={n.id} />);
};
const click = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));

describe('NoticeActions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    team.activeClockEvent = null;
  });
  afterEach(cleanup);

  it('offers buttons only for the notifications that take an answer', () => {
    expect(noticeActionsMedia(note({ type: 'timesheet-change-request' }))).toHaveLength(1);
    expect(noticeActionsMedia(note({ type: 'team-join-request' }))).toHaveLength(1);
    expect(noticeActionsMedia(note({ type: 'shift-end-reminder' }))).toHaveLength(1);
    expect(noticeActionsMedia(note({ type: 'team-join-request-approved' }))).toBeUndefined();
  });

  it('approves a pending timesheet change and then says so', async () => {
    vi.mocked(timesheetApprovalApi.get).mockResolvedValue({ id: 'r1', status: 'pending' } as never);
    vi.mocked(timesheetApprovalApi.approve).mockResolvedValue({
      id: 'r1',
      status: 'approved',
    } as never);
    show(note({ type: 'timesheet-change-request', requestId: 'r1' }));
    await screen.findByRole('button', { name: /approve/i });
    click(/approve/i);
    await screen.findByText('Approved');
    expect(timesheetApprovalApi.approve).toHaveBeenCalledWith('r1');
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
  });

  it('asks for a reason before declining a timesheet change', async () => {
    vi.mocked(timesheetApprovalApi.get).mockResolvedValue({ id: 'r1', status: 'pending' } as never);
    vi.mocked(timesheetApprovalApi.reject).mockResolvedValue({
      id: 'r1',
      status: 'rejected',
    } as never);
    show(note({ type: 'timesheet-change-request', requestId: 'r1' }));
    await screen.findByRole('button', { name: /approve/i });
    click(/decline/i);
    const send = screen.getByRole('button', { name: /^decline$/i }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: ' Wrong day ' } });
    click(/^decline$/i);
    await screen.findByText('Declined');
    expect(timesheetApprovalApi.reject).toHaveBeenCalledWith('r1', 'Wrong day');
  });

  it('shows the outcome, not buttons, for a request someone already ruled on', async () => {
    vi.mocked(timesheetApprovalApi.get).mockResolvedValue({
      id: 'r1',
      status: 'rejected',
    } as never);
    show(note({ type: 'timesheet-change-request', requestId: 'r1' }));
    await screen.findByText('Declined');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('answers a join request, and shows an error inline when it fails', async () => {
    vi.mocked(notificationApi.getJoinRequestPreview).mockResolvedValue({
      alreadyProcessed: false,
    } as never);
    vi.mocked(notificationApi.respondToJoinRequest).mockRejectedValueOnce(new Error('Nope'));
    show(note({ type: 'team-join-request' }));
    await screen.findByRole('button', { name: /approve/i });
    click(/approve/i);
    expect((await screen.findByRole('alert')).textContent).toBe('Nope');
    click(/decline/i);
    await screen.findByText('Declined');
    expect(notificationApi.respondToJoinRequest).toHaveBeenLastCalledWith('n1', 'decline');
  });

  it('calls a join request answered only when it is gone, not when the lookup merely failed', async () => {
    vi.mocked(notificationApi.getJoinRequestPreview).mockRejectedValueOnce(
      new Error('Request not found'),
    );
    const gone = show(note({ type: 'team-join-request' }));
    await screen.findByText('Already answered');
    gone.unmount();

    vi.mocked(notificationApi.getJoinRequestPreview).mockRejectedValueOnce(
      new Error('Internal server error'),
    );
    show(note({ type: 'team-join-request' }));
    await screen.findByRole('button', { name: /approve/i });
    expect(screen.queryByText('Already answered')).toBeNull();
  });

  it('offers a shift reminder’s buttons while its shift is open and unanswered', async () => {
    team.activeClockEvent = { id: 'e1', shiftReminderResponse: null };
    show(note({ type: 'shift-end-reminder', clockEventId: 'e1' }));
    click(/keep working/i);
    await waitFor(() =>
      expect(answerShiftReminder).toHaveBeenCalledWith(expect.anything(), 'disagree'),
    );
    await screen.findByText('You kept working');
  });

  it('shows no buttons for a reminder the shift already answered, or whose shift ended', () => {
    team.activeClockEvent = { id: 'e1', shiftReminderResponse: 'agreed' };
    const { unmount } = show(note({ type: 'shift-end-reminder', clockEventId: 'e1' }));
    expect(screen.getByText('You agreed to clock out at 8 hours')).toBeTruthy();
    unmount();
    team.activeClockEvent = null;
    show(note({ type: 'shift-end-reminder', clockEventId: 'e1' }));
    expect(screen.getByText('That shift has ended')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
