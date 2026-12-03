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
  settings = try(local.config.digitalocean.kubernetes, {})
}

include "root" {
  path = find_in_parent_folders("root.hcl")
}

terraform {
  source = "git::https://github.com/cloudopsworks/terraform-module-digitalocean-doks-helm-deploy.git//?ref=e380d0b997a6f526c067adc7f7275bd6b83ca30a"
}

generate "provider" {
  path              = "provider.tf.json"
  if_exists         = "overwrite"
  disable_signature = true
  contents          = jsonencode({ provider = { helm = {}, kubernetes = {} } })
}

inputs = {
  release_name = local.release.name
  settings = merge({
    namespace_annotations = try(local.config.namespace_annotations, {})
    namespace_labels      = try(local.config.namespace_labels, {})
    }, local.settings, {
    # A mount override does not change the file selection or transfer ownership of an existing Secret.
    config_map   = merge(try(local.config.config_map, {}), try(local.settings.config_map, {}))
    secret_files = merge(try(local.config.secret_files, {}), try(local.settings.secret_files, {}))
    # A platform override of one secret setting must not drop another guard or filter.
    secrets = merge({
      existing_secret_name = try(local.config.digitalocean.existing_secret_name, null)
      secrets_path_filter  = try(local.config.digitalocean.secrets_path_filter, [])
      }, try(local.settings.secrets, {}), {
      external_secrets = merge(
        try(local.config.digitalocean.external_secrets, {}), try(local.settings.secrets.external_secrets, {})
      )
    })
    values_root      = try(local.release.values_root, null)
    namespace        = local.release.namespace
    create_namespace = local.release.stage == "preview" || try(local.settings.create_namespace, local.config.create_namespace, false)
    cluster_name     = local.release.cluster_name
    chart            = local.release.operation == "deploy" ? local.release.chart : "${get_terragrunt_dir()}/unused-chart"
    chart_repository = try(local.release.chart_repository, null)
    chart_version    = try(local.settings.chart_version, local.config.helm_chart_version, local.config.chart_version, null)
    # The action already merged files, inline YAML and typed overrides, in order.
    values_files     = local.release.operation == "deploy" ? ["${get_terragrunt_dir()}/helm-values.yaml"] : []
    values           = []
    values_overrides = {}
  })
  artifact = {
    version = local.release.version
    image   = try(local.release.image != "" ? local.release.image : null, null)
    destroy = local.release.operation != "deploy"
  }
}
