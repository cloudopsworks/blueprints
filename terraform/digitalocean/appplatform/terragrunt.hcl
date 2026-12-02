include "native" {
  path = "${get_terragrunt_dir()}/../../native.hcl"
}

terraform {
  source = "git::https://github.com/cloudopsworks/terraform-module-digitalocean-application-deploy.git//modules/appplatform?ref=4d44da10f767e0d58a8a0b8b6dd67993a9536507"
}
