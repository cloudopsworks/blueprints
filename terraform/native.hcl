# The composite action writes deployment.json into a private, isolated run
# directory. No state credentials, Kubernetes tokens or HCL are supplied in YAML.
locals {
  request = jsondecode(file("${get_terragrunt_dir()}/deployment.json"))
}
generate "native_backend" {
  path              = "native_backend.tf.json"
  if_exists         = "overwrite"
  disable_signature = true
  contents          = jsonencode({ terraform = { backend = { (local.request.backend_type) = local.request.backend } } })
}
generate "native_provider" {
  path              = "native_provider.tf.json"
  if_exists         = "overwrite"
  disable_signature = true
  contents          = jsonencode({ provider = local.request.providers })
}
inputs = {
  release_name = local.request.release_name
  settings     = local.request.settings
  artifact     = local.request.artifact
}
