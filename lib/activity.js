"use strict";

// What happened on this server and was not reported yet. It only lives in memory and has a fixed
// largest size, so neither a flood nor an outage can make it grow without end.

const MAX_ENTRIES = 5000;
// One owner runs one page test at a time. This only keeps a mistake from growing the list.
const MAX_SETUP_ENTRIES = 20;
const MAX_MATCH_ENTRIES = 2000;
// Pages, and summaries of pages, handed over with one report. What is left waits for the next.
const MAX_PAGES_PER_TAKE = 200;
const MAX_WAITING_PAGES = 2000;
// Pages whose last known state is remembered, so a page that is reported again moves from one
// count to another instead of being counted twice.
const MAX_KNOWN_PAGES = 2000;
const PAGE_STATES = ["pending", "received", "partial", "missing", "invalid"];

// isCurrent(item): whether a page or summary still belongs to the site's present settings. One
// that does not is given up unsent. Left out, every item counts as current.
function createActivityBuffer(isCurrent) {
  // Key: subject key + " " + solved ids. Value: { key, solved, ip, requests, refused }.
  let subjects = new Map();
  // Key: the address. Value: { ip, mints, requests }.
  let ips = new Map();
  // Key: check + " " + session + " " + stage. Value: { check, session, stage }.
  let setup = new Map();
  // Key: session key + action + the check and name of every match of the request. Value:
  // { key, check, name, verified, how, action, n } and, when the request matched more than one
  // check, also: [{ check, name, verified, how }].
  let matches = new Map();
  // Key: the crawler's name. Value: { name, n }: verified search crawlers that were let through.
  let crawlers = new Map();
  // Counts that could not be kept or delivered, since this process started.
  let dropped = 0;
  // Pages that were answered with a page token, and what pages said of themselves
  // (lib/pages.js), oldest first.
  const waiting = { pages: [], summaries: [] };
  // Pages and summaries there was no room for, since this process started. They are no counts
  // of visitors, so they stay out of `dropped`.
  let pagesDropped = 0;
  // The revision of the settings the states below were named under, or null before the first.
  let statesRevision = null;
  // Session and page id -> the state the service last named.
  const known = new Map();
  const states = { pending: 0, received: 0, partial: 0, missing: 0, invalid: 0 };

  function subjectEntry(key, solved, ip) {
    const entryKey = key + " " + solved.join(",");
    let entry = subjects.get(entryKey);
    if (!entry) {
      if (subjects.size >= MAX_ENTRIES) {
        return null;
      }
      entry = { key: key, solved: solved, ip: ip, requests: 0, refused: 0 };
      subjects.set(entryKey, entry);
    }
    entry.ip = ip;
    return entry;
  }

  function ipEntry(ip) {
    if (ip === null) {
      return null;
    }
    let entry = ips.get(ip);
    if (!entry) {
      if (ips.size >= MAX_ENTRIES) {
        return null;
      }
      entry = { ip: ip, mints: 0, requests: 0 };
      ips.set(ip, entry);
    }
    return entry;
  }

  // solved: the requirement ids of the receipt the request carried. They are reported with
  // the count.
  function countContent(key, solved, ip) {
    const subject = subjectEntry(key, solved, ip);
    if (subject) {
      subject.requests += 1;
    } else {
      dropped += 1;
    }
    // The address keeps its own count, so a flood of sessions is still seen per address when
    // there is no room left to list every session.
    const address = ipEntry(ip);
    if (address) {
      address.requests += 1;
    }
  }

  function countRefused(key, ip) {
    const subject = subjectEntry(key, [], ip);
    if (subject) {
      subject.refused += 1;
    }
  }

  function countMint(ip) {
    const address = ipEntry(ip);
    if (address) {
      address.mints += 1;
    } else if (ip !== null) {
      dropped += 1;
    }
  }

  // What happened in the owner's page test (lib/setup.js). It is a fact, not a count: saying it
  // twice changes nothing, so it is kept once per report.
  function noteSetup(check, session, stage) {
    const entryKey = check + " " + session + " " + stage;
    if (setup.has(entryKey) || setup.size < MAX_SETUP_ENTRIES) {
      setup.set(entryKey, { check: check, session: session, stage: stage });
    }
  }

  // The fixed checks matched a request. key: the session's key, or null when the request was
  // refused before it had a session. found: the matches that count for the site (lib/checks.js
  // inForce), at least one. action: what was done.
  // A request is one entry however many checks it matched: it was restricted once. The first
  // match names it, and the others travel with it under "also", so each check is counted once
  // for the request.
  // held: a restriction already stood against the session when the request came. Such requests
  // are an entry of their own, marked `held`: counted, and the start of no new restriction.
  function noteMatch(key, found, action, held) {
    const entryKey = [key, action, held === true ? "held" : ""].concat(found.map(function (match) { return match.check + " " + match.name; })).join(" ");
    let entry = matches.get(entryKey);
    if (!entry) {
      if (matches.size >= MAX_MATCH_ENTRIES) return;
      const first = found[0];
      entry = { key: key, check: first.check, name: first.name, verified: first.verified, how: first.how, action: action, n: 0 };
      if (held === true) entry.held = true;
      if (found.length > 1) {
        entry.also = found.slice(1).map(function (match) {
          return { check: match.check, name: match.name, verified: match.verified, how: match.how };
        });
      }
      matches.set(entryKey, entry);
    }
    entry.n += 1;
  }

  // A verified search crawler read a public page.
  function noteCrawler(name) {
    const entry = crawlers.get(name);
    if (entry) entry.n += 1;
    else if (crawlers.size < MAX_MATCH_ENTRIES) crawlers.set(name, { name: name, n: 1 });
  }

  function giveUpOutdated(name) {
    if (isCurrent) waiting[name] = waiting[name].filter(isCurrent);
  }

  // name: "pages" or "summaries".
  function keep(name, item) {
    // Items of earlier settings are never sent, so they must not cost a current one its place.
    if (waiting[name].length >= MAX_WAITING_PAGES) giveUpOutdated(name);
    if (waiting[name].length >= MAX_WAITING_PAGES) {
      pagesDropped += 1;
      return false;
    }
    waiting[name].push(item);
    return true;
  }

  // What the service says of the pages it was told about: [{ session, pageId, status }]. Only
  // the counts are kept for the website's monitoring. Nothing is decided by them.
  // revision: that of the settings now in use. With another one than before, also after the site
  // was off, the states start again from nothing: the service says no more of the older pages.
  function pageReports(list, revision) {
    if (Number.isSafeInteger(revision) && revision !== statesRevision) {
      statesRevision = revision;
      known.clear();
      for (const state of PAGE_STATES) states[state] = 0;
    }
    if (!Array.isArray(list)) return;
    for (const item of list.slice(0, MAX_PAGES_PER_TAKE)) {
      if (item === null || typeof item !== "object" || !/^s_[0-9a-f]{24}$/.test(item.session) ||
          !/^p_[0-9a-f]{24}$/.test(item.pageId) || !PAGE_STATES.includes(item.status)) continue;
      const key = item.session + " " + item.pageId;
      const earlier = known.get(key);
      if (earlier === item.status) continue;
      if (earlier !== undefined) {
        states[earlier] -= 1;
      } else if (known.size >= MAX_KNOWN_PAGES) {
        const [oldest, state] = known.entries().next().value;
        known.delete(oldest);
        // Nothing more will be heard of it here, so it would be pending for ever.
        if (state === "pending") states.pending -= 1;
      }
      states[item.status] += 1;
      known.set(key, item.status);
    }
  }

  // Hands over everything collected so far and starts again from nothing. Only of pages and
  // summaries a part can stay behind, for the next time.
  // room: { pages, summaries }, how many of each the caller has a place for. Left out, as many
  // as one report holds.
  function take(room) {
    function takeWaiting(name) {
      giveUpOutdated(name);
      return waiting[name].splice(0, Math.min(MAX_PAGES_PER_TAKE, room ? room[name] : MAX_PAGES_PER_TAKE));
    }
    const lists = {
      pages: takeWaiting("pages"),
      summaries: takeWaiting("summaries"),
      activity: Array.from(subjects.values()),
      ips: Array.from(ips.values()),
      setup: Array.from(setup.values()),
      matches: Array.from(matches.values()),
      crawlers: Array.from(crawlers.values())
    };
    subjects = new Map();
    ips = new Map();
    setup = new Map();
    matches = new Map();
    crawlers = new Map();
    return lists;
  }

  return {
    countContent: countContent,
    countRefused: countRefused,
    countMint: countMint,
    noteSetup: noteSetup,
    noteMatch: noteMatch,
    noteCrawler: noteCrawler,
    // Both answer whether there was room.
    notePage: function (item) { return keep("pages", item); },
    noteSummary: function (item) { return keep("summaries", item); },
    pageReports: pageReports,
    // For health(): how many pages stand in each state, and how many could not be kept.
    pageCounts: function () { return { ...states, dropped: pagesDropped }; },
    take: take,
    dropped: function () { return dropped; }
  };
}

module.exports = { createActivityBuffer };
