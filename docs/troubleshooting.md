# When it does not work

The dashboard shows two results on your site's page. Find the one that is stuck.

## "Server connected" does not show

Your server has never completed a sync with the service.

| Check | How |
|---|---|
| The server started | `mcf(options)` throws at start when `siteKey`, `secret`, `serviceUrl` or `siteOrigin` is missing or wrong. Read the first lines of your server's output |
| The secret arrived | `process.env.MCF_SECRET` must be set in the process that runs your server, not only in your shell's other window |
| The key and secret are this site's | A sync signed with another site's secret is refused. Compare with the site's page; after "Regenerate API key" every server needs the new secret |
| The server can reach the service | From the server's own machine or container, `serviceUrl` (or `reportUrl`, if set) must answer. In Docker, `localhost` is the container; see [On your own computer](local.md) |
| The library was started | The sync starts when `mcf(...)` is called, even without any visitor. If your code never calls it, nothing syncs |

`check.health()` in your own code tells the same story from the server's side: `lastSyncAt` is 0 until
a sync got through.

## "Server connected before, but not syncing now"

The first sync is on record, but no server has synced in the last minute. The time of the last sync is
shown, so an old connection is not taken for a working one. Your server is stopped, cannot reach the
service any more, or uses a secret that was regenerated since.

## A server that syncs but refuses nobody

There are four states in which a server lets every request through. All are on purpose: your
visitors should not be locked out because of a problem on our side, and off means off.

