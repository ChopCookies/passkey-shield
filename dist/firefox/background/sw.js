// Passkey Shield - background (Chromium service worker / Firefox event page).
// Exact-host registrations select the effective three-toggle patch at document_start.
// The global registration excludes override hosts; scope still gates both paths.
// Hide support uses relay.js as a synchronous MAIN-world bootstrap before the patch,
// not an asynchronous message. The same file separately relays events in ISOLATED.
// tools/build.py inlines shared/core.js at the marker below.

// Passkey Shield - shared helpers (plain script, defines globals).
// Chromium: loaded via importScripts() from the service worker.
// Firefox:  loaded via background.scripts before background/sw.js (same global scope).

// Canonical hosts: lowercase DNS without a final dot, unbracketed IPv6.
function psNormalizeHost(raw) {
  if (typeof raw !== "string") { return null; }
  let s = raw.trim().toLowerCase();
  if (!s) { return null; }
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  s = s.split(/[/?#]/)[0];
  if (s.includes("@")) { s = s.slice(s.lastIndexOf("@") + 1); }
  if (s.startsWith("[") || (s.match(/:/g) || []).length > 1) {
    // Bare IPv6 has no port; bracketed IPv6 may have a numeric port only.
    const match = s.startsWith("[") ? /^(\[[^\]]+\])(?::(\d+))?$/.exec(s) : null;
    if (s.startsWith("[") && !match) { return null; }
    try {
      const parsed = new URL("http://" + (match ? s : "[" + s + "]"));
      return parsed.hostname.slice(1, -1);
    } catch (_) { return null; }
  }
  const match = /^([^:]+)(?::(\d+))?$/.exec(s);
  if (!match || (match[2] && Number(match[2]) > 65535)) { return null; }
  s = match[1].replace(/\.$/, "");
  let wildcard = false;
  if (s.startsWith("*.")) { wildcard = true; s = s.slice(2); }
  const label = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
  const re = new RegExp("^(?:" + label + "\\.)*" + label + "$");
  if (s.length > 253 || !re.test(s)) { return null; }
  // URL parsing also rejects invalid numeric IPv4 forms and canonicalizes valid ones.
  try { s = new URL("http://" + s).hostname; } catch (_) { return null; }
  return wildcard ? "*." + s : s;
}

function psToPattern(host) {
  host = psNormalizeHost(host);
  if (!host) { return null; }
  return "*://" + (host.includes(":") ? "[" + host + "]" : host) + "/*";
}

// User-edited lists must fail visibly before any write or registration change.
function psValidateDomains(domains) {
  if (!Array.isArray(domains)) { throw new Error("Invalid domain list"); }
  const hosts = domains.map((raw) => {
    const host = psNormalizeHost(raw);
    if (!host) { throw new Error("Invalid domain: " + String(raw)); }
    return host;
  });
  return [...new Set(hosts)];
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
    // Keys must be host-only, not a URL, wildcard, userinfo or host:port.
    const key = raw.toLowerCase().replace(/\.$/, "");
    const hostOnly = key === host || (host && key === "[" + host + "]") ||
      (host && host.includes(":") && /^[0-9a-f:.]+$/.test(key)) ||
      (host && /^\[[0-9a-f:.]+\]$/.test(key));
    if (!host || !hostOnly || host.startsWith("*.") ||
        !entry || typeof entry !== "object" || Array.isArray(entry)) { continue; }
    const clean = {};
    for (const key of ["blockModal", "blockConditional", "blockCreate"]) {
      if (typeof entry[key] === "boolean") { clean[key] = entry[key]; }
    }
    if (Object.keys(clean).length) { out[host] = clean; }
  }
  return out;
}

function psEffectiveCfg(cfg, override) {
  return Object.assign({}, cfg, override);
}

function psHostInScope(host, cfg) {
  host = psNormalizeHost(host);
  if (!host || host.startsWith("*.")) { return false; }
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
let psQueuedKey = null;
let psAppliedKey = null;
let psLastGood = null;
async function psSchedule() {
  // Capture and validate this revision before touching the working registrations.
  const cfg = await psGetCfg();
  cfg.domains = psValidateDomains(cfg.domains);
  cfg.siteOverrides = psSiteOverrides(cfg.siteOverrides);
  const key = JSON.stringify(cfg);
  if (key === psQueuedKey) { return psChain; }
  psQueuedKey = key;
  psChain = psChain.catch(() => {}).then(async () => {
    if (key !== psAppliedKey) {
      psAppliedKey = null;
      await psApplyCfg(cfg);
      psAppliedKey = key;
    }
    await psUpdateBadge();
  });
  const scheduled = psChain;
  const clear = () => {
    if (psChain === scheduled) { psQueuedKey = null; }
  };
  scheduled.then(clear, clear);
  return scheduled;
}

function psPlanKey(scripts) {
  return JSON.stringify(scripts.map((s) => ({
    id: s.id.replace(/@slot-\d+$/, ""),
    matches: s.matches,
    excludeMatches: s.excludeMatches || [],
    js: s.js || [],
    runAt: s.runAt || "document_idle",
    allFrames: !!s.allFrames,
    world: s.world || "ISOLATED",
    matchOriginAsFallback: !!s.matchOriginAsFallback
  })).sort((a, b) => a.id.localeCompare(b.id)));
}

async function psApplyCfg(cfg) {
  const scripts = [];
  const firefox = await psDetectFirefox();
  const patterns = psDomainPatterns(cfg.domains);
  const overrides = psSiteOverrides(cfg.siteOverrides);
  const hosts = Object.keys(overrides).sort();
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
    hosts.forEach((host) => {
      if (!psHostInScope(host, cfg)) { return; }
      addEngine("site-" + host, [psToPattern(host)], [], psEffectiveCfg(cfg, overrides[host]));
    });
    scripts.push({
      id: CS_PREFIX + "relay",
      matches: ["<all_urls>"],
      js: ["content/relay.js"],
      runAt: "document_start",
      allFrames: true
    });
  }

  // Stage a validated replacement before removing the last-known-good plan.
  // A rejected batch therefore never leaves a no-registration interval.
  const current = (await chrome.scripting.getRegisteredContentScripts())
    .filter((s) => s.id.startsWith(CS_PREFIX));
  if (psLastGood === null) { psLastGood = current; }
  if (psPlanKey(current) === psPlanKey(scripts)) { psLastGood = current; return; }
  let slot = 0;
  while (current.some((s) => s.id.endsWith("@slot-" + slot))) { slot++; }
  const staged = scripts.map((s) => Object.assign({}, s, { id: s.id + "@slot-" + slot }));
  try {
    if (staged.length) { await chrome.scripting.registerContentScripts(staged); }
    if (current.length) {
      await chrome.scripting.unregisterContentScripts({ ids: current.map((s) => s.id) });
    }
    psLastGood = staged;
  } catch (error) {
    // Also recover from a partial teardown or a non-atomic browser failure.
    const remaining = (await chrome.scripting.getRegisteredContentScripts())
      .filter((s) => s.id.startsWith(CS_PREFIX));
    const missing = psLastGood.filter((s) => !remaining.some((r) => r.id === s.id));
    if (missing.length) { await chrome.scripting.registerContentScripts(missing); }
    const extra = remaining.filter((s) => !psLastGood.some((g) => g.id === s.id));
    if (extra.length) {
      await chrome.scripting.unregisterContentScripts({ ids: extra.map((s) => s.id) });
    }
    throw error;
  }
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
