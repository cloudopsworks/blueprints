"""Exercise the actual lifecycle command boundaries with an inert Terragrunt double."""
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "cd/deploy/common/provider/lifecycle.sh"
LOCK = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"

FAKE = """#!/usr/bin/env bash
set -euo pipefail
[[ "$1 $2 $3 $4" == '--non-interactive --no-color run --' ]]
shift 4
printf '%s\\n' "$*" >> "$RUN_DIR/operations"
case "$1" in
  init|force-unlock) ;;
  plan)
    [[ "$*" != *-lock=false* ]]
    for arg in "$@"; do
      [[ "$arg" != -out=* ]] || printf 'saved plan\\n' > "${arg#-out=}"
    done
    ;;
  show)
    case "$TAMPER" in
      artifact) echo secret > "$RUN_DIR/artifacts/asset" ;;
      plan) echo changed > "$RUN_DIR/plan.tfplan" ;;
    esac
    printf '{"resource_changes":[{"change":{"actions":["create"]}}]}\\n'
    ;;
  apply)
    [[ "$*" != *-lock=false* ]]
    [[ "$(cat "${@: -1}")" == 'saved plan' ]]
    ;;
esac
"""


class Lifecycle(unittest.TestCase):
    def run_lifecycle(self, op, tamper=""):
        with tempfile.TemporaryDirectory() as name:
            work = Path(name)
            bin_dir = work / "bin"
            bin_dir.mkdir()
            tg = bin_dir / "terragrunt"
            tg.write_text(FAKE)
            tg.chmod(0o700)
            (work / "artifacts").mkdir()
            (work / "artifacts/asset").write_text("build artifact")
            (work / "deployment.json").write_text(json.dumps({"op": op, "kind": "static"}))
            env = dict(os.environ, PATH=f"{bin_dir}:{os.environ['PATH']}", RUN_DIR=str(work),
                       ACTION_DIR=str(SCRIPT.parent), DEPLOY_PROVIDER="DIGITALOCEAN",
                       GITHUB_WORKSPACE=str(ROOT.parent), DEPLOY_BLUEPRINT=ROOT.name, IAC_ENGINE="tofu",
                       STATE_ACCESS_KEY_ID="test", STATE_SECRET_ACCESS_KEY="test", DEPLOY_LOCK_ID=LOCK,
                       GITHUB_STEP_SUMMARY=str(work / "summary"), TAMPER=tamper)
            result = subprocess.run(["bash", str(SCRIPT)], env=env, capture_output=True, text=True)
            operations = (work / "operations").read_text().splitlines()
            return result, operations

    def test_applies_only_the_plan_that_was_shown(self):
        result, calls = self.run_lifecycle("deploy")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([call.split()[0] for call in calls], ["init", "plan", "show", "apply"])
        planned = next(arg.removeprefix("-out=") for arg in calls[1].split() if arg.startswith("-out="))
        self.assertEqual(calls[2].split()[-1], planned)
        self.assertEqual(calls[3].split()[-1], planned)

    def test_never_applies_an_altered_plan_or_asset(self):
        for changed in ("plan", "artifact"):
            with self.subTest(changed=changed):
                result, calls = self.run_lifecycle("deploy", changed)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual([call.split()[0] for call in calls], ["init", "plan", "show"])

    def test_destroy_is_a_locked_saved_plan_and_unlock_never_plans(self):
        destroyed, calls = self.run_lifecycle("destroy")
        self.assertEqual(destroyed.returncode, 0, destroyed.stderr)
        self.assertIn("-destroy", calls[1].split())
        unlocked, calls = self.run_lifecycle("unlock")
        self.assertEqual(unlocked.returncode, 0, unlocked.stderr)
        self.assertEqual(calls, ["init -input=false", f"force-unlock -force {LOCK}"])

    @unittest.skipUnless(shutil.which("helm"), "Helm is optional for local checks")
    def test_chart_renders_legacy_tag_and_native_digest(self):
        chart = ROOT / "kubernetes/helm/charts"
        args = ["helm", "template", "test", str(chart), "--set", "image.repository=example/image",
                "--set", "image.tag=mutable"]
        legacy = subprocess.check_output(args, text=True)
        self.assertIn('image: "example/image:mutable"', legacy)
        digest = "sha256:" + "6" * 64
        pinned = subprocess.check_output(args + ["--set", f"image.digest={digest}"], text=True)
        self.assertIn(f'image: "example/image@{digest}"', pinned)
        self.assertNotIn('image: "example/image:mutable"', pinned)
