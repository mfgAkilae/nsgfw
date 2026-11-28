mock_provider "azurerm" {
  mock_data "azurerm_client_config" {
    defaults = { tenant_id = "00000000-0000-0000-0000-000000000001" }
  }
}

run "root_management_group_by_default" {
  command = plan
  assert {
    condition = alltrue([for r in azurerm_role_definition.tool :
      r.scope == "/providers/Microsoft.Management/managementGroups/00000000-0000-0000-0000-000000000001" &&
      toset(r.assignable_scopes) == toset([r.scope])
    ])
    error_message = "Definitions must be shared at the tenant root by default."
  }
}

run "subscription_profile_with_external_flow_workspace" {
  command = plan
  variables {
    role_definition_scope            = "/subscriptions/00000000-0000-0000-0000-000000000001"
    additional_flow_subscription_ids = ["00000000-0000-0000-0000-000000000002"]
  }
  assert {
    condition = length(azurerm_role_definition.tool) == 4 && alltrue([for role, definition in azurerm_role_definition.tool :
      definition.name == "nsgfw ${role}" &&
      toset(one(definition.permissions).actions) == toset(keys(local.roles[role].actions)) &&
      sort(one(definition.permissions).data_actions) == sort(keys(local.roles[role].dataActions)) &&
      toset(definition.assignable_scopes) == toset(concat([var.role_definition_scope], role == "Flow Reader" ? ["/subscriptions/00000000-0000-0000-0000-000000000002"] : []))
    ])
    error_message = "Each definition must preserve the catalog's action plane and availability."
  }
}
