# Azure and DigitalOcean application deployments

Select one provider and workload in `.cloudopsworks/vars/inputs-global.yaml`.
Copy the matching `inputs-<TARGET>-ENV.yaml` catalog into
`inputs-<environment>.yaml`. Kubernetes shares a catalog with AWS and GCP;
other new workloads use provider-specific inputs. In those files put workload
settings under a single key (for example, `containerapp:` or `appplatform:`)
and put `artifact_path` at the root when needed. In Kubernetes release and
preview inputs, put platform settings directly under `azure:` or
`digitalocean:`. Environment values override global defaults for
single-target workloads even if only one file uses the flat layout. Do not
specify both forms of a single-target workload or artifact path in the same
file.

For Kubernetes, a non-null `<cloud>.kubernetes` mapping in either the global
or environment file keeps both files on the legacy layout. Existing
provider-level fallbacks still work as before, but do not mix new flat
settings with a legacy nested block. To use the flat layout, move the nested
settings directly under `<cloud>` and remove the nested block from both
files. On DOKS, remove an inherited `cluster_id` from the file that sets it
before switching to a different `cluster_name`: an explicit ID takes precedence.
Maps merge, and lists replace.

This release changes the YAML layout, not the workload module pins. Keep using
the selectors and secret settings supported by the pinned modules below.

For the Docker and Node templates, set the repository or organization Actions
variable `AZURE_NATIVE_DEPLOYMENTS=true` to select native Azure jobs. Leave it
unset for an existing Azure registry-only pipeline. Custom config and scan
callers can pass `azure_native_deployments: 'true'`; a protected config call
that explicitly expects Azure also opts in. The registry action accepts
`native_publication: 'true'` for ACR federation. Do not set these inputs for
legacy GHCR or client-secret registry publishing. DigitalOcean has no legacy
registry path and is selected by its provider configuration.

| Provider | Workload selectors | Artifact |
| --- | --- | --- |
| Azure | `kubernetes` (alias `aks`), `containerapp` | ACR image at a SHA-256 digest |
| Azure | `webapp` | ACR image or ready ZIP; set `azure.webapp.artifact_mode` |
| Azure | `function` | Ready ZIP with `host.json` at the root |
| Azure | `static` | Prebuilt website directory |
| DigitalOcean | `kubernetes` (alias `doks`), `appplatform` | DOCR image at a SHA-256 digest |
| DigitalOcean | `static` | Prebuilt website directory for Spaces |

With the flat layout, set the same Web App artifact mode under
`webapp.artifact_mode` instead of `azure.webapp.artifact_mode`.

DigitalOcean Functions, API gateway policies and device testing are
unsupported and explicitly rejected. The new targets do not implement
blue/green deployment or GitOps/Argo CD management. Opt-in previews use AKS
or DOKS only, with a separate release, namespace and state for each
same-repository pull request. Their tags cannot replace release tags.

## Module ownership

Each Terragrunt unit pins an independently versioned root module. No umbrella module or shared Helm child sits between Blueprint and the workload. The split changes the module source, not the Terragrunt unit, backend key or release name.

