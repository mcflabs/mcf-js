# Privacy on your site

What your visitors' browsers and your server send to Make Captcha Fun, what you can control, and
what to tell your visitors. Our own notice is at
[makecaptchafun.com/privacy.html](https://makecaptchafun.com/privacy.html).

This page describes the software. It is not legal advice. Whether you need consent, which legal basis
applies and what your agreement with us must say depend on you and your visitors, so settle those
before you turn the service on for the public.

## What to tell your visitors

While Make Captcha Fun is on for your site, it collects:

- **Visit counts and full IP addresses**: pages served and requests refused per session or account,
  and pages and new sessions per address and hour. An account id is scrambled with your secret before
  it leaves your server.
- **Bot checks**: which check a request matched, and what a page can see of its browser and device,
  such as automation flags, languages, time zone, screen size and graphics renderer.
- **How pages are used**: pointer movement, clicks, scrolling, focus, and the timing of key presses
  and edits.
- **A masked replay** of the visit, which you can watch in the dashboard.
- **Page diagnostics**: whether the reports a page was expected to send arrived. Kept for a day. If you
  set [`missingReports`](policy.md#missing-reports) to `"captcha"`, a visitor whose pages repeatedly report
  nothing is asked for one. This can concern visitors who block scripts.
- **Captcha rounds**: the controls and their timing, with the IP address, browser name, language and
  screen.

A page that stays open can go on sending browser signs, use and replay for
[up to 12 hours](how-it-works.md#a-page-and-its-reports) after your server sent it.

Name the [cookies and the session storage entry](how-it-works.md#cookies) too. `mcf_vid` is used to compare behaviour across sites
that use the service. Global Privacy Control and Do Not Track turn off that cookie only.

## What masking does and does not hide

The page script replaces text with stars before it sends a replay. It never records which letters are
typed.

- The stars keep the length of words and of ordinary field values.
- Layout, styles, element ids, names and classes, and the addresses of images and style files stay.
  Do not put personal data in those.
- Fields are left out completely when they are `type="password"`, or have an `autocomplete` of
  `current-password`, `new-password`, `one-time-code` or a card value such as `cc-number`. Mark your
  sensitive fields that way. A field without the mark is treated as an ordinary one.
- Canvas content and frames from other sites are not recorded.

Leave more out with attributes in your page:

| Attribute | Effect |
|---|---|
| `data-mcf-block` | The element is not recorded in the replay; its place stays empty. |
| `data-mcf-ignore` | Input in the element is not recorded. |
| `data-mcf-mask` | Text in the element always stays masked, also an approved label. |

`data-mcf-block` and `data-mcf-ignore` on the page script's own tag take a CSS selector instead:

```html
<script src="https://app.makecaptchafun.com/mcf.js" data-site="site_..."
  data-mcf-block=".customer-photo, #account-summary"></script>
```

Watch a replay of your own most sensitive pages before you go live.

## What you can switch

- **Everything.** [Turn Make Captcha Fun off](policy.md#turning-make-captcha-fun-off) in the dashboard.
  Counting, checks, captchas and reports stop. What was stored stays, and the script file is still
  requested until you remove its tag.
- **Some pages.** Leave a page out of [`protect`](options.md#which-requests-are-covered) and it is
  neither counted nor refused, and it sends no reports. Take the script tag off that page as well if
  the browser should not contact the service there.
- **How pages are used, and replays**, each by itself: `behaviourCollection: false` and
  `sessionReplay: false` in your [policy](policy.md#all-settings). Browser signs are still reported while a
  bot check needs them.
- **Each bot check**, by itself, also in your policy. This changes what restricts a visitor. Turning one
  off does not by itself stop browser signs from being reported.

A site that was stored with one of the two kinds of collection off keeps it off until a policy says
`true`.

## How long it is kept

Activity, addresses, reports and replays have no automatic end date. Deleting the site in the
dashboard removes them. Page diagnostics go after a day; if they led to a captcha, its reason
and those page ids can stay with the activity. After a deletion two things remain: captcha rounds, which are
kept to tune the scoring, and backups made earlier. There is no tool to find or delete one visitor's
records; ask us when you receive such a request.
