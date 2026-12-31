"use strict";

// The one background call to the service: it hands over what was counted and brings back the
// decisions. It runs on a timer and never while a request is handled, so no visitor waits for
// it. The one exception is the start of a process: until the service has answered once there
// is nothing to judge a request by, so the first covered requests are held for that answer
// (index.js), and never longer than startupWaitMs after the process was made.

const crypto = require("crypto");
const { sign } = require("./signing");
const { read: readSettings } = require("./settings");
const protocol = require("./protocol");

const TIMEOUT_MS = 4000;
const MAX_TRIES = 3;
// A report older than this is given up, even with a very long sync interval.
const MAX_REPORT_AGE_MS = 30 * 60 * 1000;
// After a sync that failed, the wait before the next one doubles each time, up to this.
const MAX_BACKOFF_MS = 60 * 1000;
// While requests are held for the first answer, a sync that failed is tried again this soon.
const STARTUP_RETRY_MS = 500;
// Of the served pages and of the pages' own summaries, each, in one report.
const MAX_PAGES = 200;
// Of each, held here between reports: one report that is to be said again, and one of new ones
// behind it. More are not taken from the buffer, which has its own limit and counts what it
// has no room for. So nothing is lost here.
const MAX_HELD_PAGES = 2 * MAX_PAGES;

// What the service may name as its reason for refusing a sync, and is told apart here.
const NAMED_REFUSALS = ["unsupported_protocol", "bad_policy"];

