// Passkey Shield - background (Chromium service worker / Firefox event page).
// Dynamically registers the MAIN-world WebAuthn blocker per config.
// NOTE: tools/build.py inlines shared/core.js at the __INLINE_CORE__ marker
// (importScripts at top level killed script evaluation in Chromium 153).

//__INLINE_CORE__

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
