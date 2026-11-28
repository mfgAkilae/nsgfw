variable "role_definition_scope" {
  type        = string
  default     = null
  description = "Management group resource ID, or one subscription resource ID for a small Instance. Defaults to the tenant root management group."
  validation {
    condition = var.role_definition_scope == null ? true : can(regex(
      "^(/providers/Microsoft.Management/managementGroups/[A-Za-z0-9_().-]+|/subscriptions/[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12})$", var.role_definition_scope
    ))
    error_message = "Use a management group or subscription resource ID."
  }
}

variable "additional_flow_subscription_ids" {
  type        = set(string)
  default     = []
  nullable    = false
  description = "Subscriptions with flow workspaces outside the definition scope. Extends only Flow Reader availability."
  validation {
    condition     = alltrue([for id in var.additional_flow_subscription_ids : can(regex("^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$", id))])
    error_message = "Use subscription UUIDs."
  }
}

data "azurerm_client_config" "instance" {
  count = var.role_definition_scope == null ? 1 : 0
}

locals {
  roles = jsondecode(file("${path.module}/../../packages/azure/src/roles.json"))
  scope = var.role_definition_scope != null ? var.role_definition_scope : "/providers/Microsoft.Management/managementGroups/${data.azurerm_client_config.instance[0].tenant_id}"
}

resource "azurerm_role_definition" "tool" {
  for_each = local.roles
  name     = "nsgfw ${each.key}"
  scope    = local.scope
  assignable_scopes = distinct(concat([local.scope], each.key == "Flow Reader" ? [
    for id in var.additional_flow_subscription_ids : "/subscriptions/${lower(id)}"
  ] : []))

  permissions {
    actions      = keys(each.value.actions)
    data_actions = keys(each.value.dataActions)
  }
}

output "role_definition_ids" {
  description = "ARM role definition IDs for the Environment owners."
  value       = { for role, definition in azurerm_role_definition.tool : role => definition.role_definition_resource_id }
}
