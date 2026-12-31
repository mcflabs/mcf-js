"use strict";

// Web Bot Auth: a bot or agent that signs its requests (HTTP Message Signatures, RFC 9421, with
// the tag "web-bot-auth"). This file checks such a signature against the signer's public key.
// The keys come from the service with the other lists; none is fetched while a request waits.

const crypto = require("crypto");

const TAG = "web-bot-auth";
const MAX_SIGNATURES = 4;
// How many keys one signature is tried against, when several are named alike.
const MAX_CANDIDATES = 4;
// A signature parameter this file cannot apply makes the signed text impossible to rebuild.
const UNSUPPORTED_PARAMETERS = /;(sf|bs|tr|req)(;|=|$)/;

// Splits a Structured Fields dictionary ('a=1, b=("x" "y");k=2') into [name, text] members.
// Commas inside quotes, brackets and byte sequences do not split.
function members(header) {
  const found = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  const text = String(header);
  for (let i = 0; i <= text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === "\\") i++;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === "(") depth++;
    else if (char === ")") depth--;
    else if ((char === "," && depth === 0) || i === text.length) {
      const part = text.slice(start, i).trim();
      start = i + 1;
      if (part === "") continue;
      const equals = part.indexOf("=");
      found.push(equals === -1 ? [part, ""] : [part.slice(0, equals).trim(), part.slice(equals + 1).trim()]);
    }
  }
  return found;
}

// 'sig=("@authority" "signature-agent");created=1;keyid="k"' → { items, parameters, text }.
function readInput(text) {
  const close = text.indexOf(")");
  if (!text.startsWith("(") || close === -1) return null;
  const items = text.slice(1, close).match(/"[^"]*"(;[^\s"]+(="[^"]*")?)*/g) || [];
  const parameters = {};
  for (const part of text.slice(close + 1).split(";")) {
    const equals = part.indexOf("=");
    if (equals === -1) continue;
    const value = part.slice(equals + 1).trim();
    parameters[part.slice(0, equals).trim()] = value.startsWith('"') ? value.slice(1, -1) : Number(value);
  }
  return { items: items, parameters: parameters, text: text };
}

function hostOf(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.host.toLowerCase() : null;
  } catch (error) {
    return null;
  }
}

// The host the Signature-Agent header names, for the signature with this label. The header is
// either one quoted address or a dictionary of them.
function agentHost(header, label) {
  if (typeof header !== "string") return null;
  const text = header.trim();
  if (text.startsWith('"')) return hostOf(text.slice(1, text.indexOf('"', 1)));
  for (const [name, value] of members(text)) {
    if (name === label && value.startsWith('"')) return hostOf(value.slice(1, value.indexOf('"', 1)));
  }
  return null;
}

// The scheme and the authority a signature has to be made for: { scheme, authority }.
// A website knows its own origin, and that is what counts, whatever Host header a request
// carries: a signature made for another website proves nothing here, also when the request
// brings that website's name along. The authority is in lower case and without a default
// port, as a signer writes it. Without an origin, the request's own Host header and
// connection stand in.
function addressOf(request) {
  if (typeof request.origin === "string") {
    try {
      const url = new URL(request.origin);
      return { scheme: url.protocol.slice(0, -1), authority: url.host.toLowerCase() };
    } catch (error) {
      // Not an origin: the request's own.
    }
  }
  let host = String(request.host || "").toLowerCase();
  const defaultPort = request.secure ? ":443" : ":80";
  if (host.endsWith(defaultPort)) host = host.slice(0, -defaultPort.length);
  return { scheme: request.secure ? "https" : "http", authority: host };
}

// The value of one covered component, or null when it cannot be given.
// address: what addressOf gave for the request.
function componentValue(item, request, address) {
  const name = item.slice(1, item.indexOf('"', 1));
  const parameters = item.slice(name.length + 2);
  if (UNSUPPORTED_PARAMETERS.test(parameters)) return null;
  const [path, query] = (function () {
    const mark = request.target.indexOf("?");
    return mark === -1 ? [request.target, null] : [request.target.slice(0, mark), request.target.slice(mark)];
  })();
  switch (name) {
    case "@method": return request.method.toUpperCase();
    case "@authority": return address.authority;
    case "@scheme": return address.scheme;
    case "@target-uri": return address.scheme + "://" + address.authority + request.target;
    case "@request-target": return request.target;
    case "@path": return path;
    case "@query": return query === null ? "?" : query;
    default:
  }
  if (name.startsWith("@")) return null;
  const header = request.headers[name];
  if (header === undefined) return null;
  const whole = Array.isArray(header) ? header.join(", ") : String(header).trim();
  const key = /;key="([^"]*)"/.exec(parameters);
  if (!key) return whole;
  for (const [member, value] of members(whole)) {
    if (member === key[1]) return value;
  }
  return null;
}

function thumbprint(x) {
  return crypto.createHash("sha256").update('{"crv":"Ed25519","kty":"OKP","x":"' + x + '"}').digest("base64url");
}

// A key's nbf or exp: a number of seconds, or none.
function isDate(value) {
  return value === undefined || value === null || Number.isFinite(value);
}

