"use strict";

// The protection settings a website may keep in its own code (the option `policy`). They are
// only read and checked here. The service merges them into the site's settings, field by field,
// and says with every sync what is in force: this library enforces that answer and never the
// policy itself. A field that is left out stays as the service has it.
//
// `revision` is the website's own number for its policy. It goes up with every change, so a
// server that still runs an older deployment cannot undo a newer one.

const MIN_FIXED_SECONDS = 60;
const MAX_FIXED_SECONDS = 30 * 24 * 60 * 60;

// The ids of the service's fixed checks (its modules/checks/catalog.js).
const CHECK_IDS = [
  "search_crawler", "ai_crawler", "ai_assistant", "cloud_agent", "signed_agent", "ai_desktop_app",
  "ai_coding_tool", "http_client", "seo_audit", "monitoring", "link_preview", "service_fetcher",
  "self_declared_bot", "webdriver", "headless_browser", "playwright", "puppeteer", "selenium",
  "automation_binding", "automated_browser", "sequentum", "hidden_tab_input", "claude_acting",
  "claude_chrome", "chatgpt_acting", "cursor_browser", "codex_browser", "comet", "grok_bot",
  "instinct", "cloudflare_browser_run", "browser_use", "stagehand", "skyvern", "fellou"
];

function fail(path, wanted) {
  throw new Error('make-captcha-fun-js: the option "' + path + '" must be ' + wanted);
}

// Each of these makes a reader: a function that answers the value it is given, or throws.
function whole(min, max) {
  return function (value, path) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      fail(path, max === Number.MAX_SAFE_INTEGER ? "a whole number of at least " + min : "a whole number from " + min + " to " + max);
    }
    return value;
  };
}

function oneOf(values) {
  return function (value, path) {
    if (!values.includes(value)) fail(path, values.map(function (item) { return '"' + item + '"'; }).join(" or "));
    return value;
  };
}

function flag(value, path) {
  if (typeof value !== "boolean") fail(path, "true or false");
  return value;
}

function threshold(value, path) {
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0 || value > 100) fail(path, "null or a whole number from 0 to 100");
  return value;
}

// fields: name -> reader. The copy holds the fields that were given, always in the order of
// `fields`, so the same policy is the same text however it was written. It is frozen: a later
// change to the website's own object changes nothing here.
function object(fields) {
  return function (value, path) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) fail(path, "an object");
    const given = Reflect.ownKeys(value);
    for (const name of given) {
      if (typeof name !== "string" || !Object.hasOwn(fields, name)) {
        throw new Error('make-captcha-fun-js: the option "' + path + '" has an unknown field "' + String(name) + '"');
      }
    }
    const copy = {};
    for (const name of Object.keys(fields)) {
      if (given.includes(name)) copy[name] = fields[name](value[name], path + "." + name);
    }
    return Object.freeze(copy);
  };
}

const count = whole(1, Number.MAX_SAFE_INTEGER);
const fixedSeconds = whole(MIN_FIXED_SECONDS, MAX_FIXED_SECONDS);

const readFields = object({
  revision: count,
  requestsPerHour: count,
  requestsPerDay: count,
  newSessionsAllowed: count,
  behaviourCollection: flag,
  sessionReplay: flag,
  humanScoreThreshold: threshold,
  fixed: object({
    action: oneOf(["captcha", "refuse"]),
    clearanceSeconds: fixedSeconds,
    refusalSeconds: fixedSeconds,
    searchAccess: flag,
    checks: object(Object.fromEntries(CHECK_IDS.map(function (id) { return [id, flag]; })))
  }),
  missingReports: object({
    action: oneOf(["monitor", "captcha"]),
    count: whole(2, 1000),
    windowSeconds: whole(1, 3600),
    graceSeconds: whole(60, 3600)
  })
});

// The policy as it is sent, or null when the website gave none. A wrong one stops the server at
// start, like any other wrong option.
function readPolicy(value) {
  if (value === undefined) return null;
  const policy = readFields(value, "policy");
  if (policy.revision === undefined) fail("policy.revision", "a whole number of at least 1");
  return policy;
}

module.exports = { readPolicy };
