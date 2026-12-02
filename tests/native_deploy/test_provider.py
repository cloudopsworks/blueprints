"""Credential-free tests for target, config, artifact and immutable-plan boundaries."""
import importlib.util
import io
import json
import os
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PREP = ROOT / "cd/deploy/common/provider/prepare.py"
PREP_SPEC = importlib.util.spec_from_file_location("prepare", PREP)
prepare = importlib.util.module_from_spec(PREP_SPEC)
PREP_SPEC.loader.exec_module(prepare)
REGISTRY = ROOT / "cd/deploy/container/native/registry.sh"
IMAGE = "example.azurecr.io/test/example@sha256:" + "1" * 64
ARM = "00000000-0000-0000-0000-000000000001"


class NativeConfig(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.work = Path(self.temp.name)
        self.source = self.work / "source"
        self.vars = self.source / ".cloudopsworks/vars"
        for directory in (self.vars / "helm", self.vars / "preview", self.vars / "apigw", self.work / "bp"):
            directory.mkdir(parents=True)
        self.env = {
            "GITHUB_WORKSPACE": str(self.work), "GITHUB_REPOSITORY_ID": "5564",
            "DEPLOY_PROVIDER": "AZURE", "DEPLOY_STAGE": "app", "DEPLOY_TARGET": "aks",
            "DEPLOY_SOURCE": "source", "DEPLOY_BLUEPRINT": "bp", "DEPLOY_DESTROY": "false",
            "DEPLOY_UNLOCK": "false", "DEPLOY_LOCK_ID": "", "DEPLOY_ENVIRONMENT": "dev",
            "DEPLOY_DEPLOYMENT": "develop/qualifier/dev", "DEPLOY_RELEASE": "example",
            "DEPLOY_PULL_REQUEST": "", "DEPLOY_AZURE_RG": "example-group",
            "DEPLOY_AZURE_TENANT": ARM, "DEPLOY_AZURE_CLIENT": ARM, "DEPLOY_AZURE_SUBSCRIPTION": ARM,
            "DEPLOY_IMAGE": IMAGE, "DEPLOY_ARTIFACT_PATH": "", "DEPLOY_CLUSTER": "example-aks",
            "DEPLOY_VERSION": "1.0.0", "GITHUB_EVENT_NAME": "workflow_dispatch",
            "DEPLOY_STATE": "azurerm:\n  resource_group_name: state-group\n  storage_account_name: statesave\n  container_name: states",
        }
        self.write("inputs-global.yaml", {"cloud": "azure", "cloud_type": "aks",
                   "preview": {"enabled": True, "domain": "preview.example.com"}})
        self.write("inputs-dev.yaml", {"namespace": "apps"})
        self.write("helm/values-dev.yaml", {})
        self.write("preview/inputs.yaml", {"namespace": "preview"})
        self.write("preview/values.yaml", {"ingress": {"rules": [{"http": {"paths": []}}]}})

    def write(self, filename, data):
        (self.vars / filename).write_text(json.dumps(data))

    def config(self, **env):
        return prepare.configuration({**self.env, **env}, self.work)

    def test_normalized_resolver_and_explicit_rejections(self):
        for name, message in (("functions", "Functions"), ("apigw", "API gateway policies"),
                              ("devicefarm", "device testing"), ("device-farm", "device testing"),
                              ("firebase-test-lab", "device testing")):
            with self.assertRaisesRegex(ValueError, f"DigitalOcean {message} is unsupported"):
                prepare.target("digitalocean", name, {})
        with self.assertRaisesRegex(ValueError, "DigitalOcean API gateway policies are unsupported"):
            prepare.target("DIGITALOCEAN", "doks", {"apis": {"enabled": True}})
        with self.assertRaisesRegex(ValueError, "DigitalOcean device testing is unsupported"):
            prepare.target("digitalocean", "null", {"flutter": {}})
        self.assertEqual(prepare.target("aws | azure | gcp | digitalocean", "eks | webapp", {}),
                         ("NONE", "none", False))
        self.assertEqual(prepare.target("gcp", "cloudrun", {}), ("GCP", "cloudrun", True))
        self.assertEqual(prepare.target("aws", "eks", {})[:2], ("AWS", "kubernetes"))

    def test_canonical_state_scope_and_no_lock_bypass(self):
        result = self.config()
        self.assertEqual(result["kind"], "kubernetes")
        self.assertTrue(result["backend"]["use_oidc"])
        self.assertTrue(result["backend"]["use_azuread_auth"])
        self.assertEqual(result["backend"]["key"],
                         "blueprints/5564/azure/kubernetes/develop/qualifier/dev/dev/release/example.tfstate")
        destroy = self.config(DEPLOY_DESTROY="true", DEPLOY_IMAGE="", DEPLOY_VERSION="2.0.0")
        self.assertEqual(destroy["backend"], result["backend"])
        self.assertEqual(destroy["artifact"], {"destroy": True})
        with self.assertRaisesRegex(ValueError, "manual dispatch"):
            self.config(DEPLOY_UNLOCK="true", DEPLOY_LOCK_ID=ARM, GITHUB_EVENT_NAME="pull_request")
        with self.assertRaisesRegex(ValueError, "lock ID"):
            self.config(DEPLOY_UNLOCK="true", DEPLOY_LOCK_ID="-force")
        with self.assertRaisesRegex(ValueError, "deployment name segment"):
            self.config(DEPLOY_DEPLOYMENT="release/../prod")
        with self.assertRaisesRegex(ValueError, "explicit azurerm"):
            self.config(DEPLOY_STATE='{"type":"local"}')

    def test_azure_apim_companion_has_independent_state(self):
        self.write("inputs-global.yaml", {"cloud": "AZURE", "cloud_type": "aks", "apis": {"enabled": True}})
        self.write("apigw/apis-dev.yaml", {"azure": {"apim": {"api_management_name": "api", "openapi_path": "api.yaml"}}})
        result = self.config(DEPLOY_STAGE="api", DEPLOY_TARGET="apim", DEPLOY_IMAGE="")
        self.assertEqual(result["kind"], "apim")
        self.assertEqual(result["mode"], "openapi")
        self.assertEqual(result["artifact_path"], "api.yaml")
        self.assertIn("/azure/apim/", result["backend"]["key"])
        self.assertEqual(result["settings"]["resource_group"], "example-group")

    def test_azure_standalone_apim_uses_primary_target_yaml(self):
        self.write("inputs-global.yaml", {"cloud": "AZURE", "cloud_type": "apim"})
        self.write("inputs-dev.yaml", {"azure": {"apim": {"api_management_name": "primary",
                   "openapi_path": "primary.yaml"}}})
        self.write("apigw/apis-dev.yaml", {"azure": {"apim": {"api_management_name": "companion",
                   "openapi_path": "companion.yaml"}}})
        result = self.config(DEPLOY_STAGE="api", DEPLOY_TARGET="apim", DEPLOY_IMAGE="")
        self.assertEqual(result["artifact_path"], "primary.yaml")
        self.assertEqual(result["settings"]["api_management_name"], "primary")

    def test_web_app_modes_and_immutable_image_required(self):
        self.write("inputs-global.yaml", {"cloud": "AZURE", "cloud_type": "webapp"})
        self.write("inputs-dev.yaml", {"azure": {"webapp": {"artifact_mode": "image"}}})
        image = self.config(DEPLOY_TARGET="webapp")
        self.assertEqual(image["artifact"]["image"], IMAGE)
        with self.assertRaisesRegex(ValueError, "immutable image reference"):
            self.config(DEPLOY_TARGET="webapp", DEPLOY_IMAGE="helper.azurecr.io/example:latest")
        self.write("inputs-dev.yaml", {"azure": {"artifact_path": "bin/output"}})
        package = self.config(DEPLOY_TARGET="webapp", DEPLOY_IMAGE="")
        self.assertEqual((package["mode"], package["artifact_path"]), ("package", "bin/output"))

    def test_helm_preserves_legacy_repo_keys_and_boolean_overrides(self):
        self.write("inputs-dev.yaml", {"namespace": "apps", "helm_repo_url": "https://charts.example.com",
                   "helm_chart_name": "blueprint-app", "helm_chart_version": "1.2.3",
                   "helm_values_overrides": {"ingress.tls.enabled": False}})
        result = self.config()
        self.assertEqual(result["settings"]["chart"], "blueprint-app")
        self.assertEqual(result["settings"]["chart_repository"], "https://charts.example.com")
        self.assertEqual(result["settings"]["chart_version"], "1.2.3")
        values = json.loads(Path(result["settings"]["values_files"][0]).read_text())
        self.assertIs(values["ingress"]["tls"]["enabled"], False)
        self.write("inputs-dev.yaml", {"namespace": "apps", "helm_repo_url": "https://charts.example.com",
                   "helm_chart_name": "blueprint-app"})
        with self.assertRaisesRegex(ValueError, "exact remote Helm chart version"):
            self.config()

    def test_destroy_does_not_read_missing_chart_or_values(self):
        for name in ("azure", "digitalocean"):
            with self.subTest(provider=name):
                self.write("inputs-global.yaml", {"cloud": name, "cloud_type": "kubernetes"})
                self.write("inputs-dev.yaml", {"namespace": "apps", "helm_chart_path": "old-chart"})
                (self.vars / "helm/values-dev.yaml").unlink(missing_ok=True)
                result = self.config(DEPLOY_PROVIDER=name.upper(), DEPLOY_TARGET="kubernetes",
                                     DEPLOY_DESTROY="true", DEPLOY_IMAGE="",
                                     DEPLOY_STATE=(self.env["DEPLOY_STATE"] if name == "azure" else
                                                   '{"type":"spaces","region":"nyc3","bucket":"native-state"}'))
                self.assertTrue(result["settings"]["chart"].endswith("/source/old-chart"))
                self.assertNotIn("values_files", result["settings"])

    def test_doks_preview_isolated_overrides_and_private_state(self):
        self.write("inputs-global.yaml", {"cloud": "DIGITALOCEAN", "cloud_type": "doks",
                   "preview": {"enabled": True, "domain": "preview.example.com"}})
        self.write("preview/inputs.yaml", {"digitalocean": {"kubernetes": {"cluster_name": "test-doks",
                   "values_overrides": {"ingress.annotations.cert-manager\\.io/cluster-issuer": "letsencrypt"}}}})
        args = {"DEPLOY_PROVIDER": "DIGITALOCEAN", "DEPLOY_STAGE": "preview",
                "DEPLOY_PULL_REQUEST": "pr43", "DEPLOY_TARGET": "doks",
                "DEPLOY_STATE": "spaces:\n  region: nyc3\n  bucket: native-state"}
        result = self.config(**args)
        self.assertEqual(result["backend"]["endpoints"], {"s3": "https://nyc3.digitaloceanspaces.com"})
        self.assertTrue(result["backend"]["use_lockfile"])
        self.assertEqual(result["release_name"], "example-pr43")
        self.assertEqual(result["settings"]["namespace"], "example-pr43")
        self.assertTrue(result["settings"]["create_namespace"])
        ingress = json.loads(Path(result["settings"]["values_files"][0]).read_text())["ingress"]
        self.assertEqual(ingress["rules"][0]["host"], "example-pr43.preview.example.com")
        self.assertEqual(ingress["annotations"]["cert-manager.io/cluster-issuer"], "letsencrypt")
        destroy = self.config(**args, DEPLOY_DESTROY="true", DEPLOY_IMAGE="")
        self.assertEqual(destroy["backend"], result["backend"])
        self.assertEqual(destroy["artifact"], {})

    def test_preview_fork_and_close_rejected_before_config_materialization(self):
        event = self.work / "event.json"
        event.write_text(json.dumps({"action": "opened", "number": 13, "pull_request": {
            "head": {"repo": {"id": 999}}, "base": {"repo": {"id": 5564}}
        }}))
        args = {"DEPLOY_STAGE": "preview", "DEPLOY_PULL_REQUEST": "pr13",
                "GITHUB_EVENT_NAME": "pull_request", "GITHUB_EVENT_PATH": str(event)}
        with self.assertRaisesRegex(ValueError, "same-repository"):
            self.config(**args)
        altered = json.loads(event.read_text())
        altered["action"] = "closed"
        altered["pull_request"]["head"]["repo"]["id"] = 5564
        event.write_text(json.dumps(altered))
        with self.assertRaisesRegex(ValueError, "close events may only destroy"):
            self.config(**args)

    def test_blue_green_rejected_and_no_overlay_provider_switch(self):
        self.write("inputs-dev.yaml", {"blue_green": {"enabled": True}})
        with self.assertRaisesRegex(ValueError, "blue/green is unsupported"):
            self.config()
        self.write("inputs-dev.yaml", {"argocd": {"enabled": True}})
        with self.assertRaisesRegex(ValueError, "Argo CD is unsupported"):
            self.config()
        self.write("inputs-dev.yaml", {"cloud": "AWS"})
        with self.assertRaisesRegex(ValueError, "cannot switch providers"):
            self.config()

    def test_archive_preserves_function_root_and_detects_changed_artifact(self):
        incoming = self.source / "build_artifacts"
        incoming.mkdir()
        with tarfile.open(incoming / "deploy.tgz", "w:gz") as archive:
            entry = tarfile.TarInfo("host.json")
            entry.size = 2
            archive.addfile(entry, io.BytesIO(b"{}"))
        artifact = prepare.prepare_artifact(self.source, self.work, "function", "deploy.tgz", "package")
        path = Path(artifact["package_path"])
        prepare.verify_function_zip(path)
        old = prepare.attest(self.work)
        path.write_bytes(b"changed")
        self.assertNotEqual(prepare.attest(self.work), old)

    def test_rejects_archive_traversal_and_staging_links(self):
        incoming = self.source / "build_artifacts"
        incoming.mkdir()
        with tarfile.open(incoming / "archive.tgz", "w:gz") as archive:
            entry = tarfile.TarInfo("../escape")
            entry.size = 1
            archive.addfile(entry, io.BytesIO(b"1"))
        with self.assertRaisesRegex(ValueError, "Unsafe deployment archive member"):
            prepare.prepare_artifact(self.source, self.work, "static", "archive.tgz", "static")
        self.assertFalse((self.work / "escape").exists())
        with self.assertRaisesRegex(ValueError, "stay inside"):
            prepare.prepare_artifact(self.source, self.work, "static", "../escape", "static")

    def test_registry_host_allowlist_before_authentication(self):
        out = self.work / "registry.out"
        env = dict(os.environ, STEP="route", DEPLOY_PROVIDER="AZURE", GITHUB_WORKSPACE=str(self.work),
                   DEPLOY_SOURCE="source", DEPLOY_ENVIRONMENT="dev", PROJECT_OWNER="owner", PROJECT_KEY="key",
                   PREVIEW="false", DEFAULT_REGISTRY="real.azurecr.io.tld", GITHUB_OUTPUT=str(out))
        bad = subprocess.run(["bash", str(REGISTRY)], env=env, capture_output=True, text=True)
        self.assertNotEqual(bad.returncode, 0)
        self.assertIn("bare Azure Container Registry login host", bad.stdout)
        env["DEFAULT_REGISTRY"] = "realregistry.azurecr.io"
        subprocess.run(["bash", str(REGISTRY)], env=env, check=True)
        self.assertIn("repository=realregistry.azurecr.io/owner/key", out.read_text())


if __name__ == "__main__":
    unittest.main()
