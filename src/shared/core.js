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
