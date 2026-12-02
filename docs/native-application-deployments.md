# Azure and DigitalOcean application deployments

Select one provider and workload in `.cloudopsworks/vars/inputs-global.yaml`.
Copy the matching `inputs-<TARGET>-ENV.yaml` catalog into
`inputs-<environment>.yaml`. Kubernetes shares a catalog with AWS and GCP;
other new workloads use provider-specific inputs.

| Provider | Workload selectors | Artifact |
| --- | --- | --- |
| Azure | `kubernetes` (alias `aks`), `containerapp` | ACR image at a SHA-256 digest |
| Azure | `webapp` | ACR image or ready ZIP; set `azure.webapp.artifact_mode` |
| Azure | `function` | Ready ZIP with `host.json` at the root |
| Azure | `static` | Prebuilt website directory |
| DigitalOcean | `kubernetes` (alias `doks`), `appplatform` | DOCR image at a SHA-256 digest |
| DigitalOcean | `static` | Prebuilt website directory for Spaces |

DigitalOcean Functions, API gateway policies and device testing are
unsupported and explicitly rejected. The new targets do not implement
blue/green deployment or GitOps/Argo CD management. Opt-in previews use AKS
or DOKS only, with a separate release, namespace and state for each
same-repository pull request. Their tags cannot replace release tags.

## Configuration and access

- To publish an API alongside an Azure workload, set `apis.enabled: true` and copy
  `.cloudopsworks/vars/apigw/apis-AZURE-ENV.yaml` to `apigw/apis-<environment>.yaml`
  in the same vars directory. Do not set `cloud_type: apim`. The API step publishes
  the committed OpenAPI definition to an **existing** APIM service; optional
  `azure.apim.policy_xml` applies to that API only. Its Terraform state is separate
  from the primary workload. The APIM service, its **global policy**, shared products,
  and product memberships belong in the infrastructure owner's
  `terragrunt-project-template` implementation. Neither application deploy nor
  destroy manages them. If an API requires particular products, list their existing
  identifiers in `azure.apim.required_product_ids`. Deployment reads them and fails
  if they cannot be found; it does not create them or enroll the API. Leave the list
  empty if there is no such prerequisite. The app identity needs read access to any
  listed products, not permission to write products or the service-wide policy.
  If a previous review build tracked product assignments in the app's API state,
  hand those assignments to platform IaC **before destroy**: review a normal plan
  that forgets the old associations without deleting them, and verify they are no
  longer in app state. A destroy plan is not a substitute for that handoff.
- Set a relative `azure.artifact_path` or `digitalocean.artifact_path` for
  package/static targets. The existing code-build job uploads exactly that
  output. Azure static builds must include the configured
  `index_document` (default `index.html`) and `error_404_document` if set.
  DigitalOcean Spaces builds require `index.html` at the output root; use
  portable file paths with only letters, digits, underscores, hyphens, and
  non-leading dots in each component. Leading-dot paths such as
  `.well-known/security.txt` are unsupported for Spaces.
  For APIM, use committed `azure.apim.openapi_path` and the matching
  `content_format` for YAML, OpenAPI JSON, or Swagger JSON.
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

The module sources use immutable Git commits. Offline checks do not prove
access to a real cloud account, private network, registry, or GitHub
Environment. Validate in a protected nonproduction environment before
promotion.
