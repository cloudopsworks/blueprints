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
    apis = {
      "orders/v1" = {
        api_name = "store-orders-v1"
        settings = {
          resource_group       = "deploy-rg"
          api_management_name  = "shared-apim"
          path                 = "orders/v1"
          policy_xml           = "<policies><inbound><base /></inbound></policies>"
          required_product_ids = ["existing-orders-product"]
        }
        artifact = {
          openapi_path = abspath("tests/fixtures/orders-v1.json")
          version      = "v1"
          destroy      = false
        }
      }
      "orders/v2" = {
        api_name = "store-orders-v2"
        settings = {
          resource_group      = "deploy-rg"
          api_management_name = "shared-apim"
          path                = "orders/v2"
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
