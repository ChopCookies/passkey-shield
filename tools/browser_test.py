#!/usr/bin/env python3
"""Local-only Chromium extension checks, including v0.2 counters and overrides.

Run python3 tools/build.py first, then .venv/bin/python tools/browser_test.py.
Uses a fresh temporary profile and probes the first inline script on each page.
Native calls use invalid options so test failures never open authenticator UI.
"""
import http.server
import itertools
import json
import os
import socketserver
import sys
import tempfile
import threading
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "dist" / "chromium"
PORT = 8765
BLOCKED_MSG = "Passkey blocked by Passkey Shield"
DEFAULTS = {
    "enabled": True, "blockModal": True, "blockConditional": True,
    "blockCreate": True, "hideSupport": False, "siteOverrides": {},
    "mode": "everywhere", "domains": [],
}
RESULTS = []
PROBE = """<!doctype html><script>
window.earlySupport = {
  publicKeyUndefined: typeof window.PublicKeyCredential === 'undefined',
  credentialsUnavailable: !navigator.credentials ||
    (typeof navigator.credentials.get !== 'function' && typeof navigator.credentials.create !== 'function')
};
window.earlyCalls = Promise.all(['modal', 'conditional', 'create'].map(async kind => {
  if (!navigator.credentials) return 'unavailable';
  try {
    const options = {publicKey: {}, signal: AbortSignal.timeout(300)};
    if (kind === 'conditional') options.mediation = 'conditional';
    await navigator.credentials[kind === 'create' ? 'create' : 'get'](options);
    return 'native:resolved';
  } catch (e) {
    return e.message === 'Passkey blocked by Passkey Shield' ? 'blocked-by-shield' : 'native:' + e.name;
  }
}));
</script>"""


def check(name, ok, detail=""):
    RESULTS.append((name, ok, detail))
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  [{detail}]" if detail else ""), flush=True)


def configure(sw, **changes):
    sw.evaluate("""async cfg => {
      await chrome.storage.sync.set(cfg);
      await psSchedule();
    }""", changes)


def counters(sw):
    return sw.evaluate("chrome.storage.local.get({blockedTotal: 0, blockedBySite: {}})")


def wait_counts(sw, total):
    deadline = time.monotonic() + 5
    value = counters(sw)
    while value["blockedTotal"] < total and time.monotonic() < deadline:
        time.sleep(0.05)
        value = counters(sw)
    return value


def probe(page, host="localhost"):
    page.goto(f"http://{host}:{PORT}/early-probe", wait_until="load")
    return page.evaluate("window.earlyCalls")


