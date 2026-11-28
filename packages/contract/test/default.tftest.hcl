mock_provider "azapi" {
  mock_data "azapi_resource_list" {
    defaults = {
      output = {
        value = [
          { id = "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/test/providers/Microsoft.Network/networkSecurityGroups/web", tags = { Team = "Network", NSGFW-VERSION = "1" } },
          { id = "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/test/providers/Microsoft.Network/applicationSecurityGroups/app", tags = { Team = "Apps" } }
        ]
      }
    }
  }
  mock_resource "azapi_resource" {
    defaults = { id = "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/test/providers/Microsoft.Network/networkSecurityGroups/web" }
  }
}
mock_provider "azurerm" {
  mock_resource "azurerm_application_security_group" {
    defaults = { id = "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/test/providers/Microsoft.Network/applicationSecurityGroups/app" }
  }
}
run "apply_default_contract_with_mock_providers" {
  command = apply

  assert {
    condition = (
      one(values(azapi_resource.nsgfw_nsg)).tags["Team"] == "Network" &&
      one(values(azapi_resource.nsgfw_nsg)).tags["nsgfw-version"] == "2" &&
      !contains(keys(one(values(azapi_resource.nsgfw_nsg)).tags), "NSGFW-VERSION") &&
      one(values(azurerm_application_security_group.nsgfw)).tags["Team"] == "Apps"
    )
    error_message = "Keep the live non-marker tags and replace the owned marker keys case-insensitively."
  }
  assert {
    condition = (
      length(one(values(azapi_resource.nsgfw_nsg)).body.properties.securityRules) == 1 &&
      one(values(azapi_resource.nsgfw_nsg)).body.properties.securityRules[0].properties.access == "Deny" &&
      one(values(azapi_resource.nsgfw_nsg)).body.properties.flushConnection == false &&
      one(values(azapi_update_resource.nsgfw_subnet)).body.properties.networkSecurityGroup.id == one(values(azapi_resource.nsgfw_nsg)).id &&
      one(values(azurerm_network_interface_application_security_group_association.nsgfw)).application_security_group_id == one(values(azurerm_application_security_group.nsgfw)).id
    )
    error_message = "Apply one whole NSG, one subnet update and one membership ordered against its Managed ASG."
  }
}
