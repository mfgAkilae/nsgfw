import { sql, type Kysely } from "kysely";
import type { Database } from "../src/index.js";

/** Supply the read contract of migration 013 on branches that precede #84.
 * Once installed, the real view derives the Zone path from environment_member. */
export async function expiryAccessFixture(
  db: Kysely<Database>,
  tenant: string,
  environment: string,
  zone: string,
  group: string,
  editor: string,
) {
  const installed = await db
    .selectFrom("kysely_migration")
    .select("name")
    .where("name", "=", "013-scope-assignments")
    .executeTakeFirst();
  if (!installed) {
    await sql`alter table auth_session add group_ids text[], add group_checked_at timestamptz`.execute(
      db,
    );
    await sql`create table scope_assignment(tenant_id text,scope text,role text,kind text,principal_id uuid, assigned_by text)`.execute(
      db,
    );
    await sql`create table access_scope(tenant_id text,key text,parent text)`.execute(
      db,
    );
    await sql`insert into access_scope values (${tenant},${"environment:" + environment},'instance'),
      (${tenant},${"zone:" + zone},${"environment:" + environment})`.execute(
      db,
    );
    await db
      .insertInto("kysely_migration")
      .values({
        name: "013-scope-assignments",
        timestamp: new Date().toISOString(),
      })
      .execute();
  }
  await sql`insert into scope_assignment(tenant_id,scope,role,kind,principal_id,assigned_by)
    values(${tenant},${"environment:" + environment},'editor','user',${editor},'fixture')`.execute(
    db,
  );
  await sql`update auth_session set group_checked_at=now(), group_ids=array[${group}::text]
    where tenant_id=${tenant} and object_id='group-owner'`.execute(db);
}

export async function revokeExpiryAccess(
  db: Kysely<Database>,
  tenant: string,
  editor: string,
) {
  await sql`delete from scope_assignment where tenant_id=${tenant} and principal_id=${editor}::uuid`.execute(
    db,
  );
  await sql`update auth_session set group_checked_at=now()-interval '16 minutes'
    where tenant_id=${tenant} and object_id='group-owner'`.execute(db);
}
