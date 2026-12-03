##
# (c) 2021-2026
#     Cloud Ops Works LLC - https://cloudops.works/
#     Find us on:
#       GitHub: https://github.com/cloudopsworks
#       WebSite: https://cloudops.works/
#     Distributed Under Apache v2.0 License
#

terraform {
  required_version = ">= 1.10, < 2.0"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = ">= 4.66.0, < 5.0.0"
    }
  }
}

variable "apis" {
  description = "Application APIs keyed by their catalog name/version."
  type = map(object({
    api_name = string
    settings = object({
      resource_group        = string
      api_management_name   = string
      path                  = string
      display_name          = optional(string)
      revision              = optional(string)
      subscription_required = optional(bool)
      service_url           = optional(string)
      policy_xml            = optional(string)
      required_product_ids  = optional(set(string))
      content_format        = optional(string)
    })
    artifact = object({
      openapi_path = optional(string)
      version      = optional(string)
      destroy      = bool
    })
  }))
}

module "apis" {
  for_each = var.apis
  source   = "git::https://github.com/cloudopsworks/terraform-module-azurerm-api-management-apis-deploy.git//?ref=v1.0.0"

  release_name = each.value.api_name
  settings     = each.value.settings
  artifact     = each.value.artifact
}
