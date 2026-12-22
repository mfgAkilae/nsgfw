mock_provider "external" {}
mock_provider "azurerm" {
  mock_resource "azurerm_key_vault" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/fixture/providers/Microsoft.KeyVault/vaults/fixture" }
  }
  mock_resource "azurerm_private_dns_zone" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/fixture/providers/Microsoft.Network/privateDnsZones/fixture.example" }
  }
  mock_resource "azurerm_postgresql_flexible_server" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/fixture/providers/Microsoft.DBforPostgreSQL/flexibleServers/fixture", fqdn = "fixture.postgres.database.azure.com" }
  }
  mock_resource "azurerm_log_analytics_workspace" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/fixture/providers/Microsoft.OperationalInsights/workspaces/fixture" }
  }
  mock_resource "azurerm_container_app_environment" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/fixture/providers/Microsoft.App/managedEnvironments/fixture", default_domain = "fixture.example", static_ip_address = "10.0.0.4" }
  }
  mock_resource "azurerm_user_assigned_identity" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/fixture/providers/Microsoft.ManagedIdentity/userAssignedIdentities/fixture", principal_id = "00000000-0000-0000-0000-000000000001", client_id = "00000000-0000-0000-0000-000000000001" }
  }
  mock_resource "azurerm_container_app_job" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/fixture/providers/Microsoft.App/jobs/fixture-migrate" }
  }
  mock_data "azurerm_client_config" {
    defaults = { tenant_id = "00000000-0000-0000-0000-000000000001" }
  }
}
mock_provider "azuread" {
  mock_resource "azuread_application" {
    defaults = { id = "/applications/00000000-0000-0000-0000-000000000001", client_id = "00000000-0000-0000-0000-000000000001" }
  }
  mock_resource "azuread_service_principal" {
    defaults = { object_id = "00000000-0000-0000-0000-000000000001" }
  }
  mock_data "azuread_service_principal" {
    defaults = {
      object_id = "00000000-0000-0000-0000-000000000001"
      app_role_ids = {
        "User.ReadBasic.All"   = "00000000-0000-0000-0000-000000000001"
        "GroupMember.Read.All" = "00000000-0000-0000-0000-000000000002"
        "Application.Read.All" = "00000000-0000-0000-0000-000000000003"
      }
    }
  }
}

