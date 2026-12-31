import { MongoClient, ObjectId } from 'mongodb';
import { deletePost, insertPost } from './helpers';

const MONGO_URL =
  process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017/timehuddle_test?replicaSet=rs0';

const redmine = {
  type: 'redmine',
  prefix: 'RMX',
  host: 'redmine.example.org',
  baseUrl: 'https://redmine.example.org',
};

// Use the labels saved by older clients. Only the ticket records distinguish
// GitHub issues from PRs and a ticket with an unregistered tracker from a local one.
const examples = [
  {
    ref: 'timehuddle-881',
    title: 'Record meeting notes',
    note: ' (This has been merged)',
    github: 'https://github.com/mieweb/timehuddle/pull/881',
  },
  {
    ref: 'timehuddle-983',
    title: 'Parallel ticket timers',
    note: ' — resolving a merge conflict',
    github: 'https://github.com/mieweb/timehuddle/pull/983',
  },
  {
    ref: 'timehuddle-998',
    title: 'Schedule daily updates',
    note: ' (Discussed in standup)',
    github: 'https://github.com/mieweb/timehuddle/issues/998',
  },
  {
    ref: 'widget-42',
    title: 'Fix search results',
    github: 'https://github.com/example/widget/issues/42',
  },
  {
    ref: 'widget-43',
    title: 'Review changes to search',
    github: 'https://github.com/example/widget/pull/43',
  },
  { ref: 'TH-24', title: 'Plan the next sprint' },
  { title: 'Organize the team calendar' },
  {
    ref: 'RMX-150',
    title: 'Update the onboarding guide',
    linkedIssue: { source: 'redmine', id: '150', host: redmine.host },
  },
  {
    ref: 'TH-27',
    title: 'Check the import log',
    linkedIssue: { source: 'redmine', id: '151', host: 'tracker.example.org' },
  },
];

/** A teammate's mixed-source plan. Always call cleanup in the test's finally block. */
export async function seedTicketChipPlan({
  teamId,
  userId,
  heading = "Today's Plan",
  createdAt = Date.now(),
}: {
  teamId: string;
  userId: string;
  heading?: string;
  createdAt?: number;
}) {
  const client = new MongoClient(MONGO_URL);
  const db = client.db();
  if (!db.databaseName.endsWith('_test')) throw new Error('Expected a test database');

  const tickets = examples.map(({ ref, title, github, linkedIssue }, index) => ({
    _id: new ObjectId(),
    teamId,
    title,
    ...(ref && { number: 19 + index }),
    github: github ?? '',
    ...(linkedIssue && { linkedIssue }),
    status: index === 0 ? 'closed' : 'open',
    createdBy: userId,
    assignedTo: [userId],
    createdAt: new Date(createdAt),
  }));
  const rows = tickets.map(({ _id, title }, index) => {
    const id = _id.toHexString();
    const update = (changes: { github: string } | { status: 'deleted' }) =>
      db.collection('tickets').updateOne({ _id }, { $set: changes });
    return { id, title, ref: examples[index].ref ?? `#${id.slice(-5)}`, update };
  });
  const text = [
    heading,
    '',
    ...rows.map(
      ({ id, title, ref }, i) =>
        `- [${i === 0 ? 'x' : ' '}] [${ref}: ${title}](/app/tickets/${id})${examples[i].note ?? ''}`,
    ),
  ].join('\n');

  let postId: string | undefined;
  let restoreSources: (() => Promise<unknown>) | undefined;
  const cleanup = async () => {
    try {
      await Promise.all([
        postId && deletePost(postId),
        db.collection('tickets').deleteMany({ _id: { $in: tickets.map((t) => t._id) } }),
        restoreSources?.(),
      ]);
    } finally {
      await client.close();
    }
  };

  try {
    const team = await db
      .collection('teams')
      .findOne({ _id: new ObjectId(teamId), code: 'TEST01' });
    if (!team) throw new Error('Expected the shared seed team');
    const orgs = db.collection('organizations');
    const org = await orgs.findOne({ _id: new ObjectId(team.orgId) });
    if (!org) throw new Error('Expected the shared seed organization');
    const sourcePrefixes = [...(org.sourcePrefixes ?? []), redmine];
    await orgs.updateOne({ _id: org._id }, { $set: { sourcePrefixes } });
    restoreSources = () =>
      orgs.updateOne(
        { _id: org._id, sourcePrefixes },
        org.sourcePrefixes
          ? { $set: { sourcePrefixes: org.sourcePrefixes } }
          : { $unset: { sourcePrefixes: '' } },
      );

    await db.collection('tickets').insertMany(tickets);
    postId = await insertPost({ teamId, userId, text, createdAt });
    await db
      .collection('huddlePosts')
      .updateOne({ _id: new ObjectId(postId) }, { $set: { ticketIds: rows.map((row) => row.id) } });
    return { postId, heading, rows, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
