/**
 * keyed-queue-core — run async work one after another for the same key, and at once for
 * different keys. Used to keep one user's badge sends in order: each counts only once the
 * one before has gone out, so an older count cannot arrive last.
 *
 * No Meteor, so it is unit-tested (tests/keyed-queue-core.test.ts).
 */
export function createKeyedQueue() {
  const tails = new Map();
  return function run(key, work) {
    const result = (tails.get(key) ?? Promise.resolve()).then(work);
    // A failed piece of work must not stop the ones queued behind it.
    const tail = result.catch(() => {});
    tails.set(key, tail);
    tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return result;
  };
}
