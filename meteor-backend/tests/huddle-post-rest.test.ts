/**
 * Huddle post authoring over wormhole REST.
 *
 * createPost/updatePost used to authenticate via `this.userId`,
 * which only exists on a DDP session — so posting required a live WebSocket.
 * That breaks on mobile, where the WebView drops the socket whenever the app
 * is backgrounded (recording a Pulse video, for one) and the write silently
 * strands with no error. They now go through `requireIdentity`, which accepts
 * a bearer token as well, so the same methods work over REST.
 *
 * plan-gate.test.ts covers the same methods over DDP — between the two, both
 * transports stay green.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  createUserAndGetJwt,
  DDPConnection,
  wormhole,
  getDb,
  closeDb,
  purgeUser,
  ObjectId,
} from './helpers';
import { METEOR_URL } from './setup';

const AUTHOR = { name: 'REST Author', email: 'wh-post-author@test.dev', password: 'Password1!' };
const OUTSIDER = {
  name: 'REST Outsider',
  email: 'wh-post-outsider@test.dev',
  password: 'Password1!',
};

const TEAM_CODE = 'WHPOST01';
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function todayString(): string {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

let authorJwt: string;
let outsiderJwt: string;
let authorUserId: string;
let teamId: string;

async function deletePostViaDdp(postId: string) {
  const ddp = new DDPConnection(METEOR_URL.replace(/^http/, 'ws') + '/websocket');
  try {
    await ddp.connect();
    await ddp.login(AUTHOR.email, AUTHOR.password);
    return await ddp.call('huddle.deletePost', [{ postId }]);
  } finally {
    ddp.close();
  }
}

beforeAll(async () => {
  await purgeUser(AUTHOR.email);
  await purgeUser(OUTSIDER.email);
  const authorAuth = await createUserAndGetJwt(AUTHOR);
  const outsiderAuth = await createUserAndGetJwt(OUTSIDER);
  authorJwt = authorAuth.jwt;
  outsiderJwt = outsiderAuth.jwt;

  const db = await getDb();
  authorUserId = String(
    (await db.collection('users').findOne({ 'emails.address': AUTHOR.email }))!._id,
  );

  const teamDoc = {
    _id: new ObjectId(),
    name: 'WH Post Team',
    members: [authorUserId],
    admins: [authorUserId],
    code: TEAM_CODE,
    isPersonal: false,
    createdAt: new Date(),
  };
  await db.collection('teams').insertOne(teamDoc);
  teamId = teamDoc._id.toHexString();
});

afterAll(async () => {
  const db = await getDb();
  await db.collection('teams').deleteMany({ code: TEAM_CODE });
  await db.collection('huddlePosts').deleteMany({ teamId });
  await purgeUser(AUTHOR.email);
  await purgeUser(OUTSIDER.email);
  await closeDb();
});

describe('huddle post authoring over REST', () => {
  it('creates a post attributed to the bearer token holder', async () => {
    const res = await wormhole<{ id: string }>(
      'huddle.createPost',
      {
        teamId,
        content: { text: 'Posted over REST', mentions: [] },
        postDate: todayString(),
      },
      authorJwt,
    );

    expect(res.ok).toBe(true);
    expect(res.result.id).toBeTruthy();

    const db = await getDb();
    const post = await db.collection('huddlePosts').findOne({ _id: new ObjectId(res.result.id) });
    expect(post).toBeTruthy();
    // The identity must come from the token, not a DDP session.
    expect(post!.userId).toBe(authorUserId);
    expect(post!.content.text).toBe('Posted over REST');
  });

  it('round-trips attachments, so a Pulse video survives the REST path', async () => {
    const attachment = {
      mediaId: 'e5adf23f-4bca-4c15-b90e-25105b96f8a2',
      type: 'video',
      url: '/pulsevault/artifacts/e5adf23f-4bca-4c15-b90e-25105b96f8a2',
      filename: 'clip.mp4',
    };

    const res = await wormhole<{ id: string }>(
      'huddle.createPost',
      {
        teamId,
        content: { text: 'With a video', mentions: [] },
        attachments: [attachment],
        postDate: todayString(),
      },
      authorJwt,
    );
    expect(res.ok).toBe(true);

    const db = await getDb();
    const post = await db.collection('huddlePosts').findOne({ _id: new ObjectId(res.result.id) });
    expect(post!.attachments).toHaveLength(1);
    expect(post!.attachments[0]).toMatchObject(attachment);
  });

  it("refuses an attachment that isn't the poster's own upload or a Pulse video", async () => {
    const res = await wormhole<{ id: string }>(
      'huddle.createPost',
      {
        teamId,
        content: { text: 'Borrowed file', mentions: [] },
        attachments: [{ mediaId: 'x', type: 'file', url: 'https://example.test/uploads/media/report.pdf' }],
        postDate: todayString(),
      },
      authorJwt,
    );
    expect(res.ok).toBe(false);
  });

  it('updates a post over REST', async () => {
    const created = await wormhole<{ id: string }>(
      'huddle.createPost',
      { teamId, content: { text: 'Before edit', mentions: [] }, postDate: todayString() },
      authorJwt,
    );

    const updated = await wormhole(
      'huddle.updatePost',
      { postId: created.result.id, content: { text: 'After edit', mentions: [] } },
      authorJwt,
    );
    expect(updated.ok).toBe(true);

    const db = await getDb();
    const post = await db.collection('huddlePosts').findOne({
      _id: new ObjectId(created.result.id),
    });
    expect(post!.content.text).toBe('After edit');
  });

  it('keeps the earlier wording of an edited post, and lets its author reconfirm a later one', async () => {
    const create = (text: string) =>
      wormhole<{ id: string }>(
        'huddle.createPost',
        { teamId, content: { text, mentions: [] }, postDate: todayString() },
        authorJwt,
      );
    const question = (await create('Coffee at 3?')).result.id;
    const reply = (await create('Yes!')).result.id;

    const edited = await wormhole(
      'huddle.updatePost',
      { postId: question, content: { text: 'Cheeseburger at 3?', mentions: [] } },
      authorJwt,
    );
    expect(edited.ok).toBe(true);

    const db = await getDb();
    const posts = db.collection('huddlePosts');
    const after = await posts.findOne({ _id: new ObjectId(question) });
    expect(after!.revisions).toEqual([{ text: 'Coffee at 3?', time: after!.createdAt }]);
    const edits = [{ messageId: question, editedAt: after!.updatedAt.toISOString() }];

    // Only the reply's author can reconfirm it.
    const outsider = await wormhole(
      'huddle.reconfirmPost',
      { postId: reply, replyVersion: new Date().toISOString(), edits },
      outsiderJwt,
    );
    expect(outsider.ok).toBe(false);

    const before = await posts.findOne({ _id: new ObjectId(reply) });
    const confirmed = await wormhole(
      'huddle.reconfirmPost',
      { postId: reply, replyVersion: before!.createdAt.toISOString(), edits },
      authorJwt,
    );
    expect(confirmed.ok).toBe(true);
    const reconfirmed = await posts.findOne({ _id: new ObjectId(reply) });
    expect(reconfirmed!.reconfirmation).toMatchObject({
      replyVersion: before!.createdAt,
      edits: [{ messageId: question, editedAt: after!.updatedAt }],
    });
    // Its wording didn't change, so it must not read as edited.
    expect(reconfirmed!.updatedAt).toEqual(before!.updatedAt);

    // Editing the reply makes that confirmation stale: it goes.
    await wormhole(
      'huddle.updatePost',
      { postId: reply, content: { text: 'Yes, still!', mentions: [] } },
      authorJwt,
    );
    expect((await posts.findOne({ _id: new ObjectId(reply) }))!.reconfirmation).toBeUndefined();

    // Saving it with the edits the author reviewed confirms its new version,
    // stamped no earlier than that version.
    await wormhole(
      'huddle.updatePost',
      { postId: reply, content: { text: 'Yes, really!', mentions: [] }, reconfirmEdits: edits },
      authorJwt,
    );
    const saved = await posts.findOne({ _id: new ObjectId(reply) });
    expect(saved!.reconfirmation.replyVersion).toEqual(saved!.updatedAt);
    expect(saved!.reconfirmation.time.getTime()).toBeGreaterThanOrEqual(saved!.updatedAt.getTime());
    await wormhole(
      'huddle.updatePost',
      { postId: reply, content: { text: 'Yes, still!', mentions: [] } },
      authorJwt,
    );

    // A late request for the version before that edit is refused, not written.
    const stale = await wormhole(
      'huddle.reconfirmPost',
      { postId: reply, replyVersion: before!.createdAt.toISOString(), edits },
      authorJwt,
    );
    expect(stale.ok).toBe(false);
    expect((await posts.findOne({ _id: new ObjectId(reply) }))!.reconfirmation).toBeUndefined();
  });

  it("leaves a post's edit version alone when it is liked or commented on", async () => {
    const created = await wormhole<{ id: string }>(
      'huddle.createPost',
      { teamId, content: { text: 'Like me', mentions: [] }, postDate: todayString() },
      authorJwt,
    );
    const postId = created.result.id;
    const db = await getDb();
    const posts = db.collection('huddlePosts');
    const before = await posts.findOne({ _id: new ObjectId(postId) });

    const ddp = new DDPConnection(METEOR_URL.replace(/^http/, 'ws') + '/websocket');
    try {
      await ddp.connect();
      await ddp.login(AUTHOR.email, AUTHOR.password);
      await ddp.call('huddle.toggleLike', [{ postId }]);
      const comment = (await ddp.call('huddle.addComment', [
        { postId, content: 'Nice', mentions: [] },
      ])) as { id?: string; _id?: string };
      const commentId = comment?.id ?? comment?._id;
      if (commentId) await ddp.call('huddle.deleteComment', [{ commentId }]);
    } finally {
      ddp.close();
    }

    const after = await posts.findOne({ _id: new ObjectId(postId) });
    expect(after!.likes).toEqual([authorUserId]);
    expect(after!.updatedAt).toEqual(before!.updatedAt);
  });

  it('merges confirmations of the same reply version instead of replacing them', async () => {
    const create = (text: string) =>
      wormhole<{ id: string }>(
        'huddle.createPost',
        { teamId, content: { text, mentions: [] }, postDate: todayString() },
        authorJwt,
      );
    const first = (await create('First question')).result.id;
    const second = (await create('Second question')).result.id;
    const reply = (await create('One answer')).result.id;
    const db = await getDb();
    const posts = db.collection('huddlePosts');
    const sent = (await posts.findOne({ _id: new ObjectId(reply) }))!.createdAt.toISOString();
    const older = new Date(Date.now() - 60_000);
    const newer = new Date(Date.now() - 30_000);
    const reconfirm = (edits: { messageId: string; editedAt: Date }[]) =>
      wormhole(
        'huddle.reconfirmPost',
        {
          postId: reply,
          replyVersion: sent,
          edits: edits.map((edit) => ({ ...edit, editedAt: edit.editedAt.toISOString() })),
        },
        authorJwt,
      );

    expect((await reconfirm([{ messageId: first, editedAt: newer }])).ok).toBe(true);
    // As if that write had been stamped later than the next request's clock
    // read (requests landing out of order).
    const ahead = new Date(Date.now() + 60_000);
    await posts.updateOne({ _id: new ObjectId(reply) }, { $set: { 'reconfirmation.time': ahead } });
    // A delayed request from another grouping: an older review of the first
    // post, and the second post, which the stored confirmation doesn't name.
    expect(
      (
        await reconfirm([
          { messageId: first, editedAt: older },
          { messageId: second, editedAt: older },
        ])
      ).ok,
    ).toBe(true);
    const merged = await posts.findOne({ _id: new ObjectId(reply) });
    expect(merged!.reconfirmation.replyVersion.toISOString()).toBe(sent);
    // Never earlier than the confirmation it merged with.
    expect(merged!.reconfirmation.time).toEqual(new Date(ahead.getTime() + 1));
    expect(merged!.reconfirmation.edits).toEqual([
      { messageId: first, editedAt: newer },
      { messageId: second, editedAt: older },
    ]);

    // A newer review of a post it names takes that post's place.
    expect((await reconfirm([{ messageId: second, editedAt: newer }])).ok).toBe(true);
    expect((await posts.findOne({ _id: new ObjectId(reply) }))!.reconfirmation.edits).toEqual([
      { messageId: first, editedAt: newer },
      { messageId: second, editedAt: newer },
    ]);
  });

  it('reconfirms against a legacy post whose teamId is stored as an ObjectId', async () => {
    const db = await getDb();
    const posts = db.collection('huddlePosts');
    const sent = new Date(Date.now() - 60_000);
    const edited = new Date(Date.now() - 30_000);
    const legacy = new ObjectId();
    await posts.insertOne({
      _id: legacy,
      teamId: new ObjectId(teamId),
      userId: authorUserId,
      content: { text: 'Legacy question', mentions: [] },
      createdAt: sent,
      updatedAt: edited,
    });
    const reply = (
      await wormhole<{ id: string }>(
        'huddle.createPost',
        { teamId, content: { text: 'Answer', mentions: [] }, postDate: todayString() },
        authorJwt,
      )
    ).result.id;
    const created = await posts.findOne({ _id: new ObjectId(reply) });
    const res = await wormhole(
      'huddle.reconfirmPost',
      {
        postId: reply,
        replyVersion: created!.createdAt.toISOString(),
        edits: [{ messageId: legacy.toHexString(), editedAt: edited.toISOString() }],
      },
      authorJwt,
    );
    expect(res.ok).toBe(true);
  });

  it('reconfirms a plan post finished with an in-place wrap-up at its send time', async () => {
    const db = await getDb();
    const posts = db.collection('huddlePosts');
    const asked = new Date(Date.now() - 4 * 60_000);
    const sent = new Date(Date.now() - 3 * 60_000);
    const questionEdited = new Date(Date.now() - 2 * 60_000);
    const wrappedUp = new Date(Date.now() - 60_000);
    const question = new ObjectId();
    const plan = new ObjectId();
    await posts.insertMany([
      {
        _id: question,
        teamId,
        userId: authorUserId,
        content: { text: 'Question, edited', mentions: [] },
        createdAt: asked,
        updatedAt: questionEdited,
      },
      // Before #957 the wrap-up was written into the plan post: the feed shows
      // it unedited, so SuperChat submits its send time as the reply version.
      {
        _id: plan,
        teamId,
        userId: authorUserId,
        content: { text: 'Plan, then wrap-up', mentions: [] },
        createdAt: sent,
        updatedAt: wrappedUp,
        wrapUpAt: wrappedUp,
      },
    ]);
    const reconfirm = (replyVersion: Date) =>
      wormhole(
        'huddle.reconfirmPost',
        {
          postId: plan.toHexString(),
          replyVersion: replyVersion.toISOString(),
          edits: [{ messageId: question.toHexString(), editedAt: questionEdited.toISOString() }],
        },
        authorJwt,
      );

    expect((await reconfirm(wrappedUp)).ok).toBe(false);
    expect((await reconfirm(sent)).ok).toBe(true);
    const saved = await posts.findOne({ _id: plan });
    expect(saved!.reconfirmation.replyVersion).toEqual(sent);
    expect(saved!.updatedAt).toEqual(wrappedUp);
  });

  it('records the version an attachment-only edit replaces, and leaves a save that changes nothing alone', async () => {
    const created = await wormhole<{ id: string }>(
      'huddle.createPost',
      { teamId, content: { text: 'Same words', mentions: [] }, postDate: todayString() },
      authorJwt,
    );
    const postId = created.result.id;
    const db = await getDb();
    const posts = db.collection('huddlePosts');
    const sent = await posts.findOne({ _id: new ObjectId(postId) });

    await wormhole(
      'huddle.updatePost',
      { postId, content: { text: 'Same words', mentions: [] } },
      authorJwt,
    );
    const unchanged = await posts.findOne({ _id: new ObjectId(postId) });
    expect(unchanged!.updatedAt).toEqual(sent!.updatedAt);
    expect(unchanged!.revisions).toBeUndefined();

    await wormhole(
      'huddle.updatePost',
      { postId, content: { text: 'Same words', mentions: [] }, ticketIds: [] },
      authorJwt,
    );
    const retagged = await posts.findOne({ _id: new ObjectId(postId) });
    expect(retagged!.revisions).toEqual([{ text: 'Same words', time: sent!.createdAt }]);
  });

  it("keeps an upload an edit took off for the post's history, and marks it to go when the post is deleted", async () => {
    const db = await getDb();
    const mediaId = new ObjectId();
    const url = `/uploads/media/${mediaId.toHexString()}.png`;
    await db.collection('mediaitems').insertOne({
      _id: mediaId,
      userId: authorUserId,
      url,
      mimeType: 'image/png',
      size: 70,
      createdAt: new Date(),
    });
    const created = await wormhole<{ id: string }>(
      'huddle.createPost',
      {
        teamId,
        content: { text: `Before: ![shot](${url})`, mentions: [] },
        attachments: [{ mediaId: mediaId.toHexString(), type: 'image', url }],
        postDate: todayString(),
      },
      authorJwt,
    );
    expect(created.ok).toBe(true);

    const edited = await wormhole(
      'huddle.updatePost',
      { postId: created.result.id, content: { text: 'After: no picture', mentions: [] }, attachments: [] },
      authorJwt,
    );
    expect(edited.ok).toBe(true);
    // Its earlier version still shows it.
    expect((await db.collection('mediaitems').findOne({ _id: mediaId }))?.discardAt).toBeUndefined();
    // ...to the post's audience only: it stays out of the author's media library.
    const library = await wormhole<{ items: { id: string }[] }>('media.list', {}, authorJwt);
    expect(library.ok).toBe(true);
    expect(library.result.items.map((item) => item.id)).not.toContain(mediaId.toHexString());

    await deletePostViaDdp(created.result.id);
    expect((await db.collection('mediaitems').findOne({ _id: mediaId }))?.discardAt).toBeInstanceOf(Date);
  });

  it("keeps another user's upload in a post's history out of that user's library", async () => {
    // An admin's upload to the author's post, which an edit has since taken
    // off: only the post's history shows it now.
    const db = await getDb();
    const outsiderUserId = String(
      (await db.collection('users').findOne({ 'emails.address': OUTSIDER.email }))!._id,
    );
    const mediaId = new ObjectId();
    const url = `/uploads/media/${mediaId.toHexString()}.png`;
    await db.collection('mediaitems').insertOne({
      _id: mediaId,
      userId: outsiderUserId,
      url,
      type: 'image',
      mimeType: 'image/png',
      size: 70,
      createdAt: new Date(),
      uploadedAt: new Date(),
    });
    const listed = async () => {
      const library = await wormhole<{ items: { id: string }[] }>('media.list', {}, outsiderJwt);
      expect(library.ok).toBe(true);
      return library.result.items.map((item) => item.id);
    };
    expect(await listed()).toContain(mediaId.toHexString());

    const postId = new ObjectId();
    const sent = new Date(Date.now() - 60_000);
    await db.collection('huddlePosts').insertOne({
      _id: postId,
      teamId,
      userId: authorUserId,
      content: { text: 'Picture removed', mentions: [] },
      revisions: [{ text: `Admin added: ![shot](${url})`, time: sent }],
      createdAt: sent,
      updatedAt: new Date(),
    });
    try {
      expect(await listed()).not.toContain(mediaId.toHexString());
    } finally {
      await db.collection('huddlePosts').deleteOne({ _id: postId });
      await db.collection('mediaitems').deleteOne({ _id: mediaId });
    }
  });

  it("marks an image pasted in an edit, then edited out, to go with the post's delete", async () => {
    const db = await getDb();
    const created = await wormhole<{ id: string }>(
      'huddle.createPost',
      { teamId, content: { text: 'No picture yet', mentions: [] }, postDate: todayString() },
      authorJwt,
    );
    const postId = created.result.id;
    await wormhole(
      'huddle.updatePost',
      {
        postId,
        content: { text: `Pasted: ![p](data:image/png;base64,${TINY_PNG_BASE64})`, mentions: [] },
      },
      authorJwt,
    );
    const withImage = await db.collection('huddlePosts').findOne({ _id: new ObjectId(postId) });
    const [, url] = withImage!.content.text.match(/!\[p\]\((\/uploads\/media\/[^)]+)\)/)!;
    // Stored as the editor's, who need not be the author (an admin's edit).
    await db.collection('mediaitems').updateOne({ url }, { $set: { userId: 'some-admin' } });
    await wormhole(
      'huddle.updatePost',
      { postId, content: { text: 'Picture removed', mentions: [] } },
      authorJwt,
    );
    expect((await db.collection('mediaitems').findOne({ url }))?.discardAt).toBeUndefined();
    await deletePostViaDdp(postId);
    expect((await db.collection('mediaitems').findOne({ url }))?.discardAt).toBeInstanceOf(Date);
  });

  it('stores a pasted inline image as media instead of base64 in the post', async () => {
    const res = await wormhole<{ id: string }>(
      'huddle.createPost',
      {
        teamId,
        content: {
          text: `Look:\n\n![shot](data:image/png;base64,${TINY_PNG_BASE64})`,
          mentions: [],
        },
        postDate: todayString(),
      },
      authorJwt,
    );
    expect(res.ok).toBe(true);

    const db = await getDb();
    const post = await db.collection('huddlePosts').findOne({ _id: new ObjectId(res.result.id) });
    expect(post!.content.text).not.toContain('data:image/');
    const [, url] = post!.content.text.match(/!\[shot\]\((\/uploads\/media\/[^)]+)\)/)!;
    const media = await db.collection('mediaitems').findOne({ url });
    expect(media).toMatchObject({
      userId: authorUserId,
      mimeType: 'image/png',
      size: 70,
      embedded: true,
    });
    expect((await fetch(`${METEOR_URL}${url}`)).status).toBe(200);

    const updated = await wormhole(
      'huddle.updatePost',
      { postId: res.result.id, content: { text: 'Screenshot removed', mentions: [] } },
      authorJwt,
    );
    expect(updated.ok).toBe(true);
    // The post's history still shows it, so the edit keeps it.
    expect((await db.collection('mediaitems').findOne({ url }))?.discardAt).toBeUndefined();
    await deletePostViaDdp(res.result.id);
    // Marked for the sweep, which deletes it once the grace period is over.
    expect((await db.collection('mediaitems').findOne({ url }))?.discardAt).toBeInstanceOf(Date);
  });

  it('keeps embedded media while another post references it, then marks it to go on delete', async () => {
    const created = await wormhole<{ id: string }>(
      'huddle.createPost',
      {
        teamId,
        content: { text: `![shot](data:image/png;base64,${TINY_PNG_BASE64})`, mentions: [] },
        postDate: todayString(),
      },
      authorJwt,
    );
    expect(created.ok).toBe(true);

    const db = await getDb();
    const post = await db
      .collection('huddlePosts')
      .findOne({ _id: new ObjectId(created.result.id) });
    const [, url] = post!.content.text.match(/!\[shot\]\((\/uploads\/media\/[^)]+)\)/)!;
    const reference = await wormhole<{ id: string }>(
      'huddle.createPost',
      { teamId, content: { text: `![shared](${url})`, mentions: [] }, postDate: todayString() },
      authorJwt,
    );
    expect(reference.ok).toBe(true);

    const updated = await wormhole(
      'huddle.updatePost',
      { postId: created.result.id, content: { text: 'Screenshot moved', mentions: [] } },
      authorJwt,
    );
    expect(updated.ok).toBe(true);
    const kept = await db.collection('mediaitems').findOne({ url });
    expect(kept).toBeTruthy();
    expect(kept!.discardAt).toBeUndefined();

    const backup = {
      _id: new ObjectId(reference.result.id),
      text: `![shared](data:image/png;base64,${TINY_PNG_BASE64})`,
      backedUpAt: new Date(),
    };
    await db.collection('inlineImageBackups').insertOne(backup);
    await deletePostViaDdp(reference.result.id);
    expect(await db.collection('inlineImageBackups').findOne({ _id: backup._id })).toBeNull();
    // The edited post's history still shows it, until that post goes too.
    expect((await db.collection('mediaitems').findOne({ url }))?.discardAt).toBeUndefined();
    await deletePostViaDdp(created.result.id);
    expect((await db.collection('mediaitems').findOne({ url }))?.discardAt).toBeInstanceOf(Date);
  });

  it('stores each supported format, keeps the text around it, and leaves the rest inline', async () => {
    const png = TINY_PNG_BASE64;
    const jpeg =
      '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCKALXj/9k=';
    const heic = 'data:image/heic;base64,AAAAGGZ0eXBoZWlj';
    const text = [
      `![jpg](data:image/jpg;base64,${jpeg})`, // the non-standard jpg spelling
      `![wrapped](data:image/png;base64,${png.replace(/(.{20})/g, '$1\n')} "A title")`,
      'prose right after the image',
      `![phone photo](${heic})`, // not shown inline by browsers: left as is
      `![broken](data:image/png;base64,abc*def)`, // not valid base64: left as is
    ].join('\n');
    const res = await wormhole<{ id: string }>(
      'huddle.createPost',
      { teamId, content: { text, mentions: [] }, postDate: todayString() },
      authorJwt,
    );
    expect(res.ok).toBe(true);

    const db = await getDb();
    const post = await db.collection('huddlePosts').findOne({ _id: new ObjectId(res.result.id) });
    const saved: string = post!.content.text;
    const [jpgUrl, pngUrl] = [...saved.matchAll(/\/uploads\/media\/[^)\s"]+/g)].map((m) => m[0]);
    expect(saved).toBe(
      [
        `![jpg](${jpgUrl})`,
        `![wrapped](${pngUrl} "A title")`,
        'prose right after the image',
        `![phone photo](${heic})`,
        `![broken](data:image/png;base64,abc*def)`,
      ].join('\n'),
    );
    expect(jpgUrl).toMatch(/\.jpg$/);
    const media = await db
      .collection('mediaitems')
      .find({ url: { $in: [jpgUrl, pngUrl] } })
      .toArray();
    expect(media.map((m) => m.mimeType).sort()).toEqual(['image/jpeg', 'image/png']);
    expect(media.find((m) => m.url === pngUrl)?.size).toBe(70);
    await deletePostViaDdp(res.result.id);
    // Last-reference deletion schedules cleanup after the attachment grace period.
    for (const url of [jpgUrl, pngUrl]) {
      expect((await db.collection('mediaitems').findOne({ url }))?.discardAt).toBeInstanceOf(Date);
    }
  });

  it('answers only hasMore when asked without posts', async () => {
    const since = new Date(Date.now() - 86_400_000).toISOString();
    const res = await wormhole<{ posts: unknown[]; hasMore: boolean }>(
      'huddle.getPosts',
      { teamId, since, withPosts: false },
      authorJwt,
    );
    expect(res.ok).toBe(true);
    expect(res.result.posts).toEqual([]);
    expect(typeof res.result.hasMore).toBe('boolean');
  });

  it('keeps draft rows saved before drafts were removed out of the feed', async () => {
    const db = await getDb();
    const legacyDraft = {
      _id: new ObjectId(),
      teamId,
      userId: authorUserId,
      content: { text: 'Legacy draft', mentions: [] },
      attachments: [],
      likes: [],
      commentCount: 0,
      status: 'draft',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await db.collection('huddlePosts').insertOne(legacyDraft);

    const feed = await wormhole<{ posts: Array<{ id: string }> }>(
      'huddle.getPosts',
      { teamId },
      authorJwt,
    );
    expect(feed.ok).toBe(true);
    expect(feed.result.posts.some((p) => p.id === legacyDraft._id.toHexString())).toBe(false);
  });

  it('rejects a create from an old client that still asks for a draft', async () => {
    const text = `Old-client draft ${Date.now()}`;
    const res = await wormhole(
      'huddle.createPost',
      { teamId, content: { text, mentions: [] }, postDate: todayString(), draft: true },
      authorJwt,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/drafts are no longer supported/i);

    const db = await getDb();
    expect(await db.collection('huddlePosts').findOne({ 'content.text': text })).toBeNull();
  });

  it('rejects an unauthenticated create', async () => {
    const res = await wormhole(
      'huddle.createPost',
      { teamId, content: { text: 'No token', mentions: [] } },
      '',
    );
    expect(res.ok).toBe(false);
  });

  it('rejects a non-member create', async () => {
    const res = await wormhole(
      'huddle.createPost',
      { teamId, content: { text: 'Not my team', mentions: [] } },
      outsiderJwt,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/team member/i);
  });
});

/**
 * `clockEventId` is client-supplied, and the feed reads clock-in/out times off
 * the linked session. Without an ownership check on write, a member could
 * attach someone else's (or another team's) session and expose its times
 * through this team's feed.
 */
