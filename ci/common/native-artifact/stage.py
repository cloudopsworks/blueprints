"""Stage only an explicitly selected deployable, preserving its checkout-relative path."""
import json
import os
import re
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path

def stage(source, temporary, cloud, kind, environment):
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", environment) or environment in (".", ".."):
        raise ValueError("Invalid environment")
    if (cloud, kind) not in {("AZURE", "webapp"), ("AZURE", "function"),
                             ("AZURE", "static"), ("DIGITALOCEAN", "static")}:
        return None
    overlay = source / ".cloudopsworks/vars" / f"inputs-{environment}.yaml"
    config = json.loads(subprocess.check_output(["yq", "-o=json", ".", str(overlay)]))
    native = config[cloud.lower()]
    if kind == "webapp" and native["webapp"].get("artifact_mode", "package") == "image":
        return None
    value = native.get("artifact_path")
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*", value):
        raise ValueError("Set a checkout-relative artifact_path to a built ZIP or static directory")
    path = Path(value)
    if any(part in (".", "..", ".git", ".cloudopsworks", ".github") for part in value.split("/")):
        raise ValueError("Select an application output, not repository configuration")
    original = source / path
    if original.resolve(strict=True) != original:
        raise ValueError("Symbolic links in the selected path are unsupported")
    if kind == "static":
        if not original.is_dir() or not any(p.is_file() for p in original.rglob("*")):
            raise ValueError("Static deployment requires a non-empty prebuilt directory")
        for entry in original.rglob("*"):
            if entry.is_symlink() or not (entry.is_file() or entry.is_dir()):
                raise ValueError("Unsupported link or special file in static output")
            if entry.name in (".git", ".env", ".terraform") or entry.name.startswith(".env."):
                raise ValueError("Refusing to upload repository, local environment or state data")
    elif not original.is_file() or not zipfile.is_zipfile(original):
        raise ValueError("The application build must produce a deployable ZIP before this step")
    root = Path(tempfile.mkdtemp(dir=temporary, prefix="native-artifact-"))
    destination = root / path
    destination.parent.mkdir(parents=True, exist_ok=True)
    if original.is_dir():
        shutil.copytree(original, destination)
    else:
        shutil.copyfile(original, destination)
    return root

if __name__ == "__main__":
    root = stage((Path(os.environ["GITHUB_WORKSPACE"]) / "source").resolve(), os.environ["RUNNER_TEMP"],
                 os.environ["DEPLOY_CLOUD"], os.environ["DEPLOY_KIND"], os.environ["DEPLOY_ENV"])
    if root:
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            print(f"directory={root}", file=output)