// options: { siteKey, secret, reportUrl, siteOrigin, startupWaitMs, policy }. policy is what
// readPolicy answered (policy.js); null or left out, none is sent.
function createSync(options, buffer, cache, settings, checks) {
  const policy = options.policy || null;
  // Tells the processes of one website apart.
  const instance = "i_" + crypto.randomBytes(8).toString("hex");

  // The report that is on its way: { batch, activity, ips, setup, pages, … }. It is sent again
  // under the same batch id, with the same counts, until it has been answered, so it is counted
  // once only.
  let report = null;
  // What was taken from the buffer and did not fit into that report. It is the next one.
  let rest = null;
  // Page facts for the next reports, the next to go first. They are not counts, so those the
  // service did not take are simply said again. They go to the end of the line, so facts that
  // fail time after time do not hold up the others.
  let held = { pages: [], summaries: [] };
  // What was wrong with the last sync, or null: "unreachable", "refused",
  // "unsupported_protocol", "bad_policy" or "bad_answer".
  let problem = null;
  // What the service's last answer said became of the policy, or null when it said nothing that
  // could be used. While the service cannot be reached, its last word stands.
  let policyStatus = null;
  let tries = 0;
  let running = false;
  // Syncs in a row that failed or brought an answer that could not be used.
  let failures = 0;
  let lastSyncAt = 0;
  let uncertainBatches = 0;

  // The start of this process.
  //   heard  an answer that could be used has been taken, at least once
  //   over   the wait for that first answer has ended: it came, or startupWaitMs went by
  // The time is counted from here, not from a request, so once it is over nobody waits again.
  //
  // "Heard" asks for everything a request is judged by. With a bot check on, that includes the
  // bot lists: an answer that brings the settings without lists the process can read leaves the
  // request checks with nothing to match, so the wait goes on, to its limit, for an answer
  // that has them.
  let heard = false;
  let over = false;
  // Where the bot lists stand (health):
  //   "waiting"     no usable answer yet
  //   "ready"       lists are held, and the newest that came could be read
  //   "missing"     none are held, and the service's answer brought none
  //   "unreadable"  the lists the service sent last could not be read; older ones, when
  //                 there are any, stay in use
  let rulesState = "waiting";
  let endWait = null;
  const started = new Promise(function (resolve) { endWait = resolve; });
  function stopWaiting() {
    over = true;
    endWait();
  }
  if (options.startupWaitMs > 0) setTimeout(stopWaiting, options.startupWaitMs).unref();
  else stopWaiting();

  // Whether the service would still take a page fact: not one of earlier settings, and none
  // while the site is off. A revision only goes up.
  function isCurrent(item) {
    return !settings.off() && !(item.revision < settings.revision());
  }

  function roomFor(name) {
    return Math.max(0, MAX_HELD_PAGES - held[name].length);
  }

  function nextReport() {
    // A site that is turned off reports nothing about its visitors. Whatever was noted before
    // this process learned of the switch is dropped here, unsent.
    if (settings.off()) {
      buffer.take();
      rest = null;
      held = { pages: [], summaries: [] };
      return { startedAt: Date.now(), batch: null, activity: [], ips: [], matches: [], crawlers: [], setup: [], pages: [], summaries: [] };
    }
    // While a rest is waiting, new counts go on collecting in the buffer, which has its limits.
    held = { pages: held.pages.filter(isCurrent), summaries: held.summaries.filter(isCurrent) };
    const taken = rest || buffer.take({ pages: roomFor("pages"), summaries: roomFor("summaries") });
    held.pages.push(...taken.pages);
    held.summaries.push(...taken.summaries);
    const packed = protocol.pack({
      ...taken,
      pages: held.pages.splice(0, MAX_PAGES),
      summaries: held.summaries.splice(0, MAX_PAGES)
    });
    rest = packed.rest;
    if (rest !== null) {
      // What waits of these waits in one place only.
      held.pages.unshift(...rest.pages);
      held.summaries.unshift(...rest.summaries);
      rest = { ...rest, pages: [], summaries: [] };
    }
    const lists = packed.fits;
    // The batch id is what keeps counts from being added twice. Page test notes, pages and
    // their summaries are not counts, so a report that holds nothing else needs no batch.
    const empty = lists.activity.length === 0 && lists.ips.length === 0 &&
      lists.matches.length === 0 && lists.crawlers.length === 0;
    return {
      startedAt: Date.now(),
      batch: empty ? null : "b_" + crypto.randomBytes(8).toString("hex"),
      activity: lists.activity,
      ips: lists.ips,
      matches: lists.matches,
      crawlers: lists.crawlers,
      setup: lists.setup,
      pages: lists.pages,
      summaries: lists.summaries
    };
  }

  async function send() {
    const now = Date.now();
    // The settings may have changed since the last try. The batch id stands for the counts
    // only, so page facts may be left out under it.
    report.pages = report.pages.filter(isCurrent);
    report.summaries = report.summaries.filter(isCurrent);
    const bodyText = JSON.stringify({
      // The version this report is written in, and those an answer can be read in.
      protocol: protocol.VERSION,
      accepts: [protocol.VERSION],
      instance: instance,
      // The address this server was configured with, for the owner's page test.
      origin: options.siteOrigin,
      // The revision of the site's settings this process last took, or null before the first.
      configRevision: settings.revision(),
      // The settings the website keeps in its own code. They go with every report, also while
      // the site is off, and are small beside the room protocol.js leaves for the lists.
      ...(policy !== null ? { policy: policy } : {}),
      // What this process's copy of the decisions was made under, as the service named it.
      epoch: cache.epoch(),
      setup: report.setup,
      batch: report.batch,
      cursor: cache.cursorForSync(now),
      prefix: cache.prefix(),
      activity: report.activity,
      ips: report.ips,
      // What the fixed checks matched, and the verified search crawlers that were let through.
      matches: report.matches,
      crawlers: report.crawlers,
      // The pages that were served, and what pages said of their own reporting.
      pages: report.pages,
      summaries: report.summaries,
      // The revision of the lists this process holds, so the service sends them only when
      // they are not the current ones.
      rulesRevision: checks.revision(),
      dropped: buffer.dropped(),
      uncertainBatches,
      cache: { size: cache.size(), truncated: cache.isTruncated(),
        fresh: cache.isFresh(now), appliedAt: cache.appliedAt() }
    });

    // The signature is over the exact text. That is why it is sent as a text inside the JSON and
    // not as plain JSON.
    const response = await fetch(options.reportUrl + "/v1/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        site: options.siteKey,
        body: bodyText,
        signature: sign("sync." + bodyText, options.secret)
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (response.status !== 200) {
      const refusal = await response.json().catch(function () { return null; });
      const error = new Error("The service refused the sync");
      error.problem = refusal !== null && NAMED_REFUSALS.includes(refusal.error) ? refusal.error : "refused";
      throw error;
    }
    // A body that breaks off is a failed call and throws here. One that came whole and is no
    // JSON is an answer that cannot be used, like any other of the wrong shape.
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch (error) {
      return null;
    }
  }

  // Takes the bot lists of an answer. Lists that cannot be read, however they are broken, leave
  // the older ones in use.
  function takeRules(rules) {
    try {
      return checks.apply(rules);
    } catch (error) {
      return false;
    }
  }

  function retrySetupNotes() {
    for (const note of report.setup) buffer.noteSetup(note.check, note.session, note.stage);
  }

  function retryPages() {
    held.pages.push(...report.pages);
    held.summaries.push(...report.summaries);
  }

  function abandonReport() {
    // A missing acknowledgement is not proof that all counts were lost.
    if (report.batch !== null) uncertainBatches += 1;
    // Page test notes are facts, not counts: saying one twice changes nothing. So they go into
    // the next report instead of being given up, and an owner's finished test is not lost to
    // one bad sync. The buffer keeps only a few of them. The same goes for pages.
    retrySetupNotes();
    retryPages();
    report = null;
  }

  async function syncOnce() {
    if (running) return;
    running = true;
    let succeeded = false;
    if (report !== null && Date.now() - report.startedAt >= MAX_REPORT_AGE_MS) abandonReport();
    if (report === null) {
      report = nextReport();
      tries = 0;
    }
    try {
      let answer = null;
      try {
        answer = await send();
      } catch (error) {
        // The service cannot be asked, so it cannot be asked for a captcha either. What it
        // decided earlier is put aside at once and not only when its time is over: a visitor
        // who is stopped now might have no way to go on.
        cache.invalidate();
        settings.invalidate();
        problem = error.problem || "unreachable";
        if (problem === "bad_policy") policyStatus = null;
        throw error;
      }
      // Transport success and valid decision application are different health signals.
      lastSyncAt = Date.now();
      policyStatus = null;
      problem = protocol.problemWith(answer, report.batch, policy);
      if (problem !== null) {
        // The service is there, and what it said cannot be read. What it decided last stays
        // in use for its time, and nothing of this answer is taken.
        cache.missed();
        throw new Error("The answer of the service cannot be used: " + problem);
      }
      const batch = answer.batch;
      // The configuration and the decisions of one answer are taken together or not at all.
      const next = readSettings(answer.config);
      const usable = next !== null && settings.accepts(next, lastSyncAt) && cache.apply(answer, lastSyncAt);
      if (usable) {
        settings.apply(next, lastSyncAt);
        // The settings of the answer are in force whatever became of the policy.
        if (policy !== null) policyStatus = protocol.readPolicyStatus(answer.policyStatus, policy.revision);
        // Nobody is stopped while no captcha can be solved. Enforcement then starts again
        // from a whole new copy, so every answer until that is over asks for one.
        if (!next.captchaAvailable) cache.missed();
        // The service leaves the lists out when this process already holds its revision.
        if (answer.rules !== undefined && answer.rules !== null) {
          rulesState = takeRules(answer.rules) ? "ready" : "unreadable";
        } else {
          rulesState = checks.revision() === null ? "missing" : "ready";
        }
        // Only now, with the settings and the lists in place, are held requests let go. A
        // site with no bot check on, or one that is turned off, needs no lists for that.
        const needsLists = !settings.off() && settings.fixed(lastSyncAt).checks.size > 0;
        if (!heard && (!needsLists || checks.revision() !== null)) {
          heard = true;
          stopWaiting();
        }
        // After the settings of the same answer, because it speaks of pages made under those.
        buffer.pageReports(protocol.readPageReports(answer.pageReports), settings.revision());
      } else {
        problem = "bad_answer";
        cache.missed();
      }
      if (batch.status === "processing") throw new Error("Batch is still processing");
      // Some of the counts may be in and some not, so they are not sent again.
      if (batch.status === "uncertain") uncertainBatches += 1;
      if (answer.setupRecorded === false) retrySetupNotes();
      if (answer.pagesRecorded === false) retryPages();
      report = null;
      succeeded = usable;
    } catch (error) {
      tries += 1;
      if (tries >= MAX_TRIES) abandonReport();
    } finally {
      running = false;
      // The tries made while requests are held count as one failure, so they do not lengthen
      // the waits that follow.
      failures = succeeded ? 0 : over ? failures + 1 : 1;
    }
  }

  // How long to wait for the next sync. After a failure the wait doubles each time up to a
  // limit, and a random part keeps many processes from all asking at the same moment. The
  // first success brings the usual pace back.
  function nextDelay() {
    const usual = settings.syncEveryMs(Date.now());
    // Requests are being held for the first answer, or for the lists it did not bring: ask
    // again while the answer can still reach them.
    if (!over && !heard) return Math.min(usual, STARTUP_RETRY_MS);
    if (failures === 0) return usual;
    const longest = Math.max(usual, Math.min(MAX_BACKOFF_MS, usual * 2 ** Math.min(failures, 10)));
    return longest / 2 + Math.random() * longest / 2;
  }

  // One sync at a time, each started by the timer: a visitor's request never starts one, not
  // even one that is held at the start.
  async function turn() {
    await syncOnce();
    // unref() lets the server stop even while the timer is waiting.
    setTimeout(turn, nextDelay()).unref();
  }
  // Once at start, so a new process does not wait a whole turn for its first decisions.
  turn();

  return {
    lastSyncAt: function () { return lastSyncAt; },
    uncertainBatches: function () { return uncertainBatches; },
    problem: function () { return problem; },
    policyStatus: function () { return policyStatus === null ? null : { ...policyStatus }; },
    // "waiting": covered requests are held for the first answer. "ready": the service has
    // answered with everything a request is judged by. "timed_out": the wait ended before
    // that, and requests are served with what is held: nothing in an outage, or the decisions
    // without the request checks when only the bot lists are missing (rules says which). It
    // becomes "ready" with the first sync that completes it.
    startup: function () { return heard ? "ready" : over ? "timed_out" : "waiting"; },
    rules: function () { return rulesState; },
    // Resolves when the wait is over, whichever way it ended.
    started: started
  };
}

module.exports = { createSync };
