/**
 * Each person's own ticket preferences (#915), kept on their user document
 * under `ticketPrefs`. An absent key means "follow my team's setting".
 *
 * `autoStartFirstTicket`: clocking in with a plan starts the timer on the
 * plan's first ticket. The team's `autoStartFirstTicket` setting is the
 * default; a team whose organization or enterprise locks it ignores this.
 */
import { Meteor } from 'meteor/meteor';
import { requireIdentity } from './auth-bridge.js';

const toClient = (user) => ({
  autoStartFirstTicket: user?.ticketPrefs?.autoStartFirstTicket ?? null,
});

const readPrefs = (userId) => Meteor.users.findOneAsync(userId, { fields: { ticketPrefs: 1 } });

Meteor.methods({
  async 'ticketPrefs.get'() {
    const { userId } = await requireIdentity(this);
    return toClient(await readPrefs(userId));
  },

  /** `autoStartFirstTicket`: true or false chooses; null goes back to the team's setting. */
  async 'ticketPrefs.update'({ autoStartFirstTicket } = {}) {
    const { userId } = await requireIdentity(this);
    if (autoStartFirstTicket !== null && typeof autoStartFirstTicket !== 'boolean') {
      throw new Meteor.Error('bad-request', 'autoStartFirstTicket must be true, false or null');
    }
    const key = 'ticketPrefs.autoStartFirstTicket';
    await Meteor.users.updateAsync(
      userId,
      autoStartFirstTicket === null
        ? { $unset: { [key]: '' } }
        : { $set: { [key]: autoStartFirstTicket } },
    );
    return toClient(await readPrefs(userId));
  },
});
