import { auditTransaction } from "@nsgfw/db";
import { randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import type { Database } from "../src/index.js";

// A persisted mixed outcome for the read-only console: one Version in two
// Environments, another Environment still empty, and a sibling Zone write.
export async function seedDeploymentView(
  db: Kysely<Database>,
  tenant: string,
  env: string,
  zone: string,
  vnet: string,
  resources = { nsg: "app-nsg", subnet: "app-subnet" },
) {
  const second = randomUUID(),
    idle = randomUUID(),
    owner = randomUUID(),
    setId = randomUUID();
  await auditTransaction(db, async (trx, record) => {
    await sql`insert into environment(id,tenant_id,name,scope,deployment_mode,nsg_pattern,resource_group_pattern,inventory,checked_at,next_check_at)
      select id,${tenant},name,'{}','ARM','test','test','verified',now(),now() from (values
        (${second}::uuid,'West'),(${idle}::uuid,'Standby')) v(id,name)`.execute(
      trx,
    );
    await sql`insert into user_preferences(tenant_id,object_id) values(${tenant},${owner})`.execute(
      trx,
    );
    await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision) values(${setId},${tenant},${owner},0,1)`.execute(
      trx,
    );
    await sql`insert into rule_base_version values(1)`.execute(trx);
    await sql`insert into version_commit(number,set_id,revision,edit_token,actor_name,description,ticket,engine_version,tool_path_review)
      values(1,${setId},1,'fixture','Network editor','Associate application subnet','TEST-70','test',jsonb_build_object('reviewKey', repeat('0',64)))`.execute(
      trx,
    );
    await sql`set constraints dispatch_arm immediate`.execute(trx);
    await sql`insert into arm_deployment(environment_id,version,status,error) values
      (${env},1,'failed','ARM HTTP 403'),(${second},1,'deployed',null)`.execute(
      trx,
    );
    const visible = JSON.stringify([
      "environment:" + env,
      "zone:" + zone,
      "vnet:" + vnet,
    ]);
    const sibling = JSON.stringify(["environment:" + env, "zone:sibling"]);
    await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,status,dependencies,scopes,error,attempts,confirmed_at)
      values (${second},1,'nsg:west',0,'west-nsg','updateNsg','confirmed','[]',${JSON.stringify(["environment:" + second])}::jsonb,null,1,now()),
      (${env},1,'nsg:app',1,${resources.nsg},'createNsg','confirmed','[{"id":"nsg:west","seconds":10}]',${visible}::jsonb,null,1,now()),
      (${env},1,'subnet:app',2,${resources.subnet},'associateSubnet','failed','[{"id":"nsg:app","seconds":0}]',${sibling}::jsonb,'ARM HTTP 403',2,null)`.execute(
      trx,
    );
    for (const [resource, kind, scopes] of [
      [resources.nsg, "createNsg", ["environment:" + env, "zone:" + zone]],
      [
        resources.subnet,
        "associateSubnet",
        ["environment:" + env, "zone:sibling"],
      ],
      [
        resources.subnet,
        "associateSubnet",
        ["environment:" + env, "zone:sibling"],
      ],
    ] as const)
      record({
        tenantId: tenant,
        actorId: "nsgfw",
        actor: "nsgfw",
        kind: "automatic",
        action: "armResourceWrite",
        subject: "V1 · " + kind + " " + resource,
        setId,
        reason: "Associate application subnet",
        result: "sending",
        scopes: [...scopes],
      });
  });
  return { second, idle };
}
