// Passkey Shield - dual-world static script, with no async config handshake.
// MAIN: selected before the engine only when hideSupport is enabled. It selects
// TARGET_HIDE via file ordering and also supports hide-only (all blockers off).
// ISOLATED: forwards blocked events, never exposes extension APIs to the page.
(() => {
  if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.id) {
    window.__ps_hide__ = true;
    // Null is an honest support signal and avoids a fake container that breaks
    // password-manager methods. Hiding credentials also hides password APIs.
    try {
      Object.defineProperty(Navigator.prototype, "credentials", {
        configurable: true, enumerable: true, get() { return null; }
      });
    } catch (_) {}
    try {
      Object.defineProperty(window, "PublicKeyCredential", {
        configurable: true, writable: true, value: undefined
      });
    } catch (_) {}
    return;
  }
  if (window.__ps_relay__) { return; }
  window.__ps_relay__ = true;
  window.addEventListener("passkey-shield-blocked", () => {
    try {
      chrome.runtime.sendMessage({ type: "blocked" }).catch(() => {});
    } catch (_) {}
  }, true);
})();
