"use strict";

// Which page load a report from a browser belongs to.
//
// A protected page that is answered while the site collects something carries a signed page
// token in its Server-Timing header. Only the page itself can read it there, and the page script
// brings it back twice: in the MCF-Page header of GET /_mcf/status, which binds the ticket to the
// page, and once in POST /_mcf/summary, which says what the script managed to send.
//
// What was expected of the page is noted here, on the server, when the answer is finished. So a
// page that never reports is seen as well. Nothing in this file decides about a visitor.

const crypto = require("crypto");
const { signToken, readToken } = require("./signing");
const { isPageRead } = require("./setup");

const PAGE_SECONDS = 600;
// A page that stays open is given a new token by its own status requests, in the last part of the
// one it holds. The page stays the same: its id and the time it was served go into every token.
const RENEW_SECONDS = 120;
// No token of a page ends later than this after the page was served. The service keeps what it
// knows of a page for 24 hours.
const MAX_PAGE_SECONDS = 12 * 60 * 60;
// The servers of one website do not agree on the time to the second.
const CLOCK_SLACK_SECONDS = 300;
const MAX_TOKEN_LENGTH = 1500;
const MAX_CHECKS = 9;
const MAX_SUMMARY_BYTES = 2048;
const SUMMARY_WAIT_MS = 10000;
const MAX_COUNT = 1000000;
// Pages whose summary was already taken. Beyond this the service still keeps only the first.
const MAX_REMEMBERED = 5000;

const PAGE_ID = /^p_[0-9a-f]{24}$/;
const HTML_TYPE = /^text\/html\s*(?:;|$)/i;
const JSON_TYPE = /^application\/json\s*(?:;|$)/i;
const COUNTS = ["lastBatch", "events", "batches", "retries", "failures"];
const SUMMARY_KEYS = ["pageToken", "version", "started"].concat(COUNTS);
// These speak to a shared cache over the head of Cache-Control. The page is one visitor's own.
const SHARED_CACHE_HEADERS = ["cdn-cache-control", "cloudflare-cdn-cache-control", "surrogate-control"];

// A browser fetching or rendering a page ahead, which the visitor may never open. Sec-Purpose is
// what browsers send now ("prefetch", "prefetch;prerender"); the others are its older forms.
function isSpeculative(req) {
  return ["sec-purpose", "purpose", "x-purpose", "x-moz"].some(function (name) {
    return /\b(?:prefetch|prerender|preview)\b/i.test(String(req.headers[name] || ""));
  });
}

// A browser loading a document, as opposed to a background read of HTML. Browsers say which it
// is; for a client that does not, the Accept header decides.
function isNavigation(req) {
  if (req.method !== "GET" || isSpeculative(req)) return false;
  const dest = req.headers["sec-fetch-dest"];
  if (dest === undefined) return isPageRead(req) && req.headers["x-requested-with"] === undefined;
  if (dest === "document") return true;
  // Inside another website's page the browser holds back the session cookie, so a page framed
  // there could never be matched to its reports.
  return (dest === "iframe" || dest === "frame") &&
    ["same-origin", "same-site"].includes(req.headers["sec-fetch-site"]);
}

// The headers handed to writeHead as [name, value] pairs, or null when they are in no form Node
// takes. Node accepts an object, a flat list, and a list of pairs.
function headerPairs(headers) {
  if (headers === undefined || headers === null) return [];
  if (typeof headers !== "object") return null;
  if (!Array.isArray(headers)) return Object.entries(headers);
  if (headers.every(Array.isArray)) {
    return headers.every(function (pair) { return pair.length === 2; }) ? headers : null;
  }
  if (headers.length % 2 !== 0) return null;
  const pairs = [];
  for (let i = 0; i < headers.length; i += 2) pairs.push([headers[i], headers[i + 1]]);
  return pairs;
}

// Puts the headers handed to writeHead among the others, by Node's own rule: each replaces what
// was set before under its name, and a list may give one name several times.
function applyHeaders(res, headers, pairs) {
  if (!Array.isArray(headers)) {
    for (const [name, value] of pairs) res.setHeader(name, value);
    return;
  }
  for (const [name] of pairs) {
    if (res.hasHeader(name)) res.removeHeader(name);
  }
  for (const [name, value] of pairs) res.appendHeader(name, value);
}

function hasExactly(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every(function (key) { return Object.hasOwn(value, key); });
}

function isSummary(value) {
  return hasExactly(value, SUMMARY_KEYS) && typeof value.pageToken === "string" &&
    value.version === 1 && typeof value.started === "boolean" &&
    COUNTS.every(function (name) {
      return Number.isSafeInteger(value[name]) && value[name] >= 0 && value[name] <= MAX_COUNT;
    });
}

