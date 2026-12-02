include "native" {
  path = "${get_terragrunt_dir()}/../../native.hcl"
}

terraform {
  source = "git::https://github.com/cloudopsworks/terraform-module-azurerm-application-deploy.git//modules/containerapp?ref=4d1dbc621365fbeb45be7604e0f5fcbfc4a35b71"
}
