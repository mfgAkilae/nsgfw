import { recordedEnvironment } from "@nsgfw/model/environments";
import { sql, type Kysely } from "kysely";
import { versionSettingsSchema } from "@nsgfw/model";
import type { Database } from "./index.js";
import { ruleBaseIntervals, versionEntities } from "./version-values.js";
import { scopedRead } from "./coverage-access.js";
import type { AccessActor } from "./access.js";
import { versionList } from "./versions.js";

const recordedSettings = versionSettingsSchema.partial();

export function exportVersion(
  db: Kysely<Database>,
  tenant: string,
  number: number,
) {
  return db
    .transaction()
    .setIsolationLevel("repeatable read")
    .execute((trx) => exportSnapshot(trx, tenant, number));
}
export function exportVisibleVersion(
  db: Kysely<Database>,
  tenant: string,
  actor: AccessActor,
  number: number,
) {
  return scopedRead(db, tenant, actor, "instance", (trx) =>
    exportSnapshot(trx, tenant, number),
  );
}
async function exportSnapshot(
  trx: Kysely<Database>,
  tenant: string,
  number: number,
) {
  const [header] = await versionList(trx, tenant, number);
  if (!header) return;
  const entities = await versionEntities(
    trx,
    number,
    await ruleBaseIntervals(trx),
  )
    .orderBy(sql`id collate "C"`)
    .orderBy("kind")
    .execute();
  const translation = await trx
    .selectFrom("version_translation")
    .select(["nsgs", "internal_address_space"])
    .where("version", "=", number)
    .executeTakeFirst();
  const { rows } = await sql<{ id: string; value: unknown }>`
      select id,value from version_fact where kind='setting'
      and id = any(${Object.keys(versionSettingsSchema.shape)}::text[])
      and first_version <= ${number} and (end_version is null or end_version > ${number})`.execute(
    trx,
  );
  const instanceSettings = recordedSettings.parse({
    ...(translation?.internal_address_space && {
      internalAddressSpace: translation.internal_address_space,
    }),
    ...Object.fromEntries(rows.map(({ id, value }) => [id, value])),
  });
  const { rows: environmentFacts } = await sql<{
    kind: string;
    id: string;
    value: unknown;
  }>`
        select kind,id,value from version_fact where kind in ('environmentSetting','environmentSettingsRecorded')
        and first_version <= ${number} and (end_version is null or end_version > ${number}) order by id`.execute(
    trx,
  );
  const { number: version, engineVersion: engine } = header;
  return {
    format: 1,
    version,
    engine,
    commit:
      header.setId === null
        ? null
        : {
            committedAt: header.committedAt,
            description: header.description,
            ticket: header.ticket,
            actor: header.actor,
            actorId: header.actorId,
            setId: header.setId,
            revision: header.revision,
          },
    rules: entities
      .filter((row) => row.kind === "rule")
      .map((row) => row.value),
    folders: entities
      .filter((row) => row.kind === "folder")
      .map((row) => row.value)
      .sort((a, b) => a.position - b.position),
    placements: entities
      .filter((row) => row.kind === "placement")
      .map(({ id, value }) => ({
        ruleId: id,
        position: value.position,
        folderId: value.folderId ?? null,
      }))
      .sort((a, b) => a.position - b.position),
    objects: entities
      .filter(
        (row) =>
          row.kind === "address" ||
          row.kind === "service" ||
          row.kind === "serviceGroup",
      )
      .map((row) => row.value),
    zones: entities
      .filter((row) => row.kind === "zone")
      .map((row) => row.value),
    instanceSettings,
    ...(environmentFacts.length && {
      environmentSettings: environmentFacts
        .filter((f) => f.kind === "environmentSetting")
        .map((f) => recordedEnvironment.parse(f.value)),
    }),
    generatedNsgs: translation?.nsgs ?? null,
  };
}
