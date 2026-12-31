"use strict";

const { signToken, readToken } = require("./lib/signing");
const { readIdentity, mintIdentity, readReceipt, fixedRequirementId, accountKey } = require("./lib/identity");
const { cleanIp, ipGroup } = require("./lib/ip");
const { createDecisionCache } = require("./lib/decisions");
const { createActivityBuffer } = require("./lib/activity");
const { createSync } = require("./lib/sync");
const { createSettings } = require("./lib/settings");
const { readPolicy } = require("./lib/policy");
const { createChecks, inForce } = require("./lib/checks");
const { readOrigin } = require("./lib/origin");
const { STATUS_PATH, SUMMARY_PATH, createAnswers } = require("./lib/answers");
const { createPages } = require("./lib/pages");
const setup = require("./lib/setup");

const REQUIRED_OPTIONS = ["siteKey", "secret", "serviceUrl"];
const TICKET_SECONDS = 600;
const MAX_REQUIREMENTS = 8;
// How long the first covered requests of a new process may wait for the first sync answer.
const DEFAULT_STARTUP_WAIT_MS = 3000;
const MAX_STARTUP_WAIT_MS = 30000;

// Reads are what a collector takes. Writes are left alone unless the website asks for them, so
// MCF never gets in the way of an order or a payment by surprise.
function protectReads(req) {
  return req.method === "GET" || req.method === "HEAD";
}

// Judged from the answer this server gave, not from what the visitor asked for: a collector
// chooses its own request headers.
function countPages(req, res) {
  if (req.method === "HEAD" || res.statusCode < 200 || res.statusCode > 299) {
    return false;
  }
  const type = String(res.getHeader("content-type") || "");
  return type.startsWith("text/html") || type.startsWith("application/json");
}

function socketAddress(req) {
  return req.socket ? req.socket.remoteAddress : null;
}

function pickFunction(value, fallback) {
  return typeof value === "function" ? value : fallback;
}

// A time the website set in its own code, or null when it left it to the service.
function pickNumber(value) {
  return Number.isFinite(value) && value > 0 ? value : null;
}

// startupWaitMs as the website set it, or the default when it left it out. 0 means: never hold
// a request. A wrong value stops the server at start, like any other wrong option.
function pickStartupWait(value) {
  if (value === undefined || value === null) return DEFAULT_STARTUP_WAIT_MS;
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_STARTUP_WAIT_MS) {
    throw new Error('make-captcha-fun-js: the option "startupWaitMs" must be a whole number of milliseconds from 0 to ' + MAX_STARTUP_WAIT_MS);
  }
  return value;
}

