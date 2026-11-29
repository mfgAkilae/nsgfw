provider "azurerm" {
  features {}
  resource_provider_registrations = "none"
}

variable "tool_principal_id" { type = string }
variable "role_definition_ids" { type = map(string) }
variable "environment" {
  type = object({
    environment_scopes = set(string)
    deployment_mode    = optional(string, "ARM")
    writer_scopes      = optional(set(string))
    asg_writer_scopes  = optional(set(string), [])
    flow_workspace     = optional(object({ id = string }))
  })
}

module "environment_access" {
  source              = "../../environment-access"
  tool_principal_id   = var.tool_principal_id
  role_definition_ids = var.role_definition_ids
  environment_scopes  = var.environment.environment_scopes
  deployment_mode     = var.environment.deployment_mode
  writer_scopes       = var.environment.writer_scopes
  asg_writer_scopes   = var.environment.asg_writer_scopes
  flow_workspace      = var.environment.flow_workspace
}
