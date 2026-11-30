import { sql } from "kysely";
import type { openDatabase } from "@nsgfw/db";

export type TerraformDb = ReturnType<typeof openDatabase>;

export class TerraformMembershipChanged extends Error {}

export async function terraformMembership(
  db: TerraformDb,
  tenant: string,
  env: string,
) {
  // A concurrent catalog refresh cannot publish a membership change before
  // this transaction's provider admission has ended.
  const { rows } = await sql<{
    terraform_bootstrap_state: { completed: string[] } | null;
    terraform_bootstrapped: boolean;
  }>`
    select terraform_bootstrap_state,terraform_bootstrapped from environment where id=${env}
      and tenant_id=${tenant} and deployment_mode='Terraform' and inventory='verified'
      and checked_at>statement_timestamp()-interval '24 hours'
    for share`.execute(db);
  if (!rows.length)
    throw new TerraformMembershipChanged(
      "Terraform Environment membership is unverified.",
    );
  const members = await db
    .selectFrom("environment_member")
    .select("resource")
    .where("environment_id", "=", env)
    .where("resource", "like", "/subscriptions/%")
    .orderBy("resource")
    .execute();
  return {
    subscriptions: members.map(({ resource }) =>
      resource.slice("/subscriptions/".length),
    ),
    completed: new Set(rows[0]?.terraform_bootstrap_state?.completed ?? []),
    legacyReceipt:
      rows[0]?.terraform_bootstrap_state === null &&
      rows[0].terraform_bootstrapped,
  };
}
