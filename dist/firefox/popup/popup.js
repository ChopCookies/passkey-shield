// Passkey Shield - popup logic. Button-based: changes apply on Save.
const $ = (id) => document.getElementById(id);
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
const SITE_FIELDS = {
  blockModal: "siteModal",
  blockConditional: "siteConditional",
  blockCreate: "siteCreate"
};
const MUTATIONS = ["save", "siteBtn", "saveSite", "clearSite", "reset"];
let activeHost = "";
let ready = false;
let busy = false;

function hostOf(url) {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? psNormalizeHost(parsed.hostname) || "" : "";
  } catch (_) { return ""; }
}

async function getCfg() {
  const cfg = Object.assign({}, PS_DEFAULTS, await chrome.storage.sync.get(PS_DEFAULTS));
  cfg.siteOverrides = psSiteOverrides(cfg.siteOverrides);
  cfg.domains = psValidateDomains(cfg.domains);
  return cfg;
}

async function applyConfig() {
  const reply = await chrome.runtime.sendMessage({ type: "applyConfig" });
  if (!reply || !reply.ok) { throw new Error("Could not apply settings. Try again."); }
}

async function showCounts() {
  const res = await chrome.storage.local.get({ blockedTotal: 0, blockedBySite: {} });
  $("count").textContent = "blocked: " + res.blockedTotal;
  $("siteCount").textContent = "blocked on this site: " +
    (activeHost ? (res.blockedBySite[activeHost] || 0) : 0);
}

function showSite(cfg) {
  const overrides = psSiteOverrides(cfg.siteOverrides);
  const override = overrides[activeHost] || {};
  for (const [key, id] of Object.entries(SITE_FIELDS)) {
    $(id).checked = typeof override[key] === "boolean" ? override[key] : cfg[key];
  }
  $("siteStatus").textContent = Object.hasOwn(overrides, activeHost) ?
    "Site override saved" : "Using global settings";
}

function updateButtons() {
  for (const id of MUTATIONS) {
    $(id).disabled = !ready || busy ||
      (["siteBtn", "saveSite", "clearSite"].includes(id) && !activeHost);
  }
}

async function init() {
  ready = false;
  activeHost = "";
  updateButtons();
  $("retry").hidden = true;
  $("siteSection").hidden = true;
  try {
    const cfg = await getCfg();
    for (const key of ["enabled", "blockModal", "blockConditional", "blockCreate", "hideSupport"]) {
      $(key).checked = cfg[key];
    }
    const modeInput = document.querySelector('input[name="mode"][value="' + cfg.mode + '"]');
    if (modeInput) { modeInput.checked = true; }
    $("domains").value = cfg.domains.join("\n");
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeHost = tab && tab.url ? hostOf(tab.url) : "";
    if (activeHost) {
      $("siteSection").hidden = false;
      $("siteHost").textContent = activeHost;
      setSiteButton(cfg.domains.includes(activeHost));
      showSite(cfg);
    }
    await showCounts();
    ready = true;
    $("status").textContent = "";
  } catch (error) {
    $("status").textContent = error.message || "Could not load settings. Try again.";
    $("retry").hidden = false;
  }
  updateButtons();
}

function setSiteButton(inList) {
  $("siteBtn").textContent = inList ? "Remove from list" : "Add to list";
}

// Surface async failures instead of claiming settings were successfully applied.
function action(id, status, run) {
  $(id).onclick = async () => {
    if (!ready || busy || $(id).disabled) { return; }
    busy = true;
    updateButtons();
    try { await run(); }
    catch (error) { $(status).textContent = error.message || "Could not save. Try again."; }
    finally { busy = false; updateButtons(); }
  };
}

action("save", "status", async () => {
  const domains = psValidateDomains($("domains").value.split(/\n+/).map((s) => s.trim()).filter(Boolean));
  const modeInput = document.querySelector('input[name="mode"]:checked');
  await chrome.storage.sync.set({
    enabled: $("enabled").checked,
    blockModal: $("blockModal").checked,
    blockConditional: $("blockConditional").checked,
    blockCreate: $("blockCreate").checked,
    hideSupport: $("hideSupport").checked,
    mode: modeInput ? modeInput.value : "everywhere",
    domains: domains
  });
  await applyConfig();
  $("domains").value = domains.join("\n");
  if (activeHost) {
    showSite(await getCfg());
    setSiteButton(domains.includes(activeHost));
  }
  $("status").textContent = "Saved. Reload the site.";
});

action("siteBtn", "siteStatus", async () => {
  if (!activeHost) { return; }
  const cur = await getCfg();
  const list = cur.domains.slice();
  const idx = list.indexOf(activeHost);
  if (idx >= 0) { list.splice(idx, 1); } else { list.push(activeHost); }
  await chrome.storage.sync.set({ domains: list });
  await applyConfig();
  $("domains").value = list.join("\n");
  setSiteButton(idx < 0);
});

action("saveSite", "siteStatus", async () => {
  if (!activeHost) { return; }
  const cfg = await getCfg();
  const overrides = Object.assign(Object.create(null), cfg.siteOverrides);
  const entry = {};
  for (const [key, id] of Object.entries(SITE_FIELDS)) { entry[key] = $(id).checked; }
  overrides[activeHost] = entry;
  await chrome.storage.sync.set({ siteOverrides: psSiteOverrides(overrides) });
  await applyConfig();
  showSite(await getCfg());
});

action("clearSite", "siteStatus", async () => {
  if (!activeHost) { return; }
  const cfg = await getCfg();
  const overrides = Object.assign(Object.create(null), cfg.siteOverrides);
  delete overrides[activeHost];
  await chrome.storage.sync.set({ siteOverrides: psSiteOverrides(overrides) });
  await applyConfig();
  showSite(await getCfg());
});

action("reset", "status", async () => {
  const reply = await chrome.runtime.sendMessage({ type: "resetCounts" });
  if (!reply || !reply.ok) { throw new Error("Could not reset counters. Try again."); }
  await showCounts();
  $("status").textContent = "Counters reset";
});

for (const button of document.querySelectorAll("button.info")) {
  button.onclick = () => {
    const help = $(button.dataset.help);
    help.hidden = !help.hidden;
    button.setAttribute("aria-expanded", String(!help.hidden));
  };
}

$("retry").onclick = init;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.blockedTotal || changes.blockedBySite)) {
    showCounts().catch(() => {});
  }
});
document.addEventListener("DOMContentLoaded", init);
