#!/usr/bin/env node
/**
 * One-off data fix: give each clock session's plan post the same timestamp as
 * the clock-in it was posted with ("Clock in with a plan").
 *
 * The two were written by separate requests and stamped by different clocks
 * (the post by the server, the clock-in by the device's press time since Nov 5),
 * so one action carries two times a few ms apart, in either order. This sets
 * the post's `createdAt` to the clock event's `startTime`. The clock event is
 * never changed: `startTime` is what hours and Redmine time come from. See #959.
 *
 * A pair is fixed only when all of these hold, checked again at write time:
 *   - the post is the session's plan: its earliest non-update post
 *   - the two are less than MAX_GAP_MS apart (one action, not a later link)
 *   - no other post in the team sits between the two times
 *   - both times fall in the same workday conversation span
 *   - no 15-minute boundary lies between them, so the local calendar date is
 *     the same in every time zone
 * A post never edited (`updatedAt` equal to `createdAt`) gets the same new
 * `updatedAt`, so the feed doesn't start showing it as edited.
 *
 * Usage (from a directory where `mongodb` resolves):
 *   MONGO_URL=mongodb://127.0.0.1:27017/timecore node align-plan-post-times.mjs
 *   ... --apply --undo-file <path>   write the changes; original values go to <path>
 *   ... --undo <path>                restore the values recorded in <path>
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { MongoClient, ObjectId } from 'mongodb';

const MONGO_URL = process.env.MONGO_URL || 'mongodb://127.0.0.1:27017/timecore';
const MAX_GAP_MS = 5000;
const QUARTER_HOUR_MS = 15 * 60_000;

const args = process.argv.slice(2);
const argAfter = (flag) => {
  const i = args.indexOf(flag);
  return i === -1 ? null : args[i + 1] ?? null;
};
const APPLY = args.includes('--apply');
const UNDO_FILE = argAfter('--undo-file');
const UNDO_FROM = argAfter('--undo');

const iso = (ms) => new Date(ms).toISOString();

function crossesQuarterHour(a, b) {
  return Math.floor(a / QUARTER_HOUR_MS) !== Math.floor(b / QUARTER_HOUR_MS);
}

/** The workday conversation whose span holds `at`, as a hex id, or null. */
async function workdayAt(conversations, teamId, at) {
  const row = await conversations.findOne(
    {
      teamId: String(teamId),
      kind: 'workday',
      startedAt: { $ne: null, $lte: new Date(at) },
      $or: [{ closedAt: null }, { closedAt: { $gt: new Date(at) } }],
    },
    { projection: { _id: 1 } },
  );
  return row ? row._id.toHexString() : null;
}

/** Each session's plan post: its earliest post that isn't a session update. */
async function planPostsBySession(posts) {
  const plans = new Map();
  const cursor = posts.find(
    { clockEventId: { $exists: true, $ne: null }, sessionUpdate: { $ne: true } },
    { projection: { teamId: 1, clockEventId: 1, createdAt: 1, updatedAt: 1 } },
  );
  for await (const post of cursor) {
    const key = String(post.clockEventId);
    const current = plans.get(key);
    if (!current || post.createdAt < current.createdAt) plans.set(key, post);
  }
  return plans;
}

/** Why `post` can't take `startTime`, or null when it can. */
async function skipReason(db, post, startTime) {
  const createdAt = post.createdAt.getTime();
  const gap = createdAt - startTime;
  if (Math.abs(gap) >= MAX_GAP_MS) return `gap ${gap} ms`;
  if (crossesQuarterHour(createdAt, startTime)) return 'crosses a 15-minute boundary';
  const [low, high] = [Math.min(createdAt, startTime), Math.max(createdAt, startTime)];
  const between = await db.collection('huddlePosts').countDocuments({
    teamId: post.teamId,
    _id: { $ne: post._id },
    createdAt: { $gt: new Date(low), $lt: new Date(high) },
  });
  if (between) return `${between} other post(s) in between`;
  const conversations = db.collection('huddleConversations');
  const [from, to] = await Promise.all([
    workdayAt(conversations, post.teamId, createdAt),
    workdayAt(conversations, post.teamId, startTime),
  ]);
  if (from !== to) return 'different workday';
  return null;
}