variables {
  name                         = "nsgfw-install"
  resource_group_name          = "fixture"
  location                     = "eastus"
  vnet_id                      = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/fixture/providers/Microsoft.Network/virtualNetworks/test"
  container_subnet_id          = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/fixture/providers/Microsoft.Network/virtualNetworks/test/subnets/aca"
  endpoint_subnet_id           = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/fixture/providers/Microsoft.Network/virtualNetworks/test/subnets/endpoints"
  container_subnet_prefix      = "10.0.0.0/24"
  access_contact               = "operator@example.invalid"
  database_admin               = { name = "operator", object_id = "00000000-0000-0000-0000-000000000004", type = "User" }
  image                        = "ghcr.io/example/app@sha256:1111111111111111111111111111111111111111111111111111111111111111"
  geo_redundant_backup_enabled = true
}
run "private_install" {
  assert {
    condition     = length(module.roles) == 1 && length(output.role_definition_ids) == 4 && alltrue([for zone in azurerm_private_dns_zone.service : zone.resource_group_name == "fixture"])
    error_message = "Fresh owner must define all four roles and own its private DNS zones."
  }
  assert {
    condition     = azurerm_container_app.instance.ingress[0].external_enabled && azurerm_container_app.instance.ingress[0].target_port == 8080 && !azurerm_container_app.instance.ingress[0].allow_insecure_connections && azurerm_container_app.instance.template[0].container[0].readiness_probe[0].path == "/readyz" && azurerm_container_app.instance.template[0].container[0].readiness_probe[0].port == 8081 && azurerm_container_app.instance.template[0].container[0].liveness_probe[0].path == "/livez" && azurerm_container_app.instance.template[0].container[0].liveness_probe[0].port == 8081
    error_message = "Both profiles route HTTPS to 8080 and reserve 8081 for health probes."
  }

  command = plan
  assert {
    condition     = azurerm_container_app_environment.instance.internal_load_balancer_enabled && !azurerm_postgresql_flexible_server.instance.public_network_access_enabled && !azurerm_key_vault.instance.public_network_access_enabled
    error_message = "Private installation must keep all three services private."
  }
}
run "measured_instance_size" {
  command = plan
  assert {
    condition = (
      azurerm_container_app.instance.template[0].container[0].cpu == 4 &&
      azurerm_container_app.instance.template[0].container[0].memory == "8Gi" &&
      azurerm_container_app.instance.template[0].min_replicas == 2 &&
      azurerm_container_app.instance.template[0].max_replicas == 2 &&
      one([for env in azurerm_container_app.instance.template[0].container[0].env : env.value if env.name == "NSGFW_PREVIEW_WORKERS"]) == "4"
    )
    error_message = "The Instance must run two 4 vCPU / 8 GiB replicas with four Preview slots each, as measured for issue 128."
  }
  assert {
    condition     = length([for env in azurerm_container_app.instance.template[0].container[0].env : env if contains(["NSGFW_PREVIEW_DEBOUNCE_MS", "NSGFW_RULE_WRITE_LIMIT", "NSGFW_DATABASE_POOL_SIZE"], env.name)]) == 0
    error_message = "Without preview_tuning the replicas must keep the application defaults."
  }
}
run "preview_tuning" {
  command = plan
  variables {
    preview_tuning = { debounce_ms = 150, rule_write_limit = 8, database_pool_size = 12 }
  }
  assert {
    condition = { for env in azurerm_container_app.instance.template[0].container[0].env : env.name => env.value
      if contains(["NSGFW_PREVIEW_DEBOUNCE_MS", "NSGFW_RULE_WRITE_LIMIT", "NSGFW_DATABASE_POOL_SIZE"], env.name) } == {
      NSGFW_PREVIEW_DEBOUNCE_MS = "150"
      NSGFW_RULE_WRITE_LIMIT    = "8"
      NSGFW_DATABASE_POOL_SIZE  = "12"
    }
    error_message = "Each set preview_tuning value must reach the replicas."
  }
}
run "preview_tuning_keeps_pool_reserve" {
  command = plan
  variables {
    preview_tuning = { rule_write_limit = 7 }
  }
  expect_failures = [var.preview_tuning]
}
run "github_app_settings" {
  command = plan
  variables {
    github_app = {
      app_id         = "123456"
      key_secret_uri = "https://nsgfw-install.vault.azure.net/secrets/github-app-key"
    }
  }
  assert {
    condition = { for env in azurerm_container_app.instance.template[0].container[0].env : env.name => env.value
      if startswith(env.name, "NSGFW_GITHUB_") } == {
      NSGFW_GITHUB_APP_ID         = "123456"
      NSGFW_GITHUB_APP_KEY_SECRET = "https://nsgfw-install.vault.azure.net/secrets/github-app-key"
    }
    error_message = "Both GitHub App settings must reach the replicas."
  }
}
run "github_app_is_optional" {
  command = plan
  assert {
    condition     = length([for env in azurerm_container_app.instance.template[0].container[0].env : env if startswith(env.name, "NSGFW_GITHUB_")]) == 0
    error_message = "Without github_app the replicas must get neither setting."
  }
}
run "github_app_requires_app_id" {
  command = plan
  variables {
    github_app = { app_id = "", key_secret_uri = "https://nsgfw-install.vault.azure.net/secrets/github-app-key" }
  }
  expect_failures = [var.github_app]
}
run "github_app_requires_key_vault_uri" {
  command = plan
  variables {
    github_app = { app_id = "123456", key_secret_uri = "github-app-key" }
  }
  expect_failures = [var.github_app]
}
run "identity_and_database_boundary" {
  command = plan
  variables {
    alert_mail = {
      sender               = "alerts@example.invalid"
      smtp_host            = "relay.example.invalid"
      smtp_user            = "alerts"
      smtp_password_secret = "smtp-password"
    }
  }
  assert {
    condition = { for item in azurerm_container_app.instance.template[0].container[0].env : item.name => item.value
      if item.name == "NSGFW_KEY_VAULT_NAME" || item.name == "NSGFW_MAIL_SENDER" || startswith(item.name, "NSGFW_SMTP_") } == {
      NSGFW_KEY_VAULT_NAME       = azurerm_key_vault.instance.name
      NSGFW_MAIL_SENDER          = "alerts@example.invalid"
      NSGFW_SMTP_HOST            = "relay.example.invalid"
      NSGFW_SMTP_PORT            = "587"
      NSGFW_SMTP_USER            = "alerts"
      NSGFW_SMTP_PASSWORD_SECRET = "smtp-password"
    }
    error_message = "The worker must receive the sender, relay and Key Vault secret reference."
  }
  assert {
    condition = (
      azurerm_postgresql_flexible_server.instance.authentication[0].active_directory_auth_enabled &&
      !azurerm_postgresql_flexible_server.instance.authentication[0].password_auth_enabled &&
      azurerm_postgresql_flexible_server.instance.backup_retention_days == 35 &&
      length(azurerm_user_assigned_identity.instance) == 2 &&
      azurerm_role_assignment.secret_reader.role_definition_name == "Key Vault Secrets User" &&
      length(azuread_app_role_assignment.graph) == 0 &&
      azurerm_container_app_job.migrate.template[0].container[0].image == var.image &&
      azurerm_container_app.instance.template[0].container[0].image == var.image
    )
    error_message = "The Instance must preserve credential, backup and release boundaries."
  }
}
run "restore_and_privileged_consent" {
  command = plan
  variables {
    grant_graph_permissions = true
    restore = {
      new_name         = "fixture-restored"
      source_server_id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/fixture/providers/Microsoft.DBforPostgreSQL/flexibleServers/fixture"
      time_utc         = "2026-01-01T12:00:00Z"
    }
  }
  assert {
    condition = (
      azurerm_postgresql_flexible_server.restored[0].create_mode == "PointInTimeRestore" &&
      azurerm_postgresql_flexible_server_active_directory_administrator.operator.server_name == var.restore.new_name &&
      length(azuread_app_role_assignment.graph) == 3
    )
    error_message = "Restore must configure the new server and privileged consent must cover all three permissions."
  }
}
run "filtered_ingress" {
  assert {
    condition     = azurerm_container_app.instance.ingress[0].external_enabled && azurerm_container_app.instance.ingress[0].target_port == 8080 && !azurerm_container_app.instance.ingress[0].allow_insecure_connections && azurerm_container_app.instance.template[0].container[0].readiness_probe[0].path == "/readyz" && azurerm_container_app.instance.template[0].container[0].readiness_probe[0].port == 8081 && azurerm_container_app.instance.template[0].container[0].liveness_probe[0].path == "/livez" && azurerm_container_app.instance.template[0].container[0].liveness_probe[0].port == 8081
    error_message = "Both profiles route HTTPS to 8080 and reserve 8081 for health probes."
  }

  command = plan
  variables { public_ingress_cidrs = ["192.0.2.0/24"] }
  assert {
    condition     = !azurerm_container_app_environment.instance.internal_load_balancer_enabled && one(azurerm_container_app.instance.ingress[0].ip_security_restriction).ip_address_range == "192.0.2.0/24"
    error_message = "The public variant requires the supplied allow filter."
  }
}

