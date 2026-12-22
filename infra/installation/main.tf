variable "name" { type = string }
variable "resource_group_name" { type = string }
variable "location" { type = string }
variable "vnet_id" { type = string }
variable "container_subnet_id" { type = string }
variable "endpoint_subnet_id" { type = string }
variable "public_ingress_cidrs" {
  type    = set(string)
  default = []
  validation {
    condition     = alltrue([for prefix in var.public_ingress_cidrs : can(cidrnetmask(prefix)) && !endswith(prefix, "/0")])
    error_message = "Supply specific IPv4 CIDRs for public ingress."
  }
}
variable "geo_redundant_backup_enabled" {
  type    = bool
  default = null
}
data "external" "region" {
  count   = var.geo_redundant_backup_enabled == null ? 1 : 0
  program = ["bash", "${path.module}/paired-region.sh", var.location]
}
locals {
  geo_backup = var.geo_redundant_backup_enabled != null ? var.geo_redundant_backup_enabled : data.external.region[0].result.paired == "true"
}
variable "role_definition_scope" {
  type    = string
  default = null
}
variable "additional_flow_subscription_ids" {
  type    = set(string)
  default = []
}

variable "shared_role_definition_ids" {
  description = "Existing definitions from the single role-owning state. Omit to own the definitions."
  type        = map(string)
  default     = null
  validation {
    condition = var.shared_role_definition_ids == null ? true : (
      toset(keys(var.shared_role_definition_ids)) == toset(["Reader", "Writer", "ASG Writer", "Flow Reader"]) &&
      length(distinct([for id in values(var.shared_role_definition_ids) : lower(id)])) == 4 &&
      alltrue([for id in values(var.shared_role_definition_ids) : can(regex("(?i)^(/subscriptions/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|/providers/Microsoft[.]Management/managementGroups/[A-Za-z0-9_().-]+)/providers/Microsoft[.]Authorization/roleDefinitions/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$", id))])
    )
    error_message = "Supply the four distinct ARM role definition IDs from the owning installation."
  }
}

moved {
  from = module.roles
  to   = module.roles[0]
}

module "roles" {
  count                            = var.shared_role_definition_ids == null ? 1 : 0
  source                           = "../instance"
  role_definition_scope            = var.role_definition_scope
  additional_flow_subscription_ids = var.additional_flow_subscription_ids
}

output "role_definition_ids" { value = var.shared_role_definition_ids != null ? var.shared_role_definition_ids : module.roles[0].role_definition_ids }
output "tool_principal_id" { value = azurerm_user_assigned_identity.instance["tool"].principal_id }

data "azurerm_client_config" "current" {}

resource "azurerm_user_assigned_identity" "instance" {
  for_each            = toset(["tool", "migrator"])
  name                = "${var.name}-${each.key}"
  location            = var.location
  resource_group_name = var.resource_group_name
}

resource "azurerm_key_vault" "instance" {
  name                          = var.name
  resource_group_name           = var.resource_group_name
  location                      = var.location
  tenant_id                     = data.azurerm_client_config.current.tenant_id
  sku_name                      = "standard"
  rbac_authorization_enabled    = true
  public_network_access_enabled = false
}

resource "azurerm_role_assignment" "secret_reader" {
  scope                = azurerm_key_vault.instance.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.instance["tool"].principal_id
}

resource "azurerm_postgresql_flexible_server" "instance" {
  # Azure picks the zone. The provider would plan to clear it, and fail.
  lifecycle { ignore_changes = [zone] }
  name                          = var.name
  resource_group_name           = var.resource_group_name
  location                      = var.location
  version                       = "17"
  sku_name                      = "GP_Standard_D2ds_v5"
  storage_mb                    = 32768
  public_network_access_enabled = false
  backup_retention_days         = 35
  geo_redundant_backup_enabled  = local.geo_backup
  authentication {
    active_directory_auth_enabled = true
    password_auth_enabled         = false
    tenant_id                     = data.azurerm_client_config.current.tenant_id
  }
}

