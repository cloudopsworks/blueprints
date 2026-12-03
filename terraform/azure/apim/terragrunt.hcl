##
# (c) 2021-2025
#     Cloud Ops Works LLC - https://cloudops.works/
#     Find us on:
#       GitHub: https://github.com/cloudopsworks
#       WebSite: https://cloudops.works
#     Distributed Under Apache v2.0 License
#

locals {
  config  = yamldecode(file("${get_terragrunt_dir()}/inputs.yaml"))
  release = yamldecode(file("${get_terragrunt_dir()}/release.yaml")).release
  # Only the published singleton uses the legacy nested settings contract.
  settings = try(local.config.azure.apim, {})
  catalog  = can(local.release.apis)
}

include "root" {
  path = find_in_parent_folders("root.hcl")
}

terraform {
  source = local.catalog ? "${get_terragrunt_dir()}/catalog" : "git::https://github.com/cloudopsworks/terraform-module-azurerm-api-management-apis-deploy.git//?ref=v1.0.0"
}

generate "provider" {
  path              = "provider.tf.json"
  if_exists         = "overwrite"
  disable_signature = true
  contents          = jsonencode({ provider = { azurerm = { features = {}, storage_use_azuread = true, subscription_id = local.release.subscription_id, resource_provider_registrations = "none" } } })
}

inputs = {
  azure_configuration = try(local.release.azure_configuration, null)
  apis                = try(local.release.apis, null)
  release_name        = local.release.name
  settings            = local.catalog ? null : merge(local.settings, { resource_group = coalesce(try(local.settings.resource_group, null), local.release.resource_group) })
  artifact = {
    version      = local.release.version
    openapi_path = try(local.release.artifact_path != "" ? local.release.artifact_path : null, null)
    destroy      = local.release.operation != "deploy"
  }
}