describe('huddle post clockEventId ownership', () => {
  let foreignUserEventId: string;
  let foreignTeamEventId: string;

  beforeAll(async () => {
    const db = await getDb();
    const outsiderUserId = String(
      (await db.collection('users').findOne({ 'emails.address': OUTSIDER.email }))!._id,
    );

    // Another user's session, in the team the author *is* a member of.
    const foreignUserEvent = {
      _id: new ObjectId(),
      userId: outsiderUserId,
      teamId,
      startTime: Date.now() - 3_600_000,
      endTime: null,
      createdAt: new Date(),
    };
    // The author's own session, but in a team this post doesn't belong to.
    const foreignTeamEvent = {
      _id: new ObjectId(),
      userId: authorUserId,
      teamId: new ObjectId().toHexString(),
      startTime: Date.now() - 3_600_000,
      endTime: null,
      createdAt: new Date(),
    };
    await db.collection('clockevents').insertMany([foreignUserEvent, foreignTeamEvent]);
    foreignUserEventId = foreignUserEvent._id.toHexString();
    foreignTeamEventId = foreignTeamEvent._id.toHexString();
  });

  afterAll(async () => {
    const db = await getDb();
    await db
      .collection('clockevents')
      .deleteMany({
        _id: { $in: [new ObjectId(foreignUserEventId), new ObjectId(foreignTeamEventId)] },
      });
  });

  it('rejects a create linking another user’s clock event', async () => {
    const res = await wormhole(
      'huddle.createPost',
      {
        teamId,
        content: { text: 'Whose session is this?', mentions: [] },
        postDate: todayString(),
        clockEventId: foreignUserEventId,
      },
      authorJwt,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/does not belong to you/i);
  });

  it('rejects a create linking a clock event from another team', async () => {
    const res = await wormhole(
      'huddle.createPost',
      {
        teamId,
        content: { text: 'Session from elsewhere', mentions: [] },
        postDate: todayString(),
        clockEventId: foreignTeamEventId,
      },
      authorJwt,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/does not belong to you/i);
  });
});

