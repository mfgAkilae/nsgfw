import { closeAbandonedAttempts } from "./write-budget.js";
import { randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";
import { publicationLock } from "./deployment-plan.js";

type Db = Kysely<Database>;
export type LeaseGuard = (trx: Db) => Promise<void>;

class LeaseLost extends Error {}

/** Keep the previous release's exclusive session lock out during a rolling upgrade.
 * New replicas share that lock and fence each mutation by the expiring owner token.
 */
export async function withDeploymentLease(
  db: Db,
  tenant: string,
  env: string,
  run: (conn: Db, guard: LeaseGuard) => Promise<void>,
  leaseMs = 45000,
  mode: "ARM" | "Terraform" = "ARM",
) {
  const owner = randomUUID();
  const deadline = sql`clock_timestamp()+${leaseMs}::float8*interval '1 millisecond'`;
  const valid = sql`environment_id=${env} and owner=${owner} and expires_at>clock_timestamp()`;
  return db.connection().execute(async (conn) => {
    const { rows } = await sql<{
      locked: boolean;
    }>`select pg_try_advisory_lock_shared(69,hashtext(id::text)) locked from environment where id=${env} and tenant_id=${tenant} and deployment_mode=${mode}`.execute(
      conn,
    );
    if (!rows[0]?.locked) return;
    let timer: NodeJS.Timeout | undefined;
    let heartbeat: Promise<void> | undefined;
    try {
      const acquired = await conn.transaction().execute(async (trx) => {
        await publicationLock.execute(trx);
        await sql`select set_config('nsgfw.managed_asg_planner',case when may_read_managed_asg_holds() then '042' else '' end,true)`.execute(
          trx,
        );
        await sql`select set_config('nsgfw.inventory_worker','037',true),set_config('nsgfw.peer_worker','1',true),set_config('nsgfw.recovery_worker','027',true),set_config('nsgfw.handover_worker','031',true),set_config('nsgfw.arm_write_order','020',true),set_config('nsgfw.arm_regional_worker','022a',true),set_config('nsgfw.member_overwrite','047',true),set_config('nsgfw.member_barriers','053',true),set_config('nsgfw.nsg_barriers','057',true)`.execute(
          trx,
        );
        if (mode === "Terraform")
          await sql`select set_config('nsgfw.terraform_worker','054',true),set_config('nsgfw.terraform_providers','045',true),set_config('nsgfw.terraform_members','052',true),set_config('nsgfw.terraform_imports','055',true),set_config('nsgfw.terraform_handover','060',true)`.execute(
            trx,
          );
        const existing = await sql<{
          owner: string | null;
        }>`select owner from arm_environment_lease where environment_id=${env} for update`.execute(
          trx,
        );
        const claim =
          await sql`insert into arm_environment_lease(environment_id,owner,expires_at)
          values(${env},${owner},${deadline}) on conflict(environment_id) do update set owner=excluded.owner,expires_at=excluded.expires_at
          where arm_environment_lease.owner is null or arm_environment_lease.expires_at<=clock_timestamp() returning owner`.execute(
            trx,
          );
        if (!claim.rows.length) return false;
        if (existing.rows[0]?.owner !== null) {
          await closeAbandonedAttempts(trx, env);
          await sql`select set_config('nsgfw.arm_lease',${owner},true)`.execute(
            trx,
          );
          await sql`update arm_resource_write set recovering=true,due_at=clock_timestamp() where environment_id=${env} and status='inflight'`.execute(
            trx,
          );
        }
        return true;
      });
      if (!acquired) return;
      const guard: LeaseGuard = async (trx) => {
        const held =
          await sql`select set_config('nsgfw.arm_lease',${owner},true) from arm_environment_lease where ${valid} for update`.execute(
            trx,
          );
        if (!held.rows.length) throw new LeaseLost();
      };
      timer = setInterval(
        () => {
          if (!heartbeat)
            heartbeat =
              sql`update arm_environment_lease set expires_at=${deadline} where ${valid}`
                .execute(conn)
                .then(
                  () => {},
                  () => {},
                ) // A failed heartbeat cannot revive an expired owner.
                .finally(() => {
                  heartbeat = undefined;
                });
        },
        Math.floor(leaseMs / 3),
      );
      timer.unref();
      await run(conn, guard);
      await sql`update arm_environment_lease set owner=null where environment_id=${env} and owner=${owner}`.execute(
        conn,
      );
    } catch (error) {
      if (!(error instanceof LeaseLost)) throw error;
    } finally {
      clearInterval(timer);
      await heartbeat;
      await sql`select pg_advisory_unlock_shared(69,hashtext(${env}::uuid::text))`.execute(
        conn,
      );
    }
  });
}
