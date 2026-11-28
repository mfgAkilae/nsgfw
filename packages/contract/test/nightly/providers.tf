provider "azapi" {
  skip_provider_registration = true
}

provider "azurerm" {
  features {}
  resource_provider_registrations = "none"
}

# The empty child module adds the matrix cell's major constraint.
module "provider_matrix" {
  source = "./matrix"
}
