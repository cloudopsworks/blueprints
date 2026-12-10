##
# (c) 2021-2025
#     Cloud Ops Works LLC - https://cloudops.works/
#     Find us on:
#       GitHub: https://github.com/cloudopsworks
#       WebSite: https://cloudops.works
#     Distributed Under Apache v2.0 License
#

# Same file layout as the AWS/GCP roots. Credentials come from the job environment.
locals {
  unit    = path_relative_to_include()
  state   = yamldecode(file(find_in_parent_folders("state_conf.yaml")))
  release = yamldecode(file("${get_terragrunt_dir()}/release.yaml")).release
  key     = join("/", ["blueprints", local.release.repository_id, "azure", local.unit, local.release.deployment_name, local.release.environment, local.release.stage, "${local.release.name}.tfstate"])
  backend = {
    resource_group_name  = local.state.resource_group_name
    storage_account_name = local.state.storage_account_name
    container_name       = local.state.container_name
    subscription_id      = local.release.subscription_id
    tenant_id            = local.release.tenant_id
    key                  = local.key
    use_oidc             = true
    use_azuread_auth     = true
  }
}

generate "backend" {
  path              = "backend.tf.json"
  if_exists         = "overwrite"
  disable_signature = true
  contents          = jsonencode({ terraform = { backend = { azurerm = local.backend } } })
}

terraform_version_constraint  = ">= 1.11 , <= 1.13"
terragrunt_version_constraint = ">= 1.1"