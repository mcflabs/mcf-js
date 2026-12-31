# The page script

One line in your shared page layout, so that every page has it:

```html
<script src="https://app.makecaptchafun.com/mcf.js" data-site="site_..."></script>
```

`data-site` is your public site key. Your site's page in the dashboard shows the line with your
key filled in.

The script decides nothing. Your own server says whether this visitor must verify; the script
shows the captcha and helps the page carry on afterwards.

## What it does by itself

- **It asks your server whether this visitor must verify**, when a page opens and about every 10
  seconds while the page is visible. The question goes to `/_mcf/status` on your own site, which
  the library answers from memory.
- **It lays the captcha over the page** when the answer is yes. The visitor stays where they are
  and keeps what they typed. After the game the captcha goes away and the page carries on.
- **It finishes a refused page.** A visitor who opens a page while they must verify gets a small
  page from the library instead. The script on that page shows the captcha and then loads the page
  they asked for.
- **It reports what the browser shows of itself**, when the site has [bot checks](bot-checks.md)
  that only a page can see, or collects how pages are used. These are facts about the browser:
  its automation flag, bindings that automation tools leave in a page, marks that AI agent
  products show, and properties such as its platform, screen size and graphics renderer. No page
  text, field value, typed text, cookie or full address is among them. The report goes to the
  service, not to your server.

A request that the site refuses outright has the header `MCF-Verification: refused` and no
captcha to offer. `mcf.fetch` hands such an answer back as it is.

## Background requests

A page that loads data in the background can be refused too. A refusal is always recognisable: it
has status 403 and the header `MCF-Verification: required`. A request that did not ask for HTML
gets this body:

```json
{"error":"mcf_verification_required"}
```

The script puts two helpers on `window.mcf` for this.

### `mcf.fetch(input, init)`

It works like `fetch`. When a read (`GET` or `HEAD`) is refused, it shows the captcha, waits for
the visitor, and sends the read again. You get the second answer.

```js
const response = await mcf.fetch("/api/articles?page=2");
const articles = await response.json();
```

A refused write is never sent again by the script, because only your page knows whether that is
safe. You get the 403 and decide.

### `mcf.verify()`

It returns a promise that resolves with `true` when the visitor may carry on, and with `false`
when they may not or it cannot be told:

| The visit | `mcf.verify()` |
|---|---|
| Nothing is asked of the visitor | `true`, at once |
| The visitor must verify | Shows the captcha and waits. `true` once they are through |
| The site refuses the visit ([bot checks](bot-checks.md) set to refuse) | `false`, at once. There is no captcha |
| A captcha is showing and the site's policy changes to refusal | The captcha is taken away, and `false` |
| Your server could not be asked | `false` |

The answer is a help for your page's code. It decides nothing: your server judges every request
by itself, whatever the page does with this answer.

```js
const response = await fetch("/api/save", { method: "POST", body: form });
if (response.status === 403 && response.headers.get("MCF-Verification") === "required") {
  if (await mcf.verify()) {
    // Send it again, if that is safe for this request.
  }
}
```

## What is handled

| Pattern | Handled |
|---|---|
| Opening a page | Yes. |
| A requirement that arrives while a page is open | Yes. The captcha is laid over the page within about 10 seconds, and what was typed stays. |
| A background read through `mcf.fetch` | Yes. |
| A background request through your own `fetch` or `XMLHttpRequest` | No. You get the 403. Use `mcf.fetch`, or call `mcf.verify()` and send it again. |
| A covered form `POST` that is refused | Partly. The visitor verifies, is sent back to the form, and submits again. |

## What it reports

While Make Captcha Fun is on for the site, and unless your [policy](policy.md#all-settings) turns either
off, the script reports how the page is used:
pointer movement, clicks, key presses and changes to fields, with their timing, and the path of
the page. It also records a masked replay of the visit for you to watch in the dashboard: the
page's structure with its texts masked.

It never sends which letters are typed or what a field holds. Masking keeps the length of words and
the look of the page. [Privacy on your site](privacy.md) lists what it does not hide and how to leave
more out.

These reports, and the ones about the browser, are only taken for a page your server sent through the
library ([A page and its reports](how-it-works.md#a-page-and-its-reports)). A page outside `protect`,
or answered from a cache, shows captchas and reports nothing. A page that stays open can report for
up to 12 hours after it was sent. It stops earlier when it was hidden or asleep for too long, or when the
site's settings change, and reports again once it is loaded again.

Once for each page load, however long the page stays open, the script also tells **your own server** how reporting went: whether it
started, and counts of events, batches, retries and failures. It does so when the page is hidden or
left, or after 30 seconds, whichever comes first. What it says asks nobody to verify and earns a visitor nothing.

Over HTTPS the browser may send the service's [`mcf_vid` cookie](how-it-works.md#cookies)
with these reports. This lets the service compare behavior across participating sites.

When Make Captcha Fun is [turned off](how-it-works.md#when-make-captcha-fun-is-turned-off) for the
site, the script reports nothing and shows no captcha. It still asks your server for the status.

## If the script cannot load

Then no captcha can be shown. A visitor who must verify sees the library's small page with the
line "The check could not be loaded" and a link to try again. Visitors who do not have to verify
notice nothing.

If your site sends a Content-Security-Policy header, allow the service's address for scripts
(`script-src`), for frames (`frame-src`) and for background requests (`connect-src`). `connect-src`
must also allow your own site (`'self'`), where the script asks for the status:

```
Content-Security-Policy: script-src 'self' https://app.makecaptchafun.com; frame-src https://app.makecaptchafun.com; connect-src 'self' https://app.makecaptchafun.com
```

Add what your own pages need. Nothing else is needed for the script, and the script makes the browser write no error or warning to your console.

One further check of the browser is off unless you ask for it, because it starts a worker from a
`blob:` address, which a Content-Security-Policy refuses with an error in the console unless it
allows that. To turn it on, add `data-mcf-worker="on"` to the script's tag and, if your site
sends a policy, allow `blob:` for workers (`worker-src blob:`).

### Trusted Types

The script works on a site that enforces Trusted Types (`require-trusted-types-for 'script'`).
It loads its further scripts through a Trusted Types policy of its own, named `mcf`, which makes
addresses of the service's own scripts and nothing else.

If your policy also lists the Trusted Types policies it allows (`trusted-types ...`), add `mcf`
to that list:

```
Content-Security-Policy: require-trusted-types-for 'script'; trusted-types mcf
```

If `mcf` is not on the list, the browser refuses the policy and says so in the console. On a site
that enforces Trusted Types the script then reports nothing from that page and throws no error
into it; the captcha is still shown when a visitor must verify.

Leave the worker check (`data-mcf-worker="on"`) off on a site that enforces Trusted Types: the
browser refuses the worker there and writes that to the console.
