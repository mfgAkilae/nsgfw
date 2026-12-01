import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  // From 056 a Preview stores an address list that rows of several NSGs
  // repeat once, and the rows name it by index (issue 238). An older
  // replica would serve those rows without their list. It sees no such
  // Preview and waits for a capable peer.
  await sql`create policy preview_list_payload on change_set_preview as restrictive for select
    using (current_setting('nsgfw.preview_list_reader',true) = '056'
      or not coalesce(result @? '$.preview.addressLists',false))`.execute(db);
  // 039c's default keeps GRANT-only access while no other policy exists.
  await sql`do $$ begin
    if exists(select from pg_catalog.pg_policy where polrelid='change_set_preview'::regclass
      and polname='nsgfw_managed_payload_default') then
      alter policy nsgfw_managed_payload_default on change_set_preview using(not exists(
        select from pg_catalog.pg_policy where polrelid='change_set_preview'::regclass
        and polname not in ('nsgfw_managed_payload_default','managed_asg_payload','member_write_payload','member_barrier_payload','preview_list_payload')));
    end if;
  end $$`.execute(db);
}
