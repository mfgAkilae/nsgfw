# Copy this file to the root module beside the generated nsgfw.contract.json.
terraform {
  required_version = ">= 1.7.0"
  required_providers {
    azapi = {
      source  = "Azure/azapi"
      version = "~> 2.0"
    }
    azurerm = {
      source  = "hashicorp/azurerm"
      version = ">= 4.0, < 6.0"
    }
  }
}

locals {
  document = jsondecode(file("${path.module}/nsgfw.contract.json"))
  # An unsupported format must fail planning, including when it describes an empty root.
  contract    = { "1" = local.document }[tostring(local.document.contractVersion)]
  marker_keys = ["nsgfw-managed-by", "nsgfw-version", "nsgfw-zone"]
  nsg_tags = { for item in flatten([for listing in data.azapi_resource_list.nsgfw_nsgs : listing.output.value]) :
    lower(item.id) => { for k, v in coalesce(try(item.tags, null), {}) : k => v if !contains(local.marker_keys, lower(k)) }
  }
  asg_tags = { for item in flatten([for listing in data.azapi_resource_list.nsgfw_asgs : listing.output.value]) :
    lower(item.id) => { for k, v in coalesce(try(item.tags, null), {}) : k => v if !contains(local.marker_keys, lower(k)) }
  }
}

# A list also works when this is the first managed resource in the group.
data "azapi_resource_list" "nsgfw_nsgs" {
  for_each               = toset([for nsg in local.contract.nsgs : lower(nsg.resourceGroupId)])
  type                   = "Microsoft.Network/networkSecurityGroups@2025-01-01"
  parent_id              = each.key
  response_export_values = { value = "value[].{id:id,tags:tags}" }
}
data "azapi_resource_list" "nsgfw_asgs" {
  for_each               = toset([for asg in local.contract.asgs : lower(asg.resourceGroupId)])
  type                   = "Microsoft.Network/applicationSecurityGroups@2025-01-01"
  parent_id              = each.key
  response_export_values = { value = "value[].{id:id,tags:tags}" }
}

resource "azurerm_application_security_group" "nsgfw" {
  for_each            = local.contract.asgs
  name                = each.value.name
  resource_group_name = each.value.resourceGroupName
  location            = each.value.location
  tags                = merge(lookup(local.asg_tags, each.key, {}), each.value.tags)
  lifecycle { create_before_destroy = true }
}
resource "azapi_resource" "nsgfw_nsg" {
  for_each  = local.contract.nsgs
  type      = "Microsoft.Network/networkSecurityGroups@2025-01-01"
  name      = each.value.name
  location  = each.value.location
  parent_id = each.value.resourceGroupId
  tags      = merge(lookup(local.nsg_tags, each.key, {}), each.value.tags)
  body = {
    properties = {
      securityRules   = each.value.securityRules
      flushConnection = each.value.flushConnection
    }
  }
  depends_on = [azurerm_application_security_group.nsgfw]
}
resource "azapi_update_resource" "nsgfw_subnet" {
  for_each    = local.contract.subnetAssociations
  type        = "Microsoft.Network/virtualNetworks/subnets@2025-01-01"
  resource_id = each.value.subnetId
  body        = { properties = { networkSecurityGroup = { id = azapi_resource.nsgfw_nsg[each.value.nsgKey].id } } }
  locks       = [lower(each.value.vnetId)]
}
resource "azurerm_network_interface_application_security_group_association" "nsgfw" {
  for_each                      = local.contract.asgMemberships
  network_interface_id          = each.value.networkInterfaceId
  application_security_group_id = azurerm_application_security_group.nsgfw[each.value.asgKey].id
}

import {
  for_each = local.contract.imports.nsgs
  to       = azapi_resource.nsgfw_nsg[each.key]
  id       = "${each.value}?api-version=2025-01-01"
}
import {
  for_each = local.contract.imports.asgs
  to       = azurerm_application_security_group.nsgfw[each.key]
  id       = each.value
}
import {
  for_each = local.contract.imports.asgMemberships
  to       = azurerm_network_interface_application_security_group_association.nsgfw[each.key]
  id       = each.value
}
