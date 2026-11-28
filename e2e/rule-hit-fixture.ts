import { randomUUID } from "node:crypto";
import type { openDatabase } from "../packages/db/dist/index.js";
import type { WriteState } from "../packages/engine/dist/index.js";

type Value = WriteState["nsgs"][number] | WriteState["subnets"][number];

export async function confirmHitBindings(
  db: ReturnType<typeof openDatabase>,
  tenant: string,
  environment: string,
  version: number,
  published: Date,
  confirmed: Date,
  values: Value[],
) {
  const owner = randomUUID();
  const commit = {
    number: version,
    set_id: randomUUID(),
    revision: 1,
    edit_token: "fixture",
    actor_name: "Fixture",
    engine_version: "fixture",
    description: "Seed a confirmed deployment for Rule hits",
    ticket: "",
    committed_at: published,
    tool_path_review: JSON.stringify({ reviewKey: "0".repeat(64) }),
  };
  await db.transaction().execute(async (trx) => {
    await trx
      .insertInto("user_preferences")
      .values({ tenant_id: tenant, object_id: owner })
      .execute();
    await trx
      .insertInto("change_set")
      .values({
        id: commit.set_id,
        owner_id: owner,
        tenant_id: tenant,
        base_version: version - 1,
        revision: 1,
      })
      .execute();
    await trx
      .insertInto("rule_base_version")
      .values({ number: version })
      .execute();
    await trx
      .$extendTables<{ version_commit: typeof commit }>()
      .insertInto("version_commit")
      .values(commit)
      .execute();
  });
  // A Version may already have created its queue row via deferred dispatch.
  await db.transaction().execute(async (trx) => {
    const deploy = {
      environment_id: environment,
      version,
      status: values.length ? "deployed" : "queued",
    };
    await trx
      .$extendTables<{ arm_deployment: typeof deploy }>()
      .insertInto("arm_deployment")
      .values(deploy)
      .onConflict((conflict) => conflict.doNothing())
      .execute();
    const legacy = await trx
      .selectFrom("legacy_version_translation")
      .selectAll()
      .where("version", "=", 0)
      .executeTakeFirstOrThrow();
    await trx
      .insertInto("legacy_version_translation")
      .values({
        version,
        nsgs: JSON.stringify(legacy.nsgs),
        usage: JSON.stringify(legacy.usage),
        placements: JSON.stringify(legacy.placements),
        inventory: JSON.stringify(legacy.inventory),
      })
      .execute();
    for (const [position, value] of values.entries()) {
      const nsg = "managedNsgId" in value;
      const resource = nsg ? value.managedNsgId : value.subnetId;
      const entry = {
        environment_id: environment,
        kind: nsg ? ("nsg" as const) : ("subnet" as const),
        resource_id: resource,
        value: JSON.stringify(value),
      };
      await trx
        .insertInto("deployed_state")
        .values(entry)
        .onConflict((conflict) =>
          conflict
            .columns(["environment_id", "kind", "resource_id"])
            .doUpdateSet({ value: entry.value }),
        )
        .execute();
      const write = {
        environment_id: environment,
        version,
        id: entry.kind + ":" + resource,
        resource_id: resource,
        position,
        kind: nsg ? "updateNsg" : "associateSubnet",
        status: "confirmed",
        engine_value: entry.value,
        confirmed_at: confirmed,
        dependencies: "[]",
        scopes: "[]",
      };
      await trx
        .$extendTables<{ arm_resource_write: typeof write }>()
        .insertInto("arm_resource_write")
        .values(write)
        .execute();
    }
  });
}
