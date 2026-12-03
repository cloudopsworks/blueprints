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
  settings = try(local.config.azure.webapp, {})
}

include "root" {
  path = find_in_parent_folders("root.hcl")
}

terraform {
  source = "git::https://github.com/cloudopsworks/terraform-module-azurerm-webapp-deploy.git//?ref=4fa16eb27433ab30abe7da0ae697f9c7c39a6f4d"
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
    package_path = try(local.release.artifact_path != "" ? local.release.artifact_path : null, null)
    image        = try(local.release.image != "" ? local.release.image : null, null)
    destroy      = local.release.operation != "deploy"
  }
}