def main():
    handler = lambda *args, **kwargs: http.server.SimpleHTTPRequestHandler(
        *args, directory=str(ROOT / "tools" / "testpage"), **kwargs)
    socketserver.TCPServer.allow_reuse_address = True
    server = socketserver.TCPServer(("127.0.0.1", PORT), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    scratch = os.environ.get("TMPDIR", str(Path.home() / ".hermes" / "cache" / "scratch"))
    with tempfile.TemporaryDirectory(prefix="passkey-shield-test-", dir=scratch) as profile, sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            profile, headless=True, channel="chromium",
            args=[f"--disable-extensions-except={SRC}", f"--load-extension={SRC}",
                  "--disable-dev-shm-usage", "--no-first-run"],
        )
        try:
            sw = next(iter(ctx.service_workers), None) or ctx.wait_for_event("serviceworker", timeout=15000)
            sw_id = sw.url.split("/")[2]
            check("service worker found", sw.url.startswith("chrome-extension://"))
            configure(sw, **DEFAULTS)
            sw.evaluate("chrome.storage.local.set({blockedTotal: 0, blockedBySite: {}})")
            ctx.route("**/early-probe", lambda route: route.fulfill(content_type="text/html", body=PROBE))
            page = ctx.new_page()
            calls = probe(page)
            for name, result in zip(["get(publicKey) blocked by shield", "conditional get blocked by shield",
                                     "create(publicKey) blocked by shield"], calls):
                check(name, result == "blocked-by-shield", result)
            r4 = page.evaluate("""async msg => {
              try {
                await navigator.credentials.get({password: true, signal: AbortSignal.timeout(300)});
                return 'resolved:native';
              } catch (e) { return e.message === msg ? 'blocked-by-shield' : 'native:' + e.name; }
            }""", BLOCKED_MSG)
            check("get({password}) not intercepted", r4 != "blocked-by-shield", r4)
            markers = page.evaluate("""({marked: !!window.__passkey_shield__,
              watched: !!Navigator.prototype.__ps_watched__})""")
            check("engine injected (MAIN world)", all(markers.values()), json.dumps(markers))
            counter = wait_counts(sw, 3)
            check("blocked counter incremented (>=3)", counter["blockedTotal"] >= 3)
            check("per-site counter increments", counter["blockedBySite"].get("localhost") == 3)
            valid = page.evaluate("""async msg => {
              const publicKey = {challenge: new Uint8Array(32), rp: {name: 'Test'},
                user: {id: new Uint8Array(16), name: 't@t.t', displayName: 'T'},
                pubKeyCredParams: [{type: 'public-key', alg: -7}]};
              return Promise.all(['modal', 'conditional', 'create'].map(async kind => {
                try {
                  await navigator.credentials[kind === 'create' ? 'create' : 'get']({
                    publicKey, mediation: kind === 'conditional' ? 'conditional' : 'optional',
                    signal: AbortSignal.timeout(300)
                  });
                  return false;
                } catch (e) { return e.message === msg; }
              }));
            }""", BLOCKED_MSG)
            check("well-formed WebAuthn calls remain blocked", all(valid))
            wait_counts(sw, 6)
            support = page.evaluate("earlySupport")
            check("hide defaults OFF at first inline script", not any(support.values()))

            # Keep the real site active while loading the popup in another tab.
            popup = ctx.new_page()
            page.bring_to_front()
            popup.goto(f"chrome-extension://{sw_id}/popup/popup.html")
            popup.wait_for_function("() => document.getElementById('siteHost').textContent === 'localhost'")
            check("popup loads", popup.locator("#save").is_visible())
            check("popup shows active-site count", popup.locator("#siteCount").inner_text() == "blocked on this site: 6")
            popup.locator("button.info").first.click()
            check("tooltip supports click and title", popup.locator("#modalHelp").is_visible() and
                  bool(popup.locator("button.info").first.get_attribute("title")))
            popup.locator("button.info").first.press("Enter")
            check("tooltip closes with keyboard", popup.locator("#modalHelp").is_hidden())

            page.evaluate("""async () => {
              await Promise.all(Array.from({length: 20}, () => navigator.credentials.get({publicKey: {}}).catch(() => {})));
            }""")
            counter = wait_counts(sw, 26)
            check("burst counts are serialized", counter["blockedTotal"] == 26 and
                  counter["blockedBySite"].get("localhost") == 26)
            # Wait for the same queued operation's badge write before resetting.
            sw.evaluate("psCounterChain")
            check("badge shows global total", sw.evaluate("chrome.action.getBadgeText({})") == "26")
            popup.locator("#reset").click()
            popup.wait_for_function("() => document.getElementById('status').textContent === 'Counters reset'")
            counter = counters(sw)
            badge = sw.evaluate("chrome.action.getBadgeText({})")
            check("reset clears global, sites and badge", counter == {"blockedTotal": 0, "blockedBySite": {}} and badge == "")
            check("reset updates popup counts", popup.locator("#count").inner_text() == "blocked: 0" and
                  popup.locator("#siteCount").inner_text() == "blocked on this site: 0")

            popup.locator("#siteModal").uncheck()
            popup.locator("#saveSite").click()
            popup.wait_for_function("() => !document.getElementById('saveSite').disabled")
            saved = sw.evaluate("chrome.storage.sync.get('siteOverrides')")["siteOverrides"]
            check("popup saves site override", saved.get("localhost") == {
                "blockModal": False, "blockConditional": True, "blockCreate": True})
            calls = probe(page)
            check("site override applies before first call", calls[0].startswith("native:") and
                  calls[1:] == ["blocked-by-shield", "blocked-by-shield"], json.dumps(calls))
            calls = probe(page, "127.0.0.1")
            check("other hosts retain global fallback", calls == ["blocked-by-shield"] * 3)
            calls = probe(page, "sub.localhost")
            check("override does not leak to subdomains", calls == ["blocked-by-shield"] * 3)
            popup.locator("#clearSite").click()
            popup.wait_for_function("() => !document.getElementById('clearSite').disabled")
            check("clear override restores global values", popup.locator("#siteModal").is_checked() and
                  sw.evaluate("chrome.storage.sync.get('siteOverrides')")["siteOverrides"] == {})
            check("cleared override restores blocking", probe(page) == ["blocked-by-shield"] * 3)

            for bits in itertools.product([False, True], repeat=3):
                entry = dict(zip(["blockModal", "blockConditional", "blockCreate"], bits))
                configure(sw, siteOverrides={"localhost": entry})
                calls = probe(page)
                check("override combination " + "".join(str(int(bit)) for bit in bits),
                      all(result == "blocked-by-shield" if bit else result.startswith("native:")
                          for bit, result in zip(bits, calls)), json.dumps(calls))
            configure(sw, siteOverrides={"localhost": {"blockModal": False}})
            calls = probe(page)
            check("partial override inherits missing globals", calls[0].startswith("native:") and
                  calls[1:] == ["blocked-by-shield"] * 2)
            configure(sw, blockConditional=False)
            calls = probe(page)
            check("partial override follows changed global", all(c.startswith("native:") for c in calls[:2]) and
                  calls[2] == "blocked-by-shield")
            configure(sw, blockConditional=True, mode="custom", domains=["*.localhost"])
            check("custom wildcard scope includes override", probe(page)[0].startswith("native:"))
            check("custom scope excludes unrelated host", all(c.startswith("native:") for c in probe(page, "127.0.0.1")))
            configure(sw, mode="everywhere", domains=["*.localhost"], hideSupport=True)
            probe(page)
            check("scope exclusion wins over hide and override", not any(page.evaluate("earlySupport").values()) and
                  not page.evaluate("!!window.__passkey_shield__"))
            configure(sw, **DEFAULTS)
            probe(page)
            # Exercise the global Save control, not just a storage write.
            popup.locator("#hideSupport").check()
            check("global changes wait for Save", sw.evaluate("chrome.storage.sync.get('hideSupport')")["hideSupport"] is False)
            popup.locator("#save").click()
            popup.wait_for_function("() => document.getElementById('status').textContent === 'Saved. Reload the site.'")
            probe(page)
            support = page.evaluate("earlySupport")
            check("hide makes PublicKeyCredential undefined", support["publicKeyUndefined"])
            check("hide makes navigator.credentials unavailable", support["credentialsUnavailable"])
            check("hide applies at first inline script", page.evaluate("earlyCalls") == ["unavailable"] * 3)
            check("hide retains prototype rejection guard", page.evaluate("""async () => {
              try { await CredentialsContainer.prototype.get.call({}, {publicKey: {}}); }
              catch (e) { return e.message; }
            }""") == BLOCKED_MSG)
            configure(sw, blockModal=False, blockConditional=False, blockCreate=False)
            probe(page)
            check("hide-only works with all blockers OFF", all(page.evaluate("earlySupport").values()))
            configure(sw, enabled=False)
            probe(page)
            check("master OFF disables hide and blockers", not any(page.evaluate("earlySupport").values()) and
                  all(c.startswith("native:") for c in page.evaluate("earlyCalls")))
        finally:
            ctx.close()
            server.shutdown()
            server.server_close()

    failed = [r for r in RESULTS if not r[1]]
    print(f"\n{len(RESULTS) - len(failed)}/{len(RESULTS)} checks passed", flush=True)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
