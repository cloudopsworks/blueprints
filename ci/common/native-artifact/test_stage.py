import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from stage import stage

class ArtifactStaging(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.workspace = Path(temp.name).resolve()
        self.source = self.workspace / "source"
        self.overlay = self.source / ".cloudopsworks/vars/inputs-dev.yaml"
        self.overlay.parent.mkdir(parents=True)
        (self.overlay.parent / "inputs-global.yaml").write_text("{}")

    def run_stage(self, cloud="AZURE", kind="static", path="build/site", **settings):
        self.overlay.write_text(json.dumps({cloud.lower(): {"artifact_path": path, kind: settings}}))
        return stage(self.source, self.workspace, cloud, kind, "dev")

    def test_static_preserves_hidden_and_relative_paths(self):
        site = self.source / "build/site/.well-known"
        site.mkdir(parents=True)
        (site / "asset").write_text("public")
        for provider in ("AZURE", "DIGITALOCEAN"):
            out = self.run_stage(provider)
            self.assertEqual((out / "build/site/.well-known/asset").read_text(), "public")
            self.assertFalse((out / ".cloudopsworks").exists())

    def test_application_supplied_zip_is_byte_identical(self):
        package = self.source / "package.zip"
        with zipfile.ZipFile(package, "w") as archive:
            archive.writestr("host.json", "{}")
        out = self.run_stage(kind="function", path="package.zip")
        self.assertEqual((out / "package.zip").read_bytes(), package.read_bytes())

    def test_image_does_not_stage_anything(self):
        self.assertIsNone(self.run_stage(kind="webapp", artifact_mode="image"))

    def test_forbids_checkout_root_traversal_and_no_output(self):
        for bad in (".", "..", "../foo", "/sensitive", ".git", ".github/run", ".cloudopsworks/vars", "missing"):
            with self.subTest(bad=bad), self.assertRaises((ValueError, FileNotFoundError)):
                self.run_stage(path=bad)

    def test_inherited_webapp_mode_merges_with_overlay(self):
        (self.overlay.parent / "inputs-global.yaml").write_text('{"azure":{"webapp":{"artifact_mode":"image"}}}')
        self.assertIsNone(self.run_stage(kind="webapp", location="eastus"))

    def test_link_and_env_are_not_uploaded(self):
        site = self.source / "build/site"
        site.mkdir(parents=True)
        (site / "secret-link").symlink_to(self.overlay)
        with self.assertRaises(ValueError):
            self.run_stage()
        (site / "secret-link").unlink()
        (site / ".env").write_text("hidden")
        with self.assertRaises(ValueError):
            self.run_stage()

if __name__ == "__main__":
    unittest.main()
