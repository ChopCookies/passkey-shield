#!/usr/bin/env python3
"""Build distributable packages for Passkey Shield.

  dist/chromium/  - unpacked, load via chrome://extensions (Chrome, Edge, Brave, Vivaldi...)
  dist/opera/     - unpacked, load via opera:extensions (identical engine, own folder)
  dist/firefox/   - unpacked + zipped (passkey-shield-firefox.zip) for about:debugging / AMO

Run: python3 tools/build.py
"""
import json
import shutil
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"
DIST = ROOT / "dist"

COPY = [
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


def validate_manifest(manifest: dict, label: str) -> None:
    """Check package metadata shared by the Chromium/Opera and Firefox builds.

    Opera's manifest reference limits description to 132 characters:
    https://help.opera.com/en/extensions/manifest/#description
    """
    if not isinstance(manifest, dict) or manifest.get("manifest_version") != 3:
        raise ValueError(f"{label}: expected a Manifest V3 extension")
    for field in ("name", "version", "description"):
        if not isinstance(manifest.get(field), str) or not manifest[field].strip():
            raise ValueError(f"{label}: {field} must be a nonempty string")
    description_length = len(manifest["description"])
    if description_length > 132:
        raise ValueError(f"{label}: description is {description_length} characters; maximum is 132")


def validate_package(out: Path, manifest_src: str, archive: Path | None = None) -> None:
    """Check the actual manifest/resources being delivered, including ZIP root."""
    manifest_path = out / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    validate_manifest(manifest, str(manifest_path))
    if manifest != json.loads((SRC / manifest_src).read_text(encoding="utf-8")):
        raise ValueError(f"{manifest_path}: packaged manifest differs from source")
    resources = [*manifest.get("icons", {}).values()]
    action = manifest.get("action", {})
    resources.extend(action.get("default_icon", {}).values())
    if action.get("default_popup"):
        resources.append(action["default_popup"])
    background = manifest.get("background", {})
    resources.extend(background.get("scripts", []))
    if background.get("service_worker"):
        resources.append(background["service_worker"])
    for relative in resources:
        path = (out / relative).resolve()
        if not path.is_relative_to(out.resolve()) or not path.is_file():
            raise ValueError(f"{manifest_path}: missing package resource {relative}")
    if archive:
        expected = {f.relative_to(out).as_posix(): f for f in out.rglob("*") if f.is_file()}
        with zipfile.ZipFile(archive) as z:
            names = z.namelist()
            if "manifest.json" not in names or len(names) != len(expected) or set(names) != set(expected):
                raise ValueError(f"{archive}: ZIP must contain manifest.json at root and exactly the built files")
            if z.testzip() is not None:
                raise ValueError(f"{archive}: corrupt ZIP member")
            for name, source in expected.items():
                if z.read(name) != source.read_bytes():
                    raise ValueError(f"{archive}: archived {name} differs from build output")


def build(target: str, manifest_src: str, zip_name: str | None) -> Path:
    # Reject bad source metadata before removing an existing build.
    validate_manifest(json.loads((SRC / manifest_src).read_text(encoding="utf-8")), manifest_src)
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
    core_code = (SRC / "shared" / "core.js").read_text(encoding="utf-8")
    sw_code = sw_path.read_text(encoding="utf-8")
    if "//__INLINE_CORE__" not in sw_code:
        raise RuntimeError("sw.js is missing the //__INLINE_CORE__ marker")
    sw_path.write_text(sw_code.replace("//__INLINE_CORE__", core_code, 1), encoding="utf-8")
    shutil.copy2(SRC / manifest_src, out / "manifest.json")
    validate_package(out, manifest_src)
    print(f"built dist/{target}/ (manifest.json <- {manifest_src})")
    if zip_name:
        zp = DIST / zip_name
        if zp.exists():
            zp.unlink()
        with zipfile.ZipFile(zp, "w", zipfile.ZIP_DEFLATED) as z:
            for f in sorted(out.rglob("*")):
                if f.is_file():
                    # Stable archive metadata makes checked-in builds reproducible.
                    info = zipfile.ZipInfo(f.relative_to(out).as_posix(), (2026, 1, 1, 0, 0, 0))
                    info.compress_type = zipfile.ZIP_DEFLATED
                    info.create_system = 3
                    info.external_attr = 0o100644 << 16
                    z.writestr(info, f.read_bytes())
        validate_package(out, manifest_src, zp)
        print(f"zipped dist/{zip_name}")
    return out


def main() -> None:
    # Preflight all templates before replacing any distributable.
    for name in ("manifest.chromium.json", "manifest.firefox.json"):
        validate_manifest(json.loads((SRC / name).read_text(encoding="utf-8")), name)
    build("chromium", "manifest.chromium.json", "passkey-shield-chromium.zip")
    build("opera", "manifest.chromium.json", "passkey-shield-opera.zip")
    build("firefox", "manifest.firefox.json", "passkey-shield-firefox.zip")
    print("done (all manifests and ZIP contents validated)")


if __name__ == "__main__":
    main()
