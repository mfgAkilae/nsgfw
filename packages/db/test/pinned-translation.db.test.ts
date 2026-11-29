import { recoveryProbe } from "../../../scripts/test-recovery-probe.ts";
import { engineVersion } from "@nsgfw/engine";
import {
  pinnedWorkspaceFacts,
  previewTranslationReader,
} from "../src/pinned-translation.js";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sql, type Kysely } from "kysely";
import {
  FileMigrationProvider,
  Migrator,
  type Migration,
} from "kysely/migration";
import {
  checkRecovery,
  migrate,
  openDatabase,
  pinnedTranslation,
  type Database,
} from "../src/index.js";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL required");
const root = openDatabase(process.env.DATABASE_URL, "migrate");
const schema = "pinned_" + randomUUID().replaceAll("-", "");
const address = new URL(process.env.DATABASE_URL);
address.searchParams.set("options", "-c search_path=" + schema);
const db = openDatabase(address.href, "migrate");
const role = schema + "_reader";

async function view(version: number) {
  const row = await db
    .selectFrom("version_translation")
    .selectAll()
    .select(
      sql<
        string | null
      >`(select engine_version from version_commit where number=${version})`.as(
        "engineVersion",
      ),
    )
    .where("version", "=", version)
    .executeTakeFirst();
  if (!row) return;
  return {
    internalAddressSpace: row.internal_address_space,
    stored: {
      engineVersion: row.engineVersion,
      inventory: row.inventory,
      nsgs: row.nsgs,
      usage: row.usage,
      ...(row.placements && { placements: row.placements }),
    },
  };
}
async function commit(trx: Kysely<Database>, version: number, stamp: string) {
  const set = randomUUID();
  await sql`insert into change_set(id,owner_id,tenant_id,base_version,discarded)
    values (${set},'editor','tenant',${version - 1},true)`.execute(trx);
  await sql`insert into rule_base_version values (${version})`.execute(trx);

  await sql`insert into version_commit(number,set_id,revision,edit_token,actor_name,engine_version,description,ticket,tool_path_review)
    values (${version},${set},1,'token','editor',${stamp},'test','',${JSON.stringify({ reviewKey: "0".repeat(64) })}::jsonb)`.execute(
    trx,
  );
}
beforeAll(async () => {
  await root.schema.createSchema(schema).execute();
  // Preserve Versions published by two engines before 038 introduced its publication guard.
  const historical = new Migrator({
    db,
    migrationTableSchema: schema,
    provider: new FileMigrationProvider({
      fs,
      path,
      migrationFolder: fileURLToPath(
        new URL("../dist/migrations/", import.meta.url),
      ),
      import: (file) => import(pathToFileURL(file).href) as Promise<Migration>,
    }),
  });
  const { error } = await historical.migrateTo("037-inventory-adopt");
  if (error)
    throw new Error("Historical reader setup failed", { cause: error });
  await checkRecovery(db, recoveryProbe);
  await sql`insert into user_preferences(object_id,tenant_id) values ('editor','tenant')`.execute(
    db,
  );
  await sql`insert into legacy_version_translation(version,inventory,nsgs,usage) values(0,'{"outsideZonePrefixes":[]}','[]','[]')`.execute(
    db,
  );
  await commit(db, 1, "engine-1");
  await commit(db, 2, engineVersion);
  const facts: [string, string, unknown][] = [
    ["inventoryFields", "fields", ["vnets", "subnets", "outsideZonePrefixes"]],
    ["inventory", "é", { field: "outsideZonePrefixes", entry: "192.0.2.0/24" }],
    [
      "inventory",
      "Z",
      { field: "outsideZonePrefixes", entry: "198.51.100.0/24" },
    ],
    ["inventory", "hidden", { field: "absent", entry: "ignore" }],
    [
      "inventory",
      "a",
      { field: "subnets", entry: { id: "subnet", extra: true } },
    ],
    [
      "nsg",
      "ä",
      {
        managedNsgId: "ä",
        zoneId: "z",
        retiredSubnet: { id: "subnet" },
        extra: 9,
      },
    ],
    ["nsg", "Z", { managedNsgId: "Z", zoneId: "w" }],
    [
      "nsgRule",
      "low",
      { nsg: "ä", direction: "inbound", rule: { priority: 900, name: "last" } },
    ],
    [
      "nsgRule",
      "high",
      {
        nsg: "ä",
        direction: "inbound",
        rule: { priority: 100, name: "first" },
      },
    ],
    [
      "nsgRule",
      "out",
      {
        nsg: "ä",
        direction: "outbound",
        rule: { priority: 300, name: "egress" },
      },
    ],
    [
      "nsgRule",
      "orphan",
      { nsg: "missing", direction: "inbound", rule: { priority: 200 } },
    ],
    ["coverage", "ä", { zoneId: "w", ruleIds: ["r"] }],
    ["coverage", "Z", { zoneId: "z", ruleIds: [] }],
    [
      "nsgRule",
      "unranked",
      {
        nsg: "ä",
        direction: "inbound",
        rule: { priority: null, name: "unranked" },
      },
    ],
    ["usage", "ä", { count: 12 }],
    ["usage", "Z", { count: 34 }],
    ["setting", "other", { ignore: true }],
    ["unrelated", "future", { ignore: true }],
  ];
  for (const [kind, id, value] of facts)
    await sql`insert into version_fact(kind,id,value,first_version,end_version)
      values(${kind},${id},${JSON.stringify(value)}::jsonb,1,2)`.execute(db);
  await migrate(db);
});
afterAll(async () => {
  await db.destroy();
  await root.schema.dropSchema(schema).ifExists().cascade().execute();
  await root.destroy();
});

