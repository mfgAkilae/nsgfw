import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table auth_session add column auth_time timestamptz`.execute(
    db,
  );
  await sql`alter table login_attempt add column step_up_intent jsonb`.execute(
    db,
  );
  // A deleted assignment retains its generation so a pending sign-in cannot restore an obsolete decision.
  await sql`create table scope_assignment_generation (
    tenant_id text not null, scope text not null, kind text not null, principal_id uuid not null,
    generation bigint not null, primary key(tenant_id,scope,kind,principal_id)
  )`.execute(db);
  await sql`create function record_assignment_generation() returns trigger language plpgsql as $$
    declare assignment scope_assignment;
    begin
      if tg_op='DELETE' then assignment:=old; else assignment:=new; end if;
      insert into scope_assignment_generation(tenant_id,scope,kind,principal_id,generation)
        values(assignment.tenant_id,assignment.scope,assignment.kind,assignment.principal_id,1)
        on conflict(tenant_id,scope,kind,principal_id) do update
          set generation=scope_assignment_generation.generation+1;
      return null;
    end $$`.execute(db);
  await sql`create trigger assignment_generation after insert or update or delete on scope_assignment
    for each row execute function record_assignment_generation()`.execute(db);
  await sql`do $$ declare principal record; begin
    for principal in select distinct case when a.grantee=0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end as name
      from pg_class c,lateral aclexplode(c.relacl) a where c.oid='scope_assignment'::regclass and a.privilege_type in ('INSERT','UPDATE','DELETE') and a.grantee<>c.relowner
    loop
      execute format('grant select,insert,update(generation) on scope_assignment_generation to %s',principal.name);
    end loop;
  end $$`.execute(db);
}
