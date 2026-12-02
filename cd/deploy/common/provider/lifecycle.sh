#!/usr/bin/env bash
set -euo pipefail
umask 077

request="$RUN_DIR/deployment.json"
target="$(jq -er .kind "$request")"
operation="$(jq -er .op "$request")"
blueprint="$(realpath -- "$GITHUB_WORKSPACE/$DEPLOY_BLUEPRINT")"
directory="$RUN_DIR/terraform/${DEPLOY_PROVIDER,,}/$target"
mkdir -p -- "$directory"
cp -- "$blueprint/terraform/native.hcl" "$RUN_DIR/terraform/native.hcl"
cp -- "$blueprint/terraform/${DEPLOY_PROVIDER,,}/$target/terragrunt.hcl" "$directory/terragrunt.hcl"
cp -- "$request" "$directory/deployment.json"

export TF_IN_AUTOMATION=true
export TG_TF_PATH="$IAC_ENGINE"
export TF_INPUT=false

if [[ "$DEPLOY_PROVIDER" == AZURE ]]; then
  export ARM_USE_OIDC=true ARM_USE_AZUREAD=true
  export ARM_CLIENT_ID="$AZURE_CLIENT_ID" ARM_TENANT_ID="$AZURE_TENANT_ID" ARM_SUBSCRIPTION_ID="$AZURE_SUBSCRIPTION_ID"
else
  # Spaces state credentials are separate from credentials used for object deploys.
  export AWS_ACCESS_KEY_ID="$STATE_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$STATE_SECRET_ACCESS_KEY"
  unset AWS_SESSION_TOKEN AWS_PROFILE AWS_DEFAULT_PROFILE
fi

if [[ "$target" == kubernetes && "$operation" != unlock ]]; then
  export KUBECONFIG="$RUN_DIR/kubeconfig"
  export KUBE_CONFIG_PATH="$KUBECONFIG"
  cluster="$(jq -er .settings.cluster_name "$request")"
  if [[ "$DEPLOY_PROVIDER" == AZURE ]]; then
    az aks get-credentials --resource-group "$(jq -er .routing.resource_group "$request")" \
      --name "$cluster" --file "$KUBECONFIG" --overwrite-existing --only-show-errors --format exec >/dev/null
    kubelogin convert-kubeconfig --login azurecli --kubeconfig "$KUBECONFIG"
  else
    DIGITALOCEAN_ACCESS_TOKEN="$DIGITALOCEAN_TOKEN" doctl --context default --config "$RUN_DIR/doctl.yaml" kubernetes cluster kubeconfig save \
      "$(jq -er .routing.cluster_id "$request")" --expiry-seconds 3600 --set-current-context
  fi
  chmod 0600 -- "$KUBECONFIG"
fi

cd -- "$directory"
tg=(terragrunt --non-interactive --no-color run --)
plan="$RUN_DIR/plan.tfplan"
"${tg[@]}" init -input=false
if [[ "$operation" == unlock ]]; then
  "${tg[@]}" force-unlock -force "$DEPLOY_LOCK_ID"
  exit 0
fi
plan_args=(-input=false -lock-timeout=5m "-out=$plan")
if [[ "$operation" == destroy ]]; then
  plan_args+=(-destroy)
fi
artifact_hash="$(python3 -B "$ACTION_DIR/prepare.py" attest "$RUN_DIR")"
# Never publish the raw plan (potentially contains secrets in clear text).
if ! "${tg[@]}" plan "${plan_args[@]}" >"$RUN_DIR/plan.log" 2>&1; then
  echo "::error::Native Terragrunt plan failed (raw plan diagnostics withheld; inspect backend access, environment settings and provider permissions)"
  exit 1
fi
plan_hash="$(sha256sum "$plan" | cut -d ' ' -f1)"
"${tg[@]}" show -json "$plan" | jq -r '
  "# Native Terragrunt plan\n",
  ([(.resource_changes // [])[].change.actions | join("+")] | sort | group_by(.)
    | map("- " + .[0] + ": " + (length | tostring)) | .[])
' >> "$GITHUB_STEP_SUMMARY"
[[ "$artifact_hash" == "$(python3 -B "$ACTION_DIR/prepare.py" attest "$RUN_DIR")" ]]
[[ "$plan_hash" == "$(sha256sum "$plan" | cut -d ' ' -f1)" ]]
if ! "${tg[@]}" apply -input=false -lock-timeout=5m "$plan" >"$RUN_DIR/apply.log" 2>&1; then
  echo "::error::Native Terragrunt apply failed (raw provider output withheld; inspect backend state and provider events before retrying)"
  exit 1
fi
if [[ "$DEPLOY_PROVIDER" == AZURE && "$target" == function && "$operation" == deploy ]]; then
  id="$("${tg[@]}" output -raw id)"
  shopt -s nocasematch
  pattern="^/subscriptions/$AZURE_SUBSCRIPTION_ID/resourceGroups/[A-Za-z0-9_.()-]+/providers/Microsoft.Web/sites/[A-Za-z0-9-]+$"
  if [[ ! "$id" =~ $pattern ]]; then
    echo "::error::Function output does not match its Azure subscription and ARM site ID"
    exit 1
  fi
  az rest --method post --url "https://management.azure.com$id/syncfunctiontriggers?api-version=2024-04-01" \
    --only-show-errors --output none
fi
