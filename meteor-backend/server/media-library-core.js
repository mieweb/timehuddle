/**
 * Filters for media.list and media.listForUser in uploads.js. Both exclude
 * uploads used in Huddle posts, including uploads an admin added to someone
 * else's post. Those uploads belong to the post and its team.
 */

const OBJECT_ID = /^[a-f0-9]{24}$/i;

/**
 * An upload's path (/uploads/media/<file>) in Markdown, on its own or in a full
 * URL, without a query or fragment (`#page=2` is the same upload).
 */
const MEDIA_URL = /\/uploads\/media\/[^\s)"'<>?#]+/g;

/** Each upload path in `text`, once. */
export function uploadUrlsIn(text) {
  if (typeof text !== 'string') return [];
  return [...new Set(text.match(MEDIA_URL) ?? [])];
}

/** How many upload paths one pattern of uploadPathPatterns names. */
const PATHS_PER_PATTERN = 200;

/**
 * Regular expressions that together match text naming any of `paths` (upload
 * paths, as uploadUrlsIn gives them), in groups, so a user with many uploads
 * never builds one huge pattern.
 */
export function uploadPathPatterns(paths) {
  const literal = (path) => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [];
  for (let i = 0; i < paths.length; i += PATHS_PER_PATTERN) {
    patterns.push(paths.slice(i, i + PATHS_PER_PATTERN).map(literal).join('|'));
  }
  return patterns;
}

/**
 * The ids someone else's post may take a user's media items (`items`) from
 * them by: each item's own `_id` (an upload an admin's edit added to the
 * post). Never its Pulse video's `videoid`: a post carrying that shares a
 * public video, which doesn't make the owner's library item the post's.
 */
export function uploadIdsOf(items) {
  return items.map((item) => item._id.toHexString());
}

/** Which of `othersMediaIds` (others' posts' `attachments.mediaId`) are `items`' own uploads (uploadIdsOf). */
export function ownUploadsAmong(items, othersMediaIds) {
  const ids = new Set(uploadIdsOf(items));
  return othersMediaIds.filter((id) => ids.has(id));
}

/**
 * Mongo filter leaving out the `mediaitems` posts reference: by id
 * (`mediaIds`: a library row's own `_id`, or a Pulse video's `videoid`), and
 * by URL (`urls`: uploads a post shows in its text, such as a plan's pasted
 * screenshot the wrap-up's attachments replaced). `toObjectId` turns an `_id`
 * hex into the driver's ObjectId.
 */
export function excludingPostMedia({ mediaIds = new Set(), urls = new Set() } = {}, toObjectId = (id) => id) {
  const objectIds = [...mediaIds].filter((id) => OBJECT_ID.test(id)).map(toObjectId);
  const videoIds = [...mediaIds].filter((id) => !OBJECT_ID.test(id));
  return {
    ...(objectIds.length ? { _id: { $nin: objectIds } } : {}),
    ...(videoIds.length ? { videoid: { $nin: videoIds } } : {}),
    ...(urls.size ? { url: { $nin: [...urls] } } : {}),
  };
}
