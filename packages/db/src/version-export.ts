import { sql, type Kysely } from "kysely";
import { versionSettingsSchema } from "@nsgfw/model";
import type { Database } from "./index.js";
import { versionEntities } from "./version-values.js";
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
    .execute(async (trx) => {
      const [header] = await versionList(trx, tenant, number);
      if (!header) return;
      const entities = await versionEntities(trx, number)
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
      const {
        number: version,
        engineVersion,
        setId,
        revision,
        actorId,
        actor,
        committedAt,
        description,
        ticket,
      } = header;
      return {
        format: 1,
        version,
        engine: engineVersion,
        commit:
          setId === null
            ? null
            : {
                setId,
                revision,
                actorId,
                actor,
                committedAt,
                description,
                ticket,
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
        generatedNsgs: translation?.nsgs ?? null,
      };
    });
}
