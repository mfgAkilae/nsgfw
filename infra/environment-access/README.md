# Environment access

The Instance operator creates the custom role definitions once. An Environment owner then assigns the Tool identity access to one management group or a set of subscriptions. Use the Entra object ID of the managed identity or service principal for `tool_principal_id`. The role catalog gives the reason for each control-plane and data-plane action and supplies both Terraform and the application permission check. [Role catalog](../../packages/azure/src/roles.json)

This Terraform root uses both modules from a repository checkout.

```hcl
module "roles" {
  source                = "./infra/instance"
  role_definition_scope = var.role_definition_scope
}

module "environment_access" {
  source              = "./infra/environment-access"
  tool_principal_id   = var.tool_principal_object_id
  role_definition_ids = module.roles.role_definition_ids
  environment_scopes  = var.environment_scopes
  deployment_mode     = "ARM"
}
```

`Reader` covers every Environment scope. In ARM mode, `Writer` defaults to those same scopes. Set `writer_scopes` to member subscription or resource-group IDs to narrow writes, or to an empty set for discovery only. Subnet association updates require both subnet write and the NSG join action on the linked resource. The application reports missing grants during onboarding.

Set `asg_writer_scopes` only where the Tool writes NIC membership. Each assignment needs a covering Writer scope. Terraform-mode Environments receive Reader access for observation. For flow analysis, pass the Log Analytics workspace resource ID as `flow_workspace = { id = var.workspace_id }`. If that workspace lies beyond the definition scope, include its subscription in `additional_flow_subscription_ids` on the Instance module. The Flow Reader assignment includes the table condition from the shared catalog.

The module tests use a mocked provider and cover subscription, management-group, read-only, linked workspace and narrower write scopes. Run `terraform test` in each module after initialization.

The [linked-resource fixture](../tests/linked-access/README.md) exercises subnet association and NIC membership with the scoped Tool identity in the dedicated nightly suite.
