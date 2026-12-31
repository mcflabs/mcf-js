# How it works

What the library does inside your server, what it sends to the service, and what it costs.

## On each request

1. `GET /_mcf/status`, `POST /_mcf/summary` and `GET /_mcf/setup` are answered by the library itself.
   The [page script](page-script.md) uses the first two; the third is where a
   [page test](page-test.md) enters your app. You route none of them.
2. If `protect(req)` is not true, the request passes and nothing else happens.
3. If this process has just started and the service has not answered its first sync yet, the
   request waits for that answer, at most 3 seconds ([When a server starts](#when-a-server-starts)).
4. The [bot checks](bot-checks.md) look at the request itself: the names in its `User-Agent`, a
   Web Bot Auth signature, and whether its address is one a bot's operator publishes.
   - A verified search crawler reading a public page passes here, and nothing below applies to it.
   - A request that a check matches is refused with status 403 and the header
     `MCF-Verification: refused` when the site refuses bots. No session is started for it.
   - When the site shows bots a captcha instead, a request that a check matches and that has no
     session is asked as in step 7, and no session is started for it either. The session starts
     when a browser shows the captcha and asks `/_mcf/status`, and is not counted as a new
     session of its address.
5. The library reads the `mcf_id` cookie. Without a valid one it starts a new session and sets the
   cookie. The cookie is signed with your secret, so a made-up or changed one counts as none.
6. It looks in its copy of the service's decisions for this session, for this account, and, for a
   visitor without an account, for this network address.
7. If the visitor must verify and has no receipt for it, the request is refused with status 403
   and the header `MCF-Verification: required`:
   - a browser opening a page (its `Accept` header contains `text/html`) gets a small page that
     shows the captcha and then loads the page again;
   - anything else gets `{"error":"mcf_verification_required"}`.
   A request that a bot check matched is asked the same way, on its first request, unless its
   session solved a captcha for the bot checks recently.
8. Otherwise the request passes to your code. When your answer is finished and it
   [counts as content](options.md#all-options), it is counted.

An ordinary visitor is never asked on arrival, and a missing cookie is no reason to refuse.

All of this is a signature check and a few lookups in memory. The library never calls the service
while it handles a request, and step 3 is the only place where a request waits. A `User-Agent`
text is matched against the lists once and then remembered, and only its first 1,024 characters
are looked at.

## A page and its reports

What a page reports is only taken when it can be tied to a page your server really sent, so that
reports of two tabs or two visitors are never mixed.

1. When a browser opens a covered page (a `GET` answered successfully with HTML) while the site collects
   reports, the library adds a signed token to the answer, as an entry named `mcf` in the
   `Server-Timing` header. Your own entries stay. The answer becomes `Cache-Control: private, no-store`,
   and headers that tell a CDN to keep it (`CDN-Cache-Control`, `Surrogate-Control`) are removed.
2. The page script reads the token and sends it back to `/_mcf/status` on your site, in the request
   header `MCF-Page`.
3. The library checks that it is for this site, origin and session, has not expired, and was
   made under the settings now in force. Then the page may report under its page id. Otherwise the
   answer says `collect: false` and `signs: false`.
4. A token lasts 10 minutes. The script asks for the status about every 10 seconds while the page is
   visible, and when 2 minutes or less are left, the answer brings the next token (`pageToken`). The page
   keeps its page id, so a long visit stays one page.

A page the browser says it loads ahead of time (prefetch or prerender) gets no token, since the visitor may
never open it.

If a step fails, the captcha, the limits and the request checks work as usual. Only the reports are
missing: no browser signs, no behaviour and no replay for that page.

**A page that stays open goes on reporting for up to 12 hours** after your server sent it. That includes
an app that never loads a new page. It stops earlier, until it is loaded again, when:

- **its token expires.** A hidden tab or a sleeping computer does not ask for the status. After less than
  about 2 minutes the page simply goes on, after more than 10 minutes it has stopped, and in between it
  depends on how old the token was. An expired token is never renewed;
- **the site's settings change**, or the visitor's session does. A token is never carried over to other
  settings or another session.

While your server has no fresh sync, pages pause and no token is renewed. After a short outage a page goes
on; if its token expired meanwhile, it does not.

The last token ends no later than 12 hours after the page was sent, so reporting stops in the last 10
minutes before that. A browser that does not show the script the `Server-Timing` entry reports nothing at all.

Your server also tells the service which pages it sent and which reports it expects from each, and
passes on the page's own short summary of how reporting went, one for each page however long it stays open. This finds broken installations. If the
service could not store these facts, your server sends them again. A summary earns a visitor nothing, and
neither it nor `health()` asks anyone to verify.

The service also notes when a returning session opens many pages in a short time and neither the service nor
your server hears from any of them. By default nothing follows. You can have such a session asked for a
captcha with [`missingReports`](policy.md#missing-reports) in your policy, which also holds the numbers. A
visitor who blocks the page script can be asked this way, and cannot see the captcha until the script is
allowed.

## After the captcha

A cleared captcha gives the browser a receipt, the cookie `mcf_receipt`.

Each of your server processes checks the receipt by itself, so the visitor's next request passes
at once, whichever process gets it. A receipt does not clear a later requirement, and it does not
switch the counting off.

Logging in or out, or a change of network, does not ask again for something already cleared.

## The background sync

Once at start and then every 5 seconds, the library sends one request to the service. It carries
what was counted since the last one and brings back the decisions and the site's configuration. So
a decision, a new policy revision or the dashboard's switch reaches all your server processes within about
two syncs. Until then a few more pages are served.

The sync runs on a timer, one at a time. A visitor's request never starts one, and waits for one
only at the [start of a process](#when-a-server-starts).

### What is sent

- Per session or account: how many pages were served and how many requests were refused.
- Per network address: how many pages, and how many new sessions.
- Per kind of request that a bot check matched: the check, the list's name for the bot (`gptbot`,
  `curl`), whether its operator's signature or address range confirmed the name, how it was
  recognised (`user-agent`, `signature` or `address`), what was done (`captcha` or `refuse`), how
  often, and the session it happened in when there was one. When the request matched
  [more than one check](bot-checks.md#when-a-request-matches-several-checks), the others are
  listed with it (`also`), each with its own name, confirmation and way of recognising. Requests
  that were stopped while a restriction already stood against their session are reported apart
  (`held`): they are counted and start no second restriction.
- Per verified search crawler that was let through: its name and how many pages it read.
- Your configured `siteOrigin`, the revision of the site's settings this process last took, and
  the revision of the bot lists it holds.
- Your [`policy`](policy.md), when you set one, exactly as you wrote it. Only your server sends it, signed
  with the rest. A browser never does.
- While you run a page test: which of its steps this server saw.
- Per page load, at most 200 in one sync: the session, the random page id, when the page was sent, the
  settings' revision, which reports are expected, whether the browser came with an earlier session
  cookie, and which bot checks the request matched.
- Per page summary, at most 200 in one sync: the session, page id, time and revision, whether
  reporting started, and counts of events, batches, retries and failures.

No addresses of pages, no headers and no bodies are sent. In particular the `User-Agent` text,
the signature headers and cookies stay on your server: only the name a request was matched to
leaves it. A bot that is in no list is reported as `self-declared-bot`, not under the name it
gave itself. An account id from `accountId` is scrambled with your secret first. The request is
signed with your secret.

### What comes back

- The decisions: who must verify.
- The configuration: the revision of the site's settings, how long decisions may be used without
  hearing from the service, how often to sync, whether pages may report how they are used, send a
  replay and report what they see of the browser, which bot checks are on and what a match does, and
  whether the service can offer a captcha right now.
- When your server sent a policy: whether it was applied, and the policy revision in force. The settings the
  library enforces are always those of the configuration above, not the ones in your code.
- For the pages your server named: whether their reports arrived.
- The bot lists (names, published address ranges, signers' public keys, and what counts as a
  bot that says so without being listed), about 120 kB, only when this process holds none or
  another revision.

The configuration is kept in memory and replaced as a whole. Both sides name the version of the sync
protocol, which is 1.

**An answer that cannot be used** is a complete answer with status 200 that is not JSON, is in another
version, has a part that is not valid, or has older settings than the ones in use. Nothing of it is taken.
What the process holds stays in use, but no longer than before: 30 seconds after the last good answer it
ends. The next sync asks for a complete new copy. This is not the same as
[a sync that fails](#when-the-service-cannot-be-reached), which ends the decisions at once.

### What it costs your server

- **Memory.** At most 5000 visitors and 5000 addresses waiting to be reported, and at most 5000
  decisions. What does not fit is not reported, and is counted as dropped.
- **Retries.** A report that gets no usable answer is sent again, three times in all, then given up.
  After such a sync the wait before the next one doubles each time, up to a minute, with a
  random part so that many processes do not all ask at once. The first success brings the usual
  pace back. While requests are held at the start of a process, a failed sync is tried again
  after half a second instead.
- **Shutdown.** The timer never keeps your server running when it would otherwise stop. A restart
  loses what was not sent yet, which only means that slightly too few pages are counted.

## When the service cannot be reached

A sync fails when no complete answer comes within 4 seconds, or when its status is not 200. As soon as that
happens, this process stops using the decisions it holds. The same happens when 30 seconds pass without
an answer it can use. From then on everyone is let through, also visitors who were
being refused, and pages are not asked for new reports. A failed sync never asks anyone to verify.
The first sync that succeeds brings a complete new copy, and open requirements apply again.

A process notices an outage with its next sync, so for a few seconds a visitor can still be asked for
a captcha that does not load. The page asks your server again every few seconds and takes the captcha
away once the server lets everyone through.

**When only the captcha is unavailable**, the service says so in its answer. The library then asks
nobody and refuses nobody, although syncs succeed, counting continues and `health().fresh` is `true`.
`health().captchaAvailable` is `false`.

## When a server starts

A process that has just started holds nothing yet: no decisions, no settings and no bot lists. Its
first sync starts when `mcf(...)` is called and is usually answered within a second. Until then
the requests the library covers are held, so that the first request after a restart or a
deployment is protected like any other:

- **The answer arrives.** The held requests are judged at once, as every later request is. The
  bot lists come with that answer, so a bot that runs no script is turned away on its very first
  request.
- **The answer arrives without bot lists the process can read**, while a bot check is on. This
  should not happen, and is told apart so that you can see it. The process asks again every half
  second and keeps holding. When `startupWaitMs` has passed it serves the held requests with what
  it has: requirements that are open apply, the request checks match nothing. `health().rules`
  says `missing` or `unreadable` until an answer brings the lists.
- **No answer within `startupWaitMs`** (3 seconds unless you [set it](options.md#all-options)).
  The held requests are served. From here on the process is in the state described above for an
  outage: everyone is let through, nobody is asked and nobody is refused. The first sync that
  succeeds ends that, and open requirements and the bot checks apply from the next request on.

The time is counted from the call to `mcf(...)`, not from a request. Once it has passed, or once
the service has answered, no request is held again for as long as the process runs.

| | What happens |
|---|---|
| A visitor | The first page after a restart can take as long as the first sync does, and never more than `startupWaitMs` longer than usual. The wait itself never shows an error or a captcha. |
| You | `health().startup` says `waiting` while requests are held, `ready` once the service has answered with everything a request is judged by, and `timed_out` when the wait ended before that. `timed_out` becomes `ready` with the first sync that completes it. `health().fresh` and `health().rules` say what a `timed_out` process is missing. |

Never held: `/_mcf/status`, `/_mcf/setup` (a page's summary may wait the same time) and every request that `protect` does not cover. If your
load balancer's health check is a covered request, it is held like any other; leave it out in
`protect`, as you would any address that machines call.

## When Make Captcha Fun is turned off

The owner can turn Make Captcha Fun off for the whole site in the dashboard
([Protection settings](policy.md#turning-make-captcha-fun-off)). The library hears of it with its
next sync and from then on does nothing to a request: `protect` is not asked, nothing is counted,
held or refused, and no cookie is read or set. `health().enabled` is `false`.

What still leaves your server and your visitors' browsers:

| | While it is on | While it is off |
|---|---|---|
| Your server to the service | The sync, with [what was counted](#what-is-sent). | The sync, at the same pace, with nothing about visitors: your site key, an id of the process, your `siteOrigin`, your `policy` when you set one, the revisions it holds and its own health numbers. This is how it hears that the site was turned back on. |
| A browser to your server | `/_mcf/status`, about every 10 seconds while a tab is visible. | The same question. The answer is `{ "required": false, "ticket": null, "collect": false, "signs": false, "off": true }` for everyone. |
| A browser to the service | The page script, the captcha when one is asked, and [what the page reports](page-script.md#what-it-reports). | The page script file itself, for as long as your pages carry its tag: an ordinary request for a file, which shows the service the visitor's address and browser name. Nothing else: no report and no captcha. |
| Cookies | `mcf_id` and `mcf_receipt` on your site. The service may also set [`mcf_vid` for cross-site scoring](#cookies) on its own host over HTTPS. | None is set or read. Cookies a browser already has stay in it and are ignored. |

Three things to know:

- **It is not instant.** Your servers hear of the switch within one sync, and a page that is open
  hears of it with its next status question or its next report. Turned back on, pages
  report again from their next load. After syncs that failed, a server
  waits longer between tries (up to a minute), so it can take that long after an outage. A report that was already on its
  way is refused by the service and not kept.
- **It outlasts an outage.** A process that has heard "off" stays off until the service says
  otherwise, however long it is not heard from.
- **A process that has just started does not know yet.** It holds its first requests for the
  first answer as always. If no answer comes within `startupWaitMs`, it behaves as in any outage:
  it serves everyone, and it sets the session cookie. The service keeps nothing that is reported
  for a site that is off.

To stop the request for the page script file as well, take the script tag out of your pages.

## Several server processes

Every process reports its own counts, and enforces from its own copy of the decisions. Give every
process the same site key, secret and `siteOrigin`. The settings come from the service, so every
process gets the same ones.
[A deployment](hosted.md) has more on this.

## Cookies

The library and the page script set these cookies on your site:

| Cookie | What it is | Lasts |
|---|---|---|
| `mcf_id` | The visitor's session: a random id, signed with your secret. Not readable by page code. | 30 days |
| `mcf_receipt` | Proof of a cleared captcha. | 2 hours by default, or as long as the bot-check clearance it carries |
| `mcf_setup` | Your own page test. Only set in the browser that runs one. | Until the test ends |

While pages report browser signs, the page script also keeps an entry `mcf_signs` in the tab's session
storage: which page of the tab this is, and what some of the browser checks found. It ends with the tab.

**The service's cookie.** By default, the Make Captcha Fun service can set `mcf_vid` on its
own host when a page starts reporting over HTTPS. It contains a signed random browser ID and
its issue time. It lasts 180 days by default. The service operator can change that lifetime
with `DETECTION_COOKIE_DAYS`. Its path is `/v1/detection` and it has the attributes `HttpOnly`,
`Secure` and `SameSite=None`. Page scripts cannot read it.

When the browser sends a valid cookie with an interaction report, the service derives a keyed
hash of the ID. It uses that hash to compare the visit with earlier activity from the same
browser across participating sites when scoring behavior. A browser that blocks or partitions
the cookie limits this comparison. Without a valid cookie, scoring uses the site's own history.

The service neither sets nor uses this cookie on requests with `Sec-GPC: 1` or `DNT: 1`, or
for sites the service operator has set to local-only. Turning Make Captcha Fun off for a site
stops its reports once the page learns of the change. An existing cookie stays in the browser
and can still be used on other participating sites.

## Health

The function that `mcf(...)` returns has a `health()` method for your own monitoring:

```js
const check = mcf({ ... });
check.health();
```

| Field | Meaning |
|---|---|
| `startup` | Where this process is with its first sync: `waiting` (covered requests are held), `ready` (the service has answered with everything a request is judged by) or `timed_out` (the wait ended before that; requests are served). See [When a server starts](#when-a-server-starts). |
| `rules` | Where the bot lists stand now; `startup` speaks of the start only and does not go back. Whether the bot lists that the request checks match against are held: `waiting` (no answer yet), `ready`, `missing` (none are held and the service's answer brought none) or `unreadable` (the lists sent last could not be read; older ones, if any, stay in use). Later answers leave unchanged lists out, and that is `ready`. |
| `enabled` | `false` once the service has said that Make Captcha Fun is [turned off](#when-make-captcha-fun-is-turned-off) for the site. |
| `fresh` | `false` means nobody is being refused: no sync yet, or the last one failed or is too old. |
| `captchaAvailable` | `false` means nobody is being refused: the service says it cannot offer a captcha, or `fresh` is `false`, or the site is off. |
| `lastSyncAt` | When the service last answered a sync, in milliseconds. 0 before the first. |
| `lastAppliedAt` | When decisions were last taken over from an answer. |
| `decisions` | How many decisions this process holds. |
| `truncated` | `true` when more visitors must verify than the cache holds, so some are not asked. |
| `dropped` | Activity that was thrown away because a buffer was full. |
| `uncertainBatches` | Reports that were given up without a usable answer, or that the service could not confirm. Their counts may or may not have arrived. |
| `configRevision` | The revision of the site's settings this process last took. See [Protection settings](policy.md#seeing-what-is-in-force). |
| `policyStatus` | What became of the `policy` in your code: `{ revision, state }`, where `state` is `applied`, `stale` or `conflict` and `revision` is the policy revision in force for the site. `null` without a policy, or while the service has not said. See [Changing the policy](policy.md#changing-the-policy). |
| `rulesRevision` | The revision of the bot lists this process holds. `null` until the first sync brought them. |
| `pageReports` | Counts of what became of the pages this process sent under the current settings: `pending`, `received`, `partial`, `missing` and `invalid`, and `dropped` for pages and summaries there was no room to report. A page stays `pending` for the `graceSeconds` of [`missingReports`](policy.md#missing-reports), 180 by default, unless everything arrives sooner. For finding faults only: these numbers enforce nothing. |

The dashboard shows whether a server is syncing and the result of your page test. It does not
show these numbers.

## Limits to know about

- Enforcement lags by a few seconds. It does not cap the exact number of pages served.
- No captcha and no bot check stops every script, and a person can be asked by mistake.
- The clocks of your servers and of the service should agree within a few seconds.