| Unit | Terraform module |
| --- | --- |
| Azure Web App | [Web App deploy](https://github.com/cloudopsworks/terraform-module-azurerm-webapp-deploy/tree/v1.0.0) |
| Azure Functions | [Function App deploy](https://github.com/cloudopsworks/terraform-module-azurerm-function-app-deploy/tree/v1.0.0) |
| Azure Container Apps | [Container App deploy](https://github.com/cloudopsworks/terraform-module-azurerm-container-app-deploy/tree/v1.0.0) |
| Azure Storage static site | [Storage static site deploy](https://github.com/cloudopsworks/terraform-module-azurerm-storage-static-site-deploy/tree/v1.0.0) |
| Azure APIM (API companion) | API Management APIs deploy: [catalog module pin](../terraform/azure/apim/catalog/main.tf) · [legacy singleton v1.0.0](https://github.com/cloudopsworks/terraform-module-azurerm-api-management-apis-deploy/tree/v1.0.0) |
| AKS | [AKS Helm deploy](https://github.com/cloudopsworks/terraform-module-azurerm-aks-helm-deploy/tree/v1.0.0) |
| DigitalOcean App Platform | [App Platform deploy](https://github.com/cloudopsworks/terraform-module-digitalocean-app-platform-deploy/tree/v1.0.0) |
| DigitalOcean Spaces static site | [Spaces static site deploy](https://github.com/cloudopsworks/terraform-module-digitalocean-spaces-static-site-deploy/tree/v1.0.0) |
| DOKS | [DOKS Helm deploy](https://github.com/cloudopsworks/terraform-module-digitalocean-doks-helm-deploy/tree/v1.0.0) |

The AKS root contains the same implementation and resource addresses as the previously pinned `terraform-azure-aks-helm//modules/blueprint`. For that **Blueprint submodule only**, use the new source in the same Terragrunt unit; no import or state move is needed. The old repository’s published releases and its different legacy root module are unchanged. Do not repoint a consumer of the legacy root as part of this migration.

On both Terraform and OpenTofu, populated synthetic plans retained the existing workload addresses. For AKS and DOKS with a managed namespace, the added label resource manages metadata on the existing namespace; neither the namespace nor the Helm release is replaced. The Azure Functions populated comparison covered destroy; normal deployment was exercised with provider mocks. Inspect a nonproduction plan against actual state before adopting any new pin. Keep backend, unit path, namespace and release identity unchanged for the cutover.

## Configuration and access

- Azure Container Apps requires `container_app_environment_id`; use
  `identity_id` when attaching a user-assigned identity. Web Apps and Functions
  require `service_plan_id` and `identity_id`. Azure Storage static sites require
  both `storage_account_name` and `storage_account_id` for the same account.
  The current Azure pins do not support name-only references for these IDs.
- For DigitalOcean App Platform, set `project_id` to the UUID of an existing
  project, or omit it to use the account's default project. This release rejects
  `project_name` rather than silently deploying to the default project. Use
  `bucket` for the name of an existing Spaces bucket and `cluster_name` for
  the name of an existing DOKS cluster (`cluster_id` is optional).
- To publish APIs alongside an Azure workload, set `apis.enabled: true` in
  `inputs-global.yaml`; do not set `cloud_type: apim`. Use the same
  `.cloudopsworks/vars/apigw/apis-global.yaml` inventory of `name` and
  `version` pairs for both clouds. Each `apis-<environment>.yaml` can contain
  two top-level lists: `apigw_definitions` for AWS API Gateway and
  `azure_apim` for Azure API Management. For each API in the inventory,
  add a matching entry to the list for the cloud you deploy to. Each provider
  reads only its own list. Set
  `azure.api_management_name` and `azure.resource_group` in the API environment
  file to select an **existing** APIM service. Both lists use
  `file_name` for the spec stem under the shared `api_files_dir` (set in
  `inputs-global.yaml`, default `apifiles`). The two entries may use the same spec
  or different specs. JSON is preferred over YAML. APIM import supports
  [OpenAPI 3.0.0–3.0.3, OpenAPI 3.1.0 (import only), and Swagger 2.0 JSON](https://learn.microsoft.com/en-us/azure/api-management/api-management-api-import-restrictions).
  Set `path` directly on an `azure_apim` entry to override its default route
  (`name/version`); AWS `mapping` has no effect on Azure. Routes must be
  distinct. Keep API identity and presentation (such as `display_name`) on the
  entry. Set `service_url`, `subscription_required`, `required_product_ids`,
  and `policy_xml` once under `azure:` if they apply to multiple APIs.
  A non-null field on an `azure_apim` entry replaces that default for only
  that API. For example, `subscription_required: false` disables the
  requirement and `required_product_ids: []` clears inherited product checks.
  A default policy is installed separately on each inheriting **API**, never
  on the APIM service. A per-API policy replaces it; XML is not merged.
  As with AWS, the Terraform module receives the environment configuration
  (`azure_configuration`) separately from one API definition (`apim_definition`).
  All APIs in the catalog use one saved plan and one API-specific Terraform state, separate
  from the primary workload. The APIM service, its **global policy**, shared products,
  and product memberships belong in the infrastructure owner's
  `terragrunt-project-template` implementation. Neither application deploy nor
  destroy manages them. If an API requires particular products, list their existing
  identifiers in `required_product_ids`. Deployment reads them and fails
  if they cannot be found; it does not create them or enroll the API. Leave the list
  empty if there is no such prerequisite. The app identity needs read access to any
  listed products, not permission to write products or the service-wide policy.
  If a previous review build tracked product assignments in the app's API state,
  hand those assignments to platform IaC **before destroy**: review a normal plan
  that forgets the old associations without deleting them, and verify they are no
  longer in app state. A destroy plan is not a substitute for that handoff.
  Existing standalone `azure.apim.openapi_path` overlays remain on their original
  singleton configuration and state addresses; their mere coexistence with AWS
  files does not switch modes. To adopt the catalog for an already deployed API,
  keep the original service, resource group, API route and API name (override
  the generated name with `api_name` on its `azure_apim` entry if needed).
  Back up the existing API backend, then have its owner review the state handoff
  from the root API and policy addresses to their counterparts in
  `module.apis["name/version"]`. Confirm the resulting plan retains the existing
  API and policy before applying any new API. The workflow never performs or
  allows a silent state move, import or cross-mode deletion. Removing an
  entry from YAML does not retire its remote API: normal catalog deployment
  refuses to delete or replace existing APIs. Retire a single API through a
  separately reviewed IaC operation before removing its entry. Restore the full
  catalog for an explicitly authorized application-level destroy.
- Set a checkout-relative, top-level `artifact_path` for
  package/static targets. The existing code-build job uploads exactly that
  output. Azure static builds must include the configured
  `index_document` (default `index.html`) and `error_404_document` if set.
  DigitalOcean Spaces builds require `index.html` at the output root; use
  portable file paths with only letters, digits, underscores, hyphens, and
  non-leading dots in each component. Leading-dot paths such as
  `.well-known/security.txt` are unsupported for Spaces.
- Kubernetes uses `.cloudopsworks/vars/helm/values-<environment>.yaml`.
  Preview uses `.cloudopsworks/vars/preview/{inputs,values}.yaml`. Custom
  charts must support the immutable digest value. An HTTPS/OCI remote chart
  requires an exact version.
- Azure deployment and ACR publication authenticate via protected GitHub
  Environment OIDC identities. Provision prerequisites (state storage,
  registry, cluster and workload dependencies) separately. The deployment
  identity needs the workload roles, Azure state container access, cluster
  user/namespace access for AKS, and site trigger synchronization for
  Functions. The target runtime must be able to pull from ACR.
- DigitalOcean uses a protected API token for provider/DOKS operations,
  a scoped token for DOCR, and separate state and static content Spaces
  keys. Pre-create a private, versioned state bucket. Enable DOCR pulls for
  DOKS or App Platform as needed.
- Set GitHub Environment variable `DEPLOYMENT_STATE_CONF` to one of:

  ```yaml
  azurerm:
    resource_group_name: state-resource-group
    storage_account_name: statestorageaccount
    container_name: states
  ```

  ```yaml
  spaces:
    region: nyc3
    bucket: private-blueprint-state
  ```

  Equivalent flat JSON/YAML objects with `type: azurerm` or `type: spaces`
  are supported. Azure uses blob leases and Entra authorization. Spaces
  uses S3 lockfiles and dedicated `DO_STATE_ACCESS_KEY_ID` and
  `DO_STATE_SECRET_ACCESS_KEY`. There is no local-state fallback. Keep the
  backend and cluster constant for a release, or arrange an explicit
  migration before changing them.

## Operations

The existing deploy, preview, PR-close, destroy and unlock jobs call the cloud-specific
Blueprint actions alongside AWS and GCP. Each action stages the standard YAML files
in its cloud/target Terragrunt root and uses the existing IaC setup. It runs
OpenTofu by default, or Terraform when selected, and applies only the saved plan
after verifying its digest. The job logs a count of resource actions, not the
sensitive plan, and cleans its temporary files. Destroy also uses a saved
plan and does not download a release artifact. Unlock requires manual dispatch
for one state and an exact lock ID, after confirming the previous job stopped.

The Terragrunt units use pinned module versions. Offline checks do not prove
access to a real cloud account, private network, registry, or GitHub
Environment. Validate in a protected nonproduction environment before
promotion.

## AKS and DOKS Helm deployment

Blueprint continues to use the single `inputs-KUBERNETES-ENV.yaml` catalog and the existing cloud-specific deploy/preview jobs. EKS, GKE, AKS and DOKS have independent modules, not a new shared Helm module. AKS and DOKS use Kubernetes `~> 3.5` and Helm `~> 3.1`; the [GKE 3.x evaluation](gke-kubernetes-provider-3-review.md) does not change GKE.

The release can own a namespace, its labels and annotations, chart values, an application ConfigMap, file mounts, and optional namespaced secrets integrations. For existing namespaces set `create_namespace: false`; do not use an app deployment to take ownership of shared metadata. `config_map` and `secret_files` use the same checkout layout as EKS: put enabled files under `.cloudopsworks/values/<environment>/<files_path>/`, or `.cloudopsworks/vars/preview/values/<files_path>/` for previews. Paths are relative to the bundle, not the checkout root. Cloud-specific file settings override individual shared fields: changing a mount point does not change file selection or Secret ownership. Destroy and unlock do not require the files. The image remains digest-pinned; these features do not change release identity or state keys.

Use an existing Kubernetes Secret, or configure `<cloud>.external_secrets`
for runtime retrieval on AKS or DOKS. Both support existing ESO stores using
`store_name` and `store_kind` and explicit mappings under `data`.
On AKS, to have the app deploy a namespaced
[Azure Key Vault SecretStore](https://external-secrets.io/latest/provider/azure-key-vault/),
omit `store_name` and supply `azure_key_vault.vault_url` (for example,
`https://app-vault.vault.azure.net`) and `azure_key_vault.service_account_name`
for an existing federated service account. The pinned AKS module requires the
full vault URL; it does not support `vault_name`. Provision the vault,
identity, federation, permissions and ESO installation separately. Preview
stores and identities must only expose preview secrets.

For Google Secret Manager, the pinned GKE module supports only the existing
discovery flow using `gcp.secrets_path_filter`. That flow reads secret payloads
during Terraform/OpenTofu planning, even when ESO is enabled, and they can
enter saved plans and state. Explicit GKE `external_secrets.data` mappings
that avoid planning-time payload reads are not available with this pin.

On DOKS, the [DigitalOcean Secrets Manager integration](https://docs.digitalocean.com/products/secrets-manager/how-to/doks/) also mounts secrets via CSI. The [example Helm values](examples/doks-secrets-values.yaml) reference a pre-provisioned Secrets Store CSI driver, a namespaced SecretProviderClass and a read-scoped token Secret using the stock chart's existing volume fields. No secret value is passed to Terraform in this mode. Supply equivalently scoped prerequisites before enabling secret access in isolated PR namespaces.

For classic file-backed Secrets without ESO, use literal files or simple `${KEY}` placeholders. Supply their values as a JSON object in the deployment GitHub **Environment** secret `KUBERNETES_SECRET_FILE_VARIABLES`; previews use only `PREVIEW_KUBERNETES_SECRET_FILE_VARIABLES` in the isolated `preview` environment. Do not set these at repository or organization scope or place credentials in application YAML. The action passes the map to the Kubernetes plan only; teardown does not need it. **Both the rendered file bytes and the planning variables can be present in saved plans and state.** Prefer an existing Secret, CSI or ESO when secret values must not enter Terraform. AWS-specific secret discovery and IAM are not shared across providers.