/**
 * `huddle.getMyPosts` feeds the Huddle Personal view: the caller's posts in
 * their personal team only — a post in a shared team stays in that team — from
 * the last 30 days by default. Legacy rows store `teamId` as an ObjectId and
 * must still match.
 */
describe('huddle.getMyPosts', () => {
  const otherTeamId = new ObjectId().toHexString();
  let personalTeamId: string;
  const ids = {
    recent: new ObjectId(),
    legacyObjectIdTeam: new ObjectId(),
    old: new ObjectId(),
    draft: new ObjectId(),
    someoneElse: new ObjectId(),
    sharedTeam: new ObjectId(),
    leftTeam: new ObjectId(),
  };

  beforeAll(async () => {
    const ensured = await wormhole<{ team: { id: string } }>('teams.ensurePersonal', {}, authorJwt);
    expect(ensured.ok).toBe(true);
    personalTeamId = ensured.result.team.id;

    const db = await getDb();
    const outsiderUserId = String(
      (await db.collection('users').findOne({ 'emails.address': OUTSIDER.email }))!._id,
    );
    const base = {
      content: { text: 'getMyPosts fixture', mentions: [] },
      attachments: [],
      likes: [],
      commentCount: 0,
    };
    const now = new Date();
    const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    const mine = { ...base, userId: authorUserId, createdAt: now, updatedAt: now };
    await db.collection('huddlePosts').insertMany([
      { ...mine, _id: ids.recent, teamId: personalTeamId },
      { ...mine, _id: ids.legacyObjectIdTeam, teamId: new ObjectId(personalTeamId) },
      {
        ...mine,
        _id: ids.old,
        teamId: personalTeamId,
        createdAt: fortyDaysAgo,
        updatedAt: fortyDaysAgo,
      },
      { ...mine, _id: ids.draft, teamId: personalTeamId, status: 'draft' },
      { ...mine, _id: ids.someoneElse, teamId: personalTeamId, userId: outsiderUserId },
      // A shared team the author belongs to: its posts stay in that team.
      { ...mine, _id: ids.sharedTeam, teamId },
      // A team the author isn't (or is no longer) a member of.
      { ...mine, _id: ids.leftTeam, teamId: otherTeamId },
    ]);
  });

  afterAll(async () => {
    const db = await getDb();
    await db.collection('huddlePosts').deleteMany({ _id: { $in: Object.values(ids) } });
    await db.collection('teams').deleteOne({ _id: new ObjectId(personalTeamId) });
  });

  async function myPostIds(args: Record<string, unknown> = {}): Promise<string[]> {
    const res = await wormhole<{ posts: Array<{ id: string; teamId: string }> }>(
      'huddle.getMyPosts',
      args,
      authorJwt,
    );
    expect(res.ok).toBe(true);
    return res.result.posts.map((p) => p.id);
  }

  it("returns the caller's recent Personal posts, including legacy ObjectId team ids", async () => {
    const found = await myPostIds();
    expect(found).toContain(ids.recent.toHexString());
    expect(found).toContain(ids.legacyObjectIdTeam.toHexString());
  });

  it("leaves out the caller's posts in shared teams", async () => {
    expect(await myPostIds()).not.toContain(ids.sharedTeam.toHexString());
  });

  it("leaves out other people's posts, teams the caller isn't in, and drafts", async () => {
    const found = await myPostIds();
    expect(found).not.toContain(ids.someoneElse.toHexString());
    expect(found).not.toContain(ids.leftTeam.toHexString());
    expect(found).not.toContain(ids.draft.toHexString());
  });

  it('defaults to the last 30 days, and `since` reaches further back', async () => {
    expect(await myPostIds()).not.toContain(ids.old.toHexString());
    const since = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
    expect(await myPostIds({ since })).toContain(ids.old.toHexString());
  });

  it('returns team ids as strings', async () => {
    const res = await wormhole<{ posts: Array<{ id: string; teamId: unknown }> }>(
      'huddle.getMyPosts',
      {},
      authorJwt,
    );
    const legacy = res.result.posts.find((p) => p.id === ids.legacyObjectIdTeam.toHexString());
    expect(legacy?.teamId).toBe(personalTeamId);
  });

  it('rejects an invalid `since`', async () => {
    const res = await wormhole('huddle.getMyPosts', { since: 'not a date' }, authorJwt);
    expect(res.ok).toBe(false);
  });

  it('says whether older posts exist before the window', async () => {
    const page = async (args: Record<string, unknown>) =>
      (await wormhole<{ hasMore: boolean }>('huddle.getMyPosts', args, authorJwt)).result.hasMore;
    expect(await page({})).toBe(true); // the 40-day-old fixture
    const since = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
    expect(await page({ since })).toBe(false);
  });

  it('returns nothing for a caller with no personal team yet', async () => {
    const res = await wormhole<{ posts: unknown[]; hasMore: boolean }>(
      'huddle.getMyPosts',
      {},
      outsiderJwt,
    );
    expect(res.ok).toBe(true);
    expect(res.result).toEqual({ posts: [], hasMore: false });
  });
});

