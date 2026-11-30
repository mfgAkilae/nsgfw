import { canReuseRetiredNsg, retiredZones } from "./retired-zones.js";
import { publicationLock } from "./deployment-plan.js";
import { uncoveredForgottenZones } from "./inventory-flags.js";
import { pollFacts } from "./inventory-delta.js";
import { reconcileInventory } from "./inventory-adopt.js";
import { memberEvidenceCandidates } from "./member-adopt.js";
import { lockAccess, scopeNodes, committedZonePath } from "./access.js";
import { auditTransaction, type AuditEvent } from "./audit-log.js";
import { sql, type JSONColumnType, type Kysely } from "kysely";
import type {
  ArmMemberEvidence,
  InventoryState,
  NetworkObservation,
  ZoneOverview,
} from "@nsgfw/model/inventory";
import type { Database } from "./index.js";
import { hasRole } from "@nsgfw/model/access";
import type { CoverageAccess } from "./coverage-access.js";
import { versionEntities } from "./version-values.js";

export interface InventoryTables {
  network_observation: {
    environment_id: string;
    attempted_at: Date;
    next_read_at: Date;
    complete: boolean;
    observed_at: Date | null;
    snapshot: JSONColumnType<
      NetworkObservation | null,
      string | null,
      string | null
    >;
  };
}
// A committed Environment with no observation is itself a durable onboarding request.
// This also picks up Environments created before the inventory migration.
export function dueNetworkReads(db: Kysely<Database>) {
  return db
    .selectFrom("environment")
    .leftJoin("network_observation", "environment_id", "environment.id")
    .select(["environment.id", "tenant_id"])
    .where((eb) =>
      eb.or([
        eb("next_read_at", "is", null),
        eb("next_read_at", "<=", sql<Date>`now()`),
        // A previous replica can finish a legacy read after the migration's initial sweep.
        sql<boolean>`complete and not (snapshot ? 'naming')`,
      ]),
    )
    .orderBy("next_read_at", (ob) => ob.asc().nullsFirst())
    .orderBy("environment.id")
    .execute();
}

export async function saveNetworkRead(
  db: Kysely<Database>,
  envId: string,
  revision: number,
  snapshot: NetworkObservation | null,
  /** Probes with ARM GETs which of the given members and ASGs Azure deleted,
   * and which ASGs the network interfaces hold. */
  memberEvidence?: (ids: string[]) => Promise<ArmMemberEvidence>,
) {
  const evidence =
    snapshot && memberEvidence
      ? await memberEvidence(
          await memberEvidenceCandidates(
            db,
            envId,
            snapshot,
            await subscriptionMembers(db, envId),
          ),
        )
      : undefined;
  return auditTransaction(db, async (trx, record) => {
    await lockAccess(trx);
    await publicationLock.execute(trx);
    const env = await storeNetworkRead(trx, envId, revision, snapshot, record);
    if (!env) return;
    if (!snapshot || env.inventory !== "verified") {
      await sql`update inventory_poll set available=false where environment_id=${envId} and available`.execute(
        trx,
      );
      return;
    }
    await reconcileInventory(
      trx,
      env.tenant_id,
      envId,
      revision,
      pollFacts(snapshot, await subscriptionMembers(trx, envId), evidence),
      record,
    );
  });
}
async function subscriptionMembers(db: Kysely<Database>, envId: string) {
  const members = await db
    .selectFrom("environment_member")
    .select("resource")
    .where("environment_id", "=", envId)
    .where("resource", "like", "/subscriptions/%")
    .execute();
  return members.map((m) => m.resource.slice("/subscriptions/".length));
}
export async function storeNetworkRead(
  trx: Kysely<Database>,
  envId: string,
  revision: number,
  snapshot: NetworkObservation | null,
  record: (event: AuditEvent) => void,
) {
  const env = await trx
    .selectFrom("environment")
    .select(["revision", "tenant_id", "name", "inventory"])
    .where("id", "=", envId)
    .forUpdate()
    .executeTakeFirst();
  if (!env || env.revision !== revision) return; // Membership changed during I/O. The next sweep retries.
  const now = sql<Date>`clock_timestamp()`;
  const attempt = {
    attempted_at: now,
    complete: snapshot !== null,
    next_read_at: snapshot
      ? sql<Date>`now() + interval '24 hours'`
      : sql<Date>`now() + interval '5 minutes'`,
  };
  const observed = snapshot
    ? { snapshot: JSON.stringify(snapshot), observed_at: now }
    : {};
  const previous = await trx
    .selectFrom("network_observation")
    .select([
      "complete",
      sql<boolean>`snapshot is distinct from ${observed.snapshot ?? null}::jsonb`.as(
        "changed",
      ),
    ])
    .where("environment_id", "=", envId)
    .executeTakeFirst();
  if (
    !previous ||
    previous.complete !== (snapshot !== null) ||
    (snapshot && previous.changed)
  ) {
    record({
      tenantId: env.tenant_id,
      actorId: "nsgfw",
      actor: "nsgfw",
      kind: "automatic",
      action: "observeNetwork",
      subject: env.name + " [" + envId + "]",
      reason: "Network inventory observation changed",
      result: snapshot ? "complete" : "incomplete",
      scopes: ["environment:" + envId],
    });
  }
  await trx
    .insertInto("network_observation")
    .values({ environment_id: envId, ...attempt, ...observed })
    .onConflict((c) =>
      c.column("environment_id").doUpdateSet({ ...attempt, ...observed }),
    )
    .execute();
  return env;
}

