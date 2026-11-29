#!/usr/bin/env bash
# Local state and the built-in terraform_data provider only.
set -euo pipefail
cli=${1:?Pass the Terraform or OpenTofu binary}
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cp -R "$(dirname "$0")/.." "$scratch/migration"
cd "$scratch"
unset TF_DATA_DIR
cat >main.tf <<'HCL'
variable "image" { type = string }
module "migration" {
  source = "./migration"
  image = var.image
  job_id = "/subscriptions/sub/resourceGroups/fixture/providers/Microsoft.App/jobs/migrate"
  database_generation = "fixture"
  database_url = "postgresql://fixture/db"
}
resource "terraform_data" "serving_revision" {
  input = var.image
  depends_on = [module.migration]
  provisioner "local-exec" {
    command = "echo \"$TF_VAR_image\" >> revisions"
  }
  triggers_replace = var.image
  lifecycle { create_before_destroy = true }
}
HCL
cat >az <<'MOCK'
#!/usr/bin/env bash
set -eu
case "$*" in
  'containerapp job start '*) echo run-42 ;;
  'containerapp job execution show '*'--job-execution-name run-42 -o json')
    jq -n '{properties:{status:env.FIXTURE_STATUS,template:{containers:[{image:env.TF_VAR_image,name:"migrate",args:["--role","migrate"],env:[{name:"DATABASE_URL",value:env.EXPECTED_DATABASE},{name:"NSGFW_DATABASE_GENERATION",value:env.EXPECTED_GENERATION}]}]}}}' ;;
  *) exit 1 ;;
esac
MOCK
chmod +x az
export PATH="$scratch:$PATH"
export TF_VAR_image="ghcr.io/example/app@sha256:$(printf '1%.0s' {1..64})"
export FIXTURE_STATUS=Succeeded
"$cli" init -input=false >/dev/null
apply() { "$cli" apply -input=false -auto-approve -parallelism=1 > apply.log 2>&1; }
apply || { cat apply.log; exit 1; }
first=$TF_VAR_image
[[ $(cat revisions) == "$first" ]]
export TF_VAR_image="ghcr.io/example/app@sha256:$(printf '2%.0s' {1..64})"
export FIXTURE_STATUS=Failed
if apply; then echo "Failed migration permitted rollout" >&2; exit 1; fi
grep -q 'Migration execution run-42 ended with status Failed' apply.log
[[ $(cat revisions) == "$first" ]]
export FIXTURE_STATUS=Succeeded
apply || { cat apply.log; exit 1; }
[[ $(cat revisions) == "$(printf '%s\n%s' "$first" "$TF_VAR_image")" ]]
