import {
  computeDraftPreview,
  translateDraft,
  versionWriteState,
  type Flow,
} from "@nsgfw/engine";
import type { ArmTarget, PolicyFinding } from "@nsgfw/model/environments";
import { hasRole } from "@nsgfw/model/access";
import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";
import {
  currentPreview,
  loadPreview,
  materializePreview,
} from "./draft-previews.js";
import { missingEditorScopes, type AccessActor } from "./access.js";
import { scopedRead } from "./coverage-access.js";
import { retiredZones } from "./retired-zones.js";
import { plannedArmTarget } from "./deployment-plan.js";

export type CheckPlannedPolicies = (
  writes: readonly {
    kind: string;
    resourceId: string;
    target: ArmTarget | null;
  }[],
) => Promise<{
  blocked: boolean;
  findings: (PolicyFinding & { resourceId: string })[];
}>;

export async function draftPolicyCheck(
  db: Kysely<Database>,
  tenant: string,
  actor: AccessActor,
  setId: string,
  revision: number,
  check: CheckPlannedPolicies,
  paths?: readonly Flow[],
) {
  const selection = await scopedRead(db, tenant, actor, "editor", (trx) =>
    currentPreview(trx, tenant, actor.id),
  );
  if (selection.status !== 200) return { status: selection.status };
  const current = selection.body;
  if (!current || current.setId !== setId) return { status: 404 };
  if (current.revision !== revision || current.summary?.status !== "ready")
    return { status: 409 };
  const source = await loadPreview(db, { set_id: setId, revision }, paths);
  if (!source) return { status: 409 };
  const draft = materializePreview(source);
  const translation = translateDraft(draft);
  const preview = computeDraftPreview(draft, translation);
  if (preview.status !== "ready") return { status: 409 };
  const { snapshot } = translation;
  const target = versionWriteState(snapshot);
  const retired = await retiredZones(db, tenant, source.baseVersion);
  const zones = new Map(
    [...retired, ...draft.baseline.zones, ...draft.candidate.zones].flatMap(
      (zone) =>
        [zone.managedNsgId, zone.subnetId].map(
          (id) => [id.toLowerCase(), zone] as const,
        ),
    ),
  );
  const previous = new Map(
    source.resources.map((r) => [r.resource_id.toLowerCase(), r]),
  );
  const scopes = async () =>
    scopedRead(db, tenant, actor, "editor", async (trx, access) => {
      const latest = await currentPreview(trx, tenant, actor.id);
      if (
        latest?.token !== current.token ||
        latest.revision !== revision ||
        latest.setId !== setId
      )
        return;
      if (
        (
          await missingEditorScopes(
            trx,
            tenant,
            access.grants,
            [
              ...new Set([
                ...preview.preview.affectedZoneIds,
                ...source.imports.map((entry) => entry.zoneId),
              ]),
            ],
            draft.candidate.zones,
          )
        ).length
      )
        return;
      const { rows } = await sql<{
        subscription: string;
        env: string;
        flush: boolean;
      }>`select s.name subscription,e.id env,e.flush_connection flush from access_scope s join environment e on e.tenant_id=s.tenant_id and s.parent='environment:'||e.id where s.tenant_id=${tenant} and s.kind='subscription' and e.inventory='verified'`.execute(
        trx,
      );
      const verified = new Map(
        rows.map((r) => [r.subscription.toLowerCase(), r]),
      );
      for (const w of preview.plan.writes) {
        const zone = zones.get(w.resourceId.toLowerCase());
        const sub = verified.get(
          w.resourceId.split("/")[2]?.toLowerCase() ?? "",
        );
        if (
          !sub ||
          (zone?.environmentId ??
            previous.get(w.resourceId.toLowerCase())?.environment_id) !==
            sub.env ||
          !(zone
            ? access.canReadZone(zone)
            : hasRole(access.grants, "viewer", [
                "instance",
                "environment:" + sub.env,
                "subscription:" + sub.subscription.toLowerCase(),
              ]))
        )
          return;
      }
      const instance = await trx
        .selectFrom("nsgfw_instance")
        .select("id")
        .executeTakeFirstOrThrow();
      const head = await trx
        .selectFrom("rule_base_version")
        .select("number")
        .orderBy("number", "desc")
        .executeTakeFirstOrThrow();
      if (head.number !== source.baseVersion) return;
      return {
        instanceId: instance.id,
        version: head.number + 1,
        verified,
        full: access.instance,
      };
    });
  const before = await scopes();
  if (before.status !== 200) return { status: 403 };
  const config = before.body;
  const writes = preview.plan.writes.map((w) => {
    const id = w.resourceId.toLowerCase();
    const zone = zones.get(id);
    const value =
      w.kind === "associateSubnet"
        ? target.subnets.find((s) => s.subnetId.toLowerCase() === id)
        : snapshot.nsgs.find((n) => n.managedNsgId.toLowerCase() === id);
    const prior = previous.get(id)?.arm_state;
    const region = snapshot.inventory.subnets?.find(
      (s) => s.id.toLowerCase() === zone?.subnetId.toLowerCase(),
    )?.region;
    return {
      kind: w.kind,
      resourceId: w.resourceId,
      target: plannedArmTarget(
        value,
        region ?? (prior?.kind === "nsg" ? prior.location : null),
        config.instanceId,
        config.version,
        config.verified.get(id.split("/")[2] ?? "")?.flush ?? false,
      ),
    };
  });
  const result = await check(writes).catch(() => null);
  const after = await scopes();
  if (after.status !== 200) return { status: 403 };
  if (
    writes.some(
      ({ resourceId, target }) =>
        target?.kind === "nsg" &&
        target.flushConnection !==
          after.body.verified.get(resourceId.split("/")[2]?.toLowerCase() ?? "")
            ?.flush,
    )
  )
    return { status: 409 };
  if (!result) return { status: 503 };
  const findings = result.findings.map((f) => {
    const nsg = snapshot.nsgs.find(
      (n) => n.managedNsgId.toLowerCase() === f.resourceId.toLowerCase(),
    );
    const rule =
      nsg &&
      [...nsg.inbound, ...nsg.outbound].find((r) => r.name === f.ruleName);
    const ruleId = rule?.origin.kind === "rule" ? rule.origin.ruleId : null;
    return after.body.full
      ? { ...f, ruleId }
      : { resourceId: f.resourceId, effect: f.effect };
  });
  const unverifiedDeletes = writes
    .filter(
      (w) =>
        !w.target &&
        !findings.some(
          (f) =>
            f.resourceId === w.resourceId &&
            f.effect.toLowerCase() === "denyaction",
        ),
    )
    .map((w) => w.resourceId);
  return {
    status: 200,
    body: {
      blocked: result.blocked,
      findings,
      ...(unverifiedDeletes.length && { unverifiedDeletes }),
    },
  };
}
