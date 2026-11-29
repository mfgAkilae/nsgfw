variable "database_admin" {
  type = object({ name = string, object_id = string, type = string })
}
resource "azurerm_postgresql_flexible_server_active_directory_administrator" "operator" {
  server_name         = local.database_server.name
  resource_group_name = var.resource_group_name
  tenant_id           = data.azurerm_client_config.current.tenant_id
  object_id           = var.database_admin.object_id
  principal_name      = var.database_admin.name
  principal_type      = var.database_admin.type
}
locals {
  db_environment = {
    PGHOST        = local.database_server.fqdn
    PGUSER        = var.database_admin.name
    PGDATABASE    = "postgres"
    PGSSLMODE     = "verify-full"
    PGSSLROOTCERT = "/etc/ssl/certs/ca-certificates.crt"
    MIGRATOR_OID  = azurerm_user_assigned_identity.instance["migrator"].principal_id
    TOOL_OID      = azurerm_user_assigned_identity.instance["tool"].principal_id
    SCRIPT        = "${path.module}/database.sh"
  }
}
resource "terraform_data" "db_logins" {
  depends_on       = [azurerm_private_endpoint.service, azurerm_private_dns_zone_virtual_network_link.service, azurerm_postgresql_flexible_server_active_directory_administrator.operator]
  triggers_replace = local.db_environment
  provisioner "local-exec" {
    command     = "bash \"$SCRIPT\" logins"
    environment = local.db_environment
  }
}
resource "terraform_data" "runtime_grants" {
  depends_on       = [module.migration]
  triggers_replace = [var.image, terraform_data.db_logins.id]
  provisioner "local-exec" {
    command     = "bash \"$SCRIPT\" grants"
    environment = local.db_environment
  }
}