/**
 * `huddle.getPosts` (and the `huddlePosts.byTeam` publication, which shares the
 * same `since`) read a date window rather than the team's whole history, and
 * `hasMore` tells the client whether widening the window finds anything.
 */
describe('huddle.getPosts window', () => {
  const ids = {
    recent: new ObjectId(),
    old: new ObjectId(),
    older: new ObjectId(),
    oldDraft: new ObjectId(),
    legacyTeamId: new ObjectId(),
  };
  const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  beforeAll(async () => {
    const db = await getDb();
    const base = {
      teamId,
      userId: authorUserId,
      content: { text: 'getPosts window fixture', mentions: [] },
      attachments: [],
      likes: [],
      commentCount: 0,
    };
    const at = (createdAt: Date) => ({ createdAt, updatedAt: createdAt });
    await db.collection('huddlePosts').insertMany([
      { ...base, _id: ids.recent, ...at(daysAgo(1)) },
      { ...base, _id: ids.old, ...at(daysAgo(40)) },
      { ...base, _id: ids.older, ...at(daysAgo(100)) },
      { ...base, _id: ids.oldDraft, status: 'draft', ...at(daysAgo(200)) },
      // Legacy rows store the team as an ObjectId.
      { ...base, _id: ids.legacyTeamId, teamId: new ObjectId(teamId), ...at(daysAgo(2)) },
    ]);
  });

  afterAll(async () => {
    const db = await getDb();
    await db.collection('huddlePosts').deleteMany({ _id: { $in: Object.values(ids) } });
  });

  async function feed(args: Record<string, unknown> = {}, jwt = authorJwt) {
    return wormhole<{ posts: Array<{ id: string }>; hasMore: boolean }>(
      'huddle.getPosts',
      { teamId, ...args },
      jwt,
    );
  }

  it('defaults to the last 30 days and reports older posts exist', async () => {
    const res = await feed();
    expect(res.ok).toBe(true);
    const found = res.result.posts.map((p) => p.id);
    expect(found).toContain(ids.recent.toHexString());
    expect(found).not.toContain(ids.old.toHexString());
    expect(res.result.hasMore).toBe(true);
  });

  it('includes legacy posts whose team id is an ObjectId, as strings', async () => {
    const res = await wormhole<{ posts: Array<{ id: string; teamId: unknown }> }>(
      'huddle.getPosts',
      { teamId },
      authorJwt,
    );
    const legacy = res.result.posts.find((p) => p.id === ids.legacyTeamId.toHexString());
    expect(legacy?.teamId).toBe(teamId);
  });

  it('widens with `since`, and stops reporting more once everything is in', async () => {
    const mid = await feed({ since: daysAgo(60).toISOString() });
    const midIds = mid.result.posts.map((p) => p.id);
    expect(midIds).toContain(ids.old.toHexString());
    expect(midIds).not.toContain(ids.older.toHexString());
    expect(mid.result.hasMore).toBe(true);

    const all = await feed({ since: daysAgo(365).toISOString() });
    expect(all.result.posts.map((p) => p.id)).toContain(ids.older.toHexString());
    // The only post left beyond that is a legacy draft, which never counts.
    expect(all.result.hasMore).toBe(false);
  });

  it('rejects an invalid `since` and a non-member', async () => {
    expect((await feed({ since: 'not a date' })).ok).toBe(false);
    const outsider = await feed({}, outsiderJwt);
    expect(outsider.ok).toBe(false);
    expect(outsider.error).toMatch(/team member/i);
  });
});

