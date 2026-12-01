import {
  deployedArmCheckpoint,
  armBaseline,
  type DeployedArmCheckpoint,
} from "./deployed-arm-checkpoint.js";
import { mapObservedRule } from "./adopt-foreign-rule.js";
import { defaultInternalAddressSpace } from "@nsgfw/model";
import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely } from "kysely";
import { armSecurityRules } from "@nsgfw/engine";
import { hasRole } from "@nsgfw/model/access";
import type { Database } from "./index.js";
import { committedZonePath, scopeNodes, type AccessActor } from "./access.js";
import { withCoverage } from "./coverage-access.js";
import { recoveryStatus } from "./instance-recovery.js";
import { driftReport } from "./drift.js";
import {
  sourceRuleForDifference,
  simpleRuleEdit,
} from "./adopt-rule-difference.js";
import {
  appendRuleOperations,
  baseline,
  setCurrentRevision,
} from "./rule-edits.js";
import { editScopes } from "./edit-audit-scopes.js";
import { ruleOperation } from "./rule-operations.js";
import { zoneScopes } from "./audit-log.js";
import { publicationLock } from "./deployment-plan.js";

export interface DriftSelection {
  environmentId: string;
  resourceId: string;
  checkedAt: string;
  field: string;
  recoverySince?: string;
}

