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
  settings = try(local.config.digitalocean.static, {})
}

include "root" {
  path = find_in_parent_folders("root.hcl")
}

terraform {
  source = "git::https://github.com/cloudopsworks/terraform-module-digitalocean-application-deploy.git//modules/static?ref=4d44da10f767e0d58a8a0b8b6dd67993a9536507"
}

generate "provider" {
  path              = "provider.tf.json"
  if_exists         = "overwrite"
  disable_signature = true
  contents          = jsonencode({ provider = { digitalocean = {} } })
}

inputs = {
  release_name = local.release.name
  settings     = local.settings
  artifact = {
    version    = local.release.version
    static_dir = try(local.release.artifact_path != "" ? local.release.artifact_path : null, null)
  }
}
