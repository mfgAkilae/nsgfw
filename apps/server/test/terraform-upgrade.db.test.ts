import { randomUUID } from "node:crypto";
import { migrate, openDatabase } from "@nsgfw/db";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { previousSplitRoleGrants } from "../../../scripts/split-role-grants.ts";
import {
  address,
  allowCommit,
  app,
  db,
  edit,
  post,
  previous039bModule,
  restartServer,
  schema,
  session,
} from "./publication-fixture.js";

it.runIf(!!process.env.NSGFW_039B_ROOT)(
  "upgrades compiled 039b through 040d with historical receipts and column-granted publication",
  { meta: { from039b: true }, timeout: 60000 },
  async () => {
    const admin = await session(randomUUID());
    await allowCommit(admin);
    const first = await edit(admin, "prior", "Published by 039b", "create");
    const published = await post(app, admin, first);
    expect(published.statusCode, published.body).toBe(201);

    const ledger = () =>
      db
        .selectFrom("kysely_migration")
        .selectAll()
        .orderBy("timestamp")
        .orderBy("name")
        .execute();
    const original = await ledger();
    expect(original.at(-1)?.name).toBe("039b-external-asg");
    const receipt =
      await sql`select to_jsonb(c) as receipt from version_commit c where number=1`.execute(
        db,
      );
    expect(receipt.rows).toHaveLength(1);

    const api = "api_" + schema,
      worker = "worker_" + schema;
    const roles = sql.join([sql.id(api), sql.id(worker)]);
    const grants = await previousSplitRoleGrants(
      previous039bModule,
      api,
      worker,
    );
    const url = new URL(address);
    url.searchParams.set(
      "options",
      "-c search_path=" + schema + " -c role=" + api,
    );
    const serving = openDatabase(url.href);
    await db.transaction().execute(async (trx) => {
      await sql.raw(grants).execute(trx);
      await sql`grant usage on schema ${sql.id(schema)} to ${roles};
        grant select,insert on audit_entry to ${roles};
        grant select,update(delivered) on audit_stdout to ${roles};
        grant select,insert(tenant_id,object_id,refresh_until),update(groups,checked_at,refresh_until) on bearer_membership to ${roles};
        grant select on resource_drift,drift_check,security_layer_read to ${roles}`.execute(
        trx,
      );
      await sql`revoke insert on version_commit from ${sql.id(api)};
        grant insert(number,set_id,revision,edit_token,actor_name,actor_id,description,ticket,engine_version,tool_path_review,translation_pending)
        on version_commit to ${sql.id(api)}`.execute(trx);
    });
    try {
      await migrate(db);
      const upgraded = await ledger();
      expect(upgraded.slice(0, original.length)).toEqual(original);
      expect(upgraded.slice(original.length).map(({ name }) => name)).toEqual([
        "039c-managed-asg",
        "040-terraform-github",
        "040b-terraform-settings",
        "040c-terraform-bootstrap",
        "040d-terraform-publication-grants",
        "041-alert-notifications",
        "042-asg-member-steps",
        "043-precheck-waivers",
        "044-terraform-drift",
        "045-terraform-azure-devops",
        "046-asg-auto-adopt",
        "047-asg-membership-drift",
        "048-preview-member-writes",
        "049-terraform-drift-console",
        "050-preview-settings",
        "051-pe-dualstack-adopt",
        "052-terraform-managed-asg",
        "053-member-barriers",
        "054-recovery-automerge",
        "055-terraform-member-imports",
        "056-preview-address-lists",
        "057-nsg-barriers",
        "059-left-members",
        "060-handover-markers",
      ]);
      expect(
        (
          await sql`select to_jsonb(c) - 'terraform_close_only' as receipt from version_commit c where number=1`.execute(
            db,
          )
        ).rows,
      ).toEqual(receipt.rows);
      expect(
        (
          await sql`select current_user, has_column_privilege(current_user,'version_commit','terraform_close_only','INSERT') as publish,
        has_table_privilege(current_user,'version_commit','INSERT') as whole_table,
        has_column_privilege(current_user,'terraform_stage','files','SELECT') as stage_files`.execute(
            serving,
          )
        ).rows,
      ).toEqual([
        {
          current_user: api,
          publish: true,
          whole_table: false,
          stage_files: false,
        },
      ]);
      await restartServer("app", { db: serving });
      const replay = await post(app, admin, first);
      expect(replay.statusCode, replay.body).toBe(200);
      const next = await edit(
        admin,
        "current",
        "Published after upgrade",
        "create",
      );
      const current = await post(app, admin, next);
      expect(current.statusCode, current.body).toBe(201);
      expect(
        (
          await sql`select number, terraform_close_only from version_commit order by number`.execute(
            db,
          )
        ).rows,
      ).toEqual([
        { number: 1, terraform_close_only: false },
        { number: 2, terraform_close_only: false },
      ]);
    } finally {
      await app.close();
      await serving.destroy();
      await sql`drop owned by ${roles}; drop role ${roles}`.execute(db);
    }
  },
);