export async function adoptDrift(
  db: Kysely<Database>,
  tenant: string,
  actor: AccessActor & { name: string },
  selection: DriftSelection,
) {
  return withCoverage(
    { db, tenant, actor },
    "draft",
    async (trx, access, record) => {
      if (!hasRole(access.grants, "editor")) return 403;
      await publicationLock.execute(trx);
      const { environmentId, resourceId, checkedAt, field } = selection;
      const recovery = await recoveryStatus(trx);
      if (
        !recovery.checkComplete ||
        recovery.identityDecisionRequired ||
        (selection.recoverySince !== undefined &&
          recovery.since !== selection.recoverySince)
      )
        return 409;
      if (recovery.mode === "recovery") {
        const gate =
          await sql`select from instance_recovery where date_trunc('milliseconds',since)=${recovery.since}::timestamptz and not check_pending and not identity_pending and checked_at>now()-interval '24 hours' for share`.execute(
            trx,
          );
        if (!gate.rows.length) return 409;
      }
      const report = await driftReport(trx, tenant, access.grants);
      const item = report.resources.find(
        (r) => r.environmentId === environmentId && r.resourceId === resourceId,
      );
      if (!item) return 404;
      const change = item.differences.find((d) => d.field === field);
      if (
        !change ||
        item.checkedAt !== checkedAt ||
        report.unavailable.some((e) => e.environmentId === environmentId)
      )
        return 409;
      const { number: head } = await trx
        .selectFrom("rule_base_version")
        .select("number")
        .orderBy("number", "desc")
        .limit(1)
        .executeTakeFirstOrThrow();
      const base = await baseline(trx, head);
      if (recovery.mode === "recovery") {
        const compiled =
          /^securityRules\/nsgfw-r(.+)-(?:in|out)-[a-f0-9]{8}$/i.exec(field);
        if (
          compiled &&
          !base.rules.some(
            (rule) =>
              rule.id.replace(/[A-Z_]/g, (c) => "_" + c.toLowerCase()) ===
              compiled[1],
          )
        )
          return 422;
      }
      const zones = base.zones.filter(
        (z) =>
          z.environmentId === environmentId &&
          z.managedNsgId.toLowerCase() === resourceId,
      );
      const nodes = await scopeNodes(trx, tenant);
      if (
        !zones.length ||
        !zones.every((z) =>
          hasRole(access.grants, "editor", committedZonePath(nodes, z)),
        )
      )
        return 403;
      if (zones.length !== 1) return 422;
      const owner = { tenant_id: tenant, owner_id: actor.id };
      const active = await trx
        .selectFrom("current_change_set")
        .select("set_id")
        .where((eb) => eb.and(owner))
        .executeTakeFirst();
      if (active?.set_id) return 409;
      const state = await trx
        .selectFrom("version_translation")
        .select(["inventory", "nsgs", "internal_address_space"])
        .where("version", "=", head)
        .executeTakeFirst();
      const nsg = state?.nsgs.find(
        (n) => n.managedNsgId.toLowerCase() === resourceId,
      );
      if (!state || !nsg) return 409;
      const checkpoint = await sql<{
        state: DeployedArmCheckpoint;
      }>`select ${deployedArmCheckpoint} as state from deployed_state s where environment_id=${environmentId} and kind='nsg' and lower(resource_id)=${resourceId}
      and not exists(select from arm_resource_write where environment_id=${environmentId} and lower(resource_id)=${resourceId} and status in ('pending','inflight','uncertain'))`.execute(
        trx,
      );
      const confirmed = armBaseline(checkpoint.rows[0]?.state ?? null);
      if (
        !confirmed ||
        !("rules" in confirmed) ||
        !isDeepStrictEqual(confirmed.rules, armSecurityRules(nsg))
      )
        return 409;
      const existing = sourceRuleForDifference(
        state.nsgs,
        resourceId,
        change,
        base.rules,
      );
      const value = existing && simpleRuleEdit(existing, change);
      const [zone] = zones;
      const mapped =
        !value &&
        zone &&
        mapObservedRule(
          {
            ...base,
            internalAddressSpace: [
              ...(state.internal_address_space ?? defaultInternalAddressSpace),
            ],
          },
          state.inventory,
          zone,
          change,
          actor.id,
          existing,
        );
      const operation = value
        ? ruleOperation("edit", value)
        : mapped
          ? mapped.operation
          : undefined;
      if (!operation) return 422;
      const set = await trx
        .insertInto("change_set")
        .values({ ...owner, base_version: head })
        .returning(["id", "revision"])
        .executeTakeFirstOrThrow();
      if (mapped)
        for (const kind of ["addresses", "services"] as const)
          for (const object of mapped[kind]) {
            await trx
              .insertInto("object_operation")
              .values({
                set_id: set.id,
                author_tenant: tenant,
                author_id: actor.id,
                revision: ++set.revision,
                kind,
                verb: "create",
                object_id: object.id,
                value: JSON.stringify(object),
              })
              .execute();
          }
      await appendRuleOperations(trx, set, { tenant, ...actor }, [operation]);
      await setCurrentRevision(trx, owner, set);
      const adopted = [
        ...(mapped
          ? (["addresses", "services"] as const).flatMap((kind) =>
              mapped[kind].map((value) => ({ kind, id: value.id, value })),
            )
          : []),
        { kind: "rule", id: operation.value.id, value: operation.value },
      ];
      await sql`insert into drift_adoption(set_id,environment_id,resource_id,difference,adopted)
        values(${set.id},${environmentId},${resourceId},${JSON.stringify(change)}::jsonb,${JSON.stringify(adopted)}::jsonb)`.execute(
        trx,
      );
      if (recovery.mode === "recovery")
        await sql`insert into recovery_adopted_field(recovery_since,environment_id,resource_id,difference,set_id)
        values((select since from instance_recovery),${environmentId},${resourceId},${JSON.stringify(change)}::jsonb,${set.id})`.execute(
          trx,
        );
      record({
        tenantId: tenant,
        actorId: actor.id,
        actor: actor.name,
        kind: "changeSets",
        action: "adoptDrift",
        setId: set.id,
        subject: resourceId,
        reason: field,
        result: "success",
        scopes: [
          ...new Set([
            ...zoneScopes(zones),
            ...editScopes(
              mapped
                ? {
                    ...base,
                    addresses: [...base.addresses, ...mapped.addresses],
                  }
                : base,
              [operation.value],
              state.inventory,
            ),
          ]),
        ],
      });
      return 201;
    },
  );
}