function mcf(options) {
  for (const name of REQUIRED_OPTIONS) {
    if (!options || typeof options[name] !== "string" || options[name] === "") {
      throw new Error('make-captcha-fun-js: the option "' + name + '" is required');
    }
  }
  const { siteKey, secret, serviceUrl } = options;

  // serviceUrl is the address the visitor's browser uses. This server may reach the service at
  // another address (inside Docker, for example), which reportUrl then names.
  let reportUrl = serviceUrl;
  if (typeof options.reportUrl === "string" && options.reportUrl !== "") {
    reportUrl = options.reportUrl;
  }

  const protect = pickFunction(options.protect, protectReads);
  const countResponse = pickFunction(options.countResponse, countPages);
  const accountId = pickFunction(options.accountId, null);
  const clientIp = pickFunction(options.clientIp, socketAddress);

  const siteOrigin = readOrigin(options.siteOrigin);
  if (siteOrigin === null) throw new Error("MCF siteOrigin must be an HTTP(S) origin, such as https://www.example.com, without a path");
  const startupWaitMs = pickStartupWait(options.startupWaitMs);
  const policy = readPolicy(options.policy);
  const site = { siteKey: siteKey, secret: secret, siteOrigin: siteOrigin };
  const answers = createAnswers(serviceUrl, siteKey);
  const settings = createSettings({
    freshForMs: pickNumber(options.freshForMs), syncEveryMs: pickNumber(options.syncEveryMs)
  });
  const cache = createDecisionCache(settings.freshForMs);
  const buffer = createActivityBuffer(function (item) {
    return !settings.off() && item.revision === settings.revision();
  });
  const pages = createPages(site, settings, buffer);
  // A signed agent's signature counts only when it was made for this website's own origin.
  const checks = createChecks({ origin: siteOrigin });
  const sync = createSync({
    siteKey: siteKey,
    secret: secret,
    reportUrl: reportUrl,
    siteOrigin: siteOrigin,
    startupWaitMs: startupWaitMs,
    policy: policy
  }, buffer, cache, settings, checks);

  // Whether anybody may be refused at all. Not on old decisions, and not while the service says
  // that its captcha cannot be played: a visitor would be stopped with no way to go on. It
  // covers every restriction, also one that offers no captcha, and the owner's page test.
  function enforcing(now) {
    return cache.isFresh(now) && settings.captchaAvailable(now);
  }

  function secureFor(req) {
    return options.secureCookies === true || Boolean(req.socket && req.socket.encrypted);
  }

  // Everything known about who sent a request. session is null when it has no valid identity.
  // probe is the owner's page test this browser is in (lib/setup.js), for almost everyone null.
  function identify(req, nowSeconds) {
    const session = readIdentity(req.headers.cookie, siteKey, secret, nowSeconds);

    let account = null;
    if (accountId) {
      const id = accountId(req);
      if (typeof id === "string" && id !== "") {
        account = accountKey(id, secret);
      }
    }

    const receipt = session ? readReceipt(req.headers.cookie, siteKey, secret, session.id, nowSeconds)
      : { reqs: [], fixedUntil: 0 };
    return {
      session: session,
      account: account,
      ip: cleanIp(clientIp(req)),
      solved: receipt.reqs,
      // Until when (in seconds) a solved captcha keeps the fixed checks from asking again, or 0.
      fixedUntil: receipt.fixedUntil,
      probe: session ? setup.readProbe(req.headers.cookie, site, session.id, nowSeconds) : null
    };
  }

  // What the fixed checks say about a request (lib/checks.js). They look at the request
  // itself, so the answer holds for the first request and for a client that runs no script.
  //   found    what the request matched, of the checks that are on for this site: the most
  //            telling match first, empty when none. Several matches are one restriction.
  //   crawler  the name of a verified search crawler reading a public page, or null. Nothing
  //            of MCF applies to it, whatever else the request matched.
  //   refuse   the request is refused, with no captcha
  //   ids      the requirement ids a captcha must answer; empty when none is asked
  //   seen     the ids of the checks it matched, also while nothing is enforced. They are only
  //            reported with the page (lib/pages.js).
  // Nothing matches while the service has not been heard from. While its captcha cannot be
  // played, a crawler is still recognised, and nothing is found, refused or asked.
  function fixedFor(req, visitor, now, nowSeconds) {
    const result = { found: [], crawler: null, refuse: false, ids: [], seen: [] };
    if (!cache.isFresh(now)) return result;
    const policy = settings.fixed(now);
    const matches = checks.judge(req, visitor.ip, secureFor(req), nowSeconds);
    // Only a read by nobody in particular: a verified crawler gets no further than any
    // anonymous visitor would, and never past a write.
    const publicRead = (req.method === "GET" || req.method === "HEAD") && visitor.account === null;
    const crawler = matches.find(function (match) { return match.search; });
    if (crawler !== undefined && policy.searchAccess && publicRead) {
      result.crawler = crawler.name;
      return result;
    }
    // Every match is put to the site's settings by itself, so a check that is off never
    // hides one that is on.
    const found = inForce(matches, policy.checks);
    result.seen = found.map(function (match) { return match.check; });
    if (!enforcing(now)) return result;
    result.found = found;
    // What the service holds against this session: a sign its page reported, or an earlier
    // match. It stands whatever this request looks like.
    const held = visitor.session ? cache.find("f:" + visitor.session.id) : null;
    const standing = held !== null && (held.until === null || held.until > now) ? held : null;
    // The request meets a restriction that already stands against its session. A match is
    // reported as such, so it is counted and starts no second restriction.
    result.held = standing !== null;
    if ((result.found.length > 0 && policy.action === "refuse") || (standing !== null && standing.action === "refuse")) {
      result.refuse = true;
      return result;
    }
    // A solved captcha clears the fixed checks for a while, so the visitor is not asked again
    // for the same thing on the next page.
    if (visitor.session !== null && !(visitor.fixedUntil > nowSeconds)) {
      if (standing !== null) result.ids.push(standing.id);
      if (result.found.length > 0) result.ids.push(fixedRequirementId(visitor.session.id, secret));
    }
    return result;
  }

  // A session that was started to ask a bot check's captcha (answerStatus) was not counted as a
  // new session of its address. So it is a session only for what it was started for: while a
  // check matches the request, and while the captcha it solved keeps the checks from asking.
  // Brought with any other request it counts as no session, and the visitor gets an ordinary
  // one, which is counted. Without this a client could start sessions under a bot's name and
  // use them under a browser's, past the rule about new sessions.
  // The session a match is reported under, or null. Only a session that was counted as a new
  // session of its address is named: one that was started just to ask a captcha costs its
  // client nothing, so nothing lasting is kept for it. Its requests are judged one by one.
  function countedKey(visitor) {
    return visitor.session !== null && !visitor.session.asked ? "s:" + visitor.session.id : null;
  }

  function dropUncounted(visitor, fixed, nowSeconds) {
    if (visitor.session === null || !visitor.session.asked) return;
    if (fixed.found.length > 0 || visitor.fixedUntil > nowSeconds) return;
    visitor.session = null;
    visitor.solved = [];
    visitor.fixedUntil = 0;
    visitor.probe = null;
    // What stood against that session went with it.
    fixed.refuse = false;
    fixed.ids = [];
  }

  // The page test's own requirement while this browser has not verified for it, or null. It is
  // never put into the decision cache: it lives in this one browser's cookie, so no other
  // visitor can meet it and it can never stand in for a real requirement.
  function pendingProbe(visitor) {
    const probe = visitor.probe;
    return probe !== null && !visitor.solved.includes(probe.req) ? probe : null;
  }

  // The requirements that apply to this visitor. Empty while the service has not been heard
  // from or cannot give a captcha, which is how every outage ends in "let everyone through".
  function requirementsFor(visitor, now) {
    const found = [];
    if (!enforcing(now)) {
      return found;
    }
    const forSession = cache.find("s:" + visitor.session.id);
    if (forSession) {
      found.push(forSession);
    }
    if (visitor.account) {
      const forAccount = cache.find(visitor.account);
      if (forAccount) {
        found.push(forAccount);
      }
    } else if (visitor.ip) {
      // The rule about new sessions is for visitors nothing else is known about. Sessions made
      // before the trouble started are left alone, which is what "from" says.
      const episode = cache.find("ip:" + ipGroup(visitor.ip, cache.prefix()));
      if (episode && now < episode.until && (visitor.session.iat + 1) * 1000 > episode.from) {
        found.push(episode);
      }
    }
    return found;
  }

  function notSolved(requirements, solved) {
    return requirements.filter(function (requirement) {
      return !solved.includes(requirement.id);
    });
  }

  // The owner turned Make Captcha Fun off for this site. Nothing of it applies then: no request
  // is judged, counted, held or refused, no cookie is read or set, and pages are told to
  // report nothing. Cookies a browser already has are left alone and not looked at.
  function answerOff(res) {
    answers.sendStatus(res, { required: false, ticket: null, collect: false, signs: false, off: true });
  }

  function answerStatus(req, res) {
    if (settings.off()) {
      answerOff(res);
      return;
    }
    const now = Date.now();
    const nowSeconds = Math.floor(now / 1000);
    const visitor = identify(req, nowSeconds);
    const fixed = fixedFor(req, visitor, now, nowSeconds);
    dropUncounted(visitor, fixed, nowSeconds);
    if (visitor.session === null) {
      // No session is made here for a visitor nothing is asked of: it would be an ordinary
      // session that was never counted as new.
      if (fixed.refuse || fixed.found.length === 0) {
        answers.sendStatus(res, { required: false, ticket: null, collect: false, signs: false, ...(fixed.refuse ? { refused: true } : {}) });
        return;
      }
      // A bot check asks this browser for a captcha, and the request it stopped was given no
      // session (decide). The captcha needs one, so it starts here, where a browser that runs
      // the page script takes the captcha up. It is marked as started for that and is not
      // counted as a new session of its address (dropUncounted).
      const minted = mintIdentity(siteKey, secret, nowSeconds, secureFor(req), true);
      res.appendHeader("Set-Cookie", minted.cookie);
      visitor.session = { id: minted.id, iat: minted.iat, asked: true };
      fixed.ids.push(fixedRequirementId(minted.id, secret));
    }

    const requirements = requirementsFor(visitor, now);
    const open = notSolved(requirements, visitor.solved);
    const fixedOpen = !fixed.refuse && fixed.ids.length > 0;

    // The page test gets a captcha of its own, and only in this order: a page was really
    // refused for it (probe.page), and no real requirement is still open. So one captcha never
    // answers for both, and the test can never clear what a real requirement asks.
    const probe = pendingProbe(visitor);
    const setupPage = req.headers["mcf-setup-page"];
    const matchesPage = visitor.probe !== null && typeof setupPage === "string" &&
      setup.pageDigest(setupPage) === visitor.probe.page && req.headers["mcf-setup-site"] === siteKey;
    const rehearsal = open.length === 0 && !fixedOpen && !fixed.refuse && probe !== null && matchesPage &&
      req.headers["mcf-setup-view"] === "refusal" && enforcing(now);
    const confirmPage = visitor.probe !== null && visitor.probe.page !== null &&
      visitor.solved.includes(visitor.probe.req);
    if (confirmPage && matchesPage && req.headers["mcf-setup-view"] === "layout") {
      buffer.noteSetup(visitor.probe.check, visitor.probe.session, "script");
    }

    // Preserve this session's verified IDs even while login or a network change makes them
    // temporarily inapplicable. Current requirements take priority within the wire-format cap.
    // Only exact IDs are carried: an old receipt never exempts a new threshold crossing.
    const ids = [...new Set([
      ...(rehearsal ? [probe.req] : []),
      ...(fixedOpen ? fixed.ids : []),
      ...requirements.map(requirement => requirement.id), ...visitor.solved
    ])].slice(0, MAX_REQUIREMENTS);
    const data = {
      session: visitor.session.id,
      origin: siteOrigin,
      reqs: ids,
      exp: nowSeconds + TICKET_SECONDS
    };
    // The page this browser asks from, when it proved one. Reports are taken only for a ticket
    // that names it.
    const page = pages.fromRequest(req, visitor.session, nowSeconds);
    if (page !== null) {
      data.pageId = page.pageId;
      data.revision = page.revision;
    }
    // A page that stays open gets its next page token here, shortly before the present one ends.
    // The requests of the owner's page test are about the test and renew nothing.
    const renewed = page !== null && req.headers["mcf-setup-view"] === undefined ? pages.renew(page, now) : null;
    if (rehearsal) {
      // Marks this captcha as the page test's own.
      data.setup = probe.check;
    }
    if (visitor.session.asked) {
      // The session was started only to ask a captcha.
      data.asked = true;
    }
    if (fixedOpen) {
      // This captcha answers a fixed check: its solve clears them for the time the site set.
      data.fixed = true;
    } else if (visitor.fixedUntil > nowSeconds) {
      // A clearance that is still running is carried into the next receipt as it is.
      data.fixedUntil = visitor.fixedUntil;
    }
    answers.sendStatus(res, {
      required: !fixed.refuse && (open.length > 0 || rehearsal || fixedOpen),
      ...(fixed.refuse ? { refused: true } : {}),
      ...(confirmPage ? { confirmSetup: true } : {}),
      ticket: signToken("ticket", siteKey, data, secret),
      // A report that names no page is not taken, so a page that proved none is told to make none.
      collect: page !== null && settings.collect(now),
      signs: page !== null && settings.signs(now),
      ...(page !== null ? { pageId: page.pageId } : {}),
      ...(renewed !== null ? { pageToken: renewed } : {})
    });
  }

  // POST /_mcf/summary: what a page's script managed to send, said once by the page itself. It
  // is passed on with the next sync and decides nothing.
  function answerSummary(req, res) {
    const refused = settings.off() ? 403 : pages.refusal(req);
    if (refused !== 0) {
      answers.sendSummary(req, res, refused);
      return;
    }
    pages.readText(req, function (problem, text) {
      if (problem !== 0) {
        answers.sendSummary(req, res, problem);
        return;
      }
      // A process that has just started does not know the site's revision yet, and a page says
      // this only once. The wait is the bounded one of the start.
      sync.started.then(function () {
        const nowSeconds = Math.floor(Date.now() / 1000);
        const session = readIdentity(req.headers.cookie, siteKey, secret, nowSeconds);
        answers.sendSummary(req, res, pages.take(text, session, nowSeconds));
      });
    });
  }

  // GET /_mcf/setup: the two steps that put the owner's browser into a page test. Each step
  // only checks a signature and sends the browser on, so any server process can answer either.
  function answerSetup(req, res) {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const address = String(req.originalUrl || req.url || "");
    const mark = address.indexOf("?");
    const query = new URLSearchParams(mark === -1 ? "" : address.slice(mark + 1));
    // The links hold short-lived tokens. They stay out of stored copies and Referer headers.
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (settings.off()) {
      // Nothing would be refused, so there is nothing to test, and no session is started.
      setup.sendProblem(res, { problem: "off" }, site);
      return;
    }
    let session = readIdentity(req.headers.cookie, siteKey, secret, nowSeconds);

    if (query.has("grant")) {
      const grant = setup.readGrant(query.get("grant"), site, session, nowSeconds);
      if (grant.problem) {
        setup.sendProblem(res, grant, site);
        return;
      }
      res.appendHeader("Set-Cookie", setup.probeCookie(site, {
        check: grant.check, req: grant.req, session: session.id, exp: grant.exp, target: setup.pageDigest(grant.path), page: null
      }, nowSeconds, secureFor(req)));
      setup.redirect(res, grant.path);
      return;
    }

    const launch = setup.readLaunch(query.get("launch"), site, nowSeconds);
    if (launch.problem) {
      setup.sendProblem(res, launch, site);
      return;
    }
    if (session === null) {
      const minted = mintIdentity(siteKey, secret, nowSeconds, secureFor(req));
      res.appendHeader("Set-Cookie", minted.cookie);
      session = { id: minted.id, iat: minted.iat };
      buffer.countMint(cleanIp(clientIp(req)));
    }
    // This process does not decide which browser owns the test. The browser carries the
    // question to the service and the answer back.
    const ticket = setup.bindTicket(site, launch.check, session.id, nowSeconds);
    setup.redirect(res, serviceUrl + "/v1/setup/bind?site=" + encodeURIComponent(siteKey) +
      "&ticket=" + encodeURIComponent(ticket));
  }

  function handle(req, res, next) {
    const path = String(req.originalUrl || req.url || "").split("?")[0];
    if (path === STATUS_PATH && req.method === "GET") {
      answerStatus(req, res);
      return;
    }
    if (path === SUMMARY_PATH && req.method === "POST") {
      answerSummary(req, res);
      return;
    }
    if (path === setup.SETUP_PATH && req.method === "GET") {
      answerSetup(req, res);
      return;
    }
    // A site that is turned off is not asked what it protects.
    if (settings.off() || protect(req) !== true) {
      next();
      return;
    }
    // A process that has just started has not heard from the service, and could only let
    // everyone through. So its first covered requests wait for the first answer, which brings
    // the decisions, the settings and the bot lists together. The wait is bounded and counted
    // from the start of the process (lib/sync.js): when it ends without an answer, the request
    // is served as in any other outage.
    if (sync.startup() === "waiting") {
      sync.started.then(function () { decide(req, res, next); });
      return;
    }
    decide(req, res, next);
  }

  // Judges one covered request: refuses it, asks for a captcha, or hands it to the website.
  function decide(req, res, next) {
    // The answer a held request waited for may have said that the site is turned off.
    if (settings.off()) {
      next();
      return;
    }
    const now = Date.now();
    const nowSeconds = Math.floor(now / 1000);
    const visitor = identify(req, nowSeconds);
    const fixed = fixedFor(req, visitor, now, nowSeconds);
    dropUncounted(visitor, fixed, nowSeconds);

    if (fixed.crawler !== null) {
      // A verified search crawler reading a public page: it gets no session and meets no
      // limit, and is only counted by name.
      buffer.noteCrawler(fixed.crawler);
      next();
      return;
    }
    if (fixed.refuse) {
      if (fixed.found.length > 0) {
        buffer.noteMatch(countedKey(visitor), fixed.found, "refuse", fixed.held);
      }
      // No session is made for a request that is turned away.
      answers.refuseAccess(req, res);
      return;
    }

    // Whether the browser brought a session that was counted, before one is made for it below.
    const returning = visitor.session !== null && !visitor.session.asked;
    if (visitor.session === null) {
      if (fixed.found.length > 0) {
        // A bot check asks at once, and the request gets no session. A client that keeps no
        // cookies would start one with every request, and each would count against the new
        // sessions its address may start, which the people behind the same address share. The
        // session starts when a browser takes the captcha up (answerStatus). The match is
        // reported without a session, as for a request that is turned away.
        buffer.noteMatch(null, fixed.found, "captcha");
        answers.refuse(req, res);
        return;
      }
      const minted = mintIdentity(siteKey, secret, nowSeconds, secureFor(req));
      res.appendHeader("Set-Cookie", minted.cookie);
      visitor.session = { id: minted.id, iat: minted.iat, asked: false };
      buffer.countMint(visitor.ip);
    }

    const open = notSolved(requirementsFor(visitor, now), visitor.solved);

    // The owner's page test. Its requirement is enforced under the same rule as a real one:
    // only while refusals are enforced at all. A test that passed otherwise would say "it
    // works" about a server that is letting everyone through.
    const probe = pendingProbe(visitor);
    const pageRead = visitor.probe !== null && setup.isPageRead(req) &&
      setup.pageDigest(String(req.originalUrl || req.url || "")) === visitor.probe.target;
    let rehearsal = false;
    if (probe !== null) {
      if (!enforcing(now)) {
        if (pageRead) {
          buffer.noteSetup(probe.check, probe.session, "unenforced");
        }
      } else {
        // It starts with a page: until one was refused, background reads pass, so the page
        // script is never asked for a captcha the status address does not know of yet.
        rehearsal = pageRead;
      }
    }

    if (open.length > 0 || rehearsal || fixed.ids.length > 0) {
      if (fixed.found.length > 0 && fixed.ids.length > 0) {
        // The request brought this session, so the match is reported under it.
        buffer.noteMatch(countedKey(visitor), fixed.found, "captcha", fixed.held);
      }
      for (const requirement of open) {
        // Refusals are reported with the counts. Those under the address rule are not listed:
        // there is one per new session.
        if (!requirement.key.startsWith("ip:")) {
          buffer.countRefused(requirement.key, visitor.ip);
        }
      }
      if (rehearsal && pageRead && probe.page === null) {
        // The first refused page is the one the test must come back to. It is written into
        // the cookie, so every server process knows it at once.
        res.appendHeader("Set-Cookie", setup.probeCookie(site, {
          check: probe.check, req: probe.req, session: probe.session, exp: probe.exp,
          target: probe.target, page: probe.target
        }, nowSeconds, secureFor(req)));
        buffer.noteSetup(probe.check, probe.session, "refused");
      }
      answers.refuse(req, res);
      return;
    }

    // The return: the same page as the one that was refused, now with a receipt for the test's
    // own requirement. The receipt proves the captcha came in between.
    const returned = visitor.probe !== null && visitor.probe.page !== null && pageRead &&
      visitor.solved.includes(visitor.probe.req);

    pages.watch(req, res, { session: visitor.session.id, returning: returning, checks: fixed.seen });

    const subject = visitor.account || "s:" + visitor.session.id;
    res.on("finish", function () {
      if (countResponse(req, res) === true) {
        buffer.countContent(subject, visitor.solved, visitor.ip);
      }
      // "Came back" means the website answered the page, not only that MCF let it through.
      if (returned && res.statusCode >= 200 && res.statusCode < 300 &&
          res.statusCode !== 204 && res.statusCode !== 205 &&
          /^text\/html(?:\s*;|$)/i.test(String(res.getHeader("Content-Type") || ""))) {
        buffer.noteSetup(visitor.probe.check, visitor.probe.session, "resumed");
      }
    });
    next();
  }

  // For the website's own monitoring. While "fresh" or "captchaAvailable" is false, nobody is
  // refused.
  handle.health = function () {
    return {
      // Where this process is with its first sync: "waiting", "ready" or "timed_out".
      startup: sync.startup(),
      // Whether the bot lists the request checks match against are held: "waiting", "ready",
      // "missing" or "unreadable".
      rules: sync.rules(),
      // False once the service has said that the site's owner turned Make Captcha Fun off.
      enabled: !settings.off(),
      lastSyncAt: sync.lastSyncAt(),
      fresh: cache.isFresh(Date.now()),
      captchaAvailable: settings.captchaAvailable(Date.now()),
      decisions: cache.size(),
      truncated: cache.isTruncated(),
      dropped: buffer.dropped(),
      uncertainBatches: sync.uncertainBatches(),
      lastAppliedAt: cache.appliedAt(),
      configRevision: settings.revision(),
      // What became of the option `policy` at the service: { revision, state }, where revision
      // is the policy revision in force there and state is "applied", "stale" (a newer one is
      // in force) or "conflict" (the same revision is in force with other contents). Null
      // without the option, and while the service has not said.
      policyStatus: sync.policyStatus(),
      rulesRevision: checks.revision(),
      // How the pages of this process were reported on, as the service last said: counts only.
      pageReports: buffer.pageCounts()
    };
  };

  return handle;
}

mcf.readToken = readToken;

module.exports = mcf;
