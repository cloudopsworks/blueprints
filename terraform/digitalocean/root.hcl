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
  key     = join("/", ["blueprints", local.release.repository_id, "digitalocean", local.unit, local.release.deployment_name, local.release.environment, local.release.stage, "${local.release.name}.tfstate"])
  backend = {
    bucket                      = local.state.bucket
    region                      = "us-east-1"
    key                         = local.key
    endpoints                   = { s3 = "https://${local.state.region}.digitaloceanspaces.com" }
    use_lockfile                = true
    skip_credentials_validation = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_metadata_api_check     = true
    skip_s3_checksum            = true
  }
}

generate "backend" {
  path              = "backend.tf.json"
  if_exists         = "overwrite"
  disable_signature = true
  contents          = jsonencode({ terraform = { backend = { s3 = local.backend } } })
}

terraform_version_constraint  = ">= 1.11 , <= 1.13"
terragrunt_version_constraint = ">= 1.1"