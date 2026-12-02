##
# (c) 2021-2025
#     Cloud Ops Works LLC - https://cloudops.works/
#     Find us on:
#       GitHub: https://github.com/cloudopsworks
#       WebSite: https://cloudops.works
#     Distributed Under Apache v2.0 License
#

locals {
  config   = yamldecode(file("${get_terragrunt_dir()}/inputs.yaml"))
  release  = yamldecode(file("${get_terragrunt_dir()}/release.yaml")).release
  settings = try(local.config.azure.apim, {})
}

include "root" {
  path = find_in_parent_folders("root.hcl")
}

terraform {
  source = "git::https://github.com/cloudopsworks/terraform-module-azurerm-application-deploy.git//modules/apim?ref=2513030b8f84964e6c7e0c59a295e21a8fb9b1df"
}

generate "provider" {
  path              = "provider.tf.json"
  if_exists         = "overwrite"
  disable_signature = true
  contents          = jsonencode({ provider = { azurerm = { features = {}, storage_use_azuread = true, subscription_id = local.release.subscription_id, resource_provider_registrations = "none" } } })
}

inputs = {
  release_name = local.release.name
  settings     = merge(local.settings, { resource_group = coalesce(try(local.settings.resource_group, null), local.release.resource_group) })
  artifact = {
    version      = local.release.version
    openapi_path = try(local.release.artifact_path != "" ? local.release.artifact_path : null, null)
    destroy      = local.release.operation != "deploy"
  }
}
