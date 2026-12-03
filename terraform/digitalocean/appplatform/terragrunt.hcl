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
  settings = try(local.config.digitalocean.appplatform, {})
}

include "root" {
  path = find_in_parent_folders("root.hcl")
}

terraform {
  source = "git::https://github.com/cloudopsworks/terraform-module-digitalocean-app-platform-deploy.git//?ref=464690d954999627405e7291d17e4671acebab37"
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
    version = local.release.version
    image   = try(local.release.image != "" ? local.release.image : null, null)
  }
}
