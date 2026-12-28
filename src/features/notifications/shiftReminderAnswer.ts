import { ApiError, notificationApi, type ClockEvent, type Notification } from '../../lib/api';
import { markTappedNotificationRead } from './notificationEvents';

/** How the member answered this shift's end-of-shift reminder, or null while it is open. */
export function shiftReminderAnswerOf(
  event: Pick<ClockEvent, 'shiftReminderResponse' | 'autoClockoutAgreed'>,
): 'agreed' | 'disagreed' | null {
  return event.shiftReminderResponse ?? (event.autoClockoutAgreed ? 'agreed' : null);
}

/** Tells the inbox the server deleted this reminder, so its row goes. */
function dropReminderFromInbox(id: string) {
  window.dispatchEvent(new CustomEvent('timehuddle:shiftReminderHandled', { detail: { id } }));
}

/**
 * Answer a shift-end reminder, from its pop-up or from the Huddle inbox.
 * "Continue Working" answers the reminder itself, which records it, cancels the 8h auto
 * clock-out and deletes the reminder. "Agree to Clock Out" flags the clock event for the
 * 8h job and keeps the reminder, read. A reminder already answered or gone (clocked out,
 * or answered on another device) is not an error: there is nothing left to answer.
 */
export async function answerShiftReminder(
  reminder: Notification,
  action: 'agree' | 'disagree',
): Promise<void> {
  const clockEventId = reminder.data?.clockEventId as string | undefined;
  // "Agree" needs the clock event; "Continue Working" answers the reminder itself.
  if (action === 'agree' && !clockEventId) return;
  try {
    if (action === 'agree') {
      await notificationApi.agreeClockout(clockEventId!);
      markTappedNotificationRead({ notificationId: reminder.id });
    } else {
      await notificationApi.respondShiftReminder(reminder.id, 'disagree', clockEventId);
      dropReminderFromInbox(reminder.id);
    }
  } catch (err: unknown) {
    // The Meteor wormhole surfaces these as a "not-found" / "already clocked out" reason on a 500.
    if (
      err instanceof ApiError &&
      (err.status === 404 || /not[-\s]?found|already clocked out/i.test(err.message))
    ) {
      dropReminderFromInbox(reminder.id);
      return;
    }
    throw err;
  }
}
