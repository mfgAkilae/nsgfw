variable "tool_principal_id" {
  type        = string
  nullable    = false
  description = "Entra object ID of the Tool identity."
}

variable "role_definition_ids" {
  type        = map(string)
  nullable    = false
  description = "The Instance module's role_definition_ids output."
  validation {
    condition     = alltrue([for role in ["Reader", "Writer", "ASG Writer", "Flow Reader"] : contains(keys(var.role_definition_ids), role)])
    error_message = "Pass all four role definition IDs from the Instance."
  }
}

variable "environment_scopes" {
  type        = set(string)
  nullable    = false
  description = "One management group resource ID or a nonempty set of subscription resource IDs."
  validation {
    condition = length(var.environment_scopes) > 0 && (
      alltrue([for s in var.environment_scopes : can(regex("^/subscriptions/[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$", s))]) ||
      (length(var.environment_scopes) == 1 && alltrue([for s in var.environment_scopes : can(regex("^/providers/Microsoft.Management/managementGroups/[A-Za-z0-9_().-]+$", s))]))
    )
    error_message = "Supply one management group or one or more subscriptions."
  }
}

variable "deployment_mode" {
  type        = string
  default     = "ARM"
  nullable    = false
  description = "Only ARM Environments receive write assignments."
  validation {
    condition     = contains(["ARM", "Terraform"], var.deployment_mode)
    error_message = "Use ARM or Terraform."
  }
}

variable "writer_scopes" {
  type        = set(string)
  default     = null
  description = "For ARM mode, defaults to the Environment scopes. Pass a subset of subscriptions or resource groups to narrow Writer, or [] for discovery only."
}

variable "asg_writer_scopes" {
  type        = set(string)
  default     = []
  nullable    = false
  description = "ARM scopes that use tool-written NIC membership. Each must be inside a Writer scope."
}

variable "flow_workspace" {
  type        = object({ id = string })
  default     = null
  description = "Optional flow-data workspace, including a workspace outside the Environment."
  validation {
    condition = var.flow_workspace == null ? true : can(regex(
      "(?i)^/subscriptions/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/resourceGroups/[^/]+/providers/Microsoft\\.OperationalInsights/workspaces/[^/]+$", var.flow_workspace.id
    ))
    error_message = "Use the resource ID of a Log Analytics workspace."
  }
}
