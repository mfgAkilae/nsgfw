import { isDeepStrictEqual } from "node:util";
import type { AccessGrant } from "@nsgfw/model/access";
import type { DriftDifference } from "@nsgfw/model/deployments";
import { createHash } from "node:crypto";
import { armDifferences, armMatches } from "@nsgfw/azure";
import {
  driftReport,
  deployedBaseline,
  environmentCatalog,
  pendingHandoverMarkers,
  readableMember,
  type openDatabase,
} from "@nsgfw/db";
import { withCurrentMarker } from "./recovery-handover.js";
import { sql } from "kysely";
import type { ArmBaseline } from "@nsgfw/model/environments";

export interface RecoveryDifference {
  environmentId: string;
  /** Every network interface that a membership Overwrite writes. */
  overwrites?: string[];
  flowPreview?: NonNullable<
    import("@nsgfw/model/deployments").DriftReport["resources"][number]["flowPreview"]
  >;
  environmentName: string;
  deploymentMode: "ARM" | "Terraform";
  resourceId: string;
  group: "changed" | "unknown" | "missing";
  revision: string;
  database: ArmBaseline | null;
  azure: Record<string, unknown> | null;
  resolved: boolean;
  /** Terraform: the admin confirmed that the next apply overwrites it. */
  confirmed: boolean;
  /** Every difference of it is in an Adopt Change set or an onboarding. */
  adopted: boolean;
  present: boolean;
  handoverPending: boolean;
  preparedFields?: string[];
  lostRules: boolean;
  lostRuleFields: string[];
  zoneId: string | null;
  selection: { checkedAt: string; differences: DriftDifference[] } | null;
}
export async function recoveryDifferences(
  db: ReturnType<typeof openDatabase>,
  tenant: string,
  grants: AccessGrant[],
  observe: (subscriptions: string[]) => Promise<Record<string, unknown>[]>,
) {
  const {
    rows: [epoch],
  } = await sql<{
    since: string;
    started: string;
  }>`select since::text,clock_timestamp()::text started from instance_recovery where since is not null`.execute(
    db,
  );
  if (!epoch) throw Error("Recovery ended");
  const report = await driftReport(db, tenant, grants);
  const environments = await environmentCatalog(db, tenant);
  const instance = await db
    .selectFrom("nsgfw_instance")
    .select("id")
    .executeTakeFirstOrThrow();
  const ruleIds = await db
    .selectFrom("rule_base_value")
    .select("id")
    .where("kind", "=", "rule")
    .where("end_version", "is", null)
    .execute();
  const components = new Set(
    ruleIds.map((r) => r.id.replace(/[A-Z_]/g, (c) => "_" + c.toLowerCase())),
  );
  const markers = await pendingHandoverMarkers(db, tenant);
  const differences: RecoveryDifference[] = [];
  for (const { environment: e } of environments) {
    if (e.check.inventory !== "verified")
      throw Error("Environment inventory is incomplete");
    const known = await sql<{
      resource_id: string;
      baseline: Parameters<typeof deployedBaseline>[0];
      value: Parameters<typeof deployedBaseline>[1];
    }>`select resource_id,arm_state baseline,value from deployed_state where environment_id=${e.id} and kind='nsg' and coalesce(value->>'managed','true')<>'false'
      union all select resource_id,arm_state,null from deployed_member m where environment_id=${e.id} and kind='asg' and ${readableMember("m")}`.execute(
      db,
    );
    const {
      rows: [handover],
    } = await sql<{
      previous: string[];
    }>`select previous_instances previous from recovery_handover where environment_id=${e.id} and confirmed_at is null`.execute(
      db,
    );
    const zones = await sql<{
      id: string;
      resource: string;
    }>`select id,lower(value->>'managedNsgId') resource from rule_base_value where kind='zone' and end_version is null and value->>'environmentId'=${e.id}`.execute(
      db,
    );
    const expected = new Map(
      known.rows.map((row) => [row.resource_id.toLowerCase(), row]),
    );
    const live = new Map(
      (await observe(e.subscriptionIds)).map((row) => [
        String(row.id).toLowerCase(),
        withCurrentMarker(markers, String(row.id), row),
      ]),
    );
    const { rows: decisions } = await sql<{
      revision: string;
      confirmed: boolean;
    }>`select revision,confirmed from recovery_difference_decision
      where environment_id=${e.id} and recovery_since=(select since from instance_recovery)`.execute(
      db,
    );
    const prepared = await sql<{
      resource: string;
      difference: DriftDifference;
    }>`select f.resource_id resource,f.difference from recovery_adopted_field f join change_set s on s.id=f.set_id
      where f.environment_id=${e.id} and f.recovery_since=${epoch.since}::timestamptz and not s.discarded`.execute(
      db,
    );
    const onboarding = await sql<{
      resource: string;
      verb: string;
      revision: string | null;
    }>`select lower(coalesce(o.pins#>>'{recoveryImport,resourceId}',o.value->>'managedNsgId')) resource,o.verb,o.pins#>>'{recoveryImport,revision}' revision from zone_operation o
      join change_set s on s.id=o.set_id where s.tenant_id=${tenant} and not s.discarded and o.value->>'environmentId'=${e.id}
      and (o.verb<>'onboard' or (o.pins#>>'{recoveryImport,since}')::timestamptz=date_trunc('milliseconds',${epoch.since}::timestamptz))
      and exists(select from audit_entry a where a."setId"=s.id and a.timestamp>=${epoch.since}::timestamptz)`.execute(
      db,
    );
    const resolved = new Set(decisions.map((d) => d.revision));
    const confirmed = new Set(
      decisions.filter((d) => d.confirmed).map((d) => d.revision),
    );
    for (const resourceId of new Set([...expected.keys(), ...live.keys()])) {
      const row = expected.get(resourceId);
      const database = row ? deployedBaseline(row.baseline, row.value) : null,
        azure = live.get(resourceId) ?? null;
      if (
        !row &&
        !Object.entries(azure?.tags ?? {}).some(
          ([k, v]) =>
            k.toLowerCase() === "nsgfw-managed-by" &&
            (v === instance.id ||
              (handover &&
                typeof v === "string" &&
                handover.previous.includes(v))),
        )
      )
        continue;
      if (row && azure && database && armMatches(azure, database)) continue;
      const group = !row ? "unknown" : !azure ? "missing" : "changed";
      const revision = createHash("sha256")
        .update(JSON.stringify([e.id, resourceId, database, azure]))
        .digest("hex");
      const rules =
        (
          azure?.properties as
            { securityRules?: { name: string }[] } | undefined
        )?.securityRules ?? [];
      const item = report.resources.find(
        (r) => r.environmentId === e.id && r.resourceId === resourceId,
      );
      const selection =
        item?.canResolve &&
        !report.unavailable.some((r) => r.environmentId === e.id) &&
        database &&
        isDeepStrictEqual(item.differences, armDifferences(azure, database))
          ? { checkedAt: item.checkedAt, differences: item.differences }
          : null;
      const fields = new Set([
        ...rules.map((r) => "securityRules/" + r.name.toLowerCase()),
        ...(selection?.differences.map((d) => d.field) ?? []),
      ]);
      const lostRuleFields = [...fields].filter((field) => {
        const match =
          /^securityRules\/nsgfw-r(.+)-(?:in|out)-[a-f0-9]{8}$/i.exec(field);
        return match?.[1] !== undefined && !components.has(match[1]);
      });
      const preparedFields =
        selection?.differences
          .filter((d) =>
            prepared.rows.some(
              (p) =>
                p.resource === resourceId && isDeepStrictEqual(p.difference, d),
            ),
          )
          .map((d) => d.field) ?? [];
      const adopted =
        (!!selection &&
          preparedFields.length === selection.differences.length) ||
        onboarding.rows.some(
          (o) =>
            o.resource === resourceId &&
            ((group === "unknown" &&
              o.verb === "onboard" &&
              o.revision === revision) ||
              (group === "missing" && o.verb === "remove")),
        );
      differences.push({
        ...(selection &&
          item?.flowPreview && { flowPreview: item.flowPreview }),
        selection,
        preparedFields,
        present: true,
        lostRules: !!lostRuleFields.length,
        lostRuleFields,
        handoverPending: !!handover,
        zoneId: zones.rows.find((z) => z.resource === resourceId)?.id ?? null,
        environmentId: e.id,
        environmentName: e.name,
        deploymentMode: e.deploymentMode,
        resourceId,
        group,
        revision,
        database,
        azure,
        resolved: resolved.has(revision) || adopted,
        confirmed: confirmed.has(revision),
        adopted,
      });
    }
    // Membership is a write to a network interface; Recovery shows its Drift
    // and offers the same member-step Overwrite (ADR 0024).
    for (const entry of report.resources.filter(
      (r) => r.environmentId === e.id && r.kind === "nic",
    )) {
      const revision = createHash("sha256")
        .update(JSON.stringify([e.id, entry.resourceId, entry.differences]))
        .digest("hex");
      const asgs = (side: "deployed" | "azure") =>
        entry.differences.flatMap((d) =>
          d.field.startsWith("applicationSecurityGroups/") &&
          JSON.parse(d[side]) !== false
            ? [d.field.slice("applicationSecurityGroups/".length)]
            : [],
        );
      differences.push({
        environmentId: e.id,
        environmentName: e.name,
        // Membership Drift exists only in ARM Environments (ADR 0022).
        deploymentMode: e.deploymentMode,
        confirmed: confirmed.has(revision),
        adopted: false,
        resourceId: entry.resourceId,
        revision,
        group: "changed",
        ...(entry.overwrites && { overwrites: entry.overwrites }),
        ...(entry.flowPreview && { flowPreview: entry.flowPreview }),
        database: { kind: "nic", asgs: asgs("deployed"), managed: [] },
        azure: { applicationSecurityGroups: asgs("azure") },
        zoneId: null,
        present: true,
        handoverPending: !!handover,
        lostRules: false,
        lostRuleFields: [],
        resolved: resolved.has(revision),
        selection:
          entry.canResolve &&
          !report.unavailable.some((r) => r.environmentId === e.id)
            ? { checkedAt: entry.checkedAt, differences: entry.differences }
            : null,
      });
    }
    for (const entry of report.resources.filter(
      (r) => r.environmentId === e.id && r.kind === "subnet",
    )) {
      const association = entry.differences.find(
        (d) => d.field === "networkSecurityGroup",
      );
      if (!association) continue;
      const resourceId = entry.resourceId;
      const revision = createHash("sha256")
        .update(JSON.stringify([e.id, resourceId, entry.differences]))
        .digest("hex");
      const dbId: unknown = JSON.parse(association.deployed),
        azureId: unknown = JSON.parse(association.azure);
      if (
        (dbId !== null && typeof dbId !== "string") ||
        (azureId !== null && typeof azureId !== "string")
      )
        throw Error("Invalid subnet checkpoint");
      differences.push({
        environmentId: e.id,
        environmentName: e.name,
        deploymentMode: e.deploymentMode,
        resourceId,
        revision,
        group: "changed",
        ...(entry.flowPreview && { flowPreview: entry.flowPreview }),
        database: { kind: "subnet", nsgId: dbId },
        azure: { networkSecurityGroup: azureId },
        zoneId: null,
        present: true,
        handoverPending: !!handover,
        lostRules: false,
        lostRuleFields: [],
        resolved: resolved.has(revision),
        confirmed: confirmed.has(revision),
        adopted: false,
        selection:
          entry.canResolve &&
          !report.unavailable.some((r) => r.environmentId === e.id)
            ? { checkedAt: entry.checkedAt, differences: entry.differences }
            : null,
      });
    }
  }
  return db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(1314080582,195)`.execute(trx);
    const valid =
      await sql`select from instance_recovery,nsgfw_instance where since=${epoch.since}::timestamptz and id=${instance.id} for share of instance_recovery`.execute(
        trx,
      );
    if (!valid.rows.length) throw Error("Recovery changed during observation");
    const {
      rows: [previous],
    } = await sql<{
      differences: RecoveryDifference[];
      newer: boolean;
    }>`select differences,observed_at>${epoch.started}::timestamptz newer from recovery_difference_snapshot where recovery_since=${epoch.since}::timestamptz`.execute(
      trx,
    );
    if (previous?.newer) return previous.differences;
    const key = (d: RecoveryDifference) => d.environmentId + "/" + d.resourceId;
    const present = new Set(differences.map(key));
    for (const d of previous?.differences ?? [])
      if (!present.has(key(d)))
        differences.push({ ...d, present: false, resolved: true });
    await sql`insert into recovery_difference_snapshot(singleton,recovery_since,observed_at,differences)
      values(true,${epoch.since}::timestamptz,${epoch.started}::timestamptz,${JSON.stringify(differences)}::jsonb)
      on conflict(singleton) do update set recovery_since=excluded.recovery_since,observed_at=excluded.observed_at,differences=excluded.differences`.execute(
      trx,
    );
    return differences;
  });
}
