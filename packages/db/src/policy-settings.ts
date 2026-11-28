import { hasRole } from "@nsgfw/model/access";
import { committedZonePath, scopeNodes } from "./access.js";
import { isDeepStrictEqual } from "node:util";
import {
  defaultInternalAddressSpace,
  ruleBaseSchema,
  zoneSettingsSchema,
  zoneSchema,
  type Zone,
  type AuditEvent,
} from "@nsgfw/model";
import { extraPrefixWarnings } from "@nsgfw/engine";
import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";
import type { CoverageAccess } from "./coverage-access.js";
import { versionEntities } from "./version-values.js";
import { replayZones, zoneOperations } from "./zone-onboarding.js";
import { zoneScopes } from "./audit-log.js";

const internalAddressSpaceSchema =
  ruleBaseSchema.shape.internalAddressSpace.unwrap();

export type PolicySettingsRequest = (
  | {
      verb: "zoneSettings";
      id: string;
    }
  | { verb: "internalSpace"; id?: never }
) &
  ({ token: string; value: unknown } | { token?: never; value?: never });

export async function policySettings(
  db: Kysely<Database>,
  access: CoverageAccess,
  tenant: string,
  version: number,
  setId: string | undefined,
  request: PolicySettingsRequest,
  append: (
    edit: { zone: Zone } | { prefixes: string[] },
    audit: Pick<AuditEvent, "subject" | "scopes">,
  ) => Promise<void>,
) {
  const write = "token" in request;
  const internal = request.verb === "internalSpace";
  if (
    internal &&
    !hasRole(access.grants, write ? "editor" : "viewer", ["instance"])
  )
    return { status: 403 } as const;
  async function hasConflict(kind: "zone" | "setting", id: string) {
    if (!setId) return false;
    const conflict =
      await sql`select 1 from rebase_conflict where set_id=${setId}
      and kind=${kind} and entity_id=${id} and resolved_revision is null limit 1`.execute(
        db,
      );
    return conflict.rows.length > 0;
  }
  const conflict = {
    status: 409,
    body: { reason: "unresolvedConflicts" },
  } as const;
  if (internal) {
    if (write && (await hasConflict("setting", "internalAddressSpace")))
      return conflict;
    const facts = await db
      .selectFrom("version_translation")
      .select("internal_address_space")
      .where("version", "=", version)
      .executeTakeFirst();
    const committed = facts?.internal_address_space ?? [
      ...defaultInternalAddressSpace,
    ];
    const latest = setId
      ? await db
          .selectFrom("internal_space_operation")
          .select("prefixes")
          .where("set_id", "=", setId)
          .orderBy("revision", "desc")
          .executeTakeFirst()
      : undefined;
    let value = latest?.prefixes ?? committed;
    if (write) {
      const parsed = internalAddressSpaceSchema.safeParse(request.value);
      if (!parsed.success)
        return { status: 422, body: { reason: "invalidPrefix" } } as const;
      if (!isDeepStrictEqual(parsed.data, value)) {
        value = parsed.data;
        await append(
          { prefixes: parsed.data },
          { subject: "Internal address space", scopes: ["instance"] },
        );
      }
    }
    return {
      status: 200,
      body: { committed, value, staged: !isDeepStrictEqual(committed, value) },
    } as const;
  }

  const rows = await versionEntities(db, version)
    .where("kind", "=", "zone")
    .execute();
  const committedZones = rows.flatMap((r) =>
    r.kind === "zone" ? [r.value] : [],
  );
  const operations = setId ? await zoneOperations(db, setId) : [];
  const environments = new Set(
    (
      await db
        .selectFrom("environment")
        .select("id")
        .where("tenant_id", "=", tenant)
        .execute()
    ).map((e) => e.id),
  );
  const visible = (z: Zone) =>
    environments.has(z.environmentId) && access.canReadZone(z);
  const committed = committedZones.find(
    (z) => z.id === request.id && visible(z),
  );
  const readable = replayZones(committedZones, operations).filter(visible);
  const zone = readable.find((z) => z.id === request.id);
  if (!zone || !committed) return { status: 404 } as const;
  if (write) {
    const nodes = await scopeNodes(db, tenant);
    if (!hasRole(access.grants, "editor", committedZonePath(nodes, committed)))
      return { status: 403 } as const;
    if (await hasConflict("zone", zone.id)) return conflict;
  }
  const facts = await db
    .selectFrom("version_translation")
    .select("inventory")
    .where("version", "=", version)
    .executeTakeFirst();
  const subnets = new Map(
    facts?.inventory.subnets?.map((s) => [s.id.toLowerCase(), s.prefixes]),
  );
  for (const op of operations) {
    if (op.pins.subnet)
      subnets.set(op.pins.subnet.id.toLowerCase(), op.pins.subnet.prefixes);
  }
  const withPinnedSubnet = (z: Zone) => ({
    ...z,
    prefixes: [...(subnets.get(z.subnetId.toLowerCase()) ?? z.prefixes)],
  });
  // Earlier Versions may omit the posture that the model supplies by default.
  const effective = (z: Zone) => zoneSettingsSchema.parse(z.settings);
  const committedSettings = effective(committed);
  let value = effective(zone);
  if (write) {
    const next = { ...zone, settings: request.value };
    const parsed = zoneSchema.safeParse(next);
    const pinned = parsed.success
      ? zoneSchema.safeParse(withPinnedSubnet(parsed.data))
      : parsed;
    if (!parsed.success || !pinned.success) {
      const issues = !parsed.success
        ? parsed.error.issues
        : pinned.error?.issues;
      const inSubnet = issues?.some(
        (i) =>
          i.code === "custom" && i.params?.modelCode === "extraPrefixInSubnet",
      );
      return {
        status: 422,
        body: { reason: inSubnet ? "extraPrefixInSubnet" : "invalidSettings" },
      } as const;
    }
    if (!isDeepStrictEqual(value, parsed.data.settings)) {
      await append(
        { zone: parsed.data },
        {
          subject: zone.name + " [" + zone.id + "]",
          scopes: zoneScopes([zone]),
        },
      );
      value = parsed.data.settings;
    }
  }
  return {
    status: 200,
    body: {
      committed: committedSettings,
      staged: !isDeepStrictEqual(committedSettings, value),
      value,
      warnings: extraPrefixWarnings(
        { ...zone, settings: value },
        readable.map(withPinnedSubnet),
      ),
    },
  } as const;
}
