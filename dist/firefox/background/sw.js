// Passkey Shield - background (Chromium service worker / Firefox event page).
// Exact-host registrations select the effective three-toggle patch at document_start.
// The global registration excludes override hosts; scope still gates both paths.
// Hide support uses relay.js as a synchronous MAIN-world bootstrap before the patch,
// not an asynchronous message. The same file separately relays events in ISOLATED.
// tools/build.py inlines shared/core.js at the marker below.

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
  return "*://" + (host.includes(":") && !host.startsWith("[") ? "[" + host + "]" : host) + "/*";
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

// Overrides are exact hostnames, never wildcard rules. Ignore malformed values.
function psSiteOverrides(value) {
  const out = Object.create(null);
  if (!value || typeof value !== "object" || Array.isArray(value)) { return out; }
  for (const [raw, entry] of Object.entries(value)) {
    const host = psNormalizeHost(raw);
    if (!host || (host !== raw && "[" + host + "]" !== raw) || host.startsWith("*.") ||
        !entry || typeof entry !== "object" || Array.isArray(entry)) { continue; }
    const clean = {};
    for (const key of ["blockModal", "blockConditional", "blockCreate"]) {
      if (typeof entry[key] === "boolean") { clean[key] = entry[key]; }
    }
    out[host] = clean;
  }
  return out;
}

function psEffectiveCfg(cfg, override) {
  return Object.assign({}, cfg, override);
}

function psHostInScope(host, cfg) {
  const listed = (cfg.domains || []).some((raw) => {
    const domain = psNormalizeHost(raw);
    if (!domain) { return false; }
    return domain.startsWith("*.") ?
      host === domain.slice(2) || host.endsWith(domain.slice(1)) : host === domain;
  });
  return cfg.mode === "custom" ? listed : !listed;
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
  blockModal: true,
  blockConditional: true,
  blockCreate: true,
  hideSupport: false,
  siteOverrides: {},
  mode: "everywhere",
  domains: []
};

const CS_PREFIX = "passkey-shield-";

async function psGetCfg() {
  return Object.assign({}, PS_DEFAULTS, await chrome.storage.sync.get(PS_DEFAULTS));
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
  return psChain;
}

async function psApplyCfg() {
  const cfg = await psGetCfg();
  const scripts = [];
  const firefox = await psDetectFirefox();
  const patterns = psDomainPatterns(cfg.domains);
  const overrides = psSiteOverrides(cfg.siteOverrides);
  const hosts = Object.keys(overrides);
  const addEngine = (id, matches, excludeMatches, effective) => {
    const patch = psPickPatchFile(effective);
    const files = cfg.hideSupport ? ["content/relay.js"] : [];
    if (patch) { files.push(patch); }
    if (!files.length || !matches.length) { return; }
    const script = {
      id: CS_PREFIX + id,
      matches: matches,
      js: files,
      runAt: "document_start",
      allFrames: true,
      world: "MAIN"
    };
    if (excludeMatches.length) { script.excludeMatches = excludeMatches; }
    if (!firefox) { script.matchOriginAsFallback = true; }
    scripts.push(script);
  };

  if (cfg.enabled && (cfg.mode !== "custom" || patterns.length)) {
    addEngine("engine", cfg.mode === "custom" ? patterns : ["<all_urls>"],
      (cfg.mode === "custom" ? [] : patterns).concat(hosts.map(psToPattern)), cfg);
    hosts.forEach((host, index) => {
      if (!psHostInScope(host, cfg)) { return; }
      addEngine("site-" + index, [psToPattern(host)], [], psEffectiveCfg(cfg, overrides[host]));
    });
    scripts.push({
      id: CS_PREFIX + "relay",
      matches: ["<all_urls>"],
      js: ["content/relay.js"],
      runAt: "document_start",
      allFrames: true
    });
  }

  // Replace only our registrations. Registering a batch validates it as a unit.
  const current = await chrome.scripting.getRegisteredContentScripts();
  const ids = current.filter((s) => s.id.startsWith(CS_PREFIX)).map((s) => s.id);
  if (ids.length) { await chrome.scripting.unregisterContentScripts({ ids: ids }); }
  if (scripts.length) { await chrome.scripting.registerContentScripts(scripts); }
}

async function psUpdateBadge() {
  const res = await chrome.storage.local.get({ blockedTotal: 0 });
  const text = res.blockedTotal > 0 ? String(Math.min(res.blockedTotal, 999)) : "";
  await chrome.action.setBadgeText({ text: text });
  await chrome.action.setBadgeBackgroundColor({ color: "#C0392B" });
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
  psSchedule().catch(console.error);
});

chrome.runtime.onStartup.addListener(() => { psSchedule().catch(console.error); });

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "sync") { psSchedule().catch(console.error); }
});

// Serialize increments and reset, so bursts cannot lose counts or undo a reset.
let psCounterChain = Promise.resolve();
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (!msg || !sender.id || sender.id !== chrome.runtime.id) { return; }
  if (msg.type === "applyConfig") {
    psSchedule().then(() => respond({ ok: true }), () => respond({ ok: false }));
    return true;
  }
  if (msg.type !== "blocked" && msg.type !== "resetCounts") { return; }
  // Page events cannot reset counters. Only extension pages can request reset.
  if (msg.type === "resetCounts" && (!sender.url ||
      !sender.url.startsWith(chrome.runtime.getURL("popup/")))) { return; }
  psCounterChain = psCounterChain.catch(() => {}).then(async () => {
    if (msg.type === "resetCounts") {
      await chrome.storage.local.set({ blockedTotal: 0, blockedBySite: {} });
    } else {
      let host;
      try { host = new URL(sender.url).hostname; } catch (_) { return; }
      if (!host) { return; }
      const res = await chrome.storage.local.get({ blockedTotal: 0, blockedBySite: {} });
      const sites = Object.assign(Object.create(null), res.blockedBySite);
      sites[host] = (Number(sites[host]) || 0) + 1;
      await chrome.storage.local.set({
        blockedTotal: (Number(res.blockedTotal) || 0) + 1,
        blockedBySite: sites
      });
    }
    await psUpdateBadge();
  });
  psCounterChain.then(() => respond({ ok: true }), () => respond({ ok: false }));
  return true;
});

psSchedule().catch(console.error);