run "reject_unrestricted_cidr" {
  command = plan
  variables { public_ingress_cidrs = ["0.0.0.0/0"] }
  expect_failures = [var.public_ingress_cidrs]
}

run "second_restore_retains_first_server" {
  command = plan
  variables {
    previous_restores = [{
      new_name = "restore-one", source_server_id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/fixture/providers/Microsoft.DBforPostgreSQL/flexibleServers/fixture", time_utc = "2026-01-01T12:00:00Z"
    }]
    restore = {
      new_name = "restore-two", source_server_id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/fixture/providers/Microsoft.DBforPostgreSQL/flexibleServers/restore-one", time_utc = "2026-01-02T12:00:00Z"
    }
  }
  assert {
    condition     = azurerm_postgresql_flexible_server.restored[0].name == "restore-one" && azurerm_postgresql_flexible_server.restored[1].name == "restore-two" && local.database_server.name == "restore-two" && one([for env in azurerm_container_app.instance.template[0].container[0].env : env.value if env.name == "NSGFW_RESTORE_MARKER"]) == "${var.restore.source_server_id} ${var.restore.time_utc}"
    error_message = "A second restore must retain the prior server and point the workload at the new restore and marker."
  }
}


run "public_peer_reuses_owner_roles" {
  command = plan
  variables {
    name                       = "nsgfw-peer"
    resource_group_name        = "fixture-peer"
    vnet_id                    = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/fixture-peer/providers/Microsoft.Network/virtualNetworks/peer"
    container_subnet_id        = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/fixture-peer/providers/Microsoft.Network/virtualNetworks/peer/subnets/aca"
    endpoint_subnet_id         = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/fixture-peer/providers/Microsoft.Network/virtualNetworks/peer/subnets/endpoints"
    public_ingress_cidrs       = ["192.0.2.0/24"]
    shared_role_definition_ids = { for i, role in ["Reader", "Writer", "ASG Writer", "Flow Reader"] : role => "/subscriptions/00000000-0000-0000-0000-000000000001/providers/Microsoft.Authorization/roleDefinitions/00000000-0000-0000-0000-00000000000${i}" }
  }
  assert {
    condition     = length(module.roles) == 0 && output.role_definition_ids == tomap(var.shared_role_definition_ids) && azurerm_key_vault.instance.name == "nsgfw-peer" && azurerm_postgresql_flexible_server.instance.name == "nsgfw-peer" && alltrue([for zone in azurerm_private_dns_zone.service : zone.resource_group_name == "fixture-peer"]) && alltrue([for link in azurerm_private_dns_zone_virtual_network_link.service : link.virtual_network_id == var.vnet_id]) && length(azurerm_private_dns_zone.ingress) == 0
    error_message = "The peer must own only its zones and use the owner's role IDs."
  }
}

run "reject_duplicate_role_ids" {
  command = plan
  variables {
    shared_role_definition_ids = { for role in ["Reader", "Writer", "ASG Writer", "Flow Reader"] : role => "/subscriptions/00000000-0000-0000-0000-000000000001/providers/Microsoft.Authorization/roleDefinitions/00000000-0000-0000-0000-000000000002" }
  }
  expect_failures = [var.shared_role_definition_ids]
}
