import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // During a rolling upgrade an earlier worker can still claim a fresh revision.
  // Reject incomplete ready artifacts while the Preview request is recoverable.
  await sql`create function verify_ready_imports(s uuid, rev int, artifact jsonb) returns void
    language plpgsql as $$ begin
      if exists (
        select from zone_operation z
        left join lateral (select p.pins from zone_pin_revision p where p.set_id=z.set_id
          and p.zone_id=z.zone_id and p.revision<=rev order by p.revision desc limit 1) latest on true
        cross join lateral (select coalesce(latest.pins,z.pins)->'import' decision) d
        left join zone_import_snapshot capture on capture.set_id=z.set_id and capture.nsg_id=lower(d.decision->>'nsgId')
        where z.set_id=s and z.verb='onboard' and z.revision<=rev and d.decision is not null
        and (artifact->>'status' is distinct from 'ready' or d.decision#>>'{sourceReview,action}'='pending'
          or not exists (select from jsonb_array_elements(artifact->'imports') entry
            where entry->>'zoneId'=z.zone_id and entry @> d.decision
            and entry->'snapshot'=coalesce(d.decision#>'{sourceReview,current}',capture.snapshot)
            and jsonb_typeof(entry->'changes')='array'
            and not exists (select from jsonb_array_elements(d.decision->'notes') with ordinality n(note,idx)
              where note->>'severity'='blocking' and not (d.decision->'acknowledgments' @>
                jsonb_build_array(jsonb_build_object('index',idx-1))))))
      ) then raise exception 'Incomplete Import review'; end if;
    end $$`.execute(db);
  await sql`create function require_ready_imports() returns trigger language plpgsql as $$ begin
    if not exists(select from zone_operation where set_id=new.set_id and revision<=new.revision
        and verb='onboard' and pins ? 'import') then return new; end if;
    if tg_table_name='version_commit' then
      perform verify_ready_imports(new.set_id,new.revision,(select p.result from change_set_preview p
        where (p.set_id,p.revision)=(new.set_id,new.revision)));
    elsif new.result->>'status'='ready' then
      perform verify_ready_imports(new.set_id,new.revision,new.result);
    end if;
    return new;
  end $$`.execute(db);
  await sql`create trigger verify_import_review before insert on change_set_preview for each row execute function require_ready_imports()`.execute(
    db,
  );
  await sql`create trigger verify_import_review before insert on version_commit for each row execute function require_ready_imports()`.execute(
    db,
  );
}
