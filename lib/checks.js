"use strict";

// The fixed checks of a request: does the request itself say it comes from a bot or an agent?
// These things are looked at, all from the request alone, so the answer is there before the
// first page is served and for a client that never runs a script:
//   - the names in the User-Agent, against a list of known bots and agents;
//   - a name in the User-Agent that is in no list but calls itself a bot or a crawler;
//   - a Web Bot Auth signature (lib/botauth.js);
//   - the network address, against the ranges operators publish for their own bots.
//
// One request can match several checks. All of them are answered, so that a check the site
// turned off never hides another one that is on (inForce below).
//
// The lists are not in this package. The service hands them over with the background sync and
// replaces them when they change, so new bots need no new release of this library.

const net = require("net");
const botauth = require("./botauth");

// One User-Agent text is judged once and remembered.
const MAX_REMEMBERED = 5000;
// A User-Agent is judged on its first characters. Browsers and bots send a few hundred at most,
// so this changes nothing for them, and it keeps the work for one request small whatever a
// client sends.
const MAX_UA_LENGTH = 1024;
const ALPHANUMERIC = /[A-Za-z0-9]/;
// A declaration pattern is followed through one User-Agent no further than this.
const MAX_PLACES = 20;
const NOTHING_SAID = Object.freeze({ names: Object.freeze([]), declared: Object.freeze([]) });
// The check of a request that says it is a signed agent, whoever signed it.
const SIGNED_CHECK = "signed_agent";

function v4Number(ip) {
  return ip.split(".").reduce(function (sum, part) { return sum * 256 + Number(part); }, 0);
}

function v6Number(ip) {
  let text = ip;
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const bytes = tail.split(".").map(Number);
    text = text.slice(0, lastColon + 1) + (bytes[0] * 256 + bytes[1]).toString(16) + ":" + (bytes[2] * 256 + bytes[3]).toString(16);
  }
  const halves = text.split("::");
  const head = halves[0] === "" ? [] : halves[0].split(":");
  const rest = halves.length > 1 && halves[1] !== "" ? halves[1].split(":") : [];
  const parts = head.concat(new Array(8 - head.length - rest.length).fill("0"), rest);
  return parts.reduce(function (sum, part) { return (sum << 16n) + BigInt(parseInt(part, 16)); }, 0n);
}

// Sorted [start, end] spans of a list of address blocks ("192.0.2.0/24") of one IP version, none
// inside or over another, which is what inSpans needs. Null when a block cannot be read.
function spansOf(blocks, v6) {
  const spans = [];
  if (blocks === undefined || blocks === null) return spans;
  if (!Array.isArray(blocks)) return null;
  for (const block of blocks) {
    const [address, bitsText, more] = String(block).split("/");
    const bits = Number(bitsText);
    if (more !== undefined || !/^[0-9]{1,3}$/.test(bitsText) || bits > (v6 ? 128 : 32)) return null;
    if (v6 ? !net.isIPv6(address) || address.includes("%") : !net.isIPv4(address)) return null;
    if (v6) {
      const size = 1n << BigInt(128 - bits);
      const start = (v6Number(address.toLowerCase()) / size) * size;
      spans.push([start, start + size - 1n]);
    } else {
      const size = 2 ** (32 - bits);
      const start = Math.floor(v4Number(address) / size) * size;
      spans.push([start, start + size - 1]);
    }
  }
  spans.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
  const merged = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last === undefined || span[0] > last[1]) merged.push(span);
    else if (span[1] > last[1]) last[1] = span[1];
  }
  return merged;
}

function inSpans(spans, value) {
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (value < spans[middle][0]) high = middle - 1;
    else if (value > spans[middle][1]) low = middle + 1;
    else return true;
  }
  return false;
}

// The part of a User-Agent that is judged, as a text of its own. A plain slice of a long text
// keeps the whole of it in memory for as long as the answer is remembered.
function judgedPart(text) {
  if (text.length <= MAX_UA_LENGTH) return text;
  return Buffer.from(text.slice(0, MAX_UA_LENGTH), "utf16le").toString("utf16le");
}

