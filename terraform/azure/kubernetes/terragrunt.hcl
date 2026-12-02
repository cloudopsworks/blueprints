include "native" {
  path = "${get_terragrunt_dir()}/../../native.hcl"
}

terraform {
  source = "git::https://github.com/cloudopsworks/terraform-azure-aks-helm.git//modules/blueprint?ref=1dc8b9052ae435a9fa4bd7b5ad4010f85f9d769c"
}
