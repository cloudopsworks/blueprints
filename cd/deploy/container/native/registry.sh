#!/usr/bin/env bash
set -euo pipefail
umask 077

case "$STEP" in
  route)
    [[ "$DEPLOY_ENVIRONMENT" =~ ^[a-z0-9][a-z0-9_.-]{0,62}$ && "$DEPLOY_ENVIRONMENT" != *..* ]]
    printf -v part_re '%s' '^[a-z0-9]+([._-][a-z0-9]+)*$'
    owner="${PROJECT_OWNER,,}"
    key="${PROJECT_KEY,,}"
    [[ "$owner" =~ $part_re && "$key" =~ $part_re && ${#owner} -le 63 && ${#key} -le 63 ]]
    case "$PREVIEW" in
      true) inputs="preview/inputs.yaml" ;;
      false) inputs="inputs-$DEPLOY_ENVIRONMENT.yaml" ;;
      *) echo "::error::Invalid registry publication stage"; exit 1 ;;
    esac
    workspace="$(realpath -- "$GITHUB_WORKSPACE")"
    config="$(realpath -- "$workspace/$DEPLOY_SOURCE/.cloudopsworks/vars")"
    [[ "$config" == "$workspace/"* ]]
    vars_global="$(realpath -- "$config/inputs-global.yaml")"
    vars_overlay="$(realpath -- "$config/$inputs")"
    [[ "$vars_global" == "$config/"* && "$vars_overlay" == "$config/"* ]]
    cloud="$(yq -r '.cloud // ""' "$vars_global")"
    [[ "${cloud^^}" == "$DEPLOY_PROVIDER" ]]
    # shellcheck disable=SC2016 # This is a yq variable, not a shell variable.
    registry="$(yq eval-all -r '. as $item ireduce ({}; . * $item) | .container_registry // ""' "$vars_global" "$vars_overlay")"
    registry="${registry:-$DEFAULT_REGISTRY}"
    case "$DEPLOY_PROVIDER" in
      AZURE)
        [[ "$registry" =~ ^[a-z0-9]{5,50}\.azurecr\.io$ ]] || {
          echo "::error::Azure registry must be a bare Azure Container Registry login host"; exit 1;
        }
        host="$registry"
        repository="$registry/$owner/$key"
        ;;
      DIGITALOCEAN)
        [[ "$registry" =~ ^registry\.digitalocean\.com/[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$ ]] || {
          echo "::error::DigitalOcean registry must be registry.digitalocean.com/<registry-name>"; exit 1;
        }
        host=registry.digitalocean.com
        repository="$registry/$owner-$key"
        ;;
      *) echo "::error::Unsupported native registry provider"; exit 1 ;;
    esac
    {
      echo "host=$host"
      echo "repository=$repository"
    } >> "$GITHUB_OUTPUT"
    ;;
  publish)
    export DOCKER_CONFIG="$RUN_DIR/docker"
    mkdir -p -- "$DOCKER_CONFIG"
    cd -- "$RUN_DIR/download"
    [[ -f docker-image.tar && ! -L docker-image.tar && -f docker-tags.list && ! -L docker-tags.list ]]
    cd_repository="$REGISTRY_REPOSITORY"
    crane="$RUN_DIR/bin/crane"
    case "$DEPLOY_PROVIDER" in
      AZURE)
        login="$(az acr login --name "${REGISTRY_HOST%.azurecr.io}" --expose-token --only-show-errors --output json)"
        actual="$(jq -er .loginServer <<<"$login")"
        [[ "$actual" == "$REGISTRY_HOST" ]]
        password="$(jq -er .accessToken <<<"$login")"
        echo "::add-mask::$password"
        "$crane" auth login --username 00000000-0000-0000-0000-000000000000 --password-stdin "$REGISTRY_HOST" <<<"$password"
        unset login password
        ;;
      DIGITALOCEAN)
        : "${DIGITALOCEAN_TOKEN:?DigitalOcean registry publication requires a scoped PAT}"
        python3 - <<'PY'
import base64
import json
import os
from pathlib import Path
token = os.environ["DIGITALOCEAN_TOKEN"]
auth = base64.b64encode(f"{token}:{token}".encode()).decode()
Path(os.environ["DOCKER_CONFIG"], "config.json").write_text(
    json.dumps({"auths": {"registry.digitalocean.com": {"auth": auth}}}))
PY
        ;;
    esac
    if [[ "$PREVIEW" == true ]]; then
      # PR jobs must not move any release or environment tag.
      [[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ && "$GITHUB_RUN_ID" =~ ^[0-9]+$ ]]
      tags=("preview-$GITHUB_RUN_ID-$GITHUB_SHA")
    else
      mapfile -t tags < docker-tags.list
      [[ "${#tags[@]}" -ge 1 && "${#tags[@]}" -le 8 ]]
      for tag in "${tags[@]}"; do
        [[ "$tag" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$ ]] || {
          echo "::error::Invalid Docker tag in build artifact"; exit 1;
        }
      done
    fi
    primary="${tags[0]}"
    "$crane" push --image-refs "$RUN_DIR/published-image" docker-image.tar "$cd_repository:$primary"
    mapfile -t published < "$RUN_DIR/published-image"
    [[ "${#published[@]}" == 1 ]]
    digest="${published[0]##*@}"
    [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]
    image="$cd_repository@$digest"
    [[ "$("$crane" digest "$image")" == "$digest" ]]
    for tag in "${tags[@]:1}"; do
      [[ "$tag" == "$primary" ]] || "$crane" tag "$image" "$tag"
    done
    printf 'image=%s\n' "$image" >> "$GITHUB_OUTPUT"
    # shellcheck disable=SC2016 # Markdown formatting, not shell substitution.
    printf 'Published immutable image: `%s`\n' "$image" >> "$GITHUB_STEP_SUMMARY"
    ;;
  *) exit 1 ;;
esac
