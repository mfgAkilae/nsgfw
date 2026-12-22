variable "image" { type = string }
variable "access_contact" { type = string }
variable "alert_mail" {
  description = "Sender mailbox and optional SMTP relay. The password setting is a Key Vault secret name."
  type = object({
    sender               = string
    smtp_host            = optional(string, "")
    smtp_port            = optional(number, 587)
    smtp_user            = optional(string, "")
    smtp_password_secret = optional(string, "")
  })
  default = null
}
variable "github_app" {
  description = "GitHub App for Terraform Environments on GitHub: its App ID and the Key Vault secret URI of its private key."
  type = object({
    app_id         = string
    key_secret_uri = string
  })
  default = null
  validation {
    condition = var.github_app == null ? true : (
      can(regex("^[A-Za-z0-9._-]+$", var.github_app.app_id)) &&
      can(regex("(?i)^https://[a-z0-9-]+[.]vault[.]azure[.]net/secrets/[a-z0-9-]+(/[a-f0-9]{32})?$", var.github_app.key_secret_uri))
    )
    error_message = "Set the App ID and the HTTPS Key Vault secret URI of the private key together."
  }
}
variable "preview_tuning" {
  description = "Optional Preview debounce, Rule write admission and database pool size per replica (issue 212). Unset values keep 150 ms, four writes and ten connections."
  type = object({
    debounce_ms        = optional(number)
    rule_write_limit   = optional(number)
    database_pool_size = optional(number)
  })
  default  = {}
  nullable = false
  validation {
    condition = alltrue([
      for setting in [
        { value = coalesce(var.preview_tuning.debounce_ms, 150), min = 0, max = 2000 },
        { value = coalesce(var.preview_tuning.rule_write_limit, 4), min = 1, max = 32 },
        { value = coalesce(var.preview_tuning.database_pool_size, 10), min = 5, max = 100 },
      ] : floor(setting.value) == setting.value && setting.value >= setting.min && setting.value <= setting.max
      ]) && (
      coalesce(var.preview_tuning.rule_write_limit, 4) <= coalesce(var.preview_tuning.database_pool_size, 10) - 4
    )
    error_message = "Use a debounce of 0 to 2000 ms, 1 to 32 Rule writes and 5 to 100 connections, leaving 4 connections beyond the Rule writes."
  }
}
variable "container_subnet_prefix" { type = string }
variable "dns_servers" {
  type    = set(string)
  default = ["168.63.129.16"]
}

locals {
  # The combined container serves the API with its Preview worker threads and
  # runs the Deployment Worker. Consumption allows at most 4 vCPU and 8 GiB per
  # replica. Two replicas each admit four Rule writes and run four Preview
  # slots; the Deployment lease fences the second worker. Measured in
  # docs/performance/preview-slots-29cb5350.
  instance_size = {
    cpu             = 4
    memory          = "8Gi"
    preview_workers = 4
    replicas        = 2
  }
  database_url = { for role in ["tool", "migrator"] : role => "postgresql://nsgfw_${role}@${local.database_server.fqdn}/postgres?sslmode=verify-full" }
  tool_paths = concat([for key, endpoint in azurerm_private_endpoint.service : {
    source = { address = var.container_subnet_prefix }, destination = { address = endpoint.private_service_connection[0].private_ip_address }, protocol = "tcp", port = key == "postgres" ? 5432 : 443
    }], flatten([for server in var.dns_servers : [for protocol in ["tcp", "udp"] : {
      source = { address = var.container_subnet_prefix }, destination = { address = server }, protocol = protocol, port = 53
  }]]))
}

resource "azurerm_container_app_job" "migrate" {
  name                         = "${var.name}-migrate"
  location                     = var.location
  resource_group_name          = var.resource_group_name
  container_app_environment_id = azurerm_container_app_environment.instance.id
  replica_timeout_in_seconds   = 540
  replica_retry_limit          = 0
  workload_profile_name        = "Consumption"
  manual_trigger_config {
    parallelism              = 1
    replica_completion_count = 1
  }
  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.instance["migrator"].id]
  }
  template {
    container {
      name   = "migrate"
      image  = var.image
      cpu    = 0.5
      memory = "1Gi"
      args   = ["--role", "migrate"]
      env {
        name  = "NSGFW_DATABASE_GENERATION"
        value = terraform_data.db_logins.id
      }
      env {
        name  = "DATABASE_URL"
        value = local.database_url["migrator"]
      }
      env {
        name  = "DATABASE_MANAGED_IDENTITY_CLIENT_ID"
        value = azurerm_user_assigned_identity.instance["migrator"].client_id
      }
    }
  }
}

