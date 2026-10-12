#!/usr/bin/env python3
"""Debug: inspect what the Passkey Shield SW registered and whether the
engine is injected into a page. Uses Promise.race so no call can hang."""
import json
import sys
import threading
import http.server
import socketserver
import os
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "dist" / "chromium"
PROFILE = ROOT / ".browser-profile"
PORT = 8766


def serve():
    os.chdir(ROOT / "tools" / "testpage")
    handler = http.server.SimpleHTTPRequestHandler
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(("127.0.0.1", PORT), handler) as httpd:
        httpd.serve_forever()


threading.Thread(target=serve, daemon=True).start()

with sync_playwright() as p:
    ctx = p.chromium.launch_persistent_context(
        str(PROFILE), headless=True, channel="chromium",
        args=[f"--disable-extensions-except={SRC}", f"--load-extension={SRC}",
              "--disable-dev-shm-usage", "--no-first-run"],
    )
    sw_id = None
    deadline = time.time() + 15
    while time.time() < deadline and not sw_id:
        for sw in list(ctx.service_workers) + list(ctx.background_pages):
            if "chrome-extension://" in (sw.url or ""):
                sw_id = sw.url.split("/")[2]
                break
        if not sw_id:
            time.sleep(0.25)
    print("SW:", sw_id, flush=True)

    sw = next((s for s in ctx.service_workers if "chrome-extension://" in s.url), None)
    if sw:
        time.sleep(3)  # let psSchedule settle
        try:
            print("typeof psSchedule:", sw.evaluate("typeof psSchedule"), flush=True)
            print("typeof psApplyCfg:", sw.evaluate("typeof psApplyCfg"), flush=True)
        except Exception as e:
            print("fn probe failed:", repr(e), flush=True)
        try:
            print("typeof PS_DEFAULTS:", sw.evaluate("typeof PS_DEFAULTS"), flush=True)
            print("typeof chrome:", sw.evaluate("typeof chrome"), flush=True)
            print("typeof importScripts:", sw.evaluate("typeof importScripts"), flush=True)
        except Exception as e:
            print("state probe failed:", repr(e), flush=True)
        try:
            err = sw.evaluate("""() => psApplyCfg().then(() => 'applied-ok').catch(e => 'apply-error: ' + e.message)""")
            print("manual apply:", err, flush=True)
        except Exception as e:
            print("manual apply threw:", repr(e), flush=True)
        time.sleep(1)
        try:
            reg = sw.evaluate("chrome.scripting.getRegisteredContentScripts()")
            print("registered:", json.dumps(reg, indent=1)[:2000], flush=True)
        except Exception as e:
            print("getRegisteredContentScripts failed:", repr(e), flush=True)
        try:
            cfg = sw.evaluate("chrome.storage.sync.get(null)")
            print("sync cfg:", json.dumps(cfg), flush=True)
        except Exception as e:
            print("storage read failed:", repr(e), flush=True)
    else:
        print("NO SW", flush=True)

    page = ctx.new_page()
    page.goto(f"http://localhost:{PORT}/", wait_until="domcontentloaded", timeout=15000)
    page.wait_for_timeout(1500)

    marks = page.evaluate("""() => ({
        marked: !!window.__passkey_shield__,
        watched: !!(window.Navigator && window.Navigator.prototype.__ps_watched__)
    })""")
    print("markers:", json.dumps(marks), flush=True)

    raced = page.evaluate("""() => Promise.race([
        navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32).buffer } })
            .then(() => 'resolved:native')
            .catch(e => 'rejected:' + e.name + ':' + e.message),
        new Promise(r => setTimeout(() => r('TIMEOUT-3s'), 3000))
    ])""")
    print("get(publicKey):", raced, flush=True)

    ctx.close()
