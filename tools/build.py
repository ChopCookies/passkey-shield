#!/usr/bin/env python3
"""Build distributable packages for Passkey Shield.

  dist/chromium/  - unpacked, load via chrome://extensions (Chrome, Edge, Brave, Vivaldi...)
  dist/opera/     - unpacked, load via opera:extensions (identical engine, own folder)
  dist/firefox/   - unpacked + zipped (passkey-shield-firefox.zip) for about:debugging / AMO

Run: python3 tools/build.py
"""
import shutil
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"
DIST = ROOT / "dist"

COPY = [
    "shared/core.js",
    "background/sw.js",
    "content/relay.js",
    "popup/popup.html",
    "popup/popup.css",
    "popup/popup.js",
    "engine/patch_all.js",
    "engine/patch_modal.js",
    "engine/patch_conditional.js",
    "engine/patch_create.js",
    "engine/patch_modal_conditional.js",
    "engine/patch_modal_create.js",
    "engine/patch_conditional_create.js",
    "icons/icon16.png",
    "icons/icon32.png",
    "icons/icon48.png",
    "icons/icon128.png",
]


def build(target: str, manifest_src: str, zip_name: str | None) -> Path:
    out = DIST / target
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    for rel in COPY:
        dst = out / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(SRC / rel, dst)
    # Inline shared/core.js into sw.js (importScripts is unreliable here).
    sw_path = out / "background" / "sw.js"
    core_code = (SRC / "shared" / "core.js").read_text()
    sw_code = sw_path.read_text()
    if "//__INLINE_CORE__" not in sw_code:
        raise RuntimeError("sw.js is missing the //__INLINE_CORE__ marker")
    sw_path.write_text(sw_code.replace("//__INLINE_CORE__", core_code, 1))
    shutil.copy2(SRC / manifest_src, out / "manifest.json")
    print(f"built dist/{target}/ (manifest.json <- {manifest_src})")
    if zip_name:
        zp = DIST / zip_name
        if zp.exists():
            zp.unlink()
        with zipfile.ZipFile(zp, "w", zipfile.ZIP_DEFLATED) as z:
            for f in sorted(out.rglob("*")):
                if f.is_file():
                    z.write(f, f.relative_to(out))
        print(f"zipped dist/{zip_name}")
    return out


build("chromium", "manifest.chromium.json", "passkey-shield-chromium.zip")
build("opera", "manifest.chromium.json", "passkey-shield-opera.zip")
build("firefox", "manifest.firefox.json", "passkey-shield-firefox.zip")
print("done")
