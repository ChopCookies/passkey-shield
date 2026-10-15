// Passkey Shield - background (Chromium service worker / Firefox event page).
// Dynamically registers the MAIN-world WebAuthn blocker per config.
// NOTE: tools/build.py inlines shared/core.js at the __INLINE_CORE__ marker
// (importScripts at top level killed script evaluation in Chromium 153).

// Passkey Shield - shared helpers (plain script, defines globals).
// Chromium: loaded via importScripts() from the service worker.
// Firefox:  loaded via background.scripts before background/sw.js (same global scope).

function psNormalizeHost(raw) {
  let s = String(raw == null ? "" : raw).trim().toLowerCase();
  if (!s) { return null; }
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");   // strip scheme
  s = s.split(/[/?#]/)[0];                        // strip path/query/fragment
  if (s.includes("@")) { s = s.slice(s.lastIndexOf("@") + 1); } // strip userinfo
  if (s.startsWith("[")) {                        // IPv6 literal
    const end = s.indexOf("]");
    if (end === -1) { return null; }
    s = s.slice(1, end);
  } else {
    s = s.split(":")[0];                          // strip port
  }
  if (!s) { return null; }
  let wildcard = false;
  if (s.startsWith("*.")) { wildcard = true; s = s.slice(2); }
  if (!s || s.startsWith("-") || s.endsWith("-")) { return null; }
  const label = "[a-z0-9]([a-z0-9-]*[a-z0-9])?";
  const re = new RegExp("^(" + label + "\\.)*" + label + "$");
  const isIPv4 = /^(\d{1,3}\.){3}\d{1,3}$/.test(s);
  const isIPv6 = /^[0-9a-f:]+$/.test(s) && s.includes(":");
  const isLocal = s === "localhost";
  if (!isIPv4 && !isIPv6 && !isLocal && !re.test(s)) { return null; }
  return wildcard ? "*." + s : s;
}

function psToPattern(host) {
  if (!host) { return null; }
  return "*://" + host + "/*";
}

function psDomainPatterns(domains) {
  const out = [];
  const seen = new Set();
  for (const d of (domains || [])) {
    const host = psNormalizeHost(d);
    if (!host) { continue; }
    const p = psToPattern(host);
    if (p && !seen.has(p)) { seen.add(p); out.push(p); }
  }
  return out;
}

function psPickPatchFile(cfg) {
  const m = !!cfg.blockModal, c = !!cfg.blockConditional, r = !!cfg.blockCreate;
  if (m && c && r) { return "engine/patch_all.js"; }
  if (m && c) { return "engine/patch_modal_conditional.js"; }
  if (m && r) { return "engine/patch_modal_create.js"; }
  if (c && r) { return "engine/patch_conditional_create.js"; }
  if (m) { return "engine/patch_modal.js"; }
  if (c) { return "engine/patch_conditional.js"; }
  if (r) { return "engine/patch_create.js"; }
  return null;
}


const PS_DEFAULTS = {
  enabled: true,
  blockModal: true,        // navigator.credentials.get(), modal
  blockConditional: true,  // navigator.credentials.get(), mediation:"conditional" (autofill)
  blockCreate: true,       // navigator.credentials.create()
  mode: "everywhere",      // "everywhere" = block all except listed domains; "custom" = block only listed domains
  domains: []
};

const CS_ENGINE = "passkey-shield-engine";
const CS_RELAY = "passkey-shield-relay";

async function psGetCfg() {
  const stored = await chrome.storage.sync.get(PS_DEFAULTS);
  return Object.assign({}, PS_DEFAULTS, stored);
}

async function psDetectFirefox() {
  try {
    if (typeof browser !== "undefined" && browser.runtime && browser.runtime.getBrowserInfo) {
      const info = await browser.runtime.getBrowserInfo();
      return !!(info && info.name === "Firefox");
    }
  } catch (_) {}
  return false;
}

let psChain = Promise.resolve();
function psSchedule() {
  psChain = psChain.catch(() => {}).then(psApplyCfg).then(psUpdateBadge);
}

async function psApplyCfg() {
  try { await chrome.scripting.unregisterContentScripts({ ids: [CS_ENGINE, CS_RELAY] }); } catch (_) {}

  const cfg = await psGetCfg();
  if (!cfg.enabled) { return; }
  const patch = psPickPatchFile(cfg);
  if (!patch) { return; }

  const patterns = psDomainPatterns(cfg.domains);
  let matches = ["<all_urls>"];
  let excludeMatches;
  if (cfg.mode === "custom") {
    if (patterns.length === 0) { return; } // nothing to block
    matches = patterns;
  } else if (patterns.length > 0) {
    excludeMatches = patterns;
  }

  const engineScript = {
    id: CS_ENGINE,
    matches: matches,
    js: [patch],
    runAt: "document_start",
    allFrames: true,
    world: "MAIN"
  };
  if (excludeMatches) { engineScript.excludeMatches = excludeMatches; }
  if (!(await psDetectFirefox())) { engineScript.matchOriginAsFallback = true; }

  const relayScript = {
    id: CS_RELAY,
    matches: ["<all_urls>"],
    js: ["content/relay.js"],
    runAt: "document_start",
    allFrames: true
  };

  await chrome.scripting.registerContentScripts([engineScript, relayScript]);
}

async function psUpdateBadge() {
  try {
    const res = await chrome.storage.local.get({ blockedTotal: 0 });
    const text = res.blockedTotal > 0 ? String(Math.min(res.blockedTotal, 999)) : "";
    await chrome.action.setBadgeText({ text: text });
    await chrome.action.setBadgeBackgroundColor({ color: "#C0392B" });
  } catch (_) {}
}

chrome.runtime.onInstalled.addListener(async () => {
  try {
    const current = await chrome.storage.sync.get(null);
    const missing = {};
    for (const key of Object.keys(PS_DEFAULTS)) {
      if (!(key in current)) { missing[key] = PS_DEFAULTS[key]; }
    }
    if (Object.keys(missing).length > 0) { await chrome.storage.sync.set(missing); }
  } catch (_) {}
  psSchedule();
});

chrome.runtime.onStartup.addListener(psSchedule);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "sync") { psSchedule(); }
  else if (area === "local" && changes.blockedTotal) { psUpdateBadge(); }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "blocked") {
    chrome.storage.local.get({ blockedTotal: 0 }).then((res) => {
      return chrome.storage.local.set({ blockedTotal: res.blockedTotal + 1 });
    }).catch(() => {});
  }
});

psSchedule();
