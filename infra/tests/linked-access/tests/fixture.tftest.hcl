mock_provider "azurerm" {
  mock_resource "azurerm_subnet" {
    defaults = { id = "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/nsgfw-nightly-links/providers/Microsoft.Network/virtualNetworks/linked-vnet/subnets/linked-subnet" }
  }
  mock_resource "azurerm_route_table" {
    defaults = { id = "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/nsgfw-nightly-links/providers/Microsoft.Network/routeTables/linked-routes" }
  }
  mock_resource "azurerm_nat_gateway" {
    defaults = { id = "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/nsgfw-nightly-links/providers/Microsoft.Network/natGateways/linked-nat" }
  }
  mock_resource "azurerm_public_ip" {
    defaults = { id = "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/nsgfw-nightly-links/providers/Microsoft.Network/publicIPAddresses/linked-ip" }
  }
  mock_resource "azurerm_network_security_group" {
    defaults = { id = "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/nsgfw-nightly-links/providers/Microsoft.Network/networkSecurityGroups/linked-original" }
  }
  mock_resource "azurerm_lb" {
    defaults = { id = "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/nsgfw-nightly-links/providers/Microsoft.Network/loadBalancers/linked-balancer" }
  }
  mock_resource "azurerm_lb_backend_address_pool" {
    defaults = { id = "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/nsgfw-nightly-links/providers/Microsoft.Network/loadBalancers/linked-balancer/backendAddressPools/linked-pool" }
  }
  mock_resource "azurerm_network_interface" {
    defaults = { id = "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/nsgfw-nightly-links/providers/Microsoft.Network/networkInterfaces/linked-nic" }
  }
}

variables {
  subscription_id   = "00000000-0000-4000-8000-000000000001"
  tool_principal_id = "00000000-0000-4000-8000-000000000002"
  fixture_group     = "nsgfw-nightly-links"
  region            = "eastus"
  role_definition_ids = {
    for i, role in ["Reader", "Writer", "ASG Writer", "Flow Reader"] : role =>
    "/subscriptions/00000000-0000-4000-8000-000000000001/providers/Microsoft.Authorization/roleDefinitions/00000000-0000-4000-8000-00000000000${i}"
  }
}

run "prepare_linked_resource_fixture" {
  command = plan
  assert {
    condition = (
      azurerm_resource_group.fixture["writer"].name == var.fixture_group &&
      azurerm_resource_group.fixture["nojoin"].name == "${var.fixture_group}-nojoin" &&
      azurerm_virtual_network.fixture.tags["nsgfw-nightly-fixture"] == "linked-access" &&
      azurerm_network_interface.fixture.tags["nsgfw-nightly-fixture"] == "linked-access" &&
      contains(azurerm_subnet.fixture.service_endpoints, "Microsoft.Storage") &&
      length(azurerm_network_security_group.candidate) == 2 &&
      length(azurerm_application_security_group.candidate) == 2
    )
    error_message = "The nightly needs its marked subnet and NIC, and candidate groups on each side of the Writer scope."
  }
}
