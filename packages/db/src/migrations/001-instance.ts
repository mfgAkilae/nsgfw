import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("nsgfw_instance")
    .addColumn("singleton", "boolean", (column) =>
      column
        .primaryKey()
        .defaultTo(true)
        .check(sql`singleton`),
    )
    .addColumn("id", "uuid", (column) =>
      column.notNull().defaultTo(sql`gen_random_uuid()`),
    )
    .execute();
  await sql`insert into nsgfw_instance default values`.execute(db);
}
