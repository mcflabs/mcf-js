"use strict";

// What the library itself sends to a browser: the refusal, and the status the page script asks
// for.

const STATUS_PATH = "/_mcf/status";
// Where a page says, once, what its script managed to send (lib/pages.js).
const SUMMARY_PATH = "/_mcf/summary";
// A refused summary no longer than this is read to its end, so the connection can be used again.
const MAX_UNREAD_BYTES = 2048;

// Without it a phone lays the page out some 980 pixels wide and shrinks it to fit, and the
// captcha with it.
const VIEWPORT = '<meta name="viewport" content="width=device-width, initial-scale=1">';

// What the visitor is told and what they can do about it. It names no check and no time: this
// page is the same for every refusal, and how long one stands is not known here.
const REFUSED_PAGE = "<!doctype html>\n" +
  '<html lang="en"><head><meta charset="utf-8">' + VIEWPORT + "<title>Access refused</title>\n" +
  "<style>body{font:16px/1.5 system-ui,-apple-system,sans-serif;max-width:34em;margin:12vh auto 0;padding:0 1.25em;" +
  "color:#1a1a1a;background:#fff}h1{font-size:1.4em;margin:0 0 .6em}p{margin:0 0 .8em}" +
  "@media (prefers-color-scheme:dark){body{color:#eee;background:#111}}</style></head>\n" +
  "<body><h1>Access refused</h1>\n" +
  "<p>This website does not accept automated visits, and this visit was recognised as one: " +
  "it came from a bot, a script, or a browser that software is controlling.</p>\n" +
  "<p>If you are visiting yourself, open this page in an ordinary web browser that no tool " +
  "or AI assistant is controlling.</p>\n" +
  "</body></html>\n";

// how is "reload" or "back": what the page script does once the visitor has verified.
function buildVerificationPage(serviceUrl, siteKey, how) {
  // Shown when the page script cannot be loaded (our service is down, or the browser blocks it),
  // so the visitor is not left on a page that does nothing. Within the freshness time of the
  // decisions, trying again gets the real page.
  const wayOut = how === "reload"
    ? '<a href="">Try again</a>'
    : '<a href="javascript:history.back()">Go back</a>';
  return "<!doctype html>\n" +
    '<html lang="en"><head><meta charset="utf-8">' + VIEWPORT + "<title>Quick check</title></head>\n" +
    "<body><p>One quick check before you continue…</p>\n" +
    "<noscript><p>Please turn on JavaScript to continue.</p></noscript>\n" +
    '<p id="mcf-failed" hidden>The check could not be loaded. ' + wayOut + "</p>\n" +
    '<script src="' + serviceUrl + '/mcf.js" data-site="' + siteKey + '" data-verify="' + how + '"' +
    " onerror=\"document.getElementById('mcf-failed').hidden=false\"></script>\n" +
    "</body></html>\n";
}

function createAnswers(serviceUrl, siteKey) {
  const reloadPage = buildVerificationPage(serviceUrl, siteKey, "reload");
  const backPage = buildVerificationPage(serviceUrl, siteKey, "back");

  function refuse(req, res) {
    res.statusCode = 403;
    // A stored copy of a refusal would be shown again after the visitor has verified.
    res.setHeader("Cache-Control", "no-store");
    // Background reads can ask for HTML too. Every refusal must be recognisable by mcf.fetch.
    res.setHeader("MCF-Verification", "required");

    // A browser opening a page can show the captcha there. Anything else (a fetch, an image) gets
    // a structured refusal. Accept chooses only the format, never the enforcement decision.
    const accept = req.headers.accept || "";
    if (accept.includes("text/html")) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      // Only a read is safe to send again. After a refused form post the visitor goes back to
      // the form instead.
      const isRead = req.method === "GET" || req.method === "HEAD";
      res.end(isRead ? reloadPage : backPage);
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end('{"error":"mcf_verification_required"}');
  }

  // The site's owner chose to refuse what a fixed check matched. There is no captcha to offer.
  function refuseAccess(req, res) {
    res.statusCode = 403;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("MCF-Verification", "refused");
    const accept = req.headers.accept || "";
    if (accept.includes("text/html")) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(REFUSED_PAGE);
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end('{"error":"mcf_access_refused"}');
  }

  function sendStatus(res, status) {
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    res.end(JSON.stringify(status));
  }

  // The answer to a page's summary: a status and nothing else. Nobody reads more than that.
  function sendSummary(req, res, status) {
    // The browser went away, or something else of the website (a timeout) answered already.
    if (res.headersSent || res.destroyed) return;
    res.statusCode = status;
    res.setHeader("Cache-Control", "no-store");
    // The rest of a body that is too long, too slow or of no stated length is not waited for:
    // the connection, or on HTTP/2 the one stream, ends with this answer.
    const length = req.headers["content-length"];
    if (!req.complete && (status === 413 || status === 408 || length === undefined || !(Number(length) <= MAX_UNREAD_BYTES))) {
      if (req.httpVersionMajor < 2) res.setHeader("Connection", "close");
      // The stream's own event: the response of HTTP/2 says "finish" only once the stream is closed.
      else if (req.stream) req.stream.once("finish", function () { req.stream.close(); });
    }
    res.end();
  }

  return { refuse: refuse, refuseAccess: refuseAccess, sendStatus: sendStatus, sendSummary: sendSummary };
}

module.exports = { STATUS_PATH, SUMMARY_PATH, createAnswers };
