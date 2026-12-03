##
# (c) 2021-2026
#     Cloud Ops Works LLC - https://cloudops.works/
#     Find us on:
#       GitHub: https://github.com/cloudopsworks
#       WebSite: https://cloudops.works
#     Distributed Under Apache v2.0 License

mock_provider "azurerm" {}

run "catalog_publishes_two_api_versions" {
  command = plan

  variables {
    azure_configuration = {
      resource_group        = "deploy-rg"
      api_management_name   = "shared-apim"
      service_url           = "https://orders.example.com"
      subscription_required = true
      required_product_ids  = ["existing-orders-product"]
      policy_xml            = "<policies><inbound><base /></inbound></policies>"
    }
    apis = {
      "orders/v1" = {
        api_name = "store-orders-v1"
        apim_definition = {
          name      = "orders"
          version   = "v1"
          file_name = "orders-v1"
        }
        artifact = {
          openapi_path = abspath("tests/fixtures/orders-v1.json")
          version      = "v1"
          destroy      = false
        }
      }
      "orders/v2" = {
        api_name = "store-orders-v2"
        apim_definition = {
          name                  = "orders"
          version               = "v2"
          file_name             = "orders-v2"
          service_url           = "https://v2.example.com"
          subscription_required = false
          required_product_ids  = []
          policy_xml            = "<policies><inbound><base /><set-header name='X-API' exists-action='override'><value>v2</value></set-header></inbound></policies>"
        }
        artifact = {
          openapi_path = abspath("tests/fixtures/orders-v2.json")
          version      = "v2"
          destroy      = false
        }
      }
    }
  }

  assert {
    condition     = toset(keys(module.apis)) == toset(["orders/v1", "orders/v2"])
    error_message = "Each API catalog name/version must have its own stable module instance."
  }
}
