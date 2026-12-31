"use strict";

// Who a request comes from: the session in the identity cookie, the account the website names,
// and the receipt of a solved captcha.

const crypto = require("crypto");
const { signToken, readToken } = require("./signing");

const ID_COOKIE = "mcf_id";
const RECEIPT_COOKIE = "mcf_receipt";

const ID_SECONDS = 30 * 24 * 60 * 60;
// The servers of one website do not agree on the time to the second.
const CLOCK_SLACK_SECONDS = 300;

function readCookie(header, name) {
  if (typeof header !== "string") {
    return null;
  }
  for (const part of header.split(";")) {
    const text = part.trim();
    if (text.startsWith(name + "=")) {
      return text.slice(name.length + 1);
    }
  }
  return null;
}

// Answers { id, iat, asked } or null. Only a cookie this website signed counts: an id a visitor
// made up must not look like a session that exists. asked says the session was started to ask a
// bot check's captcha (mintIdentity).
function readIdentity(cookieHeader, siteKey, secret, nowSeconds) {
  const data = readToken("id", readCookie(cookieHeader, ID_COOKIE), siteKey, secret);
  if (data === null || typeof data.id !== "string" || typeof data.iat !== "number") {
    return null;
  }
  // An old cookie ends here, so cookies cannot be collected and kept forever.
  if (data.iat > nowSeconds + CLOCK_SLACK_SECONDS || data.iat <= nowSeconds - ID_SECONDS) {
    return null;
  }
  return { id: data.id, iat: data.iat, asked: data.asked === 1 };
}

// A new session. cookie is the whole Set-Cookie line.
// asked: true for a session that is started to ask a bot check's captcha. It is not counted as
// a new session of its address, and its cookie says so. A cookie without the mark, as every
// cookie from before the mark has it, is an ordinary session.
function mintIdentity(siteKey, secret, nowSeconds, secure, asked) {
  const id = "s_" + crypto.randomBytes(12).toString("hex");
  const data = { id: id, iat: nowSeconds };
  if (asked === true) data.asked = 1;
  const token = signToken("id", siteKey, data, secret);
  // HttpOnly: the page script never needs the cookie. It gets a ticket from the status address.
  let cookie = ID_COOKIE + "=" + token + "; Path=/; Max-Age=" + ID_SECONDS + "; SameSite=Lax; HttpOnly";
  if (secure) {
    cookie += "; Secure";
  }
  return { id: id, iat: nowSeconds, asked: asked === true, cookie: cookie };
}

// What this session's solved captcha gave: { reqs, fixedUntil }. reqs are the ids of the
// requirements it answered. fixedUntil is the time in seconds until which the fixed checks
// leave this session alone, or 0. A receipt of another session gives nothing, so a receipt
// cannot be passed around.
function readReceipt(cookieHeader, siteKey, secret, sessionId, nowSeconds) {
  const nothing = { reqs: [], fixedUntil: 0 };
  const data = readToken("receipt", readCookie(cookieHeader, RECEIPT_COOKIE), siteKey, secret);
  if (data === null || data.session !== sessionId) {
    return nothing;
  }
  if (!Number.isFinite(data.exp) || data.exp <= nowSeconds || !Array.isArray(data.reqs) ||
      data.reqs.length > 8 || !data.reqs.every(id => /^r_[0-9a-f]{24}$/.test(id))) {
    return nothing;
  }
  return {
    reqs: data.reqs,
    fixedUntil: Number.isSafeInteger(data.fixedUntil) && data.fixedUntil > nowSeconds ? data.fixedUntil : 0
  };
}

// The id under which this session answers a fixed check that this server matched itself. It
// is the same on every server of the website, and no visitor can work it out.
function fixedRequirementId(sessionId, secret) {
  return "r_" + crypto.createHmac("sha256", secret).update("fixed." + sessionId).digest("hex").slice(0, 24);
}

// The website's own account id never leaves this server. The service only sees this scrambled
// form, which is the same for every request of the account.
function accountKey(accountId, secret) {
  const hex = crypto.createHmac("sha256", secret).update("account." + accountId).digest("hex");
  return "a:" + hex.slice(0, 32);
}

module.exports = { readCookie, readIdentity, mintIdentity, readReceipt, fixedRequirementId, accountKey };
