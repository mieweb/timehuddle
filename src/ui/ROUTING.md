# Routing and URL Scheme

The URL is the source of truth for **where the user is and what they are looking at**. Copying the address bar, reloading, opening a new tab or pressing Back must land on the same view. Issue [#618](https://github.com/mieweb/timehuddle/issues/618) tracks the rollout; the params table below is the current state of it.

There is no router library. [`router.tsx`](router.tsx) provides `RouterProvider` and the helpers below, and [`AppLayout.tsx`](AppLayout.tsx) maps paths to pages.

## The Three Rules

| Part of the URL           | Meaning                       | Example                           |
| ------------------------- | ----------------------------- | --------------------------------- |
| **Path**                  | The resource being looked at  | `/app/tickets/665f…`              |
| **`?team=` / `?org=`**    | The scope (which team or org) | `/app/dashboard?team=665a…`       |
| **Any other query param** | View state                    | `?tab=team`, `?status=open&q=bug` |

- **Scope** is owned by [`TeamContext`](../lib/TeamContext.tsx). `?team=` wins over the team remembered in `localStorage`, which is only the fallback for a URL without one. A URL team also selects its org. Team-scoped pages get the selected team stamped into the URL automatically, so pages never write `?team=` themselves.
- **Resource paths that already belong to a scope** (`/app/tickets/:ticketId`, `/app/profile/:idOrUsername`) don't get `?team=` stamped on.
- **A URL that names a team or org the user can't access is never swapped for one they can.** `useTeam().teamAccess` / `orgAccess` become `'forbidden'` and the page shows a no-access state. (`?org=` is only read this way when no `?team=` already implies an org.)
- **A shared link points at the public web origin**, not at whatever the app is loaded from: inside the native shell `window.location.origin` is `capacitor://localhost`. Build share links with `absoluteAppUrl()` from [`lib/useCopyLink.ts`](../lib/useCopyLink.ts), which falls back to `VITE_PUBLIC_APP_URL` (then the backend host) on native.

## Writing to the URL: `replace` vs `push`

| Change                                           | Mode      | Why                                         |
| ------------------------------------------------ | --------- | ------------------------------------------- |
| Typing in a search box, picking a filter         | `replace` | Back shouldn't step through every keystroke |
| Switching team or org                            | `replace` | A scope change isn't a place to go back to  |
| Switching a tab, opening a panel, item or thread | `push`    | Back should undo it                         |

```tsx
import { useQueryParam, useQueryParams } from '@ui/router';

// One param. `replace` is the default.
const [status, setStatus] = useQueryParam('status');
setStatus('open'); // → ?status=open, no history entry

// Something Back should undo.
const [tab, setTab] = useQueryParam('tab', { mode: 'push' });

// Several params at once.
const { params, setParams } = useQueryParams();
setParams({ view: 'timesheet', member: null }, 'push'); // null or '' removes a key
```

Path params use `matchPath('/app/tickets/:ticketId', pathname)`, which returns `{ ticketId }` or `null`.

**Never** call `window.history.*` or parse `window.location.search` in a page. Go through these helpers, so `RouterProvider` re-renders the page on every change, Back included.

## Params by Page

| Page                            | Params                                                                                       |
| ------------------------------- | -------------------------------------------------------------------------------------------- |
| Teams `/app/teams/:teamId`      | the team is in the path; `tab=requests\|invitations\|settings` (admins; Members when absent) |
| Tickets `/app/tickets`          | none yet — its search, filters and tab are component state (see #618 follow-up)              |
| Ticket `/app/tickets/:ticketId` | none — copy it with **Copy Link**                                                            |
| Dashboard                       | `tab=me\|team`, `view=timesheet`, `member`, `request`                                        |
| Huddle                          | `view=me` (Personal), `conversation`, `q`; `post` resolves to the `conversation` holding it  |
| Tickets → My Week               | `view=week`, `date=YYYY-MM-DD` (today when absent)                                           |
| Profile                         | `tab=work` opens Work. Activity opens by default and for old `tab=feed` links.               |
| People `/app/organization`      | `tab=members\|invitations\|chart` (admins; Members when absent), `q`, `role`                 |
| Settings → Usage                | `period`, `usageOrg` — not `org`, which is the app-wide scope                                |
| Settings                        | `section`; `github=taken\|expired`, `github_confirm=<code>` (Connect GitHub, read once)      |
| Settings → Team                 | `team` — the one Settings section that carries the team scope; other sections drop it        |
| Media `/app/media`              | `filter=ticket\|clock\|post\|library\|other` (All when absent)                               |

Search boxes use `useSearchParam(name)`: the page filters as you type and the URL follows once typing pauses.

**Huddle stays mounted** behind other pages (`<Activity>` in `AppLayout`), so it keeps its state, scroll and drafts. A hidden `<Activity>` pauses every effect, so it can't write the visible page's URL. The nav link back to it is a bare `/app/huddle`, so Huddle remembers its `conversation`, `post`, `view` and `q` while on screen and restores them on return; a link that carries any of `conversation`, `post`, `postId`, `view` or `q` wins over the remembered view.

A profile post link opens its Huddle conversation. A post outside the loaded history keeps `?post=` in the URL so reloading returns to the same message. **Show recent messages** returns to the latest messages in that conversation. Legacy `/app/media` bookmarks open the owner’s **Settings → Personal → Media library**.

A signed-out visitor who opens an `/app/...` link signs in and comes back to it ([`lib/returnTo.ts`](../lib/returnTo.ts)).

## Legacy Links That Must Keep Working

Notification payloads and bookmarks already in the wild use these. They are read as aliases and normalised to the new name the next time the URL is written.

| Legacy                                                                                                               | Now                                            |
| -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `?teamId=`                                                                                                           | `?team=`                                       |
| `?postId=`                                                                                                           | `?post=`                                       |
| `?memberId=`                                                                                                         | `?member=`                                     |
| `?requestId=`                                                                                                        | `?request=`                                    |
| `/app/timesheet`, `/app/messages`, `/app/activity`, `/app/org/members`, `/app/org/usage`, `/app/seeder`, `/app/work` | `RETIRED_ROUTES` in [`router.tsx`](router.tsx) |

## A Page Behind a Rule: `/app/media`

`/app/media` was retired (in `RETIRED_ROUTES`) and is a page again: Unsent videos and Your library ([`features/media`](../features/media/MediaPage.tsx)). It shows only under Pulse's visibility rule: Pulse runs in this app, and one of the person's teams has "Pulse in the app" on or Pulse holds unsent videos on this phone. Where the rule doesn't hold (any browser, the desktop, an app without Pulse, or every setting off and nothing unsent), the page replaces the URL with `/app/settings?section=media`, keeping the team or organization, exactly as the retired route did. Its nav entry follows the same rule.

## Paths That Don't Resolve

A path with no entry in `ROUTES` and no dynamic match renders the not-found state, under the URL that was asked for. It is **not** swapped for the dashboard: a mistyped or stale link that quietly showed a different page left the URL and the content disagreeing, so copying it, reloading it or switching a tab on it all carried the dead path along. Retired paths are rewritten in `resolveUrl` before the route table sees them, so they redirect as before.

Repeated slashes are collapsed first (`//app/timesheet` → `/app/timesheet`). Besides missing the route table, a leading `//` is a protocol-relative URL that makes `history.pushState` throw a cross-origin `SecurityError`.

## How a URL Becomes a Page

```mermaid
graph LR
    BrowserUrl["Browser URL<br/>/app/tickets?team=T1&status=open"]
    Router["RouterProvider<br/>pathname + search"]
    Retired["resolveUrl<br/>RETIRED_ROUTES"]
    TeamCtx["TeamContext<br/>selectedTeamId, teamAccess"]
    Storage["localStorage<br/>last pick (fallback)"]
    Layout["AppLayout<br/>matchPath → page"]
    Page["Page<br/>useQueryParam"]

    BrowserUrl --> Retired --> Router
    Router -->|"?team= / ?org="| TeamCtx
    Storage -.->|"only without ?team="| TeamCtx
    Router --> Layout --> Page
    TeamCtx --> Page
    Page -->|"replace: filters<br/>push: tabs, items"| BrowserUrl
    TeamCtx -->|"stamps ?team="| BrowserUrl

    classDef source fill:#dbeafe,stroke:#1d4ed8
    classDef fallback fill:#f3f4f6,stroke:#9ca3af,stroke-dasharray:4
    classDef ui fill:#dcfce7,stroke:#15803d
    class BrowserUrl,Router,Retired source
    class Storage fallback
    class TeamCtx,Layout,Page ui
```
