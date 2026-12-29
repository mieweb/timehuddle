import { MongoInternals } from 'meteor/mongo';
import { rawDb } from './collections';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Up to 20 people matching `q` by name, username or email, among those who
 * belong to `orgIds` (a membership, a legacy owner/admin entry or a team seat)
 * plus `alsoIds`. Anyone can own an enterprise, so its owners must never be
 * able to browse people outside it; those are invited by email instead.
 */
export async function searchPeopleInOrgs(orgIds, q, alsoIds = []) {
  const db = rawDb();
  const [memberIds, orgs, teams] = await Promise.all([
    db.collection('org_members').distinct('userId', { orgId: { $in: orgIds } }),
    db.collection('organizations')
      .find({ _id: { $in: orgIds.map((id) => new ObjectId(id)) } }, { projection: { owners: 1, admins: 1 } })
      .toArray(),
    db.collection('teams')
      .find({ orgId: { $in: orgIds }, isPersonal: { $ne: true } }, { projection: { members: 1, admins: 1 } })
      .toArray(),
  ]);
  const ids = new Set([...memberIds, ...alsoIds].map(String));
  for (const org of orgs) for (const id of [...(org.owners ?? []), ...(org.admins ?? [])]) ids.add(String(id));
  for (const team of teams) for (const id of [...(team.members ?? []), ...(team.admins ?? [])]) ids.add(String(id));

  const filter = { _id: { $in: [...ids] } };
  const query = typeof q === 'string' ? q.trim() : '';
  if (query) {
    const match = { $regex: escapeRegex(query), $options: 'i' };
    filter.$or = [{ 'profile.name': match }, { username: match }, { 'emails.address': match }];
  }
  const users = await db.collection('users')
    .find(filter, { projection: { _id: 1, profile: 1, username: 1 } })
    .sort({ 'profile.name': 1 })
    .limit(20)
    .toArray();
  return users.map((u) => ({ id: String(u._id), name: u.profile?.name ?? 'Unknown', username: u.username ?? null }));
}

/** Every organization id in an enterprise. */
export async function orgIdsInEnterprise(enterpriseId) {
  const orgs = await rawDb().collection('organizations')
    .find({ enterpriseId: { $in: [String(enterpriseId), new ObjectId(String(enterpriseId))] } }, { projection: { _id: 1 } })
    .toArray();
  return orgs.map((org) => org._id.toHexString());
}