// done(status, text): status is 0 with the text, or the HTTP status that says what is wrong.
// It is not called when the browser went away.
function readText(req, done) {
  // The website's own body parser may have run first. Then the stream is spent, and what the
  // parser made of it is all there is.
  function useParsed() {
    const body = req.body;
    let text = null;
    try {
      if (typeof body === "string") text = body;
      else if (Buffer.isBuffer(body)) text = body.length > MAX_SUMMARY_BYTES ? null : body.toString("utf8");
      else if (body !== null && typeof body === "object") text = JSON.stringify(body);
    } catch (error) {
      // A parser of the website's own can make something that is no JSON.
      text = null;
    }
    if (Buffer.isBuffer(body) && body.length > MAX_SUMMARY_BYTES) done(413);
    else if (typeof text !== "string") done(400);
    else if (Buffer.byteLength(text) > MAX_SUMMARY_BYTES) done(413);
    else done(0, text);
  }
  if (req._body === true || req.readableDidRead || req.readableEnded) {
    useParsed();
    return;
  }
  const chunks = [];
  let size = 0;
  let over = false;
  // A body that trickles in is not waited for without end.
  const deadline = setTimeout(function () { finish(408); }, SUMMARY_WAIT_MS);
  deadline.unref();
  function finish(status, text) {
    if (over) return;
    stop();
    done(status, text);
  }
  function stop() {
    over = true;
    clearTimeout(deadline);
    chunks.length = 0;
  }
  req.on("data", function (chunk) {
    if (over) return;
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_SUMMARY_BYTES) finish(413);
    else chunks.push(bytes);
  });
  req.on("end", function () {
    if (over) return;
    // Some hosts read the body themselves and hand on an empty stream with the result.
    if (size > 0 || req.body === undefined) {
      finish(0, Buffer.concat(chunks).toString("utf8"));
      return;
    }
    stop();
    useParsed();
  });
  req.on("error", stop);
  req.on("close", stop);
}

