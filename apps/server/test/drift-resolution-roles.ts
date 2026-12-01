import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { openDatabase } from "@nsgfw/db";
import { address, db, schema } from "./publication-fixture.js";

export async function withDriftRoles(
  run: (
    api: ReturnType<typeof openDatabase>,
    worker: ReturnType<typeof openDatabase>,
  ) => Promise<void>,
  beforePeerUpgrade = false,
) {
  const roles = ["api", "worker"].map(
    (kind) => "drift_" + kind + "_" + randomUUID().replaceAll("-", ""),
  );
  const connections = roles.map((role) => {
    const url = new URL(address);
    url.searchParams.set(
      "options",
      "-c search_path=" + schema + " -c role=" + role,
    );
    return openDatabase(url.href);
  });
  const [api, worker] = roles.map((r) => sql.id(r)) as [
    ReturnType<typeof sql.id>,
    ReturnType<typeof sql.id>,
  ];
  try {
    for (const role of [api, worker]) {
      await sql`create role ${role}`.execute(db);
      await sql`grant ${role} to current_user`.execute(db);
      await sql`grant usage on schema ${sql.id(schema)} to ${role}`.execute(db);
      await sql`grant select on recovery_handover,instance_recovery,auth_session,scope_assignment,access_scope,environment,environment_member,permission_check,
      security_layer_read,resource_drift,drift_check,deployed_state,deployed_member,arm_deployment,rule_base_value,version_translation,version_fact,version_commit,
      change_set,user_preferences,audit_entry,audit_stdout,bearer_membership to ${role}`.execute(
        db,
      );
      if (!beforePeerUpgrade) {
        await sql`grant select on peer_write_confirmation, member_barrier_peer_state to ${role}`.execute(
          db,
        );
        await sql`grant select on inventory_poll,inventory_zone_flag to ${role}`.execute(
          db,
        );
      }
      await sql`grant update(idle_until) on auth_session to ${role}`.execute(
        db,
      );
      await sql`grant insert on audit_entry to ${role}`.execute(db);
      await sql`grant update(delivered) on audit_stdout to ${role}`.execute(db);
      await sql`grant select(id,environment_id,resource_id,automatic,requested_at,actor_name,version,consumed,scopes),insert(environment_id,version,resource_id,baseline,differences,scopes,actor_name,actor,recovery_confirmed,automatic,replaces,members) on drift_overwrite to ${role}`.execute(
        db,
      );
    }
    await sql`grant select(environment_id,id,version,status,resource_id,confirmed_at,retry_started_at,position,kind,error,last_error,attempts,dependencies,scopes,succeeded_at,due_at,legacy_settle) on arm_resource_write to ${api}`.execute(
      db,
    );
    await sql`grant select,insert on arm_deployment_retry to ${api}`.execute(
      db,
    );
    await sql`grant select on change_set_preview to ${api}`.execute(db);
    await sql`grant select,update(consumed) on drift_overwrite to ${worker}`.execute(
      db,
    );
    await sql`grant select,insert,update on arm_environment_lease,arm_write_budget,arm_resource_write,azure_read_budget,drift_check to ${worker}`.execute(
      db,
    );
    await sql`grant select,update,insert(environment_id,version) on arm_deployment to ${worker}`.execute(
      db,
    );
    if (beforePeerUpgrade) {
      // Migration 037 derives the poll writer grant from the old worker role.
      await sql`grant insert on network_observation to ${worker}`.execute(db);
    } else {
      await sql`grant update(available) on inventory_poll to ${worker}`.execute(
        db,
      );
      await sql`grant select(environment_id,version,position,pull,status) on terraform_stage to ${api}`.execute(
        db,
      );
      // The Deployment history lists Terraform Overwrites beside ARM ones.
      await sql`grant select on terraform_overwrite to ${api}`.execute(db);
      // ARM writes accept the exact difference their Version adopted, while
      // the Version holds the adopted Rule. Migration 049 derives the reads.
      await sql`select grant_terraform_drift_console_roles()`.execute(db);
    }
    await sql`grant select on nsgfw_instance to ${worker}`.execute(db);
    await sql`grant select,delete on arm_deployment_retry to ${worker}`.execute(
      db,
    );
    await sql`grant insert,update,delete on security_layer_read,deployed_state,deployed_member,resource_drift to ${worker}`.execute(
      db,
    );
    await sql`grant select on network_observation to ${api}, ${worker}`.execute(
      db,
    );
    const [apiConnection, workerConnection] = connections;
    if (!apiConnection || !workerConnection)
      throw Error("Missing serving connections");
    await run(apiConnection, workerConnection);
  } finally {
    for (const conn of connections) await conn.destroy();
    for (const role of [api, worker]) {
      await sql`drop owned by ${role}`.execute(db);
      await sql`drop role ${role}`.execute(db);
    }
  }
}
