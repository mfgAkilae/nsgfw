mock_provider "azurerm" {
  mock_data "azurerm_management_group" {
    defaults = { all_subscription_ids = ["00000000-0000-0000-0000-000000000001"] }
  }
}

variables {
  tool_principal_id = "00000000-0000-0000-0000-000000000003"
  role_definition_ids = {
    for i, role in ["Reader", "Writer", "ASG Writer", "Flow Reader"] : role =>
    "/subscriptions/00000000-0000-0000-0000-000000000001/providers/Microsoft.Authorization/roleDefinitions/00000000-0000-0000-0000-00000000000${i}"
  }
  environment_scopes = ["/subscriptions/00000000-0000-0000-0000-000000000001", "/subscriptions/00000000-0000-0000-0000-000000000002"]
}

run "default_arm_assignments" {
  command = plan
  assert {
    condition = (
      toset([for a in azurerm_role_assignment.reader : a.scope]) == toset(var.environment_scopes) &&
      toset([for a in azurerm_role_assignment.write : a.scope]) == toset(var.environment_scopes) &&
      alltrue([for a in azurerm_role_assignment.write : a.role_definition_id == var.role_definition_ids.Writer && a.principal_id == var.tool_principal_id]) &&
      alltrue([for a in azurerm_role_assignment.reader : a.role_definition_id == var.role_definition_ids.Reader && a.principal_id == var.tool_principal_id]) &&
      length(azurerm_role_assignment.flow) == 0
    )
    error_message = "Default ARM Environments must receive exactly Reader and Writer at each subscription."
  }
}

run "narrow_writers_and_external_workspace" {
  command = plan
  variables {
    environment_scopes = ["/providers/Microsoft.Management/managementGroups/fixture"]
    writer_scopes      = ["/subscriptions/00000000-0000-0000-0000-000000000001"]
    asg_writer_scopes  = ["/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/members"]
    flow_workspace     = { id = "/subscriptions/00000000-0000-0000-0000-000000000002/resourceGroups/flow/providers/Microsoft.OperationalInsights/workspaces/traffic" }
  }
  assert {
    condition = (
      one(values(azurerm_role_assignment.reader)).scope == one(var.environment_scopes) &&
      length(azurerm_role_assignment.write) == 2 &&
      one([for a in azurerm_role_assignment.write : a.scope if a.role_definition_id == var.role_definition_ids.Writer]) == one(var.writer_scopes) &&
      one([for a in azurerm_role_assignment.write : a.scope if a.role_definition_id == var.role_definition_ids["ASG Writer"]]) == one(var.asg_writer_scopes) &&
      one(azurerm_role_assignment.flow).role_definition_id == var.role_definition_ids["Flow Reader"] &&
      one(azurerm_role_assignment.flow).principal_id == var.tool_principal_id &&
      one(azurerm_role_assignment.flow).scope == var.flow_workspace.id &&
      one(azurerm_role_assignment.flow).condition_version == "2.0" &&
      one(azurerm_role_assignment.flow).condition == "(!(ActionMatches{'Microsoft.OperationalInsights/workspaces/tables/data/read'}) OR (@Resource[Microsoft.OperationalInsights/workspaces/tables:name] StringEquals 'NTANetAnalytics'))"
    )
    error_message = "Writer, ASG Writer and conditional Flow Reader must stay at the selected scopes."
  }
}

run "terraform_environment_only_reads" {
  command = plan
  variables {
    deployment_mode = "Terraform"
  }
  assert {
    condition     = length(azurerm_role_assignment.reader) == 2 && length(azurerm_role_assignment.write) == 0
    error_message = "Terraform Environments may only receive read assignments."
  }
}

run "reader_only_arm_environment" {
  command = plan
  variables { writer_scopes = [] }
  assert {
    condition     = length(azurerm_role_assignment.write) == 0
    error_message = "An explicit empty Writer selection must be honored."
  }
}

run "refuse_foreign_subscription_in_management_group" {
  command = plan
  variables {
    environment_scopes = ["/providers/Microsoft.Management/managementGroups/fixture"]
    writer_scopes      = ["/subscriptions/00000000-0000-0000-0000-000000000002"]
  }
  expect_failures = [azurerm_role_assignment.write]
}

run "refuse_asg_writer_outside_writer" {
  command = plan
  variables {
    writer_scopes     = ["/subscriptions/00000000-0000-0000-0000-000000000001"]
    asg_writer_scopes = ["/subscriptions/00000000-0000-0000-0000-000000000002"]
  }
  expect_failures = [azurerm_role_assignment.write]
}

run "refuse_workspace_assignment_at_subscription" {
  command = plan
  variables {
    flow_workspace = { id = "/subscriptions/00000000-0000-0000-0000-000000000001" }
  }
  expect_failures = [var.flow_workspace]
}
