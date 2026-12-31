"use strict";

// The local copy of the service's decisions: who must verify. A request is judged from this copy
// alone, so it never waits for the service.

const { cleanIp, ipGroup } = require("./ip");
const MAX_ENTRIES = 5000;
// A change that was missed would stay missed for ever. A whole new copy now and then heals it.
const SNAPSHOT_EVERY_MS = 5 * 60 * 1000;

function isSessionKey(key) {
  return key.startsWith("s:") || key.startsWith("f:");
}

function isValidDecision(decision, prefix) {
  if (!decision || typeof decision !== "object" ||
      typeof decision.id !== "string" || !/^r_[0-9a-f]{24}$/.test(decision.id) ||
      typeof decision.key !== "string" || typeof decision.active !== "boolean") return false;
  // A session a fixed check matched: what to do about it. A refusal always has an end, and a
  // captcha waits to be solved, so it never has one.
  if (/^f:s_[0-9a-f]{24}$/.test(decision.key)) {
    if (decision.from !== null) return false;
    if (decision.action === "captcha") return decision.until === null;
    return decision.action === "refuse" && Number.isSafeInteger(decision.until) && decision.until > 0;
  }
  // Everything else asks for a captcha and says no more. One that names an action means
  // something this version does not know. Other fields it does not know are left aside.
  if (decision.action !== undefined) return false;
  if (/^(s:s_[0-9a-f]{24}|a:[0-9a-f]{32})$/.test(decision.key)) {
    return decision.from === null && decision.until === null;
  }
  if (!decision.key.startsWith("ip:")) return false;
  const group = decision.key.slice(3);
  const address = cleanIp(group.split("/")[0]);
  return address !== null && ipGroup(address, prefix) === group &&
    Number.isSafeInteger(decision.from) && decision.from >= 0 &&
    Number.isSafeInteger(decision.until) && decision.until > decision.from;
}

function isValidAnswer(answer) {
  if (!answer || typeof answer !== "object" || answer.ok !== true ||
      !Number.isSafeInteger(answer.cursor) || answer.cursor < 0 ||
      typeof answer.snapshot !== "boolean" || typeof answer.truncated !== "boolean" ||
      !Array.isArray(answer.decisions) || answer.decisions.length > MAX_ENTRIES ||
      !answer.config || typeof answer.config.decisionEpoch !== "string" ||
      !Number.isInteger(answer.config.ipv6Prefix) || answer.config.ipv6Prefix < 1 ||
      answer.config.ipv6Prefix > 128) return false;
  const keys = new Set();
  for (const decision of answer.decisions) {
    if (!isValidDecision(decision, answer.config.ipv6Prefix)) return false;
    if (answer.snapshot && (!decision.active || keys.has(decision.key))) return false;
    keys.add(decision.key);
  }
  return answer.snapshot || !answer.truncated;
}

// Answers false when something had to be left out. Account and address entries stand for many
// requests, so when the cache is full it is a session entry that makes room.
function store(byKey, decision) {
  const entry = { id: decision.id, key: decision.key, from: decision.from, until: decision.until };
  // Only what a fixed check holds against a session says what to do.
  if (decision.key.startsWith("f:")) entry.action = decision.action;
  if (byKey.has(decision.key) || byKey.size < MAX_ENTRIES) {
    byKey.set(decision.key, entry);
    return true;
  }

  // A Map lists its keys in the order they were added, so the first session key is the oldest.
  let oldestSession = null;
  for (const key of byKey.keys()) {
    if (isSessionKey(key)) {
      oldestSession = key;
      break;
    }
  }
  if (oldestSession !== null) {
    byKey.delete(oldestSession);
    byKey.set(decision.key, entry);
  } else if (!isSessionKey(decision.key)) {
    byKey.delete(byKey.keys().next().value);
    byKey.set(decision.key, entry);
  }
  return false;
}

// freshForMs(): how long the copy may be used after the service was last heard from.
function createDecisionCache(freshForMs) {
  let byKey = new Map();
  let appliedAt = 0;
  let snapshotAt = 0;
  let cursor = null;
  let prefix = null;
  let truncated = false;
  // Only a whole copy will do: none is held yet, changes were missed, or a sync failed.
  let needsSnapshot = true;
  // False from a sync that failed until the next whole copy.
  let current = false;
  // The service's own label for what this copy was made under. It is sent back with every
  // sync, so the service can tell when the copy must be replaced as a whole.
  let epoch = null;

  // Not fresh means the service has not been heard from: after a start, or during an outage.
  // Then nobody is refused, so a problem on our side never locks a website's visitors out.
  function isFresh(now) {
    return current && now - appliedAt < freshForMs();
  }

  function find(key) {
    return byKey.get(key) || null;
  }

  // Answers false, and changes nothing, when the answer cannot be used. Only a whole, valid
  // answer may keep the cache fresh.
  function apply(answer, now) {
    if (!isValidAnswer(answer) || (!answer.snapshot && (needsSnapshot || answer.cursor < cursor))) {
      needsSnapshot = true;
      return false;
    }

    if (answer.snapshot === true) {
      const next = new Map();
      let cut = answer.truncated === true;
      for (const decision of answer.decisions) {
        if (!store(next, decision)) {
          cut = true;
        }
      }
      // The keys of address groups depend on the prefix, so the two change together.
      byKey = next;
      prefix = answer.config.ipv6Prefix;
      truncated = cut;
      snapshotAt = now;
    } else {
      if (answer.config.ipv6Prefix !== prefix) {
        // Changes made for another prefix do not fit this cache. A snapshot is asked for instead.
        needsSnapshot = true;
        return false;
      }
      for (const decision of answer.decisions) {
        if (decision.active === true) {
          if (!store(byKey, decision)) {
            truncated = true;
          }
        } else {
          // Only the same requirement is taken away. A late message about an older one must not
          // remove the newer one that now stands for this key.
          const entry = byKey.get(decision.key);
          if (entry && entry.id === decision.id) {
            byKey.delete(decision.key);
          }
        }
      }
    }

    needsSnapshot = false;
    epoch = answer.config.decisionEpoch;
    cursor = answer.cursor;
    appliedAt = now;
    current = true;
    return true;
  }

  // The cursor for the sync that is about to be sent. After a gap the list of changes may have
  // holes, so a snapshot is asked for (null), and from then on nothing less is taken.
  function cursorForSync(now) {
    if (!isFresh(now) || now - snapshotAt >= SNAPSHOT_EVERY_MS) needsSnapshot = true;
    return needsSnapshot ? null : cursor;
  }

  return {
    isFresh: isFresh,
    find: find,
    apply: apply,
    // An answer was not used, so its changes are not in this copy: ask for a whole one.
    missed: function () { needsSnapshot = true; },
    // A sync failed. Nobody is judged by this copy any more, and only a whole new one makes it
    // fresh again: a visitor who solved a captcha meanwhile must not be asked by the old one.
    invalidate: function () {
      current = false;
      needsSnapshot = true;
    },
    cursorForSync: cursorForSync,
    prefix: function () { return prefix; },
    size: function () { return byKey.size; },
    isTruncated: function () { return truncated; },
    epoch: function () { return epoch; },
    appliedAt: function () { return appliedAt; }
  };
}

module.exports = { createDecisionCache };
