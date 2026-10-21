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