function inventoryRows(db: Kysely<Database>, tenantId: string) {
  return db
    .selectFrom("environment")
    .leftJoin("network_observation", "environment_id", "environment.id")
    .where("tenant_id", "=", tenantId)
    .select([
      "environment.id",
      "environment.name",
      "complete",
      "observed_at",
      "attempted_at",
      "snapshot",
    ])
    .orderBy("name")
    .orderBy("environment.id");
}
function state(row: {
  id: string;
  name: string;
  complete: boolean | null;
  observed_at: Date | null;
  attempted_at: Date | null;
}): InventoryState {
  return {
    environmentId: row.id,
    environmentName: row.name,
    status:
      row.complete === null
        ? "pending"
        : row.complete
          ? "complete"
          : "incomplete",
    observedAt: row.observed_at?.toISOString() ?? null,
    attemptedAt: row.attempted_at?.toISOString() ?? null,
  };
}
export async function observedNetwork(
  db: Kysely<Database>,
  tenantId: string,
  environmentId: string,
  access: CoverageAccess,
) {
  const row = await inventoryRows(db, tenantId)
    .where("environment.id", "=", environmentId)
    .executeTakeFirst();
  if (!row) return;
  if (!row.snapshot || access.instance)
    return { ...state(row), snapshot: row.snapshot };
  const zones = await inventoryZones(db, tenantId, access);
  const forgotten = await uncoveredForgottenZones(db, tenantId);
  return {
    ...state(row),
    snapshot: readableObservation(
      row.snapshot,
      zones,
      environmentId,
      access,
      forgotten,
    ),
  };
}

