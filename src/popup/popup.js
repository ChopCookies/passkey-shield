// Passkey Shield - popup logic. Button-based: changes apply on Save.
const $ = (id) => document.getElementById(id);
const PS_DEFAULTS = {
  enabled: true,
  blockModal: true,
  blockConditional: true,
  blockCreate: true,
  mode: "everywhere",
  domains: []
};

function hostOf(url) {
  try { return new URL(url).hostname; } catch (_) { return ""; }
}

async function init() {
  const cfg = Object.assign({}, PS_DEFAULTS, await chrome.storage.sync.get(PS_DEFAULTS));
  $("enabled").checked = cfg.enabled;
  $("blockModal").checked = cfg.blockModal;
  $("blockConditional").checked = cfg.blockConditional;
  $("blockCreate").checked = cfg.blockCreate;
  const modeInput = document.querySelector('input[name="mode"][value="' + cfg.mode + '"]');
  if (modeInput) { modeInput.checked = true; }
  $("domains").value = (cfg.domains || []).join("\n");

  const res = await chrome.storage.local.get({ blockedTotal: 0 });
  $("count").textContent = res.blockedTotal > 0 ? "blocked: " + res.blockedTotal : "";

  let host = "";
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    host = tab && tab.url ? hostOf(tab.url) : "";
  } catch (_) {}
  if (host) {
    $("siteRow").hidden = false;
    $("siteHost").textContent = host;
    setSiteButton((cfg.domains || []).includes(host));
    $("siteBtn").onclick = async () => {
      const cur = await chrome.storage.sync.get({ domains: [] });
      const list = (cur.domains || []).filter(Boolean);
      const idx = list.indexOf(host);
      if (idx >= 0) { list.splice(idx, 1); } else { list.push(host); }
      await chrome.storage.sync.set({ domains: list });
      $("domains").value = list.join("\n");
      setSiteButton(idx < 0);
    };
  }
}

function setSiteButton(inList) {
  $("siteBtn").textContent = inList ? "Remove from list" : "Add to list";
}

$("save").onclick = async () => {
  const domains = $("domains").value.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  const modeInput = document.querySelector('input[name="mode"]:checked');
  await chrome.storage.sync.set({
    enabled: $("enabled").checked,
    blockModal: $("blockModal").checked,
    blockConditional: $("blockConditional").checked,
    blockCreate: $("blockCreate").checked,
    mode: modeInput ? modeInput.value : "everywhere",
    domains: domains
  });
  $("status").textContent = "Saved";
  setTimeout(() => { $("status").textContent = ""; }, 1500);
};

document.addEventListener("DOMContentLoaded", init);
