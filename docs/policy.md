# Protection settings

The settings say how much a visitor may read before being asked to verify, and whether pages
report how they are used. They are kept by the service. You change them on your site's page in the
dashboard, under **Protection policy**, and your servers pick up a change with their next sync,
within seconds. No deployment is needed, and nothing about them is set in your code.

| Setting | What it means | Starts at |
|---|---|---|
| Pages an hour | Pages one visitor may read in an hour. | 300 |
| Pages a day | Pages one visitor may read in a day. | 2000 |
| New sessions | New sessions one network address may start in about ten minutes. | 15 |
| Collect how pages are used | Whether the page script reports how a page is used. | On |
| Record session replays | Whether a masked replay of the visit is kept. | On |

A "visitor" is a logged-in account when you pass [`accountId`](options.md#accounts), and a browser
session otherwise.

Changing a setting does not reset any count, and does not clear a requirement that is already
open.

## Seeing what is in force

`health()` on the function that `mcf(...)` returned says where this server stands:

```js
const check = mcf({ ... });
const health = check.health();
// health.configRevision  the revision of the site's settings this server last took
// health.fresh           whether the service was heard from recently
```

`configRevision` goes up by one with every change saved in the dashboard. It is `null` until the
first sync is answered. The dashboard shows the same number for each server that is syncing.
