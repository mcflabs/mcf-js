"use strict";

// The configuration the service gives this library with every sync: how long decisions may be
// used without hearing from the service, how often to sync, what pages may report of how they
// are used, whether a visitor could solve a captcha now, and what a fixed check (lib/checks.js)
// does when it matches. It carries a revision, which goes up when the site's settings change in
// the dashboard.
//
// It is kept in memory only. A new process starts with the defaults below and asks at once.
// While the service is not heard from, the defaults apply again: nothing is collected, and the
// sync returns to its default pace. A value the website set in its own code stays in force
// throughout.
//
// One thing outlasts an outage: a site whose owner turned Make Captcha Fun off stays off until
// the service says otherwise. An outage must not turn anything back on.

const DEFAULT_FRESH_FOR_MS = 30000;
const DEFAULT_SYNC_EVERY_MS = 5000;
const MIN_MS = 1000;
const MAX_FRESH_FOR_MS = 10 * 60 * 1000;
const MAX_SYNC_EVERY_MS = 5 * 60 * 1000;
const MAX_CHECKS = 500;
const NO_FIXED = Object.freeze({ action: "captcha", checks: new Set(), searchAccess: false });
const FLAGS = ["enabled", "captchaAvailable", "behaviourCollection", "events", "replay", "browserSigns"];

function isTime(value, max) {
  return Number.isSafeInteger(value) && value >= MIN_MS && value <= max;
}

// The configuration in a sync answer, or null when it cannot be used. Every field of the
// version is there in every answer, so one that is missing makes the whole of it unusable.
function read(config) {
  if (!config || typeof config !== "object") return null;
  if (FLAGS.some(function (name) { return typeof config[name] !== "boolean"; })) return null;
  // The one flag for both says what the two say.
  if (config.behaviourCollection !== (config.events || config.replay)) return null;
  if (!Number.isSafeInteger(config.revision) || config.revision < 0) return null;
  if (!isTime(config.freshForMs, MAX_FRESH_FOR_MS) || !isTime(config.syncEveryMs, MAX_SYNC_EVERY_MS)) return null;
  const fixed = readFixed(config.fixed);
  if (fixed === null) return null;
  return {
    revision: config.revision,
    freshForMs: config.freshForMs,
    syncEveryMs: config.syncEveryMs,
    // The owner's one switch for the whole site.
    enabled: config.enabled,
    captchaAvailable: config.captchaAvailable,
    collect: config.behaviourCollection,
    events: config.events,
    replay: config.replay,
    signs: config.browserSigns,
    fixed: fixed
  };
}

// What the fixed checks do: { action, checks, searchAccess }, or null when it cannot be read. A
// check this library does not know is kept: it is the bot lists that say what matches it.
function readFixed(fixed) {
  if (!fixed || typeof fixed !== "object" || !["captcha", "refuse"].includes(fixed.action) ||
      typeof fixed.searchAccess !== "boolean" || !Array.isArray(fixed.checks) || fixed.checks.length > MAX_CHECKS ||
      !fixed.checks.every(function (id) { return typeof id === "string" && id !== ""; })) return null;
  return { action: fixed.action, checks: new Set(fixed.checks), searchAccess: fixed.searchAccess };
}

// local: { freshForMs, syncEveryMs } as the website's own code set them, null for one it left out.
function createSettings(local) {
  // The newest configuration the service gave, whole: what read() answered.
  let held = null;
  let heardAt = 0;
  // False from a sync that failed until the next answer that is taken.
  let current = false;

  function freshForMs() {
    return local.freshForMs || (held ? held.freshForMs : DEFAULT_FRESH_FOR_MS);
  }

  function isFresh(now) {
    return current && now - heardAt < freshForMs();
  }

  // Whether a configuration may replace the held one: not when it is an older revision than
  // the one in use. The same revision confirms it for another period.
  function accepts(next, now) {
    return !isFresh(now) || next.revision >= held.revision;
  }

  // next: what read() answered. It replaces the held configuration as a whole. Answers whether
  // it was taken.
  function apply(next, now) {
    if (!accepts(next, now)) return false;
    held = next;
    heardAt = now;
    current = true;
    return true;
  }

  // Whether something may be asked of pages. Never true on the strength of an old answer: a
  // page may only report while the service is being heard from.
  function allowed(name) {
    return function (now) { return isFresh(now) && held.enabled && held[name]; };
  }

  return {
    accepts: accepts,
    apply: apply,
    // A sync failed: what is held is no longer in force. Only the owner's switch is still read.
    invalidate: function () { current = false; },
    isFresh: isFresh,
    freshForMs: freshForMs,
    syncEveryMs: function (now) {
      return local.syncEveryMs || (isFresh(now) ? held.syncEveryMs : DEFAULT_SYNC_EVERY_MS);
    },
    // The owner turned Make Captcha Fun off for this site: the newest configuration says so,
    // however long ago it came. False before the first answer, when nothing is known yet.
    off: function () { return held !== null && !held.enabled; },
    // Whether a visitor who is stopped now could solve a captcha and go on. While it is false
    // nobody may be stopped.
    captchaAvailable: allowed("captchaAvailable"),
    // Whether pages may report how they are used at all, and which of the two it is: what
    // happened on the page, and a replay of it.
    collect: allowed("collect"),
    events: allowed("events"),
    replay: allowed("replay"),
    // Whether pages may report what they see of the browser itself.
    signs: allowed("signs"),
    // The fixed checks in force. None while the service is not heard from, so an outage on
    // its side never turns visitors away.
    fixed: function (now) { return isFresh(now) && held.enabled ? held.fixed : NO_FIXED; },
    revision: function () { return held ? held.revision : null; }
  };
}

module.exports = { read, createSettings };
