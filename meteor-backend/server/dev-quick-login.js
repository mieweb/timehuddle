/**
 * Dev-only one-click sign-in.
 *
 * Registers a `devQuickLogin` login handler that provisions (or reuses) one
 * fixed account per role and logs straight into it, so local development and
 * PR previews never need a seeded database to exercise role-gated UI.
 *
 * main.js always registers this handler so a no-flag production request gets
 * a proper `forbidden` error; the handler itself refuses to provision or sign
 * in anyone unless isDevQuickLoginEnabled() allows it (development mode, or
 * DEV_QUICK_LOGIN_ENABLED=true on a PR preview).
 */
import { randomBytes } from 'crypto';

import { Meteor } from 'meteor/meteor';
import { Accounts } from 'meteor/accounts-base';
import { MongoInternals } from 'meteor/mongo';

import { Teams, rawDb } from './collections';
import { isDevQuickLoginEnabled } from './dev-quick-login-gate';
import {
  ensureDefaultOrganization,
  setOrgMemberRole,
  restoreBlockedMemberships,
} from './org-helpers';
import { ensurePersonalTeam } from './teams';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;

/** Never reused across accounts or sign-ins — see the rotation in `provisionDevUser`. */
function randomDevPassword() {
  return randomBytes(24).toString('hex');
}

/** Shared non-personal team so admin/owner screens have members to act on. */
const DEV_TEAM_NAME = 'Dev Team';
const DEV_TEAM_CODE = 'DEVTEAM1';

const DEV_ROLES = {
  member: {
    email: 'dev-member@test.local',
    username: 'dev_member',
    name: 'Dev Member',
    orgRole: 'member',
    teamAdmin: false,
    enterpriseRole: null,
  },
  'org-admin': {
    email: 'dev-admin@test.local',
    username: 'dev_admin',
    name: 'Dev Org Admin',
    orgRole: 'admin',
    teamAdmin: true,
    enterpriseRole: null,
  },
  'org-owner': {
    email: 'dev-owner@test.local',
    username: 'dev_owner',
    name: 'Dev Org Owner',
    orgRole: 'owner',
    teamAdmin: true,
    enterpriseRole: null,
  },
  'enterprise-admin': {
    email: 'dev-enterprise-admin@test.local',
    username: 'dev_ent_admin',
    name: 'Dev Enterprise Admin',
    orgRole: 'admin',
    teamAdmin: true,
    enterpriseRole: 'admin',
  },
  'enterprise-owner': {
    email: 'dev-enterprise-owner@test.local',
    username: 'dev_ent_owner',
    name: 'Dev Enterprise Owner',
    orgRole: 'owner',
    teamAdmin: true,
    enterpriseRole: 'owner',
  },
};

async function ensureDevAccount(spec) {
  const existing = await Meteor.users.findOneAsync({ 'emails.address': spec.email });
  if (existing) return existing._id;

  const userId = await Accounts.createUserAsync({
    email: spec.email,
    password: randomDevPassword(),
    username: spec.username,
    profile: { name: spec.name },
  });
  await Meteor.users.updateAsync(userId, { $set: { 'emails.0.verified': true } });
  return userId;
}

/** Grant exactly `role`, clearing whichever enterprise list the role isn't. */
async function ensureEnterpriseRole(enterpriseId, userId, role) {
  const lists = ['owners', 'admins'];
  const add = role === 'owner' ? 'owners' : role === 'admin' ? 'admins' : null;
  const pull = lists.filter((list) => list !== add);

  await rawDb()
    .collection('enterprises')
    .updateOne(
      { _id: new ObjectId(enterpriseId) },
      {
        ...(add ? { $addToSet: { [add]: userId } } : {}),
        $pull: Object.fromEntries(pull.map((list) => [list, userId])),
        $set: { updatedAt: new Date() },
      },
    );
}

async function ensureDevTeam(orgId, userId, teamAdmin) {
  const teams = Teams.rawCollection();
  const now = new Date();

  await teams.updateOne(
    { orgId, name: DEV_TEAM_NAME },
    {
      $setOnInsert: {
        _id: new ObjectId(),
        orgId,
        parentTeamId: null,
        name: DEV_TEAM_NAME,
        members: [],
        admins: [],
        code: DEV_TEAM_CODE,
        isPersonal: false,
        createdAt: now,
      },
    },
    { upsert: true },
  );

  const team = await teams.findOne({ orgId, name: DEV_TEAM_NAME });
  await teams.updateOne(
    { _id: team._id },
    teamAdmin
      ? { $addToSet: { members: userId, admins: userId }, $set: { updatedAt: now } }
      : { $addToSet: { members: userId }, $pull: { admins: userId }, $set: { updatedAt: now } },
  );
}

/**
 * Undo anything a block did to the fixture. Blocking a dev user while testing
 * org moderation otherwise bricks its button for good: validateLoginAttempt
 * rejects every later sign-in, and ensurePersonalTeam — which finds the team
 * by membership — would build a second "Personal" alongside the orphaned one.
 */
async function clearDevBlocks(userId) {
  const users = rawDb().collection('users');
  const user = await users.findOne({ _id: userId }, { projection: { blocked: 1 } });
  const blocks = user?.blocked ?? [];
  if (blocks.length === 0) return;

  await restoreBlockedMemberships(userId, blocks);
  await users.updateOne({ _id: userId }, { $unset: { blocked: '' } });
}

/**
 * Create the account if needed and reset it to exactly the permissions the
 * role implies. These fixtures get edited during role-management testing, so
 * every sign-in re-provisions rather than tops up — otherwise a "Member"
 * login could still hold admin rights granted in an earlier session.
 */
async function provisionDevUser(spec) {
  const userId = await ensureDevAccount(spec);
  await Accounts.setPasswordAsync(userId, randomDevPassword(), { logout: false });
  const org = await ensureDefaultOrganization();
  const orgId = org._id.toHexString();

  await clearDevBlocks(userId);
  await setOrgMemberRole(orgId, userId, spec.orgRole);
  if (org.enterpriseId) {
    await ensureEnterpriseRole(org.enterpriseId, userId, spec.enterpriseRole);
  }
  await ensurePersonalTeam(userId);
  await ensureDevTeam(orgId, userId, spec.teamAdmin);

  return userId;
}

// Two local apps may sign into the same fresh fixture simultaneously. Share
// the account/teams setup, while letting Accounts issue each session its own token.
const pendingProvision = new Map();

function provisionOnce(spec) {
  let pending = pendingProvision.get(spec);
  if (!pending) {
    pending = provisionDevUser(spec).finally(() => pendingProvision.delete(spec));
    pendingProvision.set(spec, pending);
  }
  return pending;
}

Accounts.registerLoginHandler('devQuickLogin', async (options) => {
  if (!options.devQuickLogin) return undefined;
  if (!isDevQuickLoginEnabled({ isDevelopment: Meteor.isDevelopment, env: process.env })) {
    throw new Meteor.Error('forbidden', 'Dev quick login is disabled outside development');
  }

  const spec = DEV_ROLES[options.devQuickLogin.role];
  if (!spec) throw new Meteor.Error('bad-request', 'Unknown dev role');

  const userId = await provisionOnce(spec);
  console.log(`[dev-quick-login] signed in as ${spec.email} (${options.devQuickLogin.role})`);
  return { userId };
});
