import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  FileMigrationProvider,
  Migrator,
  type Migration,
} from "kysely/migration";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { migrateJobQueue, openDatabase } from "../src/index.js";
import { claimPreview } from "../src/draft-previews.js";
import { versionFolders } from "../src/folder-layout.js";

it("upgrades real 033 permissions and layout, fencing an old Folder Preview without consuming it", async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Missing test database");
  const root = openDatabase(url, "migrate");
  const schema = "folder_upgrade_" + randomUUID().replaceAll("-", "");
  const queue = "join_" + randomUUID().replaceAll("-", "");
  const role = schema + "_api";
  const reader = schema + "_reader";
  const address = new URL(url);
  address.searchParams.set("options", "-c search_path=" + schema);
  const db = openDatabase(address.href, "migrate");
  try {
    await root.schema.createSchema(schema).execute();
    await sql`create role ${sql.id(role)}`.execute(db);
    await sql`create role ${sql.id(reader)}`.execute(db);
    const provider = new FileMigrationProvider({
      fs,
      path,
      migrationFolder: fileURLToPath(
        new URL("../dist/migrations/", import.meta.url),
      ),
      import: (file) => import(pathToFileURL(file).href) as Promise<Migration>,
    });
    const legacy = new Migrator({ db, provider, migrationTableSchema: schema });
    const result = await legacy.migrateTo("033-writer-handover");
    if (result.error)
      throw new Error("Migration to 033 failed", { cause: result.error });
    const set = randomUUID();
    await sql`grant usage on schema ${sql.id(schema)} to ${sql.id(reader)}`.execute(
      db,
    );
    await sql`grant select on change_set_coeditor,rule_base_value to ${sql.id(reader)}`.execute(
      db,
    );
    await sql`grant usage on schema ${sql.id(schema)} to ${sql.id(role)}`.execute(
      db,
    );
    await sql`grant select,insert on change_set_coeditor to ${sql.id(role)}`.execute(
      db,
    );
    await sql`grant select,insert,delete on rule_operation to ${sql.id(role)}`.execute(
      db,
    );
    await sql`grant select on change_set,rule_base_value,rule_base_version,zone_operation,internal_space_operation,version_fact to ${sql.id(role)}`.execute(
      db,
    );
    await sql`grant update(revision) on change_set to ${sql.id(role)}`.execute(
      db,
    );
    await sql`grant select,update,delete on preview_request to ${sql.id(role)}`.execute(
      db,
    );
    await sql`grant select,insert on change_set_preview to ${sql.id(role)}`.execute(
      db,
    );
    await sql`insert into user_preferences(tenant_id,object_id) values('upgrade','editor')`.execute(
      db,
    );
    // The unmodified 033 constraint had no Folder kind. Stage a pre-existing
    // layout as a data upgrade fixture before applying the real migration.
    await sql`alter table rule_base_value drop constraint rule_base_value_kind_check,
      add constraint rule_base_value_kind_check check(kind in ('rule','placement','folder','address','zone','service','serviceGroup'))`.execute(
      db,
    );
    await sql`insert into rule_base_value(kind,id,first_version,value) values
      ('folder','42',0,'{"id":"42","name":"Existing","position":0}'),
      ('placement','rule-a',0,'{"position":0,"folderId":"42"}')`.execute(db);
    await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision)
      values(${set},'upgrade','editor',0,1)`.execute(db);
    const upgraded = await legacy.migrateTo("034-rule-folders");
    if (upgraded.error)
      throw new Error("Migration to 034 failed", { cause: upgraded.error });
    expect(
      (
        await db
          .selectFrom("kysely_migration")
          .select("name")
          .orderBy("name", "desc")
          .limit(2)
          .execute()
      ).map(({ name }) => name),
    ).toEqual(["034-rule-folders", "033-writer-handover"]);
    await sql`update instance_recovery set checked_at=clock_timestamp(),check_pending=false`.execute(
      db,
    );
    await expect(
      db.transaction().execute(async (trx) => {
        await trx
          .insertInto("rule_base_version")
          .values({ number: 1 })
          .execute();
        await sql`insert into version_commit(number,set_id,revision,edit_token,actor_name,engine_version,description,ticket)
        values(1,${set},1,'legacy','Old publisher','legacy','Legacy test','')`.execute(
          trx,
        );
      }),
    ).rejects.toThrow("Commit requires a publisher that preserves Folders");
    await db.connection().execute(async (connection) => {
      await sql`set role ${sql.id(reader)}`.execute(connection);
      try {
        const layout = await versionFolders(connection, 0);
        expect(layout.folders.map(({ name }) => name)).toEqual(["Existing"]);
        expect(
          (await sql`select from folder_operation`.execute(connection)).rows,
        ).toEqual([]);
        await expect(
          sql`insert into closed_folder values('upgrade','editor','42')`.execute(
            connection,
          ),
        ).rejects.toThrow("permission denied");
      } finally {
        await sql`reset role`.execute(connection);
      }
    });
    await db.connection().execute(async (connection) => {
      await sql`set role ${sql.id(role)}`.execute(connection);
      try {
        expect(await versionFolders(connection, 0)).toEqual({
          folders: [{ id: "42", name: "Existing", position: 0 }],
          membership: { "rule-a": "42" },
        });
        const next = await sql<{
          id: string;
        }>`select nextval('folder_id_seq')::text as id`.execute(connection);
        expect(next.rows).toEqual([{ id: "43" }]);
        await sql`insert into closed_folder values('upgrade','editor','42')`.execute(
          connection,
        );
        await sql`delete from closed_folder where tenant_id='upgrade'`.execute(
          connection,
        );
        await sql`insert into folder_operation(set_id,revision,folder_id,name,verb,layout,members,author_id)
          values(${set},1,'42','Renamed','edit','{"folders":[],"membership":{}}','{}','editor')`.execute(
          connection,
        );
        await sql`update preview_request set due_at=clock_timestamp() where set_id=${set}`.execute(
          connection,
        );
        const claim = await claimPreview(connection);
        if (!claim) throw new Error("Missing queued Folder Preview");
        await expect(
          sql`with owned as (
          delete from preview_request where set_id=${set} returning set_id,revision
        ) insert into change_set_preview(set_id,revision,read_zone_operations,read_history_operations,read_import_operations,result,summary)
          select set_id,revision,true,true,true,'{"edits":[]}', '{"edits":0}' from owned`.execute(
            connection,
          ),
        ).rejects.toThrow(
          "Preview requires a worker that reads Folder operations",
        );
        const queued =
          await sql`select from preview_request where set_id=${set}`.execute(
            connection,
          );
        expect(queued.rows).toHaveLength(1);
        // At 034 the serving worker has only the Folder compatibility bit.
        const finished = await sql`with owned as (
          delete from preview_request where set_id=${claim.set_id} and claim=${claim.claim} and revision=${claim.revision}
          returning set_id,revision
        ) insert into change_set_preview(set_id,revision,read_zone_operations,read_history_operations,read_import_operations,read_folder_operations,result,summary)
          select set_id,revision,true,true,true,true,'{"status":"blocked","reason":"invalidInputs","edits":[{"revision":1,"kind":"folder","verb":"edit","id":"42","name":"Renamed"}]}','{"status":"blocked","edits":1}' from owned returning set_id`.execute(
          connection,
        );
        expect(finished.rows).toHaveLength(1);
        const preview =
          await sql`select read_folder_operations,summary->>'edits' as edits from change_set_preview where set_id=${set}`.execute(
            connection,
          );
        expect(preview.rows).toEqual([
          { read_folder_operations: true, edits: "1" },
        ]);
      } finally {
        await sql`reset role`.execute(connection);
      }
    });
    // The same runtime principals continue across 035. A legacy Approval
    // retains its exact worker result and no retrospective metadata is invented.
    const reviewed = randomUUID(),
      snapshot = {
        status: "ready",
        edits: [],
        preview: { nsgs: [], associations: [], usage: [], affectedZoneIds: [] },
      };
    await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision) values(${reviewed},'upgrade','editor',0,1)`.execute(
      db,
    );
    await sql`insert into change_set_preview(set_id,revision,result,summary) values(${reviewed},1,${JSON.stringify(snapshot)}::jsonb,'{"status":"ready"}')`.execute(
      db,
    );
    await sql`insert into change_set_approval(set_id,revision,scope,approver_id,artifact) values(${reviewed},1,'instance','prior','{}')`.execute(
      db,
    );
    const scheduled = await legacy.migrateTo("035-scheduled-commits");
    if (scheduled.error)
      throw new Error("Migration to 035 failed", { cause: scheduled.error });
    const saved =
      await sql`select p.result,a.seen,a.preview_digest from change_set_approval a join change_set_preview p using(set_id,revision) where set_id=${reviewed}`.execute(
        db,
      );
    expect(saved.rows).toEqual([
      { result: snapshot, seen: null, preview_digest: null },
    ]);
    expect(
      (
        await sql`select has_table_privilege(${role},'approved_preview','INSERT') as capture,
      has_table_privilege(${reader},'approved_preview','UPDATE') as rewrites,
      has_table_privilege(${role},'scheduled_commit','DELETE') as cancel,
      has_table_privilege(${reader},'scheduled_commit','INSERT') as schedule`.execute(
          db,
        )
      ).rows,
    ).toEqual([
      { capture: true, rewrites: false, cancel: true, schedule: false },
    ]);
    const before =
      await sql`insert into scheduled_commit(set_id,due_at,actor_id,actor_name,actor_kind,description,ticket)
      values(${reviewed},clock_timestamp()+interval '1 hour','editor','Editor','user','Reviewed Commit','NET-5')
      returning *`.execute(db);
    const emergency = await legacy.migrateTo("036-emergency-commit");
    if (emergency.error)
      throw new Error("Migration to 036 failed", { cause: emergency.error });
    expect(
      (
        await sql`select * from scheduled_commit where set_id=${reviewed}`.execute(
          db,
        )
      ).rows,
    ).toEqual(before.rows);
    expect(
      (
        await sql`select p.result,a.seen,a.preview_digest from change_set_approval a join change_set_preview p using(set_id,revision) where set_id=${reviewed}`.execute(
          db,
        )
      ).rows,
    ).toEqual(saved.rows);
    expect(
      (
        await db
          .selectFrom("kysely_migration")
          .select("name")
          .orderBy("name", "desc")
          .limit(2)
          .execute()
      ).map(({ name }) => name),
    ).toEqual(["036-emergency-commit", "035-scheduled-commits"]);
    await sql`grant select(engine_version),insert(engine_version) on version_commit to ${sql.id(role)}`.execute(
      db,
    );
    await sql`grant select(owner_id) on change_set to ${sql.id(reader)}`.execute(
      db,
    );
    const inventory = await legacy.migrateTo("037-inventory-adopt");
    if (inventory.error)
      throw new Error("Migration to 037 failed", { cause: inventory.error });
    await migrateJobQueue(address.href, queue);
    await sql`insert into ${sql.table(queue + ".job")}(name,data) values('environment-permissions','{}')`.execute(
      db,
    );
    const transition = await legacy.migrateTo("038-engine-retranslation");
    if (transition.error)
      throw new Error("Migration to 038 failed", { cause: transition.error });
    expect(
      (
        await sql`select after_retranslation from scheduled_commit where set_id=${reviewed}`.execute(
          db,
        )
      ).rows,
    ).toEqual([{ after_retranslation: false }]);
    await migrateJobQueue(address.href, queue);
    expect(
      (
        await sql`select from ${sql.table(queue + ".job")} where name='environment-permissions'`.execute(
          db,
        )
      ).rows,
    ).toHaveLength(1);
    expect(
      (
        await sql`select p.result,a.seen,a.preview_digest from change_set_approval a join change_set_preview p using(set_id,revision) where set_id=${reviewed}`.execute(
          db,
        )
      ).rows,
    ).toEqual(saved.rows);
    const acl = () =>
      sql`select has_column_privilege(${role},'version_commit','translation_pending','INSERT') as publish,
      has_column_privilege(${reader},'change_set','retranslation_engine','SELECT') as see,
      has_column_privilege(${reader},'change_set','retranslation_engine','INSERT') as create`.execute(
        db,
      );
    expect((await acl()).rows).toEqual([
      { publish: true, see: true, create: false },
    ]);
    await sql`revoke insert(translation_pending) on version_commit from ${sql.id(role)}`.execute(
      db,
    );
    await sql`select grant_retranslation_runtime()`.execute(db);
    expect((await acl()).rows).toEqual([
      { publish: true, see: true, create: false },
    ]);
    const proposal = randomUUID();
    await sql`insert into user_preferences(tenant_id,object_id) values('upgrade','tool:retranslation')`.execute(
      db,
    );
    await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision,retranslation_engine)
      values(${proposal},'upgrade','tool:retranslation',0,1,'fixture-engine')`.execute(
      db,
    );
    const parked = () =>
      sql`select revision,folder_id,name,layout,members from folder_operation where set_id=${set}`.execute(
        db,
      );
    const pending = () =>
      sql`select id,base_version,revision,retranslation_engine from change_set where id=${proposal} and not discarded`.execute(
        db,
      );
    const scheduleSnapshot = () =>
      sql`select * from scheduled_commit where set_id=${reviewed}`.execute(db);
    const evidence = () =>
      sql`select p.result,a.seen,a.preview_digest from change_set_approval a join change_set_preview p using(set_id,revision) where set_id=${reviewed}`.execute(
        db,
      );
    const [oldFolders, oldProposal, oldSchedule, oldEvidence] =
      await Promise.all([parked(), pending(), scheduleSnapshot(), evidence()]);
    expect(oldFolders.rows).toHaveLength(1);
    expect(oldProposal.rows).toHaveLength(1);
    const history = await legacy.migrateTo("039-folder-history");
    if (history.error)
      throw new Error("Migration to 039 failed", { cause: history.error });
    expect(
      (
        await sql`select ${role}::text as publisher,
          has_table_privilege(${role}, 'folder_operation', 'DELETE') as publisher_can_archive,
          has_table_privilege(${reader}, 'folder_operation', 'DELETE') as reader_can_archive`.execute(
          db,
        )
      ).rows,
    ).toEqual([
      {
        publisher: role,
        publisher_can_archive: true,
        reader_can_archive: false,
      },
    ]);
    expect((await parked()).rows).toEqual(oldFolders.rows);
    expect((await pending()).rows).toEqual(oldProposal.rows);
    expect((await scheduleSnapshot()).rows).toEqual(oldSchedule.rows);
    expect((await evidence()).rows).toEqual(oldEvidence.rows);

    await expect(
      db.transaction().execute(async (trx) => {
        await sql`select set_config('nsgfw.folder_publication',${proposal},true),
        set_config('nsgfw.retranslation_publication',${proposal},true),
        set_config('nsgfw.approved_preview_publication',${proposal},true)`.execute(
          trx,
        );
        await sql`insert into rule_base_version(number) values(1)`.execute(trx);
        // Replica 038 advances ordinary Drafts and leaves the Folder Draft parked.
        await sql`update change_set set base_version=1 where id=${reviewed}`.execute(
          trx,
        );
        await sql`insert into version_commit(number,set_id,revision,edit_token,actor_name,engine_version,description,ticket,tool_path_review)
        values(1,${proposal},1,'038-rollout','Previous replica','fixture-engine','Rollout test','',jsonb_build_object('reviewKey',repeat('0',64)))`.execute(
          trx,
        );
        await sql`set constraints check_publication_rebase immediate`.execute(
          trx,
        );
      }),
    ).rejects.toThrow(
      "Version requires all conflicts resolved and open Change sets rebased",
    );
    expect((await parked()).rows).toEqual(oldFolders.rows);
    expect((await pending()).rows).toEqual(oldProposal.rows);
  } finally {
    await db.destroy();
    await root.schema.dropSchema(schema).ifExists().cascade().execute();
    await root.schema.dropSchema(queue).ifExists().cascade().execute();
    await sql`drop role if exists ${sql.id(role)},${sql.id(reader)}`.execute(
      root,
    );
    await root.destroy();
  }
});
