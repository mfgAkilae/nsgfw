import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // A previous replica proposes a private endpoint switch or a dual-stack
  // External ASG member for Approval and discards an automatic Adopt that
  // holds one; its publisher commits such an Adopt only with Approval. The
  // migration owner enables the switch after the last previous replica has
  // drained, so the two never replace each other's Adopts.
  await sql`alter table instance_commit_policy add column pe_dualstack_adopt_enabled boolean not null default false`.execute(
    db,
  );
  await sql`create function pe_dualstack_adopt_enabled() returns boolean language sql stable security definer as $$
    select coalesce((select pe_dualstack_adopt_enabled from instance_commit_policy where singleton),false)
    $$`.execute(db);
  await sql`do $$ begin
    execute format('alter function pe_dualstack_adopt_enabled() set search_path to pg_catalog,%I,pg_temp',current_schema());
  end $$`.execute(db);
}