// The text in lower case, with every character still at its place: a position in one is the
// same position in the other.
function lowerCase(text) {
  const lower = text.toLowerCase();
  if (lower.length === text.length) return lower;
  return text.replace(/[A-Z]+/g, function (letters) { return letters.toLowerCase(); });
}

// A text as the patterns look at it: as it was sent, and in lower case for the patterns that
// ignore the case of letters.
function readable(text) {
  return { text: text, lower: lowerCase(text) };
}

// Where a pattern matches in the User-Agent: [start, end], or null.
// said: the User-Agent, or a part of it, as readable gave it.
function spanOf(pattern, said, rules) {
  if (pattern.mode === "regex") {
    const found = pattern.regex.exec(said.text);
    return found ? [found.index, found.index + found[0].length] : null;
  }
  // A pattern that ignores case holds its text in lower case (readPatterns).
  const ua = pattern.anyCase ? said.lower : said.text;
  const text = pattern.text;
  if (pattern.mode === "exact") return ua === text ? [0, ua.length] : null;
  if (pattern.mode === "prefix") return ua.startsWith(text) ? [0, text.length] : null;
  for (let at = ua.indexOf(text); at !== -1; at = ua.indexOf(text, at + 1)) {
    const before = at === 0 ? null : ua[at - 1];
    const after = at + text.length >= ua.length ? null : ua[at + text.length];
    if (pattern.mode === "word") {
      if (before === null || !ALPHANUMERIC.test(before)) return [at, at + text.length];
      continue;
    }
    if (before !== null && !rules.tokenBefore.includes(before)) continue;
    if (pattern.mode === "versioned" ? after === "/" : after === null || rules.tokenAfter.includes(after)) {
      return [at, at + text.length];
    }
  }
  return null;
}

// Every place a declaration pattern matches in the User-Agent. A regex is followed through the
// whole text, because its first match may be a name the list already knows.
function placesOf(pattern, said, rules) {
  if (pattern.mode !== "regex") {
    const span = spanOf(pattern, said, rules);
    return span ? [span] : [];
  }
  const ua = said.text;
  const places = [];
  pattern.every.lastIndex = 0;
  for (let found = pattern.every.exec(ua); found !== null && places.length < MAX_PLACES; found = pattern.every.exec(ua)) {
    if (found[0] === "") pattern.every.lastIndex += 1;
    else places.push([found.index, found.index + found[0].length]);
  }
  return places;
}

const PATTERN_MODES = new Set(["word", "token", "versioned", "regex", "prefix", "exact"]);

// The patterns of one list entry ([[mode, text], …]), made ready to match with. One that cannot
// be read is left out. A pattern with "i" as its third part ignores the case of letters, so
// "curl", "CURL" and "Curl" are one name. A pattern without it matches as it is written, which
// is how every pattern of a list from before this was added matches.
function readPatterns(list) {
  const patterns = [];
  for (const pattern of Array.isArray(list) ? list : []) {
    if (!Array.isArray(pattern) || !PATTERN_MODES.has(pattern[0]) ||
        typeof pattern[1] !== "string" || !pattern[1].trim() ||
        !(pattern.length === 2 || (pattern.length === 3 && pattern[2] === "i"))) continue;
    const ready = { mode: pattern[0], text: pattern[1], anyCase: pattern[2] === "i", regex: null, every: null };
    if (ready.mode === "regex") {
      try {
        ready.regex = new RegExp(ready.text, ready.anyCase ? "i" : "");
        ready.every = new RegExp(ready.text, ready.anyCase ? "gi" : "g");
      } catch (error) {
        continue;
      }
    } else if (ready.anyCase) {
      ready.text = lowerCase(ready.text);
    }
    patterns.push(ready);
  }
  return patterns;
}

