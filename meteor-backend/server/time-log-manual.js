/** Tickets added while reviewing a split have no timer runs or work items. */
import { Meteor } from 'meteor/meteor';

import { requireTicketPermission } from './permissions';
import { onDefaultRedmine } from './redmine-client';
import { hostOf } from './ticket-ids';
import { HUDDLE, REDMINE, resolveTicketRef } from './ticket-refs';
import { periodDay } from './time-log-core';
import { toDayKey } from './usage-core';

/** Use the same day as the period's timers, or the local start day of an untimed period. */
function allocationDay(log, tz = 'UTC') {
  const date = log.date ?? periodDay(log.worked);
  if (date) return date;
  try {
    return toDayKey(new Date(log.bounds.start), tz);
  } catch {
    throw new Meteor.Error('bad-request', 'Invalid time zone.');
  }
}

export function manualTicket(key, manual) {
  return {
    key,
    manual,
    timerSeconds: 0,
    days: [{ date: manual.date, seconds: 0 }],
    redmineIssueId: manual.issueId,
  };
}

// Reading a saved allocation must not reveal live ticket details after a
// team change. Keep its key and minutes so the owner can still correct it.
export async function readableManualKeys(userId, manual) {
  const visible = new Set();
  await Promise.all(
    manual.map(async ({ key }) => {
      const [source, id] = key.split(':');
      if (source === HUDDLE) {
        try {
          await requireTicketPermission(userId, id, 'read');
        } catch (error) {
          if (error.error === 'forbidden' || error.error === 'not-found') return;
          throw error;
        }
      }
      visible.add(key);
    }),
  );
  return visible;
}

/**
 * Resolve the destination at preview and again at save/first send. The marker
 * records what the user reviewed. It grants no access and supplies no minutes.
 */
export async function resolveManualTicket(userId, log, key, tz) {
  if (
    log.budget <= 0 ||
    log.canAddTickets === false ||
    typeof key !== 'string' ||
    !/^(huddle:[a-f0-9]{24}|redmine:[1-9]\d*)$/.test(key) ||
    log.worked.some((ticket) => ticket.key === key)
  ) {
    throw new Meteor.Error('unknown-ticket', 'Choose a different ticket to add to this log.');
  }
  const date = allocationDay(log, tz);
  const [source, id] = key.split(':');
  let issueId = null;
  if (source === HUDDLE) {
    const ticket = await requireTicketPermission(userId, id, 'read');
    const link = ticket.linkedIssue;
    if (
      link?.source === REDMINE &&
      /^[1-9]\d*$/.test(link.id) &&
      log.account &&
      onDefaultRedmine(log.account) &&
      (!link.host || link.host === hostOf(log.account.baseUrl))
    ) {
      issueId = String(link.id);
    }
  } else {
    // Visibility through the caller's own account is the access check.
    await resolveTicketRef(userId, REDMINE, id);
    issueId = id;
  }
  return manualTicket(key, { date, issueId });
}
