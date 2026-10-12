#!/usr/bin/env python3
"""Real-browser verification for Passkey Shield (local test page, no network).

Loads the unpacked extension in headless Chromium (full binary, new headless
mode - extensions require it), serves tools/testpage/ on localhost, then checks:
  1. navigator.credentials.get({publicKey}) is blocked by the extension
     (rejection message "Passkey blocked by Passkey Shield", not a native error)
  2. navigator.credentials.create({publicKey}) is blocked the same way
  3. conditional get (autofill) is blocked
  4. non-WebAuthn credential calls reach the native implementation
  5. engine markers present in the MAIN world
  6. blocked counter incremented in the background storage
  7. popup loads
Run: .venv/bin/python tools/browser_test.py
"""
import http.server
import json
import os
import socketserver
import sys
import threading
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "dist" / "chromium"   # built by tools/build.py (needs manifest.json)
PROFILE = ROOT / ".browser-profile"
PORT = 8765
BLOCKED_MSG = "Passkey blocked by Passkey Shield"

RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append((name, ok, detail))
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  [{detail}]" if detail else ""), flush=True)


def serve():
    os.chdir(ROOT / "tools" / "testpage")
    handler = http.server.SimpleHTTPRequestHandler
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(("127.0.0.1", PORT), handler) as httpd:
        httpd.serve_forever()


def main():
    t = threading.Thread(target=serve, daemon=True)
    t.start()

    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            str(PROFILE),
            headless=True,
            channel="chromium",  # full Chromium, new headless mode (extension support)
            args=[
                f"--disable-extensions-except={SRC}",
                f"--load-extension={SRC}",
                "--disable-dev-shm-usage",
                "--no-first-run",
            ],
        )

        # --- find the extension service worker to get its ID ---
        sw_id = None
        deadline = time.time() + 15
        while time.time() < deadline and not sw_id:
            for sw in list(ctx.service_workers) + list(ctx.background_pages):
                if "chrome-extension://" in (sw.url or ""):
                    sw_id = sw.url.split("/")[2]
                    break
            if not sw_id:
                time.sleep(0.25)
        check("service worker found", bool(sw_id), sw_id or "not found")

        page = ctx.new_page()
        page.goto(f"http://localhost:{PORT}/", wait_until="domcontentloaded", timeout=15000)
        page.wait_for_timeout(1000)

        # --- 1: modal get must be blocked by US (not a native error) ---
        r1 = page.evaluate("""(msg) => navigator.credentials.get({
              publicKey: { challenge: new Uint8Array(32).buffer }
            }).then(() => 'resolved:native').catch(e => e.message === msg ? 'blocked-by-shield' : 'native:' + e.name)""",
            BLOCKED_MSG)
        check("get(publicKey) blocked by shield", r1 == "blocked-by-shield", f"got: {r1}")

        # --- 2: create must be blocked ---
        r2 = page.evaluate("""(msg) => navigator.credentials.create({
              publicKey: {
                challenge: new Uint8Array(32).buffer,
                rp: { name: 'Test' },
                user: { id: new Uint8Array(16).buffer, name: 't@t.t', displayName: 'T' },
                pubKeyCredParams: [{ type: 'public-key', alg: -7 }]
              }
            }).then(() => 'resolved:native').catch(e => e.message === msg ? 'blocked-by-shield' : 'native:' + e.name)""",
            BLOCKED_MSG)
        check("create(publicKey) blocked by shield", r2 == "blocked-by-shield", f"got: {r2}")

        # --- 3: conditional get (autofill) must be blocked ---
        r3 = page.evaluate("""(msg) => navigator.credentials.get({
              publicKey: { challenge: new Uint8Array(32).buffer },
              mediation: 'conditional'
            }).then(() => 'resolved:native').catch(e => e.message === msg ? 'blocked-by-shield' : 'native:' + e.name)""",
            BLOCKED_MSG)
        check("conditional get blocked by shield", r3 == "blocked-by-shield", f"got: {r3}")

        # --- 4: non-WebAuthn pass-through: reaches native impl ---
        r4 = page.evaluate("""(msg) => navigator.credentials.get({
              password: true
            }).then(() => 'resolved:native').catch(e => e.message === msg ? 'blocked-by-shield' : 'native-or-ok:' + e.name)""",
            BLOCKED_MSG)
        check("get({password}) not intercepted", r4 != "blocked-by-shield", f"got: {r4}")

        # --- 5: engine markers in MAIN world ---
        r5 = page.evaluate("""() => ({
              marked: !!window.__passkey_shield__,
              watched: !!(window.Navigator && window.Navigator.prototype.__ps_watched__)
            })""")
        check("engine injected (MAIN world)", bool(r5.get("marked")) and bool(r5.get("watched")), json.dumps(r5))

        # --- 6: blocked counter incremented via relay -> background ---
        time.sleep(2)
        counter = {"blockedTotal": 0}
        try:
            sw = next((s for s in ctx.service_workers if "chrome-extension://" in s.url), None)
            if sw is not None:
                counter = sw.evaluate("chrome.storage.local.get({blockedTotal: 0})")
        except Exception as e:
            check("counter readable", False, repr(e))
        check("blocked counter incremented (>=3)", counter.get("blockedTotal", 0) >= 3,
              f"blockedTotal={counter.get('blockedTotal')}")

        # --- 7: popup loads ---
        try:
            ppage = ctx.new_page()
            ppage.goto(f"chrome-extension://{sw_id}/popup/popup.html", timeout=5000)
            ppage.wait_for_selector("#save", timeout=3000)
            check("popup loads", True)
            ppage.close()
        except Exception as e:
            check("popup loads", False, repr(e))

        ctx.close()

    failed = [r for r in RESULTS if not r[1]]
    print(f"\n{len(RESULTS) - len(failed)}/{len(RESULTS)} checks passed", flush=True)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
