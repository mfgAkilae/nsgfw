variable "grant_graph_permissions" {
  type    = bool
  default = false
}

locals {
  origin            = "https://${var.name}.${azurerm_container_app_environment.instance.default_domain}"
  graph_permissions = toset(["User.ReadBasic.All", "GroupMember.Read.All", "Application.Read.All"])
  scope_id          = uuidv5("url", "${local.origin}/access_as_user")
}

data "azuread_service_principal" "graph" {
  client_id = "00000003-0000-0000-c000-000000000000"
}

resource "azuread_application" "instance" {
  # azuread_application_identifier_uri.api sets the URI.
  lifecycle { ignore_changes = [identifier_uris] }
  display_name = var.name
  web {
    redirect_uris = ["${local.origin}/auth/callback"]
  }
  optional_claims {
    id_token { name = "auth_time" }
    access_token { name = "idtyp" }
  }
  api {
    requested_access_token_version = 2
    oauth2_permission_scope {
      admin_consent_description  = "Access this nsgfw Instance as the signed-in user"
      admin_consent_display_name = "Access nsgfw"
      id                         = local.scope_id
      type                       = "Admin"
      value                      = "access_as_user"
    }
  }
  app_role {
    allowed_member_types = ["User", "Application"]
    description          = "Bootstrap the Instance"
    display_name         = "Instance administrator"
    id                   = uuidv5("url", "${local.origin}/InstanceAdmin")
    value                = "InstanceAdmin"
  }
  required_resource_access {
    resource_app_id = data.azuread_service_principal.graph.client_id
    dynamic "resource_access" {
      for_each = local.graph_permissions
      content {
        id   = data.azuread_service_principal.graph.app_role_ids[resource_access.value]
        type = "Role"
      }
    }
  }
}

resource "azuread_application_identifier_uri" "api" {
  application_id = azuread_application.instance.id
  identifier_uri = "api://${azuread_application.instance.client_id}"
}

resource "azuread_application_pre_authorized" "cli" {
  application_id       = azuread_application.instance.id
  authorized_client_id = "04b07795-8ddb-461a-bbee-02f9e1bf7b46"
  permission_ids       = [local.scope_id]
}

resource "azuread_service_principal" "instance" {
  client_id = azuread_application.instance.client_id
}

resource "azuread_application_federated_identity_credential" "tool" {
  application_id = azuread_application.instance.id
  display_name   = "tool-identity"
  audiences      = ["api://AzureADTokenExchange"]
  issuer         = "https://login.microsoftonline.com/${data.azurerm_client_config.current.tenant_id}/v2.0"
  subject        = azurerm_user_assigned_identity.instance["tool"].principal_id
}

resource "azuread_app_role_assignment" "graph" {
  for_each            = var.grant_graph_permissions ? local.graph_permissions : toset([])
  app_role_id         = data.azuread_service_principal.graph.app_role_ids[each.key]
  principal_object_id = azuread_service_principal.instance.object_id
  resource_object_id  = data.azuread_service_principal.graph.object_id
}

output "graph_admin_consent_command" {
  value = var.grant_graph_permissions ? null : "az ad app permission admin-consent --id ${azuread_application.instance.client_id}"
}
