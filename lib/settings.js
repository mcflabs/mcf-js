"use strict";

// The configuration the service gives this library with every sync: how long decisions may be
// used without hearing from the service, how often to sync, and whether pages may report how
// they are used. It carries a revision, which goes up when the site's settings change in the
// dashboard.
//
// It is kept in memory only. A new process starts with the defaults below and asks at once.
// While the service is not heard from, the defaults apply again: nothing is collected, and the
// sync returns to its default pace. A value the website set in its own code stays in force
// throughout.

const DEFAULT_FRESH_FOR_MS = 30000;
const DEFAULT_SYNC_EVERY_MS = 5000;
const MIN_MS = 1000;
const MAX_FRESH_FOR_MS = 10 * 60 * 1000;
const MAX_SYNC_EVERY_MS = 5 * 60 * 1000;

function given(value) {
  return value !== undefined && value !== null;
}

function isTime(value, max) {
  return Number.isSafeInteger(value) && value >= MIN_MS && value <= max;
}

// The configuration in a sync answer, or null when it cannot be used. A service that names no
// revision or times is read with the defaults for them.
function read(config) {
  if (!config || typeof config !== "object" || typeof config.behaviourCollection !== "boolean") return null;
  if (given(config.revision) && !(Number.isSafeInteger(config.revision) && config.revision >= 0)) return null;
  if (given(config.freshForMs) && !isTime(config.freshForMs, MAX_FRESH_FOR_MS)) return null;
  if (given(config.syncEveryMs) && !isTime(config.syncEveryMs, MAX_SYNC_EVERY_MS)) return null;
  return {
    revision: given(config.revision) ? config.revision : null,
    freshForMs: given(config.freshForMs) ? config.freshForMs : DEFAULT_FRESH_FOR_MS,
    syncEveryMs: given(config.syncEveryMs) ? config.syncEveryMs : DEFAULT_SYNC_EVERY_MS,
    collect: config.behaviourCollection
  };
}

// local: { freshForMs, syncEveryMs } as the website's own code set them, null for one it left out.
function createSettings(local) {
  // The newest configuration the service gave, whole: { revision, freshForMs, syncEveryMs, collect }.
  let held = null;
  let heardAt = 0;

  function freshForMs() {
    return local.freshForMs || (held ? held.freshForMs : DEFAULT_FRESH_FOR_MS);
  }

  function isFresh(now) {
    return held !== null && now - heardAt < freshForMs();
  }

  // next: what read() answered. It replaces the held configuration as a whole. An older
  // revision than the one in use is left aside; the same revision confirms it for another
  // period. Answers whether it was taken.
  function apply(next, now) {
    if (isFresh(now) && held.revision !== null && next.revision !== null && next.revision < held.revision) {
      return false;
    }
    held = next;
    heardAt = now;
    return true;
  }

  return {
    apply: apply,
    isFresh: isFresh,
    freshForMs: freshForMs,
    syncEveryMs: function (now) {
      return local.syncEveryMs || (isFresh(now) ? held.syncEveryMs : DEFAULT_SYNC_EVERY_MS);
    },
    // Never true on the strength of an old answer: a page may only report while the service
    // is being heard from.
    collect: function (now) { return isFresh(now) && held.collect; },
    revision: function () { return held ? held.revision : null; }
  };
}

module.exports = { read, createSettings };
