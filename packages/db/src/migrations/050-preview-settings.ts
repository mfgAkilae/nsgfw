import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // Each API process sets nsgfw.preview_debounce_ms on its connections from
  // NSGFW_PREVIEW_DEBOUNCE_MS. Replicas that predate the setting leave it
  // unset and keep the 500 ms debounce of migration 008.
  await sql`create or replace function schedule_draft_preview() returns trigger
    language plpgsql as $$
    declare
      debounce text := current_setting('nsgfw.preview_debounce_ms', true);
    begin
      if new.discarded then
        delete from preview_request where set_id=new.id;
      elsif new.revision > 0 then
        insert into preview_request (set_id,revision,due_at)
          values (new.id,new.revision,clock_timestamp()+case
            when debounce ~ '^[0-9]{1,4}$' and debounce::integer <= 2000
              then debounce::integer * interval '1 millisecond'
            else interval '500 milliseconds' end)
          on conflict (set_id) do update set revision=excluded.revision,
            due_at=excluded.due_at, claim=null, claim_until=null;
      end if;
      return null;
    end $$`.execute(db);
}
