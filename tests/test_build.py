"""Submission-package checks; no browser or third-party dependencies needed."""
import importlib.util
import json
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch
import zipfile

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("passkey_build", ROOT / "tools" / "build.py")
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


class PackageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        shutil.copytree(ROOT / "src", self.root / "src")
        self.globals = patch.multiple(builder, ROOT=self.root, SRC=self.root / "src", DIST=self.root / "dist")
        self.globals.start()
        self.addCleanup(self.globals.stop)

    def test_description_limit_including_the_original_rejected_value(self):
        manifest = json.loads((builder.SRC / "manifest.chromium.json").read_text())
        for description in ["x" * 133, "Blocks passkey (WebAuthn) login prompts, autofill suggestions and creation nudges. Works on Chrome, Chromium, Opera, Edge, Brave and Firefox."]:
            with self.subTest(length=len(description)):
                with self.assertRaisesRegex(ValueError, "maximum is 132"):
                    builder.validate_manifest({**manifest, "description": description}, "opera")
        builder.validate_manifest({**manifest, "description": "x" * 132}, "opera")

    def test_invalid_source_does_not_remove_existing_distribution(self):
        out = builder.DIST / "opera"
        out.mkdir(parents=True)
        sentinel = out / "existing-package"
        sentinel.write_text("keep")
        source = builder.SRC / "manifest.chromium.json"
        manifest = json.loads(source.read_text())
        source.write_text(json.dumps({**manifest, "description": "x" * 141}))
        with self.assertRaisesRegex(ValueError, "141 characters"):
            builder.build("opera", source.name, "opera.zip")
        self.assertEqual(sentinel.read_text(), "keep")

    def test_all_targets_have_correct_manifest_at_archive_root_and_exact_resources(self):
        builder.main()
        for target, template in [("chromium", "chromium"), ("opera", "chromium"), ("firefox", "firefox")]:
            with self.subTest(target=target):
                archive = builder.DIST / f"passkey-shield-{target}.zip"
                out = builder.DIST / target
                builder.validate_package(out, f"manifest.{template}.json", archive)
                with zipfile.ZipFile(archive) as z:
                    manifest = json.loads(z.read("manifest.json"))
                    self.assertEqual(manifest["version"], json.loads((builder.SRC / f"manifest.{template}.json").read_text())["version"])
                    self.assertLessEqual(len(manifest["description"]), 132)
                    self.assertEqual(set(z.namelist()), {*builder.COPY, "manifest.json"})
                    self.assertNotIn("//__INLINE_CORE__", z.read("background/sw.js").decode())
                    if target == "opera":
                        self.assertEqual(manifest["manifest_version"], 3)
                        self.assertEqual(manifest["background"], {"service_worker": "background/sw.js"})
                        self.assertNotIn("browser_specific_settings", manifest)
                    if target == "firefox":
                        self.assertEqual(manifest["browser_specific_settings"]["gecko"]["data_collection_permissions"]["required"], ["none"])

    def test_rebuild_produces_identical_opera_zip(self):
        builder.build("opera", "manifest.chromium.json", "opera.zip")
        first = (builder.DIST / "opera.zip").read_bytes()
        builder.build("opera", "manifest.chromium.json", "opera.zip")
        self.assertEqual(first, (builder.DIST / "opera.zip").read_bytes())

    def test_missing_manifest_resource_is_rejected(self):
        out = builder.build("opera", "manifest.chromium.json", "opera.zip")
        (out / "icons" / "icon128.png").unlink()
        with self.assertRaisesRegex(ValueError, "missing package resource"):
            builder.validate_package(out, "manifest.chromium.json")

    def test_nested_root_and_stale_archive_are_rejected(self):
        out = builder.build("opera", "manifest.chromium.json", "opera.zip")
        archive = builder.DIST / "wrong-root.zip"
        with zipfile.ZipFile(archive, "w") as z:
            for file in out.rglob("*"):
                if file.is_file():
                    z.write(file, "opera/" + file.relative_to(out).as_posix())
        with self.assertRaisesRegex(ValueError, "manifest.json at root"):
            builder.validate_package(out, "manifest.chromium.json", archive)
        archive = builder.DIST / "stale.zip"
        with zipfile.ZipFile(archive, "w") as z:
            for file in out.rglob("*"):
                if file.is_file():
                    z.writestr(file.relative_to(out).as_posix(), b"{}" if file.name == "manifest.json" else file.read_bytes())
        with self.assertRaisesRegex(ValueError, "archived manifest.json differs"):
            builder.validate_package(out, "manifest.chromium.json", archive)


if __name__ == "__main__":
    unittest.main()