- **Turned off.** Make Captcha Fun is [turned off](policy.md#turning-make-captcha-fun-off) for the
  site in the dashboard. `check.health().enabled` is `false`. Nothing is judged, counted or collected
  until it is turned back on.
- **No first sync.** A process that has just started holds its first requests until its first sync is
  answered, usually within a second. If no answer comes within 3 seconds (`startupWaitMs`), it serves
  them and lets everyone through until a sync succeeds. `check.health().startup` is then `timed_out`.
- **Not in touch.** The last sync failed, or the last answer this server could use is more than 30 seconds
  old (`freshForMs`). This lasts until a sync succeeds. If `lastSyncAt` keeps moving while `fresh` is `false`,
  answers arrive but cannot be used: look for a proxy that changes them, or update the library.
- **No captcha.** The service answers but says that it cannot offer a captcha at the moment. Refusals
  stop too. `check.health()` has `fresh: true` and `captchaAvailable: false`. It ends by itself within a
  sync or two after the captcha is back.

`check.health().fresh` is `false` in "No first sync" and "Not in touch". If you restart your server and at once open a page, the page
waits for the first sync and is then judged like any other
([When a server starts](how-it-works.md#when-a-server-starts)).

## A server that asks for captchas but lets plain bots through

`check.health().rules` should be `ready`. `missing` or `unreadable` means this process does not hold
the bot lists that the [request checks](bot-checks.md) match against, so a bot that runs no script
is not recognised by its request; requirements that are already open still apply. It asks for the
lists again with every sync. If it stays that way, the service and the library do not fit together:
update the library.

## A changed policy has no effect

Look at `check.health().policyStatus` ([Changing the policy](policy.md#changing-the-policy)):

| `state` | What it means |
|---|---|
| `applied` | The policy in this server's code is in force. A setting you removed from it keeps its last value; write the value you want |
| `stale` | A higher `revision` was applied before, by a newer deployment or by another one with the same site key. Use a higher number than `policyStatus.revision` |
| `conflict` | The policy was changed but its `revision` was not. Raise it |
| `policyStatus` is `null` | This server has no `policy`, has not completed a sync yet, its policy was refused, or the service is [too old to support one](policy.md#moving-from-dashboard-settings). If `fresh` is `false` as well, see [A server that syncs but refuses nobody](#a-server-that-syncs-but-refuses-nobody) |

If your server stops at start with an error about `policy`, a name in it is unknown, a value is out of
range or `revision` is missing.

## Protection works, but there are no replays or browser signs

First check that your [policy](policy.md#all-settings) and the settings the dashboard shows do not have
`behaviourCollection` or `sessionReplay` off.

Reports need a [link between the page and your server](how-it-works.md#a-page-and-its-reports). Open
one of your pages, and look at it in the browser's network panel:

| Check | How |
|---|---|
| The page came through the library | Its response has a `Server-Timing` header with an entry named `mcf`. Without it: the page is outside `protect`, is not a successful `GET` answered as `text/html`, came from a cache, was loaded ahead of time (prefetch or prerender), a proxy removed the header, or the server has no fresh sync or the site is off |
| The browser sends the link back | The request to `/_mcf/status` has an `MCF-Page` header. If not, the browser may not expose the entry: browsers can limit this to HTTPS and `localhost` |
| Your server accepts it | The status answer has a `pageId`. If not: the page's token expired while the tab was hidden or the computer slept, the page was sent almost 12 hours ago or more, the site's settings changed since it was sent, the session cookie is missing, or `siteOrigin` is not the address in the address bar. Load the page again |
| The reports get through | Requests to the service's `/v1/detection/` are not blocked by your Content-Security-Policy or by a browser extension |

`check.health().pageReports` counts what became of recent pages
([Health](how-it-works.md#health)). A few `missing` are normal: visitors close pages early, block
scripts or lose their connection.

**A replay that ends while the page stayed open** can be as designed: the tab was hidden or asleep for more
than a few minutes, the site's settings changed, or the page reached
[its limit of 12 hours](how-it-works.md#a-page-and-its-reports). If replays of visible pages always end
about 10 minutes after the page was sent, the page's token is not being renewed. Check that `/_mcf/status`
is requested about every 10 seconds, that nothing caches or rewrites its answer, and that in the last
2 minutes of a token the answer has a `pageToken`.

## After an update

The library and the service name the version of their sync protocol, which is 1. Libraries from before
version 1 are not supported. If **Server connected** stops showing after an update, check that every
server runs a version 1 library.

## The page test

After **Start page test**, the dashboard lists the steps for this run. The one it waits at tells you where to look.

**The tab does not open.** Your browser blocked it. Use the "Open the test page" link under the steps.
It works for 2 minutes.

**The tab shows "The page test could not start".** The text says why:

- *The link was not made for this server.* The server at that address is configured with another site
  key or secret than the site you started the test from.
- *Started for one address, configured with another.* `siteOrigin` on the server that answered is not
  the address the test was started for. This happens when a proxy sends you to a different deployment.
- *Already opened in another browser.* A test belongs to the first browser that opens its link. Start
  a new one.
- *Run out of time.* The link waits 2 minutes to be opened; the whole test has 10 minutes.

**Stays at "Test page opened".** Your page loaded as usual, without a captcha.

- The dashboard says the server's decisions were not fresh: you are in one of [the states above](#a-server-that-syncs-but-refuses-nobody).
  Wait for "Server connected" to show a recent sync, then reload the page in the test tab.
- Otherwise the request never met the library, or the library was told to leave it alone. Check that
  `app.use(mcf(...))` comes before the route of that page, that it is mounted at the top level, and that
  your `protect` function returns `true` for that page. Then reload the page in the test tab.
- The test asks for a page the browser opens (a `GET` that accepts HTML). An address that answers JSON
  to your app's own code is not one; give the test a page.

**Stays at "Protected page refused".** The refusal page is shown, but no captcha, or solving it changes
nothing.

- *"The check could not be loaded".* Your browser could not load the script from `serviceUrl`. That
  option must be the service's address as a browser reaches it.
- *The captcha is solved and nothing happens.* `siteOrigin` is not the address in your browser's
  address bar (`localhost` and `127.0.0.1` differ, and so do two ports). The result is only handed to
  the configured origin.

**Stays at "Challenge completed".** The page was asked for again but did not answer with a success. A
redirect, an empty response or an error does not count as returning the selected HTML page. Also allow a few seconds:
this step is reported with your server's next sync.

**Stays at "Page loaded again".** Check the shared layout of that page. It must load the MCF script from your service, with your public site key. A script on the challenge page alone is insufficient.

**"Page test passed", but on another address.** The result names the origin it passed on. A pass on
`http://localhost:3000` says nothing about your deployment; run the test there too.

## What a page test does not touch

It gives one browser, yours, one requirement of its own for at most 10 minutes. No other visitor is
asked anything because of it, and no threshold changes. If your browser really has to verify (you
clicked through many pages while testing), that is asked first, with its own captcha, and the test's
captcha comes after it. Solving the test's captcha resets no count.
