locals {
  reader_scopes = var.environment_scopes
  writer_scopes = var.deployment_mode == "ARM" ? coalesce(var.writer_scopes, local.reader_scopes) : toset([])
  management_groups = [
    for scope in local.reader_scopes : scope if startswith(scope, "/providers/")
  ]
  write_assignments = merge(
    { for scope in local.writer_scopes : "Writer:${lower(scope)}" => { role = "Writer", scope = scope } },
    { for scope in var.asg_writer_scopes : "ASG Writer:${lower(scope)}" => { role = "ASG Writer", scope = scope } }
  )
  # A management group's subscription descendants do not share its ARM ID prefix.
  narrowed = anytrue([for a in local.write_assignments : !contains(local.reader_scopes, a.scope)])
}

data "azurerm_management_group" "environment" {
  for_each = local.narrowed ? toset(local.management_groups) : toset([])
  name     = basename(each.key)
}

locals {
  subscription_ids = toset(concat(
    [for s in local.reader_scopes : lower(basename(s)) if startswith(s, "/subscriptions/")],
    flatten([for g in data.azurerm_management_group.environment : [for id in g.all_subscription_ids : lower(basename(id))]])
  ))
}

resource "azurerm_role_assignment" "reader" {
  for_each           = { for s in local.reader_scopes : lower(s) => s }
  scope              = each.value
  principal_id       = var.tool_principal_id
  principal_type     = "ServicePrincipal"
  role_definition_id = var.role_definition_ids.Reader
}

resource "azurerm_role_assignment" "write" {
  for_each           = local.write_assignments
  scope              = each.value.scope
  principal_id       = var.tool_principal_id
  principal_type     = "ServicePrincipal"
  role_definition_id = var.role_definition_ids[each.value.role]

  lifecycle {
    precondition {
      condition = contains(local.reader_scopes, each.value.scope) || (
        can(regex("^/subscriptions/[^/]+(/resourceGroups/[^/]+)?$", each.value.scope)) &&
        contains(local.subscription_ids, lower(try(split("/", each.value.scope)[2], "")))
      )
      error_message = "Write scopes must be the Environment scope or a subscription or resource group within it."
    }
    precondition {
      condition = each.value.role == "Writer" || anytrue([
        for scope in local.writer_scopes : contains(local.management_groups, scope) || lower(scope) == lower(each.value.scope) || startswith(lower(each.value.scope), "${lower(scope)}/")
      ])
      error_message = "ASG Writer requires an ARM Writer assignment covering the selected scope."
    }
  }
}

resource "azurerm_role_assignment" "flow" {
  count              = var.flow_workspace == null ? 0 : 1
  scope              = var.flow_workspace.id
  principal_id       = var.tool_principal_id
  principal_type     = "ServicePrincipal"
  role_definition_id = var.role_definition_ids["Flow Reader"]
  condition_version  = "2.0"
  condition          = jsondecode(file("${path.module}/../../packages/azure/src/roles.json"))["Flow Reader"].condition
}
