"""Materialize validated native inputs; never pass caller text to a shell as code."""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import zipfile
from pathlib import Path, PurePosixPath

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "ci/common/deploy-target"))
from target import read_yaml, target


def require(condition, message):
    if not condition:
        raise ValueError(message)


def setting(value, label):
    require(isinstance(value, dict), f"{label} must be a mapping")
    return value


def slug(value, label):
    require(bool(re.fullmatch(r"[a-z0-9][a-z0-9_.-]{0,62}", value or "")) and ".." not in value,
            f"Invalid {label}")
    return value


def contained(base, relative, *, must_exist=True):
    require(isinstance(relative, str) and relative, "Artifact or project path must be a nonempty string")
    path = PurePosixPath(relative)
    require(not path.is_absolute() and ".." not in path.parts and "\\" not in relative,
            "Artifact or project path must stay inside its input directory")
    base = base.resolve(strict=True)
    resolved = (base / path).resolve(strict=must_exist)
    require(resolved.is_relative_to(base), "Artifact or project path escaped its directory")
    return resolved


def files(root):
    for path in sorted(root.rglob("*")):
        require(not path.is_symlink(), "Deployment artifacts cannot contain symlinks")
        if path.is_file():
            yield path
        else:
            require(path.is_dir(), "Deployment artifacts must contain only regular files")


def extract_tar(archive, dest):
    with tarfile.open(archive) as stream:
        for entry in stream:
            key = PurePosixPath(entry.name)
            require(not key.is_absolute() and ".." not in key.parts and "\\" not in entry.name
                    and (entry.isdir() or entry.isfile()), "Unsafe deployment archive member")
            path = dest / key
            if entry.isdir():
                path.mkdir(parents=True, exist_ok=True)
            else:
                path.parent.mkdir(parents=True, exist_ok=True)
                with stream.extractfile(entry) as src, path.open("xb") as output:
                    shutil.copyfileobj(src, output)
                path.chmod(entry.mode & 0o777)


def verify_zip(archive):
    with zipfile.ZipFile(archive) as stream:
        require(bool(stream.namelist()), "Deployment ZIP is empty")
        for item in stream.infolist():
            key = PurePosixPath(item.filename)
            require(not key.is_absolute() and ".." not in key.parts and "\\" not in item.filename
                    and ((item.external_attr >> 16) & 0o170000) in (0, 0o100000, 0o040000),
                    "Unsafe deployment ZIP member")
        require(stream.testzip() is None, "Deployment ZIP failed CRC validation")