function absentOrList(value) {
  return value === undefined || value === null || Array.isArray(value);
}

function isSeconds(value, max) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max;
}

// How signatures are judged. A time that is no number would compare as neither early nor late,
// and a signature that ended long ago would pass for a current one. Null when it cannot be read.
function readBotAuth(sent) {
  if (sent === undefined || sent === null) return { skewSeconds: 60, maxAgeSeconds: 86400, testKeys: [] };
  if (typeof sent !== "object" || !absentOrList(sent.testKeys)) return null;
  const read = {
    skewSeconds: sent.skewSeconds === undefined ? 60 : sent.skewSeconds,
    maxAgeSeconds: sent.maxAgeSeconds === undefined ? 86400 : sent.maxAgeSeconds,
    testKeys: sent.testKeys || []
  };
  if (!isSeconds(read.skewSeconds, 3600) || !isSeconds(read.maxAgeSeconds, 30 * 86400)) return null;
  return read.testKeys.every(function (key) { return typeof key === "string"; }) ? read : null;
}

// The lists as the service sent them, made ready to match with. Answers null when any part of
// them cannot be read: half a list would take the place of a whole one that worked. A part that
// is not named at all is empty.
function compile(sent) {
  if (!sent || typeof sent.revision !== "string" || !sent.revision.trim() || !Array.isArray(sent.names)) return null;
  const botAuth = readBotAuth(sent.botAuth);
  const signers = botauth.prepare(sent.signers);
  if (botAuth === null || signers === null || !absentOrList(sent.declared) || !absentOrList(sent.ranges)) return null;
  const rules = {
    revision: sent.revision,
    tokenBefore: typeof sent.tokenBefore === "string" ? sent.tokenBefore : "",
    tokenAfter: typeof sent.tokenAfter === "string" ? sent.tokenAfter : "",
    names: [], byId: new Map(), declared: [], ranges: [],
    signers: signers, botAuth: botAuth
  };
  for (const entry of sent.names) {
    if (!entry || typeof entry.id !== "string" || !entry.id.trim() || rules.byId.has(entry.id) ||
        typeof entry.check !== "string" || !entry.check.trim() || !Array.isArray(entry.p)) return null;
    const patterns = readPatterns(entry.p);
    if (patterns.length !== entry.p.length) return null;
    const name = {
      id: entry.id, name: typeof entry.name === "string" ? entry.name : entry.id, check: entry.check,
      generic: entry.generic === true, search: entry.search === true, ranged: entry.ranged === true, patterns: patterns
    };
    rules.byId.set(name.id, name);
    if (patterns.length > 0) rules.names.push(name);
  }
  // Some names are resolved by address or signature alone. The whole registry
  // still needs usable name patterns before it can replace the previous revision.
  if (!rules.names.length) return null;
  // What counts as calling oneself a bot without being in the list of names. Lists from
  // before this was added have none, and then nothing is matched this way.
  for (const entry of sent.declared || []) {
    if (!entry || typeof entry.id !== "string" || typeof entry.check !== "string" || !Array.isArray(entry.p)) return null;
    const patterns = readPatterns(entry.p);
    if (patterns.length !== entry.p.length) return null;
    if (patterns.length > 0) rules.declared.push({ id: entry.id, check: entry.check, patterns: patterns });
  }
  for (const range of sent.ranges || []) {
    if (!range || typeof range.kind !== "string" || !Array.isArray(range.verifies) ||
        !range.verifies.every(function (id) { return typeof id === "string"; })) return null;
    const v4 = spansOf(range.v4, false);
    const v6 = spansOf(range.v6, true);
    if (v4 === null || v6 === null) return null;
    rules.ranges.push({ kind: range.kind, verifies: range.verifies, v4: v4, v6: v6 });
  }
  return rules;
}