async function findChanges(db) {
  const plans = await planPostsBySession(db.collection('huddlePosts'));
  const clockEvents = db.collection('clockevents');
  const changes = [];
  const skipped = [];
  let alreadyAligned = 0;
  for (const [clockEventId, post] of plans) {
    if (!ObjectId.isValid(clockEventId)) continue;
    const event = await clockEvents.findOne(
      { _id: new ObjectId(clockEventId) },
      { projection: { startTime: 1 } },
    );
    if (!event || typeof event.startTime !== 'number') continue;
    const createdAt = post.createdAt.getTime();
    if (createdAt === event.startTime) {
      alreadyAligned++;
      continue;
    }
    const reason = await skipReason(db, post, event.startTime);
    if (reason) {
      skipped.push({ postId: post._id.toHexString(), clockEventId, reason });
      continue;
    }
    const neverEdited = post.updatedAt?.getTime() === createdAt;
    changes.push({
      postId: post._id.toHexString(),
      clockEventId,
      createdAt: iso(createdAt),
      updatedAt: post.updatedAt ? post.updatedAt.toISOString() : null,
      startTime: iso(event.startTime),
      gapMs: createdAt - event.startTime,
      moveUpdatedAt: neverEdited,
    });
  }
  return { changes, skipped, alreadyAligned, sessions: plans.size };
}

async function apply(db, changes) {
  const posts = db.collection('huddlePosts');
  const done = [];
  for (const change of changes) {
    const _id = new ObjectId(change.postId);
    const post = await posts.findOne({ _id }, { projection: { teamId: 1, createdAt: 1, updatedAt: 1 } });
    if (!post || post.createdAt.toISOString() !== change.createdAt) {
      console.log(`  skip ${change.postId}: changed since the dry run`);
      continue;
    }
    const startTime = Date.parse(change.startTime);
    const reason = await skipReason(db, post, startTime);
    if (reason) {
      console.log(`  skip ${change.postId}: ${reason}`);
      continue;
    }
    const neverEdited = post.updatedAt?.getTime() === post.createdAt.getTime();
    const $set = { createdAt: new Date(startTime), ...(neverEdited ? { updatedAt: new Date(startTime) } : {}) };
    // Matched on the values just read, so a post edited meanwhile is left alone.
    const { modifiedCount } = await posts.updateOne(
      { _id, createdAt: post.createdAt, updatedAt: post.updatedAt },
      { $set },
    );
    if (modifiedCount === 1) done.push({ ...change, moveUpdatedAt: neverEdited });
    else console.log(`  skip ${change.postId}: changed during the update`);
  }
  return done;
}

async function undo(db, file) {
  const rows = JSON.parse(readFileSync(file, 'utf8'));
  const posts = db.collection('huddlePosts');
  let restored = 0;
  for (const row of rows) {
    const _id = new ObjectId(row.postId);
    const aligned = new Date(row.startTime);
    // Only where this script's value is still in place; an edit made since keeps its updatedAt.
    if (row.moveUpdatedAt && row.updatedAt) {
      await posts.updateOne(
        { _id, createdAt: aligned, updatedAt: aligned },
        { $set: { updatedAt: new Date(row.updatedAt) } },
      );
    }
    const { modifiedCount } = await posts.updateOne(
      { _id, createdAt: aligned },
      { $set: { createdAt: new Date(row.createdAt) } },
    );
    restored += modifiedCount;
  }
  console.log(`Restored ${restored} of ${rows.length} posts from ${file}`);
}

async function main() {
  if (APPLY && !UNDO_FILE) throw new Error('--apply needs --undo-file <path> to record the original values');
  if (UNDO_FILE && existsSync(UNDO_FILE)) throw new Error(`${UNDO_FILE} already exists; pick a new path`);
  const client = new MongoClient(MONGO_URL);
  await client.connect();
  try {
    const db = client.db();
    console.log(`Database: ${db.databaseName}`);
    if (UNDO_FROM) return await undo(db, UNDO_FROM);

    const { changes, skipped, alreadyAligned, sessions } = await findChanges(db);
    const clockFirst = changes.filter((c) => c.gapMs > 0).length;
    console.log(`Sessions with a plan post: ${sessions}`);
    console.log(`Already aligned: ${alreadyAligned}`);
    console.log(`To align: ${changes.length} (clock-in first ${clockFirst}, post first ${changes.length - clockFirst})`);
    console.log(`  of which updatedAt moves too (never edited): ${changes.filter((c) => c.moveUpdatedAt).length}`);
    console.log(`Skipped: ${skipped.length}`);
    for (const s of skipped) console.log(`  ${s.postId} (clock ${s.clockEventId}): ${s.reason}`);

    if (!APPLY) {
      console.log('\nDry run, nothing written. Sample:');
      for (const c of changes.slice(0, 10)) {
        console.log(`  ${c.postId}  ${c.createdAt} -> ${c.startTime}  (${c.gapMs} ms)${c.moveUpdatedAt ? '  +updatedAt' : ''}`);
      }
      return;
    }

    // Written before any update, so a run cut short can still be undone.
    writeFileSync(UNDO_FILE, JSON.stringify(changes, null, 2), { mode: 0o600 });
    const done = await apply(db, changes);
    writeFileSync(UNDO_FILE, JSON.stringify(done, null, 2), { mode: 0o600 });
    console.log(`\nAligned ${done.length} posts. Original values: ${UNDO_FILE}`);
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
