/**
 * Pure rules for unlinking a repository and removing its ticket details (#939).
 *
 * "Unlink and remove ticket details" keeps each ticket and the time on it, but
 * leaves only the issue's number: `2 hours on acme/payroll#482 — Fix payroll
 * export` reads `2 hours on #482`. Titles were copied as text into a few other
 * places when they were written (Huddle updates, activity, notifications,
 * timesheet change requests); each is rewritten here, for those tickets only.
 *
 * No Meteor imports, so this is unit-testable (tests/repo-unlink-core.test.ts).
 */

/** What a ticket is called once its details are removed: `#482`, or `#?` for an address with no number. */
export function bareNumberOf(githubUrl) {
  const number = String(githubUrl ?? '').match(/\/(?:issues|pull)\/(\d+)(?:[/?#]|$)/)?.[1];
  return number ? `#${number}` : '#?';
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A Huddle update's markdown with every link to ticket `ticketId` named only
 * `name`: `[payroll-482: Fix export](/app/tickets/<id>)` → `[#482](/app/tickets/<id>)`.
 * Link text may hold escaped brackets (timer-updates-core.js escapes titles).
 */
export function postTextWithout(text, ticketId, name) {
  const link = new RegExp(
    `\\[(?:[^\\]\\\\]|\\\\.)*\\]\\(/app/tickets/${escapeRegExp(ticketId)}\\)`,
    'g',
  );
  return String(text ?? '').replace(link, `[${name}](/app/tickets/${ticketId})`);
}

/**
 * A timesheet change request's label, `<title> — <date>`, named only `name`:
 * `Fix export — 2026-12-01` → `#482 — 2026-12-01`. The title may be one GitHub
 * has since renamed, so it is replaced by position, not by matching it.
 */
export function labelWithout(label, name) {
  const text = String(label ?? '');
  const at = text.lastIndexOf(' — ');
  return at === -1 ? name : `${name}${text.slice(at)}`;
}

/**
 * `text` with each of `secrets` (a title, a repository name, an issue address)
 * replaced by `name`, in one pass, longest first: a title that holds the issue
 * address goes whole, instead of the address going first and leaving the
 * rest of the title behind.
 */
export function textWithout(text, secrets, name) {
  const found = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!found.length) return String(text ?? '');
  return String(text ?? '').replace(new RegExp(found.map(escapeRegExp).join('|'), 'g'), name);
}
