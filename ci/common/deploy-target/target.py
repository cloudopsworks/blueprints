"""One deployment contract for CI, scan, and native application CD."""
import json
import os
import re
import subprocess
import sys

NATIVE = {
    "AZURE": {
        "aks": "kubernetes",
        "k8s": "kubernetes",
        "kubernetes": "kubernetes",
        "webapp": "webapp",
        "function": "function",
        "functions": "function",
        "containerapp": "containerapp",
        "containerapps": "containerapp",
        "static": "static",
        "apim": "apim",
    },
    "DIGITALOCEAN": {
        "doks": "kubernetes",
        "k8s": "kubernetes",
        "kubernetes": "kubernetes",
        "appplatform": "appplatform",
        "static": "static",
    },
}

UNSUPPORTED_DO = {
    "function": "Functions",
    "functions": "Functions",
    "lambda": "Functions",
    "apim": "API gateway policies",
    "apigw": "API gateway policies",
    "apigateway": "API gateway policies",
    "api_gateway": "API gateway policies",
    "api-gateway": "API gateway policies",
    "android": "device testing",
    "ios": "device testing",
    "devicefarm": "device testing",
    "device-farm": "device testing",
    "device_farm": "device testing",
    "firebase-test-lab": "device testing",
    "firebasetestlab": "device testing",
    "flutter": "device testing",
    "fluttermobile": "device testing",
    "mobile": "device testing",
    "xcode": "device testing",
    "androidsdk": "device testing",
}


def read_yaml(path):
    data = json.loads(subprocess.check_output(["yq", "-o=json", ".", str(path)]))
    if not isinstance(data, dict):
        raise ValueError(f"Expected a YAML mapping: {path}")
    return data


def native_features(cloud, config):
    if cloud not in NATIVE:
        return
    for feature, label in (("blue_green", "blue/green"), ("gitops", "GitOps"),
                           ("argocd", "Argo CD"), ("argo_cd", "Argo CD")):
        value = config.get(feature)
        if value and (not isinstance(value, dict) or value.get("enabled", True) is not False):
            raise ValueError(f"Blueprint {label} is unsupported for {cloud} deployment targets")


def target(cloud, kind, config, *, allow_none=True):
    if not isinstance(cloud, str) or not isinstance(kind, str):
        raise ValueError("cloud and cloud_type must be strings")
    if re.fullmatch(r"[a-zA-Z0-9_-]+(?: *\| *[a-zA-Z0-9_-]+)+", cloud):
        # Pristine application templates show choices, not a selected provider.
        return "NONE", "none", False
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", cloud) or not re.fullmatch(r"[a-zA-Z0-9_| -]+", kind):
        raise ValueError("Invalid cloud or cloud_type selector")
    cloud = cloud.upper()
    preview = config.get("preview") or {}
    apis = config.get("apis") or {}
    if not isinstance(preview, dict) or not isinstance(apis, dict):
        raise ValueError("preview and apis must be mappings")
    if cloud == "DIGITALOCEAN":
        if kind in ("null", "none") and any(config.get(key) is not None
                                             for key in ("flutter", "android", "xcode", "device_testing")):
            raise ValueError("DigitalOcean device testing is unsupported")
        if kind in UNSUPPORTED_DO:
            raise ValueError(f"DigitalOcean {UNSUPPORTED_DO[kind]} is unsupported")
        if apis.get("enabled") is True:
            raise ValueError("DigitalOcean API gateway policies are unsupported (apis.enabled)")
    if cloud in NATIVE:
        native_features(cloud, config)
        if kind in ("none", "null") and allow_none:
            return cloud, "none", False
        actual = NATIVE[cloud].get(kind)
        if not actual:
            raise ValueError(f"Unsupported {cloud} deployment target {kind!r}")
        container = actual in {"kubernetes", "containerapp", "appplatform"}
        # Web App package mode may ignore a built image; the protected caller
        # resolves the selected environment's artifact mode before publication.
        return cloud, actual, container or actual == "webapp" or preview.get("enabled") is True
    # Preserve legacy aliases only within the existing non-native provider lane.
    actual = "kubernetes" if kind in {"eks", "gke", "aks", "k8s", "kubernetes"} else kind
    return cloud, actual, (
        (cloud == "GCP" and actual == "cloudrun")
        or actual == "kubernetes"
        or preview.get("enabled") is True
    )


def main():
    try:
        config = read_yaml(sys.argv[1])
        cloud, kind, container = target(
            config.get("cloud") or "null", config.get("cloud_type") or "null", config
        )
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
            out.write(f"cloud={cloud}\ncloud_type={kind}\ncontainer_enabled={str(container).lower()}\n")
    except (OSError, subprocess.CalledProcessError, ValueError) as error:
        sys.exit(str(error))


if __name__ == "__main__":
    main()
