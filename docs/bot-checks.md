# Bot checks

A bot check is a clear sign that a request comes from a bot or from a browser under automation.
A match acts at once: the visitor is shown a captcha or refused, as the site's owner chose. No
count has to be reached first.

The checks, what a match does and how long it lasts are set in your code, under `fixed` in the
[`policy` option](policy.md#bot-checks). Every check is on at the start and can be turned off by
itself, by its [id](#check-ids):

```js
policy: { revision: 1, fixed: { action: "captcha", checks: { link_preview: false, monitoring: false } } }
```

The dashboard shows which checks are on and how often each one matched.

## What your server checks

These are judged by the library from the request alone, before your code runs. So they hold for
the first request and for a client that never runs a script.

| Sign | What is looked at |
|---|---|
| A declared name | The `User-Agent` names a known bot, agent, HTTP client or automated browser (`Googlebot`, `GPTBot`, `curl`, `HeadlessChrome`, `Cursor/…`). The case of the letters makes no difference: `CURL/8.7` is `curl`, and `gptbot` is `GPTBot`. |
| A name that says it is a bot | The `User-Agent` holds a product name that is in none of the lists and ends in `bot`, `crawler`, `spider` or `scraper` (`ExampleBot/1.0`, `my-crawler/2.3`). See [below](#bots-that-are-in-no-list). |
| A signed request | The request says it is a signed agent (Web Bot Auth): it has a `Signature-Agent` header, or a signature whose `Signature-Input` carries the tag `web-bot-auth`. The signature is checked against the signer's public key. A request that is signed for another purpose, without that header and that tag, is not a match. |
| An operator's address | The request's network address is in a range an operator publishes for its bots or agents. |

The names, ranges and keys, and the rule for a name that says it is a bot, are lists that the
service keeps and hands to the library with the sync. They are replaced when they change, without
a new release of this library.

The address is the one [`clientIp`](options.md#the-visitors-address) gives. Behind a proxy it must
be the visitor's real address, or no crawler can be verified.

A `User-Agent` is read up to its first 1,024 characters. Browsers and bots send a few hundred, so
this only keeps a client that sends a very long one from costing your server time.

## Bots that are in no list

Most bots are in nobody's list, and most of them still say what they are. The check
**Self-declared bot or crawler** (`self_declared_bot`) matches such a name. It is one check among the
others, on at the start, and can be turned off by itself.

- **What matches.** A product name ending in `bot`, `crawler`, `spider` or `scraper` that stands
  as a name of its own: with a version (`examplebot/1.0`), written apart (`ExampleBot`,
  `acme_bot`), at the very start of the `User-Agent` (`Acme Web Crawler`), or first after
  `(compatible;`.
- **What does not.** Text that only holds the letters: a phone whose maker is called `CUBOT`, the
  word `robot` or `Roboto` somewhere in the text, an ordinary browser.
- **Listed names stay with their own check.** `Googlebot` is a search crawler and `GPTBot` an AI
  crawler. Neither is ever counted as a self-declared bot as well, so turning the AI crawlers'
  check off lets `GPTBot` through.
- **Never verified.** Nothing can confirm a name that is in no list. Such a request never earns
  the exception for [verified search crawlers](#verified-search-crawlers), whatever it calls
  itself and wherever it comes from.

## When a request matches several checks

One request can match more than one check: a `User-Agent` that names an AI crawler and a headless
browser, a signed request that also names an HTTP client.

- **Every check is judged by itself.** The request is restricted when any check it matches is on.
  Turning one check off never hides another that is on.
- **One restriction.** However many checks match, the visitor meets one captcha or one refusal.
- **Each check is counted once.** The dashboard counts the request once under every check it
  matched that is on.
- **The most telling match names it.** A name that says whose bot it is comes before a signature,
  that before an operator's address, that before a name that only says which tool (`curl`,
  `HeadlessChrome`), and that before a name that only says it is a bot.
- **One name is one match.** A name in the `User-Agent` that its operator's address range or
  signature confirms is one match, marked as verified, not two.

## Signed agents

A request that says it is a signed agent matches the check **Signed agent request**, whether its
signature can be confirmed or not. When the signature is confirmed, the request is that signer's
agent too:

- **A verified signature names the agent.** The request then also counts under the check of the
  agent that signed it, for example the one for cloud agents, as if its `User-Agent` had named it.
  Most signed agents send an ordinary browser's `User-Agent`, so the signature is the only thing
  that names them.
- **Each of the two checks applies by itself.** With the check for signed requests off and the
  agent's own check on, a verified agent still gets the action you chose, and the other way round.
  With both on it is one restriction, counted once, under the agent's own check. With both off the
  request is served.
- **A claim is not a verified agent.** A request that names a signer without a signature, or with
  one that is not that signer's, is too old or was made for another website, is a signed request
  and nothing more. It is counted as not verified and never under the signer's own check.
- **Verified does not mean allowed.** A verified agent meets the checks like any other match. The
  one exception is for [verified search crawlers](#verified-search-crawlers), and it is theirs
  alone: an agent's signature never earns it.
- **A key counts in its own time.** Signers replace their keys now and then. Your servers take
  the new ones with a sync, without a new release of this library. A key must be valid both when
  the signature says it was made and when the request arrives, give or take a minute for clocks
  that differ. A signature made with a key that has since ended is not verified, whatever date it
  carries.
- **Made for your website.** A signature counts only when it was made for your site's own origin,
  the one you gave as [`siteOrigin`](options.md#the-site-origin). The `Host` header of the request
  makes no difference: a signature made for another website is not verified here, also when the
  request carries that website's name, and one made for yours is verified behind a proxy that
  changes the header.

### What a verified signature does not tell you

- **A site that answers under a second name.** If your site also answers under a host name that
  is not the one in `siteOrigin` (`example.com` beside `www.example.com`) and does not redirect, an
  agent that visits it under that name signs for that name and is not verified. It still matches
  **Signed agent request**. The same holds while `siteOrigin` is not the address your visitors use.
- **A signature can be used again.** A signed request can be sent a second time while its
  signature lasts, from another address, and for another page or method unless the signer covered
  those. The library keeps no record of the signatures it has seen. Whoever does that gains
  nothing by it: a verified signature lets nobody through, it only says which agent is being
  restricted.

## What the page checks

Some signs only show inside the browser: the browser's own automation flag, the bindings that
Playwright, Puppeteer or Selenium leave in a page, the mark an AI agent shows while it controls a
tab. The [page script](page-script.md) reports these to the service, which judges them and tells
your servers. From then on the restriction belongs to the session: it holds on every one of your
servers, and nothing done in the page afterwards takes it away. Only pages your server sent through
the library report them ([A page and its reports](how-it-works.md#a-page-and-its-reports)).

## Check ids

The names to use under `fixed.checks`:

| Kind | Ids |
|---|---|
| Declared bots | `search_crawler`, `ai_crawler`, `ai_assistant`, `cloud_agent`, `signed_agent`, `ai_desktop_app`, `ai_coding_tool`, `http_client`, `seo_audit`, `monitoring`, `link_preview`, `service_fetcher`, `self_declared_bot` |
| Browser automation | `webdriver`, `headless_browser`, `playwright`, `puppeteer`, `selenium`, `automation_binding`, `automated_browser`, `sequentum`, `hidden_tab_input` |
| Agent products | `claude_acting`, `claude_chrome`, `chatgpt_acting`, `cursor_browser`, `codex_browser`, `comet`, `grok_bot`, `instinct`, `cloudflare_browser_run`, `browser_use`, `stagehand`, `skyvern`, `fellou` |

A name that is not in this list stops your server at start.

## What a match does

| `fixed.action` | What happens |
|---|---|
| `"captcha"` (the start value) | The request is refused with status 403 and `MCF-Verification: required`, like any other requirement, and the captcha is shown. After it is solved the visitor carries on, and the bot checks do not ask that session again for `clearanceSeconds` (24 hours at the start). A request that came without a session is given none: the session starts when a browser shows the captcha, and it is not counted as a new session of its network address. So what a bot check stops uses up none of the [new sessions](policy.md) an address may start, which the people behind that address share. Such a session is good for what it was started for only: sent with a request that no check matches, before its captcha is solved or after that has run out, it is replaced by an ordinary session, which is counted. |
| `"refuse"` | The request is refused with status 403 and `MCF-Verification: refused`. There is no captcha. A browser gets a short page that says the site does not accept automated visits and that a person should use an ordinary browser; anything else gets `{"error":"mcf_access_refused"}`. For a session, the refusal stands for `refusalSeconds` (1 hour at the start). It is counted from when the service hears of the match: at once for a sign that shows inside the browser, and with your server's next sync, a few seconds later, for a sign in a request. Nothing a visitor does makes it longer, and it stays when the sign is gone. It starts again when a new policy changes what a match does. When it is over, a sign in a request starts a new refusal with the next request that shows it. A sign that shows inside the browser counts once per page: it starts a new refusal on a newly loaded page, or after it went and came back on the same page, not by still being there. |

The times are kept by the service. A browser cannot lengthen a clearance or shorten a refusal.

The checks apply to the requests the library [covers](options.md#which-requests-are-covered):
reads, unless you set `protect`.

## Verified search crawlers

A search crawler that proves who it is may read your public pages whatever the checks say, also
when the same request matches another check as well. This is on at the start; `searchAccess: false`
under `fixed` turns it off. With it off, the checks that are on apply to the crawler as to anyone.

- **Which crawlers.** Search and AI-search indexing crawlers whose operator publishes the address
  ranges they come from: Google, Bing, Apple, DuckDuckGo, OpenAI's search crawler and Perplexity's.
  Crawlers that collect pages for AI training, and agents acting for a person, are not among them.
- **Verified.** The name in the `User-Agent` must come with an address inside that operator's
  published ranges. A name alone earns nothing: a request that only claims to be a search crawler
  is treated like any other declared bot, and so is a crawler that is in no list. A signature does
  not earn it either: only the address does.
- **Public reads only.** The request must be a `GET` or `HEAD`, and not from a logged-in account
  ([`accountId`](options.md#accounts)). Anything else is judged like any other request.

A crawler that is let through gets no session, meets no limit and is counted by name only.

## When the service cannot be reached

Like everything else in this library, the bot checks stop while the service cannot be reached or
says that it cannot offer a captcha: nobody is asked and nobody is refused, also when `action` is
`"refuse"`.

A process that has just started has no lists yet. It holds its first requests until the first sync
has brought them, for at most 3 seconds, so the checks apply from the first request on
([When a server starts](how-it-works.md#when-a-server-starts)).