def prepare_artifact(source, work, kind, selected, mode, *, incoming=None):
    # OpenAPI is committed source, not overwritten by a build artifact.
    if kind == "apim":
        spec = contained(source, selected)
        require(spec.is_file(), "Azure APIM requires a local OpenAPI file")
        copy = work / "artifacts/openapi"
        copy.parent.mkdir(exist_ok=True)
        shutil.copyfile(spec, copy)
        return {"openapi_path": str(copy)}
    incoming = incoming if incoming is not None else source / "build_artifacts"
    require(incoming.is_dir() and not incoming.is_symlink(), "Build artifact download not found")
    require(not (incoming / (selected or ".")).is_symlink(), "Deployment artifacts cannot contain symlinks")
    payload = contained(incoming, selected or ".")
    if not selected and payload.is_dir():
        top = sorted(payload.iterdir())
        if len(top) == 1 and top[0].is_file() and not top[0].is_symlink() and (
                zipfile.is_zipfile(top[0]) or tarfile.is_tarfile(top[0])):
            payload = top[0]
    staging = work / "artifacts"
    staging.mkdir(exist_ok=True)
    if mode == "package" and payload.is_file() and zipfile.is_zipfile(payload):
        verify_zip(payload)
        package = staging / "app.zip"
        shutil.copyfile(payload, package)
        return {"package_path": str(package)}
    content = staging / "content"
    if payload.is_dir():
        content.mkdir()
        for path in files(payload):
            dest = content / path.relative_to(payload)
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, dest)
    elif tarfile.is_tarfile(payload):
        content.mkdir()
        extract_tar(payload, content)
    else:
        raise ValueError("Select a build output directory, tar archive, or ready deployment ZIP")
    paths = list(files(content))
    require(paths, "Deployment artifact contains no regular files")
    if mode == "static":
        return {"static_dir": str(content)}
    package = staging / "app.zip"
    with zipfile.ZipFile(package, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for path in paths:
            entry = zipfile.ZipInfo(path.relative_to(content).as_posix())
            entry.external_attr = (0o100000 | (path.stat().st_mode & 0o777)) << 16
            entry.create_system = 3
            with path.open("rb") as src, archive.open(entry, "w", force_zip64=True) as output:
                shutil.copyfileobj(src, output)
    if kind == "function":
        with zipfile.ZipFile(package) as archive:
            require("host.json" in archive.namelist(), "Azure Functions ZIP must contain host.json at its root")
    return {"package_path": str(package)}


def verify_function_zip(path):
    with zipfile.ZipFile(path) as archive:
        require("host.json" in archive.namelist(), "Azure Functions ZIP must contain host.json at its root")


def merged(foundation, overlay):
    result = foundation.copy()
    for key, value in overlay.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = merged(result[key], value)
        else:
            result[key] = value
    return result



def helm_values(path="-", *, document=None):
    if document is not None:
        require(isinstance(document, str), "Inline Helm values must be YAML strings")
    result = subprocess.run(["yq", "-o=json", ".", str(path)], input=document, text=True,
                            capture_output=True, check=True)
    value = json.loads(result.stdout or "null")
    return {} if value is None else setting(value, "Helm values")


def set_helm_value(document, dotted, value):
    # Helm set syntax: dotted keys, escaped dots and bounded array indices.
    require(isinstance(dotted, str), "Helm override keys must be strings")
    tokens = []
    for part in re.split(r"(?<!\\)\.", dotted):
        match = re.fullmatch(r"([^\[\]]+)((?:\[[0-9]{1,3}\])*)", part)
        require(match is not None, "Invalid Helm override key")
        tokens.append(match[1].replace(r"\.", "."))
        tokens.extend(int(index) for index in re.findall(r"\[([0-9]{1,3})\]", match[2]))
    for offset, token in enumerate(tokens):
        if isinstance(token, int):
            require(isinstance(document, list), "Helm override needs an existing YAML list")
            while len(document) <= token:
                document.append(None)
        else:
            require(isinstance(document, dict), "Helm override needs an existing YAML mapping")
        if offset == len(tokens) - 1:
            document[token] = value
        else:
            empty = [] if isinstance(tokens[offset + 1], int) else {}
            if isinstance(document, dict):
                document.setdefault(token, empty)
            elif document[token] is None:
                document[token] = empty
            document = document[token]

def key_string(value, pattern, description):
    require(isinstance(value, str) and re.fullmatch(pattern, value) is not None,
            f"Invalid {description}")
    return value


def state_config(serialized, work):
    try:
        conf = json.loads(serialized)
    except json.JSONDecodeError:
        # yq's CLI reads from a private file to avoid interpreting input as a program.
        path = work / "state-input.yaml"
        path.write_text(serialized)
        try:
            conf = read_yaml(path)
        finally:
            path.unlink()
    conf = setting(conf, "Terraform state configuration")
    if len(conf) == 1 and (style := next(iter(conf))) in ("azurerm", "spaces"):
        inner = setting(conf[style], f"{style} state configuration")
        require("type" not in inner, "A nested state configuration cannot override its backend type")
        return dict(inner, type=style)
    return conf


def backend(cloud, conf, scope, subscription, tenant):
    conf = setting(conf, "Terraform state configuration")
    if cloud == "AZURE":
        require(conf.get("type") == "azurerm" and
                set(conf) == {"type", "resource_group_name", "storage_account_name", "container_name"},
                "Azure state requires an explicit azurerm resource group, account and container")
        return "azurerm", {
            "resource_group_name": key_string(conf["resource_group_name"], r"[a-zA-Z0-9_.()-]{1,90}", "state group"),
            "storage_account_name": key_string(conf["storage_account_name"], r"[a-z0-9]{3,24}", "state storage account"),
            "container_name": key_string(conf["container_name"], r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", "state container"),
            "subscription_id": subscription,
            "tenant_id": tenant,
            "key": scope,
            "use_oidc": True,
            "use_azuread_auth": True,
        }
    require(conf.get("type") == "spaces" and set(conf) == {"type", "region", "bucket"},
            "DigitalOcean state requires an explicit Spaces region and dedicated bucket")
    region = key_string(conf["region"], r"[a-z]{2,5}[1-9][0-9]?", "Spaces state region")
    return "s3", {
        "bucket": key_string(conf["bucket"], r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", "state bucket"),
        # Spaces' Terraform backend documentation uses us-east-1 for S3 signing.
        # The effective bucket region is identified by the regional endpoint.
        "region": "us-east-1",
        "key": scope,
        "endpoints": {"s3": f"https://{region}.digitaloceanspaces.com"},
        "use_lockfile": True,
        "skip_credentials_validation": True,
        "skip_region_validation": True,
        "skip_requesting_account_id": True,
        "skip_metadata_api_check": True,
        "skip_s3_checksum": True,
    }


UUID = r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}"
IMAGE = r"[a-z0-9][a-z0-9.-]+(?::[0-9]+)?/[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}"


def configuration(env, work):
    provider = env["DEPLOY_PROVIDER"]
    workspace = Path(env["GITHUB_WORKSPACE"]).resolve()
    source = contained(workspace, env["DEPLOY_SOURCE"])
    blueprint = contained(workspace, env["DEPLOY_BLUEPRINT"])
    config = contained(source, ".cloudopsworks/vars")
    global_data = read_yaml(contained(config, "inputs-global.yaml"))
    configured_cloud, configured, _ = target(global_data.get("cloud") or "null", global_data.get("cloud_type") or "null",
                                               global_data)
    require(configured_cloud == provider, "Native target does not match the configured cloud")
    stage = env["DEPLOY_STAGE"]
    require(stage in ("app", "api", "preview"), "Invalid native operation stage")
    destroy, unlock = env["DEPLOY_DESTROY"], env["DEPLOY_UNLOCK"]
    require(destroy in ("true", "false") and unlock in ("true", "false")
            and not (destroy == unlock == "true"), "Choose exactly one deployment operation")
    op = "unlock" if unlock == "true" else "destroy" if destroy == "true" else "deploy"
    if op == "unlock":
        require(env.get("GITHUB_EVENT_NAME") == "workflow_dispatch", "Unlock requires a manual dispatch")
        key_string(env["DEPLOY_LOCK_ID"], UUID, "lock ID")
    elif env["DEPLOY_LOCK_ID"]:
        raise ValueError("A lock ID may be supplied only for explicit manual unlock")
    environment = slug(env["DEPLOY_ENVIRONMENT"], "environment")
    deployment = env["DEPLOY_DEPLOYMENT"]
    parts = deployment.split("/")
    require(1 <= len(parts) <= 3, "Deployment name must have one to three safe path segments")
    for part in parts:
        slug(part, "deployment name segment")
    release = slug(env["DEPLOY_RELEASE"], "release name")
    repository_id = key_string(env["GITHUB_REPOSITORY_ID"], r"[1-9][0-9]*", "repository ID")
    preview = stage == "preview"
    if preview:
        check = setting(global_data.get("preview") or {}, "preview configuration")
        require(check.get("enabled") is True, "Preview is not enabled")
        pr = key_string(env["DEPLOY_PULL_REQUEST"], r"pr[1-9][0-9]{0,10}", "preview pull request")
        if env.get("GITHUB_EVENT_NAME") == "pull_request":
            event = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_text())
            request = event["pull_request"]
            require(request["head"]["repo"]["id"] == request["base"]["repo"]["id"] and
                    repository_id == str(request["base"]["repo"]["id"]) and pr == f"pr{event['number']}",
                    "Native previews require the correct same-repository pull request")
            require((event.get("action") == "closed") == (op == "destroy"),
                    "Pull request close events may only destroy that preview")
        else:
            require(env.get("GITHUB_EVENT_NAME") == "workflow_dispatch", "Untrusted preview event")
        release = f"{release}-{pr}"
        key_string(release, r"[a-z0-9][-a-z0-9]{0,52}", "preview Helm release")
        kind = "kubernetes"
        overlay = config / "preview/inputs.yaml"
    elif stage == "api":
        require(provider == "AZURE", "DigitalOcean API gateway policies are unsupported")
        require(configured == "apim" or (global_data.get("apis") or {}).get("enabled") is True,
                "Azure API Management is not enabled")
        kind = "apim"
        overlay = (config / f"inputs-{environment}.yaml" if configured == "apim"
                   else config / f"apigw/apis-{environment}.yaml")
    else:
        _, kind, _ = target(provider, env["DEPLOY_TARGET"], global_data, allow_none=False)
        require(kind == configured, "Native target does not match inputs-global.yaml")
        overlay = config / f"inputs-{environment}.yaml"
    data = merged(global_data, read_yaml(contained(config, overlay.relative_to(config).as_posix())))
    require(data.get("cloud", "").upper() == provider, "Deployment overlay cannot switch providers")
    # Do not allow a target overlay to enable a forbidden companion deployment.
    target(provider, kind, data, allow_none=False)
    native = setting(data.get(provider.lower()) or {}, f"{provider} settings")
    settings = setting(native.get(kind) or {}, f"{provider} {kind} settings").copy()
    routing = {}
    if kind == "kubernetes":
        namespace = release if preview else settings.get("namespace", data.get("namespace"))
        key_string(namespace, r"[a-z0-9][-a-z0-9]{0,61}[a-z0-9]|[a-z0-9]", "Kubernetes namespace")
        key_string(release, r"[a-z0-9][-a-z0-9]{0,52}", "Helm release")
        settings["namespace"] = namespace
        for key in ("create_namespace", "chart_version", "chart_repository"):
            if key in data and key not in settings:
                settings[key] = data[key]
        for legacy, key in (("helm_repo_url", "chart_repository"), ("helm_chart_version", "chart_version")):
            if data.get(legacy) and not settings.get(key):
                settings[key] = data[legacy]
        settings["cluster_name"] = (settings.get("cluster_name") or native.get("cluster_name")
                                    or data.get("cluster_name") or env["DEPLOY_CLUSTER"])
        key_string(settings["cluster_name"], r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", "cluster name")
        if preview:
            settings["create_namespace"] = True
        chart = settings.get("chart") or data.get("helm_chart_name") or data.get("helm_chart")
        chart_path = data.get("helm_chart_path")
        repository = settings.get("chart_repository")
        if repository:
            key_string(repository, r"(?:https|oci)://[^\s]+", "HTTPS or OCI Helm repository")
            require(chart, "A remote Helm repository requires an explicit chart name")
            if repository.startswith("oci://"):
                chart = f"{repository.rstrip('/')}/{chart}"
                settings.pop("chart_repository")
        if repository or (chart and chart.startswith("oci://")):
            key_string(settings.get("chart_version"), r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?",
                       "exact remote Helm chart version")
        elif chart_path or chart:
            chart = str(contained(source, chart_path or chart, must_exist=op == "deploy"))
        else:
            chart = str(blueprint / "kubernetes/helm/charts")
        settings["chart"] = chart
        paths = settings.pop("values_files", [])
        require(isinstance(paths, list), "Helm values_files must be an array of paths")
        overrides = merged(data.get("helm_values_overrides") or {},
                           settings.pop("values_overrides", {}) or {})
        if op == "deploy":
            values_path = "preview/values.yaml" if preview else f"helm/values-{environment}.yaml"
            values = contained(config, values_path)
            values_files = [contained(source, item) for item in paths] + [values]
            if preview:
                domain = (global_data.get("preview") or {}).get("domain")
                if domain:
                    key_string(domain, r"[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)+", "preview DNS domain")
                    hostname = f"{release}.{domain}"
                    overrides.update({
                        "ingress.host": hostname,
                        "ingress.rules[0].host": hostname,
                        "ingress.tls.secretName": f"{release}-tls",
                        "ingress.tls.enabled": True,
                    })
            # Apply existing flat Helm syntax as typed YAML, including booleans,
            # for both providers (the AKS module set map uses type=string).
            stage = work / "artifacts"
            stage.mkdir(exist_ok=True)
            helm = {}
            for filename in values_files:
                helm = merged(helm, helm_values(filename))
            for document in settings.pop("values", []):
                helm = merged(helm, helm_values(document=document))
            for dotted, value in overrides.items():
                set_helm_value(helm, dotted, value)
            staged = stage / "helm-values.json"
            staged.write_text(json.dumps(helm))
            settings["values_files"] = [str(staged)]
        else:
            settings.pop("values", None)
        if provider == "AZURE":
            preview_group = (((global_data.get("preview") or {}).get("azure") or {})
                             .get("resource_group")) if preview else None
            routing["resource_group"] = (settings.get("resource_group") or preview_group
                                         or native.get("deploy_resource_group")
                                         or native.get("resource_group") or env["DEPLOY_AZURE_RG"])
            key_string(routing["resource_group"], r"[a-zA-Z0-9_.()-]{1,90}", "AKS resource group")
        else:
            routing["cluster_id"] = settings.get("cluster_id") or native.get("cluster_id") or settings["cluster_name"]
            key_string(routing["cluster_id"], r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", "DOKS cluster lookup")
    elif provider == "AZURE" and kind in ("webapp", "function", "apim", "containerapp"):
        if not settings.get("resource_group") and env["DEPLOY_AZURE_RG"]:
            settings["resource_group"] = env["DEPLOY_AZURE_RG"]

    mode = {"function": "package", "kubernetes": "image", "containerapp": "image",
            "appplatform": "image", "static": "static", "apim": "openapi"}.get(kind)
    if kind == "webapp":
        mode = settings.pop("artifact_mode", "package")
        require(mode in ("image", "package"), "Azure Web App artifact_mode must be image or package")
    artifact_path = env["DEPLOY_ARTIFACT_PATH"] or settings.pop("openapi_path", "") or native.get("artifact_path", "")
    require(isinstance(artifact_path, str), "artifact_path must be a relative string")
    artifact = {"version": env["DEPLOY_VERSION"]} if op == "deploy" else {"destroy": True} if provider == "AZURE" else {}
    if op == "deploy" and mode == "image":
        artifact["image"] = key_string(env["DEPLOY_IMAGE"], IMAGE, "immutable image reference")
    subscription = tenant = ""
    if provider == "AZURE":
        subscription = key_string(env["DEPLOY_AZURE_SUBSCRIPTION"], UUID, "Azure subscription ID")
        tenant = key_string(env["DEPLOY_AZURE_TENANT"], UUID, "Azure tenant ID")
        key_string(env["DEPLOY_AZURE_CLIENT"], UUID, "Azure client ID")
    scope = "/".join(("blueprints", repository_id, provider.lower(), kind, deployment,
                      environment, "preview" if preview else "release", release + ".tfstate"))
    flavor, state = backend(provider, state_config(env["DEPLOY_STATE"], work), scope, subscription, tenant)
    if provider == "AZURE" and kind != "kubernetes":
        providers = {"azurerm": {"features": {}, "storage_use_azuread": True,
                                "subscription_id": subscription, "resource_provider_registrations": "none"}}
    elif kind == "kubernetes":
        providers = {"helm": {}, "kubernetes": {}}
    else:
        providers = {"digitalocean": {}}
    return {"op": op, "stage": stage, "kind": kind, "settings": settings, "routing": routing,
            "release_name": release, "artifact": artifact, "mode": mode, "artifact_path": artifact_path,
            "backend_type": flavor, "backend": state, "providers": providers}


def attest(work):
    digest = hashlib.sha256()
    root = work / "artifacts"
    if root.exists():
        for path in files(root):
            digest.update(path.relative_to(root).as_posix().encode() + b"\0")
            val = hashlib.sha256()
            with path.open("rb") as stream:
                while chunk := stream.read(1024 * 1024):
                    val.update(chunk)
            digest.update(val.digest())
    return digest.hexdigest()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("configure", "stage", "attest"))
    parser.add_argument("work", type=Path)
    args = parser.parse_args()
    env = os.environ
    work = args.work
    manifest = work / "deployment.json"
    try:
        if args.command == "configure":
            config = configuration(env, work)
            manifest.write_text(json.dumps(config, sort_keys=True))
            with open(env["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
                for name in ("op", "kind", "mode"):
                    out.write(f"{name}={config[name]}\n")
        elif args.command == "stage":
            config = json.loads(manifest.read_text())
            if config["op"] == "deploy" and config["mode"] != "image":
                source = contained(Path(env["GITHUB_WORKSPACE"]).resolve(), env["DEPLOY_SOURCE"])
                config["artifact"].update(prepare_artifact(source, work, config["kind"],
                                                           config["artifact_path"], config["mode"],
                                                           incoming=work / "build_artifacts"))
                if config["kind"] == "function":
                    verify_function_zip(config["artifact"]["package_path"])
                manifest.write_text(json.dumps(config, sort_keys=True))
        else:
            print(attest(work))
    except (OSError, ValueError, TypeError, KeyError, tarfile.TarError, zipfile.BadZipFile, subprocess.CalledProcessError) as error:
        sys.exit(f"Native deployment preflight: {error}")


if __name__ == "__main__":
    main()