// options: { origin }, the website's own origin ("https://www.example.com"). A signed
// request is verified only when its signature was made for that origin. Without it, the
// request's own Host header stands in.
function createChecks(options) {
  const origin = options && typeof options.origin === "string" ? options.origin : null;
  let rules = null;
  // User-Agent text → what it says ({ names, declared }).
  let remembered = new Map();

  // What a User-Agent says about its sender: { names, declared }.
  //   names     every listed name in it. Each entry counts at its longest match, and a match
  //             inside a longer match of another entry is dropped. A name that says whose bot
  //             it is comes before one that only says which tool, and a longer one before a
  //             shorter one.
  //   declared  the list's entries for a name that calls itself a bot and is in no list. Text
  //             a listed name already covers is not looked at again, so one name never counts
  //             under two checks.
  function saidBy(ua) {
    if (remembered.has(ua)) return remembered.get(ua);
    const whole = readable(ua);
    let hits = [];
    for (const entry of rules.names) {
      let best = null;
      for (const pattern of entry.patterns) {
        const span = spanOf(pattern, whole, rules);
        if (span && (best === null || span[1] - span[0] > best[1] - best[0])) best = span;
      }
      if (best) hits.push({ entry: entry, span: best });
    }
    // Whether a listed name already accounts for this place: it matched there, or the same
    // name stands there a second time.
    const listed = hits;
    function accountedFor(place) {
      const part = { text: whole.text.slice(place[0], place[1]), lower: whole.lower.slice(place[0], place[1]) };
      return listed.some(function (hit) {
        return (hit.span[0] < place[1] && place[0] < hit.span[1]) ||
          hit.entry.patterns.some(function (pattern) { return spanOf(pattern, part, rules) !== null; });
      });
    }
    hits = hits.filter(function (hit) {
      return !hits.some(function (other) {
        return other !== hit && other.span[0] <= hit.span[0] && other.span[1] >= hit.span[1] &&
          other.span[1] - other.span[0] > hit.span[1] - hit.span[0];
      });
    });
    hits.sort(function (a, b) {
      if (a.entry.generic !== b.entry.generic) return a.entry.generic ? 1 : -1;
      return (b.span[1] - b.span[0]) - (a.span[1] - a.span[0]);
    });
    const declared = rules.declared.filter(function (entry) {
      return entry.patterns.some(function (pattern) {
        return placesOf(pattern, whole, rules).some(function (place) { return !accountedFor(place); });
      });
    });
    const said = { names: hits.map(function (hit) { return hit.entry; }), declared: declared };
    if (remembered.size >= MAX_REMEMBERED) remembered = new Map();
    remembered.set(ua, said);
    return said;
  }

  // The published range the address is in, or null.
  function rangeOf(ip) {
    if (ip === null) return null;
    const v6 = net.isIPv6(ip);
    const number = v6 ? v6Number(ip) : v4Number(ip);
    for (const range of rules.ranges) {
      if (inSpans(v6 ? range.v6 : range.v4, number)) return range;
    }
    return null;
  }

  // Everything the request says it is: a list of { check, name, verified, search, how }, empty
  // for a request that names nothing.
  //   check     the fixed check the match belongs to
  //   name      the list's id of the bot or agent, or null for a signer that is in no list
  //   verified  its operator's signature or published range confirms the name
  //   search    it is a search crawler that may read public pages, and its operator's
  //             published range confirms it
  //   how       "user-agent", "signature" or "address"
  // The most telling match comes first: a name that says whose bot it is, then a signature,
  // then an operator's address, then a name that only says which tool, then a declaration
  // outside the lists. An address or a signature that confirms a name in the User-Agent makes
  // that match verified. A signature that verified is listed under its signer's own check and
  // as a signed request, so each of the two checks applies by itself; with both on, the one
  // name counts once. Which of the matches count is the site's to say (inForce).
  function judge(req, ip, secure, nowSeconds) {
    if (rules === null) return [];
    const headers = req.headers || {};
    const ua = typeof headers["user-agent"] === "string" ? judgedPart(headers["user-agent"]) : "";
    const said = ua === "" ? NOTHING_SAID : saidBy(ua);
    const range = rangeOf(ip);
    let signed = { state: "none" };
    if (headers["signature-input"] !== undefined || headers["signature-agent"] !== undefined) {
      signed = botauth.verify({
        method: String(req.method || "GET"), host: headers.host, secure: secure, origin: origin,
        target: String(req.originalUrl || req.url || "/"), headers: headers
      }, rules.signers, rules.botAuth, nowSeconds);
    }

    // A search crawler may read public pages only when its operator's published address
    // confirms it. A signature confirms the name and earns nothing more.
    function named(entry) {
      const byAddress = range !== null && range.verifies.includes(entry.id);
      const verified = byAddress || (signed.state === "verified" && signed.name === entry.id);
      return { check: entry.check, name: entry.id, verified: verified, search: entry.search && byAddress, how: "user-agent" };
    }
    const matches = [];
    for (const entry of said.names) {
      if (!entry.generic) matches.push(named(entry));
    }
    // A signature that verified proves whose agent this is, so the request also belongs to
    // that signer's own check, as if the User-Agent had named it. Where the User-Agent did
    // name it, it is that match and no second one; a name that only says which tool is then
    // listed here, before the signed request, because the signature makes it the telling one.
    // A signature that proved nothing names no kind of agent: the request is then a signed
    // request and nothing more. Being verified exempts from nothing, and this match is never
    // a search crawler's.
    const signer = signed.state === "verified" && typeof signed.check === "string" && signed.check !== SIGNED_CHECK ? signed : null;
    const saidSigner = signer === null ? null : said.names.find(function (entry) { return entry.id === signer.name; }) || null;
    const proven = signer !== null && saidSigner === null;
    if (proven) {
      matches.push({ check: signed.check, name: signed.name, verified: true, search: false, how: "signature" });
    } else if (saidSigner !== null && saidSigner.generic) {
      matches.push(named(saidSigner));
    }
    if (signed.state !== "none") {
      matches.push({ check: SIGNED_CHECK, name: signed.name, verified: signed.state === "verified", search: false, how: "signature" });
    }
    // An address an operator publishes for its agents names the agent by itself. Where it
    // confirms a name the User-Agent or the signature gave, it is that match and no second one.
    if (range !== null && range.kind === "agent" && !(proven && range.verifies.includes(signed.name)) &&
        !said.names.some(function (entry) { return range.verifies.includes(entry.id); })) {
      const entry = rules.byId.get(range.verifies[0]);
      if (entry) matches.push({ check: entry.check, name: entry.id, verified: true, search: false, how: "address" });
    }
    for (const entry of said.names) {
      if (entry.generic && entry !== saidSigner) matches.push(named(entry));
    }
    // A declaration is only what the client says of itself: never verified, never a search crawler.
    for (const entry of said.declared) {
      matches.push({ check: entry.check, name: entry.id, verified: false, search: false, how: "user-agent" });
    }
    return matches;
  }

  return {
    // sent: the lists from a sync answer. Answers whether they were taken.
    apply: function (sent) {
      const next = compile(sent);
      if (next === null) return false;
      rules = next;
      remembered = new Map();
      return true;
    },
    revision: function () { return rules === null ? null : rules.revision; },
    judge: judge
  };
}

// The matches that count under a site's settings, in the order judge gave them.
// on: the ids of the checks that are on, as a Set. A match whose check is off is left out and
// hides nothing: the others still count. Each check counts once, under its first match, and
// so does each name: a signature that only repeats the name the User-Agent gave is not a
// second match.
function inForce(matches, on) {
  const kept = [];
  for (const match of matches) {
    if (!on.has(match.check)) continue;
    const repeated = kept.some(function (earlier) {
      return earlier.check === match.check || (match.name !== null && earlier.name === match.name);
    });
    if (!repeated) kept.push(match);
  }
  return kept;
}

module.exports = { createChecks, inForce };
