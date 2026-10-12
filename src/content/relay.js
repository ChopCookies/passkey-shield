// Passkey Shield - ISOLATED-world relay.
// The engine (MAIN world) dispatches a window CustomEvent on every blocked
// call; DOM events cross worlds, so this relay forwards them to the
// background service worker for the badge counter.
(() => {
  if (window.__ps_relay__) { return; }
  window.__ps_relay__ = true;
  window.addEventListener("passkey-shield-blocked", () => {
    try { chrome.runtime.sendMessage({ type: "blocked" }); } catch (_) {}
  }, true);
})();