/** #723: a post links a list of tickets, not just one. */
describe('huddle post tickets', () => {
  let ticketA: string;
  let ticketB: string;
  let foreignTicket: string;
  let deletedTicket: string;

  beforeAll(async () => {
    const db = await getDb();
    const ticket = (title: string, ticketTeamId: string, extra: Record<string, unknown> = {}) => ({
      _id: new ObjectId(),
      teamId: ticketTeamId,
      title,
      createdBy: authorUserId,
      createdAt: new Date(),
      ...extra,
    });
    const docs = [
      ticket('Ticket A', teamId, { number: 7 }),
      // Carries a Redmine issue (#736).
      ticket('Ticket B', teamId, {
        number: 8,
        linkedIssue: { source: 'redmine', id: '656', host: 'redmine.example.com' },
      }),
      ticket('Other team ticket', new ObjectId().toHexString()),
      ticket('Deleted ticket', teamId, { number: 9, status: 'deleted' }),
    ];
    await db.collection('tickets').insertMany(docs);
    [ticketA, ticketB, foreignTicket, deletedTicket] = docs.map((d) => d._id.toHexString());
  });

  afterAll(async () => {
    const db = await getDb();
    await db
      .collection('tickets')
      .deleteMany({
        _id: { $in: [ticketA, ticketB, foreignTicket, deletedTicket].map((id) => new ObjectId(id)) },
      });
  });

  async function createWithTickets(extra: Record<string, unknown>) {
    return wormhole<{ id: string }>(
      'huddle.createPost',
      {
        teamId,
        content: { text: `Tickets ${Date.now()}`, mentions: [] },
        postDate: todayString(),
        ...extra,
      },
      authorJwt,
    );
  }

  async function storedTicketIds(postId: string) {
    const db = await getDb();
    return (await db.collection('huddlePosts').findOne({ _id: new ObjectId(postId) }))!.ticketIds;
  }

  it('stores several tickets once each and returns each with its title and label', async () => {
    const res = await createWithTickets({ ticketIds: [ticketA, ticketB, ticketA] });
    expect(res.ok).toBe(true);
    expect(await storedTicketIds(res.result.id)).toEqual([ticketA, ticketB]);

    const byTicket = await wormhole<{ posts: Array<{ id: string; tickets: unknown }> }>(
      'huddle.getPostsByTicket',
      { ticketId: ticketB },
      authorJwt,
    );
    const post = byTicket.result.posts.find((p) => p.id === res.result.id);
    // The label names a ticket carrying an outside issue by its ID alone (#788).
    expect(post?.tickets).toEqual([
      { id: ticketA, title: 'Ticket A', label: 'TH-7: Ticket A' },
      { id: ticketB, title: 'Ticket B', label: 'TH-8: Ticket B' },
    ]);
  });

  it('returns chips only for same-team Markdown links without attaching the tickets', async () => {
    const text = [
      `[TH-7: Ticket A](/app/tickets/${ticketA})`,
      `[Other team](/app/tickets/${foreignTicket})`,
      `[TH-9: Deleted](/app/tickets/${deletedTicket})`,
      `[TH-8: Ticket B](/app/tickets/${ticketB})`,
    ].join(' ');
    const created = await createWithTickets({ content: { text, mentions: [] } });
    expect(created.ok).toBe(true);

    const deletedOnly = await createWithTickets({
      content: { text: `[TH-9: Deleted](/app/tickets/${deletedTicket})`, mentions: [] },
    });
    expect(deletedOnly.ok).toBe(true);

    const feed = await wormhole<{
      posts: { id: string; tickets: unknown; ticketChips: unknown; ticketsReadAt: number }[];
    }>(
      'huddle.getPosts',
      { teamId },
      authorJwt,
    );
    expect(feed.ok).toBe(true);
    const post = feed.result.posts.find((p) => p.id === created.result.id);
    expect(post?.ticketChips).toEqual([
      { id: ticketA, ref: 'TH-7', kind: 'internal' },
      { id: ticketB, ref: 'TH-8', kind: 'issue', code: 'Redmine', key: '656' },
    ]);
    expect(post?.tickets).toEqual([]);
    expect(await storedTicketIds(created.result.id)).toEqual([]);
    // A refresh must be able to clear the last chip, even with no tickets left.
    const empty = feed.result.posts.find((p) => p.id === deletedOnly.result.id);
    expect(empty?.ticketChips).toEqual([]);
    expect(empty?.ticketsReadAt).toBeGreaterThan(0);
  });

  it('keeps a former member’s session history without resolving live ticket details', async () => {
    const db = await getDb();
    const user = await db.collection('users').findOne({ 'emails.address': OUTSIDER.email });
    const clockEventId = new ObjectId().toHexString();
    const text = `[TH-7: Original title](/app/tickets/${ticketA})`;
    await db.collection('huddlePosts').insertOne({
      teamId, clockEventId, userId: String(user!._id), createdAt: new Date(),
      content: { text, mentions: [] }, ticketIds: [ticketA],
    });
    const reply = await wormhole<{ post: { content: { text: string }; tickets: unknown; ticketChips?: unknown } }>(
      'huddle.getMyPostForSession',
      { teamId, clockEventId },
      outsiderJwt,
    );
    expect(reply.result.post.content.text).toBe(text);
    expect(reply.result.post.tickets).toEqual([]);
    expect(reply.result.post.ticketChips).toBeUndefined();
  });

  it('still takes an older client’s single ticketId', async () => {
    const res = await createWithTickets({ ticketId: ticketA });
    expect(res.ok).toBe(true);
    expect(await storedTicketIds(res.result.id)).toEqual([ticketA]);
  });

  it('rejects the post if any ticket is missing or in another team', async () => {
    const missing = await createWithTickets({ ticketIds: [ticketA, new ObjectId().toHexString()] });
    expect(missing.ok).toBe(false);
    expect(missing.error).toMatch(/not found/i);

    const foreign = await createWithTickets({ ticketIds: [ticketA, foreignTicket] });
    expect(foreign.ok).toBe(false);
    expect(foreign.error).toMatch(/does not belong/i);
  });

  it('keeps the tickets when an update omits them, and clears them with []', async () => {
    const created = await createWithTickets({ ticketIds: [ticketA, ticketB] });
    const update = (extra: Record<string, unknown>) =>
      wormhole(
        'huddle.updatePost',
        { postId: created.result.id, content: { text: 'Edited', mentions: [] }, ...extra },
        authorJwt,
      );

    expect((await update({})).ok).toBe(true);
    expect(await storedTicketIds(created.result.id)).toEqual([ticketA, ticketB]);

    expect((await update({ ticketIds: [ticketB] })).ok).toBe(true);
    expect(await storedTicketIds(created.result.id)).toEqual([ticketB]);

    expect((await update({ ticketIds: [] })).ok).toBe(true);
    expect(await storedTicketIds(created.result.id)).toEqual([]);
  });
});

