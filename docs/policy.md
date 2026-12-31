# Protection settings

The settings say how much a visitor may read before being asked to verify, what the bot checks do and
what pages report. You set them in your server's code, with the option `policy`. The dashboard shows what
is in force and has one control: the switch that [turns Make Captcha Fun on or
off](#turning-make-captcha-fun-off).

`policy` is optional. Without it, a new site runs on the defaults below, and a site that already has
stored settings keeps them as they are.

```js
app.use(mcf({
  siteKey: "site_...",
  secret: process.env.MCF_SECRET,
  serviceUrl: "https://app.makecaptchafun.com",
  siteOrigin: "https://www.example.com",
  policy: {
    revision: 1,
    requestsPerHour: 200,
    fixed: { checks: { link_preview: false } }
  }
}));
```

## All settings

Only `revision` is required. A setting you leave out stays as the service has it. Name every setting you rely
on, and keep it in [each later revision](#changing-the-policy).

| Setting | Default | What it means |
|---|---|---|
| `revision` | none | The number of this version of your policy: a whole number from 1. See [Changing the policy](#changing-the-policy). |
| `requestsPerHour` | `300` | Pages one visitor may read in an hour. A whole number from 1. |
| `requestsPerDay` | `2000` | Pages one visitor may read in a day. A whole number from 1. |
| `newSessionsAllowed` | `15` | New sessions one network address may start in about ten minutes. A whole number from 1. |
| `behaviourCollection` | `true` | Whether pages report how they are used. |
| `sessionReplay` | `true` | Whether a masked replay is recorded. Independent of `behaviourCollection`. |
| `humanScoreThreshold` | `null` | Experimental. `null` is off. A whole number from 0 to 100 asks for a captcha when the behaviour score is at or below it. It needs `behaviourCollection`. |
| `fixed` | | The [bot checks](#bot-checks). |
| `missingReports` | | What follows when a visitor's pages [report nothing](#missing-reports). |

A "visitor" is a logged-in account when you pass [`accountId`](options.md#accounts), and a browser
session otherwise.

### Bot checks

The fields of `fixed`. What the checks look at is in [Bot checks](bot-checks.md).

| Field | Default | What it means |
|---|---|---|
| `action` | `"captcha"` | `"captcha"` lets the visitor verify and carry on. `"refuse"` turns the request away with no captcha. |
| `clearanceSeconds` | `86400` | How long a solved captcha keeps the bot checks from asking the same session again. From 60 to 2592000 (30 days). |
| `refusalSeconds` | `3600` | How long a refusal stands for a session. From 60 to 2592000. |
| `searchAccess` | `true` | Whether [verified search crawlers](bot-checks.md#verified-search-crawlers) may read public pages. |
| `checks` | all `true` | One `true` or `false` for each check you name, by its [id](bot-checks.md#check-ids). |

### Missing reports

A page your server sends to a browser is expected to report back, to the service and to your own server.
`missingReports` says what follows when a returning session opens many pages and both stay silent.

| Field | Default | What it means |
|---|---|---|
| `action` | `"monitor"` | `"monitor"` only takes note. `"captcha"` asks the session for a captcha. |
| `count` | `20` | How many silent pages it takes. From 2 to 1000. |
| `windowSeconds` | `60` | The rolling time in which your server sent those pages. From 1 to 3600. |
| `graceSeconds` | `180` | How long a page has to report before it counts as silent. From 60 to 3600. |

With the defaults, that is 20 pages sent within 60 seconds of each other, each silent 3 minutes later. Pages
that only sent reports nobody could read are counted in the same way.

With `"captcha"`, the session is asked when it opens another page after that. Nobody is asked while your other
visitors' pages do not report either, since the cause is then more likely an outage or the installation. So a
site with few visitors may never ask anyone. A session that solved a captcha in the last 24 hours is not
asked again by this rule.

Start with `"monitor"`. A silent page is not proof of a bot: a visitor who blocks the page script looks
the same, and cannot see the captcha until the script is allowed. Move to `"captcha"` in a new revision
once you have seen that your real visitors' pages do report.

This rule does not change how long an open page [goes on reporting](how-it-works.md#a-page-and-its-reports).

## Changing the policy

**Raise `revision` with every change.** The service keeps the highest revision it has applied for your
site:

| What a server sends | What happens | `state` |
|---|---|---|
| A higher revision | The settings it names are applied. | `applied` |
| The same revision with the same policy | Nothing changes. | `applied` |
| A lower revision | Ignored. The newer policy stays in force. | `stale` |
| The same revision with a different policy | Ignored. The first one stays in force. | `conflict` |

So during a rolling deployment, a process that still runs the old code cannot undo the new settings. It
follows them, as every process does: what is in force always comes from the service's answer.

**Keep all the settings you intend in every revision.** A policy is a partial update of what the service has
already received: settings you name are changed, and settings you leave out keep the value stored there. This
also holds inside `fixed`, `fixed.checks` and `missingReports`. The service does not know what an earlier
revision in your code said if no server ever sent it. If revision 2 arrives before revision 1, revision 1 is
skipped for good, and a setting that only revision 1 named is never applied.

So when revision 1 set a limit and turned a check off, and revision 2 is to refuse bots as well, repeat the
first two:

```js
policy: {
  revision: 2,
  requestsPerHour: 200,
  fixed: { action: "refuse", checks: { link_preview: false } }
}
```

This gives the same result for these settings whether or not revision 1 was ever applied.

Three more things to know:

- **Removing a setting does not reset it.** To go back to a default, write the default in a new revision.
- **Going back to older code does not bring older settings back.** Send the old values under a new, higher
  revision.
- **Collection that is off stays off.** If your site was stored with `behaviourCollection` or
  `sessionReplay` off, no default turns it on. Only a policy that says `true` does.

A change does not reset any count, and does not clear a requirement of a limit that is already open.

**One site has one policy.** Every deployment that uses the same site key shares it. Give a staging
deployment a site of its own if it should run under other settings.

**A policy that is not valid stops your server at start**: an unknown name, a value out of range or a
missing `revision`. The service checks it again. If it finds a mistake it refuses the sync with `bad_policy`,
and that server [lets everyone through](how-it-works.md#when-the-service-cannot-be-reached) until it is fixed.

## Moving from dashboard settings

Settings you saved in the dashboard earlier are kept, and nothing has to be done for them to stay in
force. To change one, set it in your code from now on.

If you changed the hourly limit to 100 and turned a check off in the dashboard, and now want 150:

```js
policy: { revision: 1, requestsPerHour: 150 }
```

The check stays off, because the service already has that setting. To have everything you rely on in your code,
which is the safer start for later revisions, copy what the dashboard shows into revision 1:

```js
policy: {
  revision: 1,
  requestsPerHour: 150,
  requestsPerDay: 2000,
  newSessionsAllowed: 15,
  fixed: { action: "captcha", checks: { link_preview: false } }
}
```

Two things have to be in place before you add `policy`, in this order:

1. **A service that supports it.** Deploy the service before any server starts sending a policy. An older
   service ignores the policy and does not say what became of it, so the library does not use its answers. A
   running server then keeps its last decisions until they expire, a new one waits up to `startupWaitMs`, and
   after that they let everyone through. `health()` shows `fresh: false` and `policyStatus: null`.
2. **A library that supports it.** An older library does not send the policy, and the stored settings stay in
   force.

## Turning Make Captcha Fun off

**Enable MCF** in the dashboard, under **Protection**, is the one switch for the whole site. It cannot be
set from your code, and no policy changes it. Turned off, nothing of Make Captcha Fun applies to your site:

- no request is judged, counted, held or refused, and every request reaches your application;
- nobody is shown a captcha, and a restriction that stands against a visitor is not applied;
- the library reads no cookie and sets none;
- pages report nothing: not how they are used, no replay, nothing about the browser.

Your settings are kept and apply again when you turn it back on. A restriction that has not
run out by then applies again too, to its original end.

You do not have to change your code or redeploy. The library keeps syncing, which is how your
servers hear of the switch, in either direction, within one sync (5 seconds). A page that is open
hears of it within about 10 seconds more. A server that could not reach the service just before
hears of it with its first sync that succeeds, which can be up to a minute after the service is
back. [What is sent while it is off](how-it-works.md#when-make-captcha-fun-is-turned-off)
has the details.

## Pages that are open during a change

A page that was sent before the settings changed, the switch included, can still show a captcha, but it
stops reporting, however long it stays open. The next page the visitor loads reports again.

## Seeing what is in force

On your site's page in the dashboard, under **Protection**, the line at the top shows the highest policy
revision the service has applied, such as "SDK policy 2". Until a server has submitted a policy there is no
revision to show, and it says "No SDK policy". **Active settings** below it lists the settings in force.

`health()` on the function that `mcf(...)` returned says where this server stands:

```js
const check = mcf({ ... });
const health = check.health();
// health.policyStatus    { revision, state } from the last answer
// health.configRevision  the revision of the site's settings this server last took
// health.fresh           whether the service was heard from recently
// health.enabled         false once this server has heard that the site is turned off
```

`policyStatus.state` is `applied`, `stale` or `conflict`, as in the table above, and
`policyStatus.revision` is the policy revision in force for the site. It is `null` when this server has no
`policy`, and until the service has said what became of it.

- `stale` is normal during a deployment. Afterwards it means that this server runs older code.
- `conflict` means that the policy was changed without a new `revision`. Raise it and deploy again.

`configRevision` is the service's own number and not your policy's `revision`. It goes up when a setting in
force changes, and with the dashboard's switch. It is `null` until the first sync is answered.