// signers: [{ host, name, check, keys: [{ kid, x, nbf, exp }] }] as the service gave them.
// Answers the same list with each key ready to verify with. check is the check the signer's
// own kind of bot or agent belongs to, or null when the list names none.
// Null when the list is not one, or when a signer that is given keys has none that can be read.
function prepare(signers) {
  const ready = [];
  if (signers === undefined || signers === null) return ready;
  if (!Array.isArray(signers)) return null;
  for (const signer of signers) {
    if (!signer || typeof signer.host !== "string" || !Array.isArray(signer.keys)) return null;
    const keys = [];
    for (const key of signer.keys) {
      try {
        // A date that cannot be read is not the same as none: such a key would never end.
        if (!isDate(key.nbf) || !isDate(key.exp)) continue;
        keys.push({
          // A key is named by its thumbprint, or by the name its signer's directory gave it.
          thumbprint: thumbprint(key.x), kid: typeof key.kid === "string" ? key.kid : null,
          nbf: Number.isFinite(key.nbf) ? key.nbf : null, exp: Number.isFinite(key.exp) ? key.exp : null,
          key: crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.x }, format: "jwk" })
        });
      } catch (error) {
        // A key that cannot be read verifies nothing.
      }
    }
    if (signer.keys.length > 0 && keys.length === 0) return null;
    ready.push({
      host: signer.host.toLowerCase(), name: typeof signer.name === "string" ? signer.name : signer.host,
      check: typeof signer.check === "string" && signer.check !== "" ? signer.check : null, keys: keys
    });
  }
  return ready;
}

// Whether a key may be used: at the time the signature says it was made, and now. A key that
// has ended verifies nothing, whatever the signature says about when it was made.
function inItsTime(key, created, nowSeconds, skewSeconds) {
  if (key.nbf !== null && (created < key.nbf || nowSeconds < key.nbf - skewSeconds)) return false;
  if (key.exp !== null && (created > key.exp || nowSeconds > key.exp + skewSeconds)) return false;
  return true;
}

// The keys a signature may have been made with, each with its signer, in the order they are
// tried. keyid names a key by its thumbprint or by its directory's name for it. The
// thumbprint goes first, because only the key itself has it: a name one signer's directory
// gives never stands in front of the key that name is the thumbprint of. After that the
// list's order decides.
function candidatesFor(keyid, signers) {
  const found = [];
  for (const byThumbprint of [true, false]) {
    for (const signer of signers) {
      for (const key of signer.keys) {
        if (byThumbprint ? key.thumbprint === keyid : key.kid === keyid && key.thumbprint !== keyid) found.push({ signer: signer, key: key });
      }
    }
  }
  return found.slice(0, MAX_CANDIDATES);
}

// request: { method, host, target, secure, headers, origin }. origin is the website's own
// origin, which a signature must be made for (addressOf). Answers
//   { state: "none" }                               the request does not say it is a signed agent
//   { state: "declared", name }                     says it is signed, but nothing was proven
//   { state: "verified", name, host, check }        the signature is the named signer's
// name is the signer's name from the list, or null when the signer is not in it. check is that
// signer's own check, and only a signature that verified carries one: what a request merely
// says about itself names no kind of agent.
//
// Two things say it: a Signature-Agent header, which only Web Bot Auth has, and a signature
// with the tag "web-bot-auth". Signature-Input and Signature are headers of HTTP Message
// Signatures in general, and a request signed for another purpose is no agent's declaration.
function verify(request, signers, settings, nowSeconds) {
  const input = request.headers["signature-input"];
  const signature = request.headers.signature;
  const agent = request.headers["signature-agent"];
  let declared = typeof agent === "string" ? { state: "declared", name: null } : { state: "none" };
  if (typeof input !== "string") return declared;
  const address = addressOf(request);

  // Without a Signature header nothing can be proven, and the tag still declares.
  const signatures = new Map(typeof signature === "string" ? members(signature) : []);
  for (const [label, text] of members(input).slice(0, MAX_SIGNATURES)) {
    const read = readInput(text);
    if (read === null || read.parameters.tag !== TAG) continue;
    if (declared.state === "none") declared = { state: "declared", name: null };
    const host = agentHost(agent, label);
    const named = host === null ? null : signers.find(function (signer) { return signer.host === host; }) || null;
    if (named) declared = { state: "declared", name: named.name };

    const { created, expires, keyid, alg } = read.parameters;
    if (alg !== undefined && alg !== "ed25519") continue;
    if (!Number.isFinite(created) || !Number.isFinite(expires) || expires < created || typeof keyid !== "string") continue;
    const covered = read.items.map(function (item) { return item.slice(1, item.indexOf('"', 1)); });
    if (!covered.includes("@authority") && !covered.includes("@target-uri")) continue;
    if (settings.testKeys.includes(keyid)) continue;
    if (nowSeconds < created - settings.skewSeconds || nowSeconds > expires + settings.skewSeconds ||
        nowSeconds > created + settings.maxAgeSeconds + settings.skewSeconds) continue;

    const value = /^:([A-Za-z0-9+/=]+):$/.exec(signatures.get(label) || "");
    if (!value) continue;
    const lines = [];
    for (const item of read.items) {
      const component = componentValue(item, request, address);
      if (component === null) { lines.length = 0; break; }
      lines.push(item + ": " + component);
    }
    if (lines.length === 0) continue;
    lines.push('"@signature-params": ' + read.text);
    const signedText = Buffer.from(lines.join("\n"));
    const signatureBytes = Buffer.from(value[1], "base64");

    // When the signature covers the signer's address, only that signer's keys count. The
    // signer is the one whose key really made the signature, so a key that is only named like
    // another signer's takes nothing from it.
    for (const { signer, key } of candidatesFor(keyid, covered.includes("signature-agent") && named ? [named] : signers)) {
      // A key the standard prints as an example proves nothing, however the signature names it.
      if (settings.testKeys.includes(key.thumbprint)) continue;
      if (!inItsTime(key, created, nowSeconds, settings.skewSeconds)) continue;
      let good = false;
      try {
        good = crypto.verify(null, signedText, key.key, signatureBytes);
      } catch (error) {
        good = false;
      }
      if (good) return { state: "verified", name: signer.name, host: signer.host, check: signer.check };
    }
  }
  return declared;
}

module.exports = { prepare, verify };
