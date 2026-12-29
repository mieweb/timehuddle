/** Local, saved clock-out splits are the person's record of time on each ticket.
 * Keep actual timer runs separate so the Work page and clock history stay intact.
 */
import { MongoInternals } from 'meteor/mongo';

import { isObjectIdHex, rawDb } from './collections';
import { readableTeamIds } from './permissions';
import { HUDDLE, huddleDisplay, refKey, sourceSelector } from './ticket-refs';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;
const keyOf = (id) => refKey(HUDDLE, id);

// Only whole, locally saved sessions. Redmine periods already have a ledger,
// including frozen retries and days sent after a local save.
async function savedLogs(userId, filter) {
  const db = rawDb();
  const logs = await db
    .collection('timelogs')
    .find(
      {
        userId,
        cutAt: null,
        sendStartedAt: null,
        savedAt: { $ne: null },
        ...filter,
      },
      { projection: { clockEventId: 1, 'entries.key': 1, 'entries.minutes': 1 } },
    )
    .toArray();
  if (!logs.length) return [];
  const ids = logs.map((log) => log.clockEventId);
  const [days, cuts, closed] = await Promise.all([
    db.collection('timelogdays').distinct('clockEventIds', { userId, clockEventIds: { $in: ids } }),
    db.collection('timelogs').distinct('clockEventId', {
      userId,
      clockEventId: { $in: ids },
      sendStartedAt: { $ne: null },
    }),
    db.collection('clockevents').distinct('_id', {
      userId,
      _id: { $in: ids.filter(isObjectIdHex).map((id) => new ObjectId(id)) },
      endTime: { $ne: null },
    }),
  ]);
  const eligible = new Set(closed.map(String));
  for (const id of [...days, ...cuts]) eligible.delete(id);
  return logs.filter(
    (log) =>
      eligible.has(log.clockEventId) &&
      log.entries?.length &&
      log.entries.every((entry) => entry.key.startsWith(`${HUDDLE}:`)),
  );
}

/** Replace the raw duration of each saved ticket in just that shift, once.
 * A missed ticket may have no work item. Other shifts keep their raw times.
 */
export async function localSendAdjustment(userId, ticketIds) {
  const adjustments = new Map();
  if (!ticketIds.length) return adjustments;
  const ids = new Map(ticketIds.map((id) => [keyOf(id), id]));
  const logs = await savedLogs(userId, { 'entries.key': { $in: [...ids.keys()] } });
  if (!logs.length) return adjustments;
  const db = rawDb();
  const items = await db
    .collection('workitems')
    .find(
      { userId, ...sourceSelector(HUDDLE), ticketId: { $in: ticketIds } },
      { projection: { ticketId: 1 } },
    )
    .toArray();
  const byItem = new Map(items.map((item) => [String(item._id), item.ticketId]));
  const timers = await db
    .collection('timers')
    .aggregate([
      {
        $match: {
          userId,
          clockEventId: { $in: logs.map((log) => log.clockEventId) },
          workItemId: { $in: [...byItem.keys()] },
          endTime: { $ne: null },
        },
      },
      {
        $group: {
          _id: { event: '$clockEventId', item: '$workItemId' },
          seconds: { $sum: '$durationSeconds' },
        },
      },
    ])
    .toArray();
  const raw = new Map();
  for (const { _id, seconds } of timers) {
    const key = `${_id.event}|${byItem.get(_id.item)}`;
    raw.set(key, (raw.get(key) ?? 0) + seconds);
  }
  for (const log of logs) {
    for (const { key, minutes } of log.entries) {
      const id = ids.get(key);
      if (!id) continue;
      const delta = minutes * 60 - (raw.get(`${log.clockEventId}|${id}`) ?? 0);
      adjustments.set(id, (adjustments.get(id) ?? 0) + delta);
    }
  }
  return adjustments;
}

/** Allocations have no synthetic start, end, timer ID or Redmine receipt. */
export async function localAllocationsFor(userId, clockEventIds, viewerId) {
  if (!clockEventIds.length) return new Map();
  const logs = await savedLogs(userId, { clockEventId: { $in: clockEventIds } });
  if (!logs.length) return new Map();
  const ticketIds = logs.flatMap((log) => log.entries.map(({ key }) => key.split(':')[1]));
  const tickets = await rawDb()
    .collection('tickets')
    .find(
      {
        _id: { $in: [...new Set(ticketIds)].filter(isObjectIdHex).map((id) => new ObjectId(id)) },
      },
      { projection: { teamId: 1, title: 1 } },
    )
    .toArray();
  const teams = await readableTeamIds(
    viewerId,
    tickets.map((ticket) => ticket.teamId),
  );
  const display = new Map(
    tickets
      .filter((ticket) => teams.has(ticket.teamId))
      .map((ticket) => [String(ticket._id), huddleDisplay(ticket.title, String(ticket._id))]),
  );
  return new Map(
    logs.map((log) => [
      log.clockEventId,
      log.entries.map(({ key, minutes }) => {
        const ticketId = key.split(':')[1];
        const shown = display.get(ticketId);
        return {
          source: HUDDLE,
          ticketId,
          title: shown?.title ?? null,
          url: shown?.url ?? null,
          allocatedSeconds: minutes * 60,
        };
      }),
    ]),
  );
}