// site: { siteKey, secret, siteOrigin }.
function createPages(site, settings, buffer) {
  // Page id -> when the last token it could hold ends, in seconds.
  const summarised = new Map();

  function expectedParts(now) {
    const parts = [];
    if (settings.signs(now)) parts.push("signs");
    if (settings.events(now)) parts.push("events");
    if (settings.replay(now)) parts.push("replay");
    return parts;
  }

  // When the page of a token was served, in seconds, or null when the token does not add up. The
  // first token of a page is signed at that time; only a renewed one names it.
  function servedAt(data) {
    if (!Object.hasOwn(data, "issuedAt")) return data.iat;
    return Number.isSafeInteger(data.issuedAt) && data.iat - data.issuedAt >= PAGE_SECONDS - RENEW_SECONDS &&
      data.exp - data.issuedAt <= MAX_PAGE_SECONDS ? data.issuedAt : null;
  }

  // What a page token says, or null when it is not a token of this session, on this origin,
  // under the site's current settings. issuedAt is when the page was served.
  function read(token, session, nowSeconds) {
    if (session === null || typeof token !== "string" || token.length > MAX_TOKEN_LENGTH || settings.off()) return null;
    const data = readToken("page", token, site.siteKey, site.secret);
    if (data === null || data.session !== session.id || data.origin !== site.siteOrigin) return null;
    if (typeof data.pageId !== "string" || !PAGE_ID.test(data.pageId)) return null;
    if (!Number.isSafeInteger(data.iat) || data.exp !== data.iat + PAGE_SECONDS ||
        data.exp <= nowSeconds || data.iat > nowSeconds + CLOCK_SLACK_SECONDS) return null;
    if (!Number.isSafeInteger(data.revision) || data.revision !== settings.revision()) return null;
    const issuedAt = servedAt(data);
    return issuedAt === null ? null : { ...data, issuedAt: issuedAt };
  }

  // The next token for a page whose present one is about to end, or null. page is what
  // fromRequest answered for this same request, so a token that is over, or of another session,
  // origin or revision, is never renewed. While nothing is collected, or the service is not
  // heard from, none is given either. Nothing is noted: the page was expected once, when it was
  // served.
  function renew(page, now) {
    const iat = Math.floor(now / 1000);
    if (page.exp - iat > RENEW_SECONDS || iat + PAGE_SECONDS > page.issuedAt + MAX_PAGE_SECONDS ||
        expectedParts(now).length === 0) return null;
    return signToken("page", site.siteKey, {
      session: page.session, origin: page.origin, pageId: page.pageId,
      iat: iat, exp: iat + PAGE_SECONDS, revision: page.revision, issuedAt: page.issuedAt
    }, site.secret);
  }

  // The page a status request comes from, or null. Without one the status works as it always
  // does, only its ticket names no page.
  function fromRequest(req, session, nowSeconds) {
    const from = req.headers["sec-fetch-site"];
    if (from !== undefined && from !== "same-origin") return null;
    return read(req.headers["mcf-page"], session, nowSeconds);
  }

  // Puts a page token into the headers of an answer that is about to be written. Answers what is
  // expected of the page, or null for an answer that gets no token.
  function issue(statusCode, res, visit) {
    // A page of its own, whole and new: not an empty answer, a part, or a download.
    if (statusCode < 200 || statusCode > 299 || [204, 205, 206].includes(statusCode) ||
        !HTML_TYPE.test(String(res.getHeader("content-type") || "")) ||
        /^\s*attachment/i.test(String(res.getHeader("content-disposition") || ""))) return null;
    const now = Date.now();
    const revision = settings.revision();
    const expected = Number.isSafeInteger(revision) ? expectedParts(now) : [];
    if (expected.length === 0) return null;

    const issuedAt = Math.floor(now / 1000);
    const pageId = "p_" + crypto.randomBytes(12).toString("hex");
    const token = signToken("page", site.siteKey, {
      session: visit.session, origin: site.siteOrigin, pageId: pageId,
      iat: issuedAt, exp: issuedAt + PAGE_SECONDS, revision: revision
    }, site.secret);
    res.setHeader("Server-Timing", [].concat(res.getHeader("server-timing") || [], 'mcf;desc="' + token + '"').join(", "));
    // The token belongs to one load of the page: a stored copy would hand it out again.
    res.setHeader("Cache-Control", "private, no-store");
    for (const name of SHARED_CACHE_HEADERS) res.removeHeader(name);
    return {
      session: visit.session, pageId: pageId, issuedAt: issuedAt, revision: revision, expected: expected,
      returning: visit.returning, checks: [...new Set(visit.checks)].slice(0, MAX_CHECKS)
    };
  }

  // Watches the answer to one request MCF let through. The token goes into the headers at the
  // moment they are written, because only then is it known what the website answers. Every way
  // of answering (end, write, pipe, flushHeaders) passes through writeHead.
  //
  // Headers handed to writeHead itself can be ones Node writes out without keeping them. Then
  // res.getHeader knows nothing of them afterwards, and countResponse, the library's own or the
  // website's, would not see what kind of answer it was. So for every answer they are set first.
  // visit: { session, returning, checks }.
  function watch(req, res, visit) {
    if (res.headersSent) return;
    const navigation = isNavigation(req);
    const writeHead = res.writeHead;
    let issued = null;

    res.writeHead = function (statusCode, ...rest) {
      // The reason text may be left out, and then the headers may stand in its place.
      const reason = typeof rest[0] === "string" ? [rest[0]] : [];
      const headers = reason.length > 0 ? rest[1] : rest[1] ?? rest[0];
      const pairs = headerPairs(headers);
      if (issued !== null || res.headersSent || pairs === null) return writeHead.call(this, statusCode, ...rest);

      const touched = new Set(["server-timing", "cache-control"].concat(SHARED_CACHE_HEADERS,
        pairs.map(function (pair) { return String(pair[0]).toLowerCase(); })));
      const before = [...touched].map(function (name) { return [name, res.getHeader(name)]; });
      try {
        applyHeaders(res, headers, pairs);
        const page = navigation ? issue(statusCode, res, visit) : null;
        const answer = writeHead.call(this, statusCode, ...reason);
        issued = page;
        return answer;
      } catch (error) {
        // The website gave a header Node refuses. Its error page must carry neither this token
        // nor the headers of the answer that failed.
        if (!res.headersSent) {
          for (const [name, value] of before) {
            if (value !== undefined) res.setHeader(name, value);
            else if (name !== "" && res.hasHeader(name)) res.removeHeader(name);
          }
        }
        throw error;
      }
    };

    res.on("finish", function () {
      if (issued !== null) buffer.notePage(issued);
    });
  }

  // What can be said about a summary before its body is read: 0, or the HTTP status that
  // refuses it. The Origin header is one a page cannot forge, and a browser sends it with
  // every POST.
  function refusal(req) {
    const from = req.headers["sec-fetch-site"];
    if (req.headers.origin !== site.siteOrigin || (from !== undefined && from !== "same-origin")) return 403;
    if (!JSON_TYPE.test(String(req.headers["content-type"] || ""))) return 415;
    if (String(req.headers["content-encoding"] || "identity").toLowerCase() !== "identity") return 415;
    return Number(req.headers["content-length"] || 0) > MAX_SUMMARY_BYTES ? 413 : 0;
  }

  // Takes one summary as text. Answers the HTTP status.
  function take(text, session, nowSeconds) {
    let summary = null;
    try {
      summary = JSON.parse(text);
    } catch (error) {
      return 400;
    }
    if (!isSummary(summary)) return 400;
    const page = read(summary.pageToken, session, nowSeconds);
    if (page === null) return 403;
    // The first summary of a page is the one that counts. Another is thanked for and ignored.
    if (summarised.has(page.pageId)) return 204;
    const taken = buffer.noteSummary({
      session: page.session, pageId: page.pageId, issuedAt: page.issuedAt, revision: page.revision,
      version: 1, started: summary.started, lastBatch: summary.lastBatch, events: summary.events,
      batches: summary.batches, retries: summary.retries, failures: summary.failures
    });
    if (!taken) return 503;
    if (summarised.size >= MAX_REMEMBERED) {
      for (const [pageId, exp] of summarised) {
        if (exp <= nowSeconds) summarised.delete(pageId);
      }
      if (summarised.size >= MAX_REMEMBERED) summarised.delete(summarised.keys().next().value);
    }
    summarised.set(page.pageId, page.issuedAt + MAX_PAGE_SECONDS);
    return 204;
  }

  return { watch: watch, fromRequest: fromRequest, renew: renew, refusal: refusal, readText: readText, take: take };
}

module.exports = { createPages };