module "migration" {
  source              = "../instance/modules/migration"
  database_url        = local.database_url["migrator"]
  database_generation = terraform_data.db_logins.id
  image               = var.image
  job_id              = azurerm_container_app_job.migrate.id
  depends_on          = [terraform_data.db_logins]
}

resource "azurerm_container_app" "instance" {
  depends_on                   = [terraform_data.runtime_grants]
  name                         = var.name
  resource_group_name          = var.resource_group_name
  container_app_environment_id = azurerm_container_app_environment.instance.id
  revision_mode                = "Single"
  workload_profile_name        = "Consumption"
  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.instance["tool"].id]
  }
  template {
    min_replicas = local.instance_size.replicas
    max_replicas = local.instance_size.replicas
    container {
      name   = "nsgfw"
      image  = var.image
      memory = local.instance_size.memory
      cpu    = local.instance_size.cpu
      dynamic "env" {
        for_each = merge({
          NSGFW_DATABASE_GENERATION           = terraform_data.db_logins.id
          ACCESS_CONTACT                      = var.access_contact
          NSGFW_KEY_VAULT_NAME                = azurerm_key_vault.instance.name
          DATABASE_URL                        = local.database_url["tool"]
          DATABASE_MANAGED_IDENTITY_CLIENT_ID = azurerm_user_assigned_identity.instance["tool"].client_id
          ENTRA_TENANT_ID                     = data.azurerm_client_config.current.tenant_id
          ENTRA_CLIENT_ID                     = azuread_application.instance.client_id
          ENTRA_MANAGED_IDENTITY_CLIENT_ID    = azurerm_user_assigned_identity.instance["tool"].client_id
          PUBLIC_ORIGIN                       = local.origin
          NSGFW_TOOL_SUBNET_IDS               = join(",", [var.container_subnet_id, var.endpoint_subnet_id])
          NSGFW_TOOL_PATHS                    = jsonencode(local.tool_paths)
          NSGFW_PREVIEW_WORKERS               = tostring(local.instance_size.preview_workers)
          }, { for name, value in {
            NSGFW_PREVIEW_DEBOUNCE_MS = var.preview_tuning.debounce_ms
            NSGFW_RULE_WRITE_LIMIT    = var.preview_tuning.rule_write_limit
            NSGFW_DATABASE_POOL_SIZE  = var.preview_tuning.database_pool_size
          } : name => tostring(value) if value != null }, var.alert_mail == null ? {} : {
          NSGFW_MAIL_SENDER          = var.alert_mail.sender
          NSGFW_SMTP_HOST            = var.alert_mail.smtp_host
          NSGFW_SMTP_PORT            = tostring(var.alert_mail.smtp_port)
          NSGFW_SMTP_USER            = var.alert_mail.smtp_user
          NSGFW_SMTP_PASSWORD_SECRET = var.alert_mail.smtp_password_secret
          }, var.github_app == null ? {} : {
          NSGFW_GITHUB_APP_ID         = var.github_app.app_id
          NSGFW_GITHUB_APP_KEY_SECRET = var.github_app.key_secret_uri
          }, var.restore == null ? {} : {
          NSGFW_RESTORE_MARKER = "${var.restore.source_server_id} ${var.restore.time_utc}"
        })
        content {
          name  = env.key
          value = env.value
        }
      }
      liveness_probe {
        transport = "HTTP"
        port      = 8081
        path      = "/livez"
      }
      readiness_probe {
        transport = "HTTP"
        port      = 8081
        path      = "/readyz"
      }
    }
  }
  ingress {
    external_enabled           = true
    allow_insecure_connections = false
    target_port                = 8080
    dynamic "ip_security_restriction" {
      for_each = var.public_ingress_cidrs
      content {
        name             = "allow-${replace(ip_security_restriction.value, "/", "-")}"
        action           = "Allow"
        ip_address_range = ip_security_restriction.value
      }
    }
    traffic_weight {
      percentage      = 100
      latest_revision = true
    }
  }
}

output "origin" { value = local.origin }

output "database_generation" { value = terraform_data.db_logins.id }
output "database_host" { value = local.database_server.fqdn }
