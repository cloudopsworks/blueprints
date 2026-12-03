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

variable "azure_configuration" {
  description = "Existing APIM service and environment defaults shared by this application's APIs."
  type = object({
    resource_group        = string
    api_management_name   = string
    service_url           = optional(string)
    subscription_required = optional(bool)
    required_product_ids  = optional(set(string))
    policy_xml            = optional(string)
  })
}

variable "apis" {
  description = "Application APIs keyed by their catalog name/version."
  type = map(object({
    api_name = string
    apim_definition = object({
      name                  = string
      version               = string
      file_name             = string
      api_name              = optional(string)
      path                  = optional(string)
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
  source   = "git::https://github.com/cloudopsworks/terraform-module-azurerm-api-management-apis-deploy.git//?ref=d168e1c3756f8c909a90e696b9af4b1f53df268e"

  release_name        = each.value.api_name
  azure_configuration = var.azure_configuration
  apim_definition     = each.value.apim_definition
  artifact            = each.value.artifact
}
