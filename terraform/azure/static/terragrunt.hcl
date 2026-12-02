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
  settings = try(local.config.azure.static, {})
}

include "root" {
  path = find_in_parent_folders("root.hcl")
}

terraform {
  source = "git::https://github.com/cloudopsworks/terraform-module-azurerm-application-deploy.git//modules/static?ref=4d1dbc621365fbeb45be7604e0f5fcbfc4a35b71"
}

generate "provider" {
  path              = "provider.tf.json"
  if_exists         = "overwrite"
  disable_signature = true
  contents          = jsonencode({ provider = { azurerm = { features = {}, storage_use_azuread = true, subscription_id = local.release.subscription_id, resource_provider_registrations = "none" } } })
}

inputs = {
  release_name = local.release.name
  settings     = local.settings
  artifact = {
    version    = local.release.version
    static_dir = try(local.release.artifact_path != "" ? local.release.artifact_path : null, null)
    destroy    = local.release.operation != "deploy"
  }
}