function readableObservation(
  snapshot: NetworkObservation,
  zones: Awaited<ReturnType<typeof inventoryZones>>,
  environmentId: string,
  access: CoverageAccess,
  forgotten: Awaited<ReturnType<typeof uncoveredForgottenZones>>,
): NetworkObservation {
  const restricted = [
    ...zones.filter((z) => !z.readable).map(({ value }) => value),
    ...forgotten.filter((zone) => zone.environmentId === environmentId),
  ];
  const hidden = new Set(restricted.map((z) => z.subnetId.toLowerCase()));
  const hiddenNsgs = new Set(
    restricted.map((z) => z.managedNsgId.toLowerCase()),
  );
  const hiddenVnets = new Set(restricted.map((z) => z.vnetId.toLowerCase()));
  for (const subnet of snapshot.subnets)
    if (hidden.has(subnet.id.toLowerCase()) && subnet.nsgId)
      hiddenNsgs.add(subnet.nsgId.toLowerCase());
  const subnets = snapshot.subnets.filter((s) => {
    if (s.nsgId && hiddenNsgs.has(s.nsgId.toLowerCase()))
      hidden.add(s.id.toLowerCase());
    if (hidden.has(s.id.toLowerCase())) return false;
    hiddenVnets.delete(s.vnetId.toLowerCase());
    return true;
  });
  return {
    ...(snapshot.nsgs && {
      nsgs: snapshot.nsgs.filter(
        (n) =>
          n.subnetIds.length > 0 &&
          !hiddenNsgs.has(n.id.toLowerCase()) &&
          n.subnetIds.every((id) => {
            const subnet = subnets.find(
              (s) => s.id.toLowerCase() === id.toLowerCase(),
            );
            const zone = zones.find(
              (z) => z.value.subnetId.toLowerCase() === id.toLowerCase(),
            );
            return (
              subnet &&
              access.canReadZone(
                zone?.value ?? {
                  id: "",
                  environmentId,
                  vnetId: subnet.vnetId,
                },
              )
            );
          }),
      ),
    }),
    // The scoped inventory response excludes the catalog, whose membership can
    // disclose interfaces and addresses in unreadable Zones.
    subnets,
    vnets: snapshot.vnets.filter((v) => !hiddenVnets.has(v.id.toLowerCase())),
    networkInterfaces: snapshot.networkInterfaces.filter(
      (nic) =>
        !nic.ipConfigurations.some((c) => hidden.has(c.subnetId.toLowerCase())),
    ),
    privateEndpoints: snapshot.privateEndpoints.filter(
      (pe) => !hidden.has(pe.subnetId.toLowerCase()),
    ),
    privateEndpointSubnetIds: snapshot.privateEndpointSubnetIds.filter(
      (id) => !hidden.has(id.toLowerCase()),
    ),
    ...(snapshot.naming && {
      naming: {
        resourceGroups: snapshot.naming.resourceGroups,
        subscriptions: snapshot.naming.subscriptions,
        nsgIds: snapshot.naming.nsgIds.filter(
          (id) => !hiddenNsgs.has(id.toLowerCase()),
        ),
      },
    }),
  };
}
async function inventoryZones(
  db: Kysely<Database>,
  tenantId: string,
  access: CoverageAccess,
) {
  const head = await db
    .selectFrom("rule_base_version")
    .select("number")
    .orderBy("number", "desc")
    .executeTakeFirstOrThrow();
  const zones = await versionEntities(db, head.number)
    .where("kind", "=", "zone")
    .execute();
  const managed = [
    ...zones.flatMap((row) =>
      row.kind === "zone" ? [{ value: row.value, retired: false }] : [],
    ),
    ...(await retiredZones(db, tenantId, head.number)).map((value) => ({
      value,
      retired: true,
    })),
  ];
  const nodes = await scopeNodes(db, tenantId);
  return managed.map(({ value, retired }) => {
    const path = committedZonePath(nodes, value, retired);
    return {
      value,
      retired,
      readable: retired
        ? hasRole(access.grants, "viewer", path)
        : access.canReadZone(value),
      editable: hasRole(access.grants, "editor", path),
    };
  });
}
// Match observed ARM IDs case-insensitively. Reserve unreadable managed subnets
// too, so they cannot reappear as onboarding candidates.
function overviewSubnets(
  snapshot: NetworkObservation | null,
  environmentId: string,
  zones: Awaited<ReturnType<typeof inventoryZones>>,
  access: CoverageAccess,
  canSeeCandidates: boolean,
  ownSubnets: ReadonlySet<string>,
  forgotten: Awaited<ReturnType<typeof uncoveredForgottenZones>>,
): ZoneOverview["subnets"] {
  const visible = snapshot
    ? readableObservation(snapshot, zones, environmentId, access, forgotten)
        .subnets
    : [];
  const annotated = visible.map((subnet) =>
    ownSubnets.has(subnet.id.toLowerCase()) &&
    !subnet.reasons.some((reason) => reason.code === "toolSubnet")
      ? {
          ...subnet,
          reasons: [
            ...subnet.reasons,
            { code: "toolSubnet" as const, evidence: subnet.id },
          ],
        }
      : subnet,
  );
  const remaining = new Map(annotated.map((s) => [s.id.toLowerCase(), s]));
  const result: ZoneOverview["subnets"] = [];
  for (const { value, readable, retired, editable } of zones) {
    if (value.environmentId !== environmentId) continue;
    const key = value.subnetId.toLowerCase();
    const subnet = remaining.get(key);
    remaining.delete(key);
    if (!readable) continue;
    const summary = subnet ?? {
      id: value.subnetId,
      name: value.subnetId.split("/").at(-1) ?? value.subnetId,
      vnetId: value.vnetId,
      prefixes: value.prefixes,
      reasons: [],
    };
    if (retired)
      result.push({
        ...summary,
        classification: "retired",
        zoneId: null,
        zoneName: null,
        managedNsgId: value.managedNsgId,
        canOnboard:
          editable &&
          !!subnet &&
          !subnet.reasons.length &&
          !!snapshot &&
          canReuseRetiredNsg(value, subnet, snapshot),
      });
    else
      result.push({
        ...summary,
        classification: "zone",
        zoneId: value.id,
        zoneName: value.name,
        ...(editable && { canRemove: true }),
      });
  }
  if (canSeeCandidates) {
    for (const s of remaining.values())
      result.push({
        ...s,
        classification: s.reasons.length ? "notOnboardable" : "notZone",
        zoneId: null,
        zoneName: null,
      });
  }
  return result;
}

export async function zoneOverview(
  db: Kysely<Database>,
  tenantId: string,
  access: CoverageAccess,
  ownSubnets: readonly string[] = [],
): Promise<ZoneOverview[]> {
  const rows = await inventoryRows(db, tenantId).execute();
  const zones = await inventoryZones(db, tenantId, access);
  const forgotten = await uncoveredForgottenZones(db, tenantId);
  const excluded = new Set(ownSubnets.map((id) => id.toLowerCase()));
  const flags = (
    await sql<{
      zone: string;
      reason: "subscriptionLeft" | "subnetDeleted";
    }>`select zone,reason from inventory_zone_flag where tenant_id=${tenantId}`.execute(
      db,
    )
  ).rows;
  const candidates = hasRole(access.grants, "editor");
  return rows.flatMap((row) => {
    const subnets = overviewSubnets(
      row.snapshot,
      row.id,
      zones,
      access,
      candidates,
      excluded,
      forgotten,
    );
    for (const subnet of subnets)
      if (subnet.classification === "zone") {
        const flag = flags.find((f) => f.zone === subnet.zoneId);
        if (flag) subnet.inventoryFlag = flag.reason;
      }
    return subnets.length ||
      access.instance ||
      hasRole(access.grants, "viewer", ["environment:" + row.id])
      ? [{ ...state(row), subnets }]
      : [];
  });
}
