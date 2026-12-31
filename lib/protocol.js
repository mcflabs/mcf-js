"use strict";

// The version of the sync contract this library speaks, and what of a report fits one request.
// Within a version the service only ever adds fields, so a field that is not known here is left
// aside. An answer in another version is not read at all.

const VERSION = 1;
const MAX_PAGE_REPORTS = 200;

// The service reads bodies up to 2 MB (2,097,152 bytes). The lists stay under this, which
// leaves ample room for the rest of a report.
const MAX_LISTS_BYTES = 1900000;
// What goes first when not everything fits: the short lists of facts, then the counts.
const LISTS = ["setup", "pages", "summaries", "matches", "crawlers", "activity", "ips"];

const SESSION_ID = /^s_[0-9a-f]{24}$/;
const PAGE_ID = /^p_[0-9a-f]{24}$/;
const PAGE_STATUSES = ["pending", "received", "partial", "missing", "invalid"];

// The bytes a value takes in the request. A report travels as a text inside the JSON, so it is
// written as JSON twice, and every quotation mark in it takes a second character.
function wireBytes(value) {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(value)));
}

// Divides the lists into what one report can carry and the rest, which is null when all of it
// fits. Only a server that heard from very many visitors between two syncs ever has a rest.
function pack(lists) {
  if (wireBytes(lists) <= MAX_LISTS_BYTES) return { fits: lists, rest: null };
  const fits = {};
  const rest = {};
  let left = MAX_LISTS_BYTES;
  for (const name of LISTS) {
    fits[name] = [];
    rest[name] = [];
    for (const item of lists[name]) {
      const bytes = wireBytes(item) + 1;
      if (bytes <= left) {
        fits[name].push(item);
        left -= bytes;
      } else {
        rest[name].push(item);
      }
    }
  }
  return { fits: fits, rest: LISTS.some(function (name) { return rest[name].length > 0; }) ? rest : null };
}

function isFlagOrLeftOut(value) {
  return value === undefined || typeof value === "boolean";
}

// A pattern turns what it is given into a text first, so a list of one id would pass for the id.
function isId(value, pattern) {
  return typeof value === "string" && pattern.test(value);
}

function isPageReport(item) {
  return item !== null && typeof item === "object" && isId(item.session, SESSION_ID) &&
    isId(item.pageId, PAGE_ID) && typeof item.status === "string";
}

// What the service says became of the policy that was sent with a report: { revision, state }, or
// null when it says nothing that can be read. revision is the one in force at the service.
//   "applied"   it is the policy that was sent
//   "stale"     it is a newer one than was sent
//   "conflict"  it has the revision that was sent, with other contents
// sent: the revision that was sent. A state that does not fit the two revisions is not believed.
function readPolicyStatus(status, sent) {
  if (status === null || typeof status !== "object" || !Number.isSafeInteger(status.revision)) return null;
  const fits = status.state === "stale" ? status.revision > sent
    : (status.state === "applied" || status.state === "conflict") && status.revision === sent;
  return fits ? { revision: status.revision, state: status.state } : null;
}

// What is wrong with the frame of an answer: null, "unsupported_protocol" or "bad_answer".
// batch: the id of the report it answers, or null. policy: the policy that was sent with it, or
// null. A service that does not say what became of a policy may not know policies at all, so its
// answer is not used. The settings and the decisions inside have checks of their own
// (settings.js, decisions.js).
function problemWith(answer, batch, policy) {
  if (answer === null || typeof answer !== "object" || answer.ok !== true) return "bad_answer";
  if (answer.protocol !== VERSION) return "unsupported_protocol";
  const given = answer.batch;
  if (!given || given.id !== batch ||
      !(batch === null ? given.status === "none" : ["processing", "completed", "uncertain"].includes(given.status))) {
    return "bad_answer";
  }
  if (policy && readPolicyStatus(answer.policyStatus, policy.revision) === null) return "bad_answer";
  return isFlagOrLeftOut(answer.setupRecorded) && isFlagOrLeftOut(answer.pagesRecorded) &&
    Array.isArray(answer.pageReports) && answer.pageReports.length <= MAX_PAGE_REPORTS &&
    answer.pageReports.every(isPageReport) ? null : "bad_answer";
}

// What the service says became of pages, of an answer problemWith found nothing wrong with. It
// is for the health numbers only, so a status this version does not know is left out and costs
// nothing else.
function readPageReports(list) {
  return list.filter(function (item) { return PAGE_STATUSES.includes(item.status); }).map(function (item) {
    return { session: item.session, pageId: item.pageId, status: item.status };
  });
}

module.exports = { VERSION, pack, problemWith, readPolicyStatus, readPageReports };