it("matches the compatibility view for genesis, ordered historical facts, an empty commit and an absent Version", async () => {
  for (const version of [0, 1, 2, 999]) {
    expect(await pinnedWorkspaceFacts(db, version)).toStrictEqual(
      await db
        .selectFrom("version_translation")
        .select(["inventory", "internal_address_space"])
        .where("version", "=", version)
        .executeTakeFirst(),
    );
    expect(await pinnedTranslation(db, version)).toStrictEqual(
      await view(version),
    );
  }
});

it("keeps readers of the compatibility view working under their original grants", async () => {
  const expected = await view(1);
  await db.transaction().execute(async (trx) => {
    await sql`create role ${sql.id(role)}`.execute(trx);
    await sql`grant ${sql.id(role)} to current_user`.execute(trx);
    await sql`grant usage on schema ${sql.id(schema)} to ${sql.id(role)}`.execute(
      trx,
    );
    await sql`grant select on version_translation,version_commit to ${sql.id(role)}`.execute(
      trx,
    );
    await sql`set local role ${sql.id(role)}`.execute(trx);
    expect(await pinnedTranslation(trx, 1)).toStrictEqual(expected);
    await sql`reset role`.execute(trx);
    await sql`revoke select on version_commit,version_translation from ${sql.id(role)}`.execute(
      trx,
    );
    await sql`grant select(version,inventory,internal_address_space) on version_translation to ${sql.id(role)}`.execute(
      trx,
    );
    await sql`set local role ${sql.id(role)}`.execute(trx);
    expect(await pinnedWorkspaceFacts(trx, 1)).toStrictEqual({
      inventory: expected?.stored.inventory,
      internal_address_space: expected?.internalAddressSpace,
    });
    await sql`reset role`.execute(trx);
    await sql`drop owned by ${sql.id(role)}`.execute(trx);
    await sql`drop role ${sql.id(role)}`.execute(trx);
  });
});

it("publishes the engine stamp and its setting together to independent readers", async () => {
  // A publisher that changes engines through the old write path must still roll back.
  await expect(
    db.transaction().execute((trx) => commit(trx, 3, "other-engine")),
  ).rejects.toThrow(
    "Engine transition requires a Re-translation aware publisher",
  );
  expect(await pinnedTranslation(db, 3)).toBeUndefined();
  await db.transaction().execute(async (trx) => {
    await commit(trx, 3, engineVersion);
    await sql`insert into version_fact(kind,id,value,first_version) values('setting','internalAddressSpace','["10.0.0.0/8"]',3)`.execute(
      trx,
    );
    expect(await pinnedTranslation(db, 3)).toBeUndefined();
    expect((await pinnedTranslation(trx, 3))?.internalAddressSpace).toEqual([
      "10.0.0.0/8",
    ]);
  });
  expect(await pinnedTranslation(db, 3)).toStrictEqual(await view(3));
  expect(await pinnedTranslation(db, 1)).toStrictEqual(await view(1));
});

it("keeps pending Versions unstamped through the view, direct reader and worker cache", async () => {
  const version = 2;
  const cached = previewTranslationReader();
  await db.transaction().execute(async (trx) => {
    const before = await cached(trx, "tenant", version);
    expect(before?.stored.engineVersion).toBeTruthy();
    expect(await cached(trx, "tenant", version)).toBe(before);
    await sql`update version_commit set translation_pending=true where number=${version}`.execute(
      trx,
    );
    expect(
      (await pinnedTranslation(trx, version))?.stored.engineVersion,
    ).toBeNull();
    expect(
      (await cached(trx, "tenant", version))?.stored.engineVersion,
    ).toBeNull();
    const reader = sql.id(schema + "_pending_view");
    await sql`create role ${reader}`.execute(trx);
    await sql`grant usage on schema ${sql.id(schema)} to ${reader}`.execute(
      trx,
    );
    await sql`grant select on version_translation,version_commit to ${reader}`.execute(
      trx,
    );
    await sql`set local role ${reader}`.execute(trx);
    expect(
      (await pinnedTranslation(trx, version))?.stored.engineVersion,
    ).toBeNull();
    expect(
      (await cached(trx, "tenant", version))?.stored.engineVersion,
    ).toBeNull();
    await sql`reset role`.execute(trx);
    await sql`drop owned by ${reader}`.execute(trx);
    await sql`drop role ${reader}`.execute(trx);
    await sql`update version_commit set translation_pending=false where number=${version}`.execute(
      trx,
    );
  });
});
