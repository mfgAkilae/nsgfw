variable "job_id" {
  type = string
}

variable "image" {
  type = string
  validation {
    condition     = can(regex("^ghcr\\.io/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$", var.image))
    error_message = "Pin the GHCR release by SHA-256 digest."
  }
}

resource "terraform_data" "execution" {
  triggers_replace = [var.job_id, var.image, var.database_generation]

  provisioner "local-exec" {
    command = "bash \"$MIGRATION_SCRIPT\""
    environment = {
      MIGRATION_SCRIPT    = "${path.module}/wait.sh"
      EXPECTED_GENERATION = var.database_generation
      EXPECTED_DATABASE   = var.database_url
      JOB_ID              = var.job_id
      EXPECTED_IMAGE      = var.image
    }
  }
}

variable "database_generation" { type = string }

variable "database_url" { type = string }
