terraform {
  required_version = ">= 1.7"
  required_providers {
    azurerm = { source = "hashicorp/azurerm", version = "~> 4.0" }
  }
}

variable "subscription_id" { type = string }
variable "tool_principal_id" { type = string }
variable "role_definition_ids" { type = map(string) }
variable "region" { type = string }
variable "fixture_group" {
  type = string
  validation {
    condition     = can(regex("^nsgfw-nightly-[a-z0-9-]{1,50}$", var.fixture_group))
    error_message = "Use a dedicated nsgfw-nightly-* resource group."
  }
}
provider "azurerm" {
  features {}
  subscription_id                 = var.subscription_id
  resource_provider_registrations = "none"
}
locals {
  marker       = { nsgfw-nightly-fixture = "linked-access" }
  writer_scope = "/subscriptions/${var.subscription_id}/resourceGroups/${var.fixture_group}"
}
resource "azurerm_resource_group" "fixture" {
  for_each = toset(["writer", "nojoin"])
  name     = each.key == "writer" ? var.fixture_group : "${var.fixture_group}-nojoin"
  location = var.region
  tags     = local.marker
}
module "access" {
  depends_on          = [azurerm_resource_group.fixture]
  source              = "../../environment-access"
  tool_principal_id   = var.tool_principal_id
  role_definition_ids = var.role_definition_ids
  environment_scopes  = ["/subscriptions/${var.subscription_id}"]
  writer_scopes       = [local.writer_scope]
  asg_writer_scopes   = [local.writer_scope]
}

resource "azurerm_virtual_network" "fixture" {
  name                = "linked-vnet"
  location            = var.region
  resource_group_name = azurerm_resource_group.fixture["writer"].name
  address_space       = ["10.11.0.0/24"]
  tags                = local.marker
}
resource "azurerm_subnet" "fixture" {
  name                 = "linked-subnet"
  resource_group_name  = azurerm_virtual_network.fixture.resource_group_name
  virtual_network_name = azurerm_virtual_network.fixture.name
  address_prefixes     = ["10.11.0.0/25"]
  service_endpoints    = ["Microsoft.Storage"]
}
resource "azurerm_route_table" "fixture" {
  name                = "linked-routes"
  location            = var.region
  resource_group_name = azurerm_resource_group.fixture["writer"].name
  tags                = local.marker
}
resource "azurerm_subnet_route_table_association" "fixture" {
  subnet_id      = azurerm_subnet.fixture.id
  route_table_id = azurerm_route_table.fixture.id
}
resource "azurerm_public_ip" "fixture" {
  for_each            = toset(["nat", "nic"])
  name                = "linked-${each.key}-ip"
  location            = var.region
  resource_group_name = azurerm_resource_group.fixture["writer"].name
  allocation_method   = "Static"
  sku                 = "Standard"
  tags                = local.marker
}
resource "azurerm_nat_gateway" "fixture" {
  name                = "linked-nat"
  location            = var.region
  resource_group_name = azurerm_resource_group.fixture["writer"].name
  sku_name            = "Standard"
  tags                = local.marker
}
resource "azurerm_nat_gateway_public_ip_association" "fixture" {
  nat_gateway_id       = azurerm_nat_gateway.fixture.id
  public_ip_address_id = azurerm_public_ip.fixture["nat"].id
}
resource "azurerm_subnet_nat_gateway_association" "fixture" {
  subnet_id      = azurerm_subnet.fixture.id
  nat_gateway_id = azurerm_nat_gateway.fixture.id
}
resource "azurerm_network_security_group" "original" {
  name                = "linked-original"
  location            = var.region
  resource_group_name = azurerm_resource_group.fixture["writer"].name
  tags                = local.marker
}
resource "azurerm_network_security_group" "candidate" {
  for_each            = azurerm_resource_group.fixture
  name                = "linked-candidate"
  location            = var.region
  resource_group_name = each.value.name
  tags                = local.marker
}
resource "azurerm_application_security_group" "candidate" {
  for_each            = azurerm_resource_group.fixture
  name                = "linked-candidate"
  location            = var.region
  resource_group_name = each.value.name
  tags                = local.marker
}
resource "azurerm_subnet_network_security_group_association" "fixture" {
  subnet_id                 = azurerm_subnet.fixture.id
  network_security_group_id = azurerm_network_security_group.original.id
}
resource "azurerm_lb" "fixture" {
  name                = "linked-balancer"
  location            = var.region
  resource_group_name = azurerm_resource_group.fixture["writer"].name
  sku                 = "Standard"
  tags                = local.marker
  frontend_ip_configuration {
    name                          = "frontend"
    subnet_id                     = azurerm_subnet.fixture.id
    private_ip_address_allocation = "Dynamic"
  }
}
resource "azurerm_lb_backend_address_pool" "fixture" {
  name            = "linked-pool"
  loadbalancer_id = azurerm_lb.fixture.id
}
resource "azurerm_network_interface" "fixture" {
  name                = "linked-nic"
  location            = var.region
  resource_group_name = azurerm_resource_group.fixture["writer"].name
  tags                = local.marker
  ip_configuration {
    name                          = "primary"
    subnet_id                     = azurerm_subnet.fixture.id
    private_ip_address_allocation = "Dynamic"
    public_ip_address_id          = azurerm_public_ip.fixture["nic"].id
  }
}
resource "azurerm_network_interface_security_group_association" "fixture" {
  network_interface_id      = azurerm_network_interface.fixture.id
  network_security_group_id = azurerm_network_security_group.original.id
}
resource "azurerm_network_interface_backend_address_pool_association" "fixture" {
  network_interface_id    = azurerm_network_interface.fixture.id
  ip_configuration_name   = "primary"
  backend_address_pool_id = azurerm_lb_backend_address_pool.fixture.id
}