describe('a post made while clocked in joins the open session (#853)', () => {
  async function openSession(sessionTeamId: string) {
    const db = await getDb();
    const _id = new ObjectId();
    await db.collection('clockevents').insertOne({
      _id,
      userId: authorUserId,
      teamId: sessionTeamId,
      startTime: Date.now() - 60_000,
      accumulatedTime: 0,
      autoClockoutAgreed: null,
      endTime: null,
    });
    return _id;
  }

  async function post(text: string) {
    const res = await wormhole<{ id: string; clockEventId?: string }>(
      'huddle.createPost',
      { teamId, content: { text, mentions: [] }, postDate: todayString() },
      authorJwt,
    );
    expect(res.ok).toBe(true);
    const db = await getDb();
    const stored = await db.collection('huddlePosts').findOne({ _id: new ObjectId(res.result.id) });
    return { result: res.result, stored: stored! };
  }

  it('links the post to the open session in this team and says so', async () => {
    const sessionId = await openSession(teamId);
    try {
      const { result, stored } = await post('Mid-shift update');
      expect(stored.clockEventId).toBe(sessionId.toHexString());
      expect(stored.sessionUpdate).toBe(true);
      expect(result.clockEventId).toBe(sessionId.toHexString());
    } finally {
      await (await getDb()).collection('clockevents').deleteOne({ _id: sessionId });
    }
  });

  it('leaves the post unlinked when clocked out', async () => {
    const { result, stored } = await post('Off-shift note');
    expect(stored.clockEventId).toBeUndefined();
    expect(stored.sessionUpdate).toBeUndefined();
    expect(result.clockEventId).toBeUndefined();
  });

  async function sessionPost(clockEventId: string) {
    const res = await wormhole<{ post: { id: string; sessionUpdate?: boolean } | null }>(
      'huddle.getMyPostForSession',
      { teamId, clockEventId },
      authorJwt,
    );
    expect(res.ok).toBe(true);
    return res.result.post;
  }

  it("never takes an update for the session's plan (the wrap-up editor's post)", async () => {
    const sessionId = await openSession(teamId);
    try {
      // A session with no plan: its only post is an update, so it has no plan post.
      await post('grabbing lunch');
      expect(await sessionPost(sessionId.toHexString())).toBeNull();

      // Linked explicitly, as the Clock page links a plan: that one is the plan.
      const plan = await wormhole<{ id: string }>(
        'huddle.createPost',
        {
          teamId,
          content: { text: 'The plan', mentions: [] },
          postDate: todayString(),
          clockEventId: sessionId.toHexString(),
        },
        authorJwt,
      );
      const planPost = await sessionPost(sessionId.toHexString());
      expect(planPost?.id).toBe(plan.result.id);
      // Sent as false, not left out, so a live update clears a stale true.
      expect(planPost?.sessionUpdate).toBe(false);
    } finally {
      await (await getDb()).collection('clockevents').deleteOne({ _id: sessionId });
    }
  });

  it('leaves the post unlinked when the open session is in another team', async () => {
    const sessionId = await openSession(new ObjectId().toHexString());
    try {
      const { stored } = await post('Clocked in elsewhere');
      expect(stored.clockEventId).toBeUndefined();
    } finally {
      await (await getDb()).collection('clockevents').deleteOne({ _id: sessionId });
    }
  });
});