resource "azurerm_postgresql_flexible_server" "restored" {
  count                             = length(local.restore_generations)
  name                              = local.restore_generations[count.index].new_name
  create_mode                       = "PointInTimeRestore"
  source_server_id                  = local.restore_generations[count.index].source_server_id
  point_in_time_restore_time_in_utc = local.restore_generations[count.index].time_utc
  lifecycle {
    prevent_destroy = true
    ignore_changes  = [zone]
  }
  resource_group_name           = var.resource_group_name
  location                      = var.location
  version                       = "17"
  sku_name                      = "GP_Standard_D2ds_v5"
  storage_mb                    = 32768
  public_network_access_enabled = false
  backup_retention_days         = 35
  geo_redundant_backup_enabled  = local.geo_backup
  authentication {
    active_directory_auth_enabled = true
    password_auth_enabled         = false
    tenant_id                     = data.azurerm_client_config.current.tenant_id
  }
}

locals {
  restore_generations = concat(var.previous_restores, var.restore[*])
  database_server     = var.restore == null ? azurerm_postgresql_flexible_server.instance : azurerm_postgresql_flexible_server.restored[length(var.previous_restores)]
  endpoints = {
    postgres = { zone = "privatelink.postgres.database.azure.com", target = local.database_server.id, service = "postgresqlServer" }
    vault    = { zone = "privatelink.vaultcore.azure.net", target = azurerm_key_vault.instance.id, service = "vault" }
  }
}

resource "azurerm_private_dns_zone" "service" {
  for_each            = local.endpoints
  name                = each.value.zone
  resource_group_name = var.resource_group_name
}

resource "azurerm_private_dns_zone_virtual_network_link" "service" {
  for_each              = local.endpoints
  name                  = var.name
  resource_group_name   = var.resource_group_name
  virtual_network_id    = var.vnet_id
  private_dns_zone_name = azurerm_private_dns_zone.service[each.key].name
}

resource "azurerm_private_endpoint" "service" {
  for_each            = local.endpoints
  name                = "${var.name}-${each.key}"
  resource_group_name = var.resource_group_name
  location            = var.location
  subnet_id           = var.endpoint_subnet_id
  private_service_connection {
    name                           = each.key
    private_connection_resource_id = each.value.target
    subresource_names              = [each.value.service]
    is_manual_connection           = false
  }
  private_dns_zone_group {
    name                 = "default"
    private_dns_zone_ids = [azurerm_private_dns_zone.service[each.key].id]
  }
}

resource "azurerm_log_analytics_workspace" "instance" {
  name                = var.name
  resource_group_name = var.resource_group_name
  location            = var.location
  sku                 = "PerGB2018"
  retention_in_days   = 30
}

resource "azurerm_container_app_environment" "instance" {
  name                           = var.name
  resource_group_name            = var.resource_group_name
  location                       = var.location
  infrastructure_subnet_id       = var.container_subnet_id
  internal_load_balancer_enabled = length(var.public_ingress_cidrs) == 0
  logs_destination               = "log-analytics"
  log_analytics_workspace_id     = azurerm_log_analytics_workspace.instance.id
  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
  }
}

provider "azurerm" {
  features {}
  resource_provider_registrations = "none"
}

variable "restore" {
  description = "Restore into a new PostgreSQL server name."
  type        = object({ new_name = string, source_server_id = string, time_utc = string })
  default     = null
}

resource "azurerm_private_dns_zone" "ingress" {
  count               = length(var.public_ingress_cidrs) == 0 ? 1 : 0
  name                = azurerm_container_app_environment.instance.default_domain
  resource_group_name = var.resource_group_name
}

resource "azurerm_private_dns_a_record" "ingress" {
  count               = length(azurerm_private_dns_zone.ingress)
  name                = "*"
  zone_name           = azurerm_private_dns_zone.ingress[0].name
  resource_group_name = var.resource_group_name
  ttl                 = 300
  records             = [azurerm_container_app_environment.instance.static_ip_address]
}

resource "azurerm_private_dns_zone_virtual_network_link" "ingress" {
  count                 = length(azurerm_private_dns_zone.ingress)
  name                  = var.name
  resource_group_name   = var.resource_group_name
  virtual_network_id    = var.vnet_id
  private_dns_zone_name = azurerm_private_dns_zone.ingress[0].name
}

variable "previous_restores" {
  description = "Earlier restore generations in creation order. Append the prior active restore when selecting a new one."
  type        = list(object({ new_name = string, source_server_id = string, time_utc = string }))
  default     = []
}
