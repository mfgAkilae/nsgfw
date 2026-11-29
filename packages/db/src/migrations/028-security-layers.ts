import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`create table security_layer_read (
    environment_id uuid not null references environment on delete cascade,
    environment_revision integer not null,
    layer text not null check(layer in ('avnm','nic')),
    resource_id text not null,
    attempted_at timestamptz not null,
    observed_at timestamptz,
    complete boolean not null,
    facts jsonb,
    check ((facts is not null) = (observed_at is not null)),
    check (not complete or observed_at is not null),
    primary key(environment_id,layer,resource_id)
  )`.execute(db);
}
