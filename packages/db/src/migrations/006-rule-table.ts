import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table rule_operation
    drop constraint rule_operation_verb_check,
    add constraint rule_operation_verb_check check (verb in ('create','edit','move','delete'))`.execute(
    db,
  );
}
