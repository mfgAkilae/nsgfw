import { sql, type Kysely } from "kysely";
import type { Database } from "../src/index.js";

export async function expiryAccessFixture(
  db: Kysely<Database>,
  tenant: string,
  environment: string,
  group: string,
  editor: string,
) {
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

export async function recordHeldExpiry(
  db: Kysely<Database>,
  tenant: string,
  rule: string,
  expiryDate: string,
  reason: string,
) {
  await sql`insert into rule_expiry_notice(tenant_id,rule_id,expiry_date,kind,audience,recipient_id,reason)
    values(${tenant},${rule},${expiryDate},'held','instanceAdmins',${tenant},${reason})`.execute(
    db,
  );
}
