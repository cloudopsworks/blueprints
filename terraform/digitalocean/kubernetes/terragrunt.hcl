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
  source = "git::https://github.com/cloudopsworks/terraform-module-digitalocean-application-deploy.git//modules/kubernetes?ref=4d44da10f767e0d58a8a0b8b6dd67993a9536507"
}

generate "provider" {
  path              = "provider.tf.json"
  if_exists         = "overwrite"
  disable_signature = true
  contents          = jsonencode({ provider = { helm = {}, kubernetes = {} } })
}

inputs = {
  release_name = local.release.name
  settings = merge(local.settings, {
    namespace        = local.release.namespace
    create_namespace = local.release.stage == "preview" || try(local.settings.create_namespace, local.config.create_namespace, false)
    cluster_name     = local.release.cluster_name
    chart            = local.release.operation == "deploy" ? local.release.chart : "${get_terragrunt_dir()}/unused-chart"
    chart_repository = try(local.release.chart_repository, null)
    chart_version    = try(local.settings.chart_version, local.config.helm_chart_version, local.config.chart_version, null)
    values_files     = local.release.operation == "deploy" ? ["${get_terragrunt_dir()}/helm-values.yaml"] : []
    values           = []
  })
  artifact = {
    version = local.release.version
    image   = try(local.release.image != "" ? local.release.image : null, null)
  }
}
