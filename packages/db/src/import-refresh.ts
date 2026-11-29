import { materializeFolders } from "./folder-layout.js";
import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely } from "kysely";
import type { Database } from "./index.js";
import { zoneScopes } from "./audit-log.js";
import { lockSelection } from "./change-sets.js";
import { hasRole } from "@nsgfw/model/access";
import { retiredZones } from "./retired-zones.js";
import { withCoverage } from "./coverage-access.js";
import { missingEditorScopes, type AccessActor } from "./access.js";
import {
  currentPreview,
  loadPreviewSource,
  materializePreview,
} from "./draft-previews.js";
import { appendRuleOperations, setCurrentRevision } from "./rule-edits.js";
import {
  onboardingCandidate,
  pinnedInventory,
  planOnboarding,
} from "./zone-onboarding.js";
import type { Operation } from "./rule-operations.js";
import type { ReviewedImport } from "@nsgfw/engine";

export interface ImportChoice {
  token: string;
  zoneId: string;
  choice: "reimport" | "keep";
}

export async function importObservationChanged(
  db: Kysely<Database>,
  tenant: string,
  target: import("kysely").RawBuilder<unknown>,
) {
  const changed = await sql`select 1 from change_set c
      join zone_operation z on z.set_id=c.id and z.verb='onboard' and z.pins ? 'import'
      join zone_import_snapshot s on s.set_id=z.set_id and s.nsg_id=lower(z.pins#>>'{import,nsgId}')
      join network_observation o on o.environment_id=(z.value->>'environmentId')::uuid and o.complete
      cross join lateral jsonb_array_elements(case when z.pins ? 'recoveryImport' then (select jsonb_agg(m->'snapshot') from jsonb_array_elements(o.snapshot->'managedNsgs') m where m->>'owner'=z.pins#>>'{recoveryImport,owner}' and lower(m#>>'{snapshot,id}')=z.pins#>>'{recoveryImport,resourceId}') else coalesce(o.snapshot->'nsgs','[]'::jsonb) ||
        coalesce((select jsonb_agg(m->'snapshot') from jsonb_array_elements(o.snapshot->'managedNsgs') m
          where lower(m->>'owner') <> (select lower(id::text) from nsgfw_instance)), '[]'::jsonb) end) n
      left join lateral(select p.pins from zone_pin_revision p where p.set_id=z.set_id and p.zone_id=z.zone_id order by p.revision desc limit 1) latest on true
      where c.tenant_id=${tenant} and c.id=(${target}) and lower(n->>'id')=s.nsg_id
        and (n<>coalesce(latest.pins#>'{import,sourceReview,current}',z.pins#>'{import,sourceReview,current}',s.snapshot)
          or exists(select from jsonb_array_elements(o.snapshot->'subnets') subnet
             where lower(subnet->>'id')=lower(z.value->>'subnetId') and
             subnet->'prefixes'<>coalesce(latest.pins#>'{subnet,prefixes}',z.value->'prefixes')))
        limit 1`.execute(db);
  return changed.rows.length > 0;
}

/** Reconcile one source per revision. The original capture and all later choices
 * remain immutable. A reader can always return to the evidence they reviewed. */
export async function refreshImport(
  db: Kysely<Database>,
  tenant: string,
  actor: AccessActor & { name?: string },
  choice?: ImportChoice,
  ownSubnets: readonly string[] = [],
  paths: readonly import("@nsgfw/engine").Flow[] = [],
) {
  if (!choice) {
    const target = sql`select set_id from current_change_set where tenant_id=${tenant} and owner_id=${actor.id}`;
    if (!(await importObservationChanged(db, tenant, target))) return 204;
  }
  return withCoverage(
    { db, tenant, actor },
    "existing",
    async (trx, access, record) => {
      if (!hasRole(access.grants, "editor")) return choice ? 403 : 204;
      await lockSelection(trx, { tenant, id: actor.id });
      const set = await currentPreview(trx, tenant, actor.id);
      if (!set || set.conflicts || (choice && set.token !== choice.token))
        return 409;
      const active = { id: set.setId, revision: set.revision };
      const source = await loadPreviewSource(
        trx,
        {
          set_id: active.id,
          revision: active.revision,
        },
        paths,
      );
      if (!source) return 409;
      const draft = materializePreview(source);
      for (const entry of source.imports) {
        if (choice && entry.zoneId !== choice.zoneId) continue;
        const zone = draft.candidate.zones.find((z) => z.id === entry.zoneId);
        const operation = source.zones.find((o) => o.value.id === entry.zoneId);
        if (!zone || !operation) throw new Error("Missing imported Zone");
        if (
          (
            await missingEditorScopes(
              trx,
              tenant,
              access.grants,
              [zone.id],
              [zone],
            )
          ).length
        ) {
          if (choice) return 403;
          continue;
        }
        const inventory = pinnedInventory(
          source.stored?.inventory,
          source.base.zones,
          source.zones.filter((o) => o.value.id !== zone.id).map((o) => o.pins),
        );
        const candidate = await onboardingCandidate(
          trx,
          tenant,
          zone.environmentId,
          zone.subnetId,
          inventory,
          await retiredZones(trx, tenant, source.baseVersion),
          ownSubnets,
          operation.pins.recoveryImport,
        );
        if (
          !candidate?.snapshot ||
          candidate.snapshot.id.toLowerCase() !== entry.nsgId.toLowerCase() ||
          candidate.disposition !== entry.disposition
        ) {
          if (choice) return 409;
          continue;
        }
        const current = candidate.snapshot;
        const previous = entry.sourceReview;
        const same =
          isDeepStrictEqual(current, entry.snapshot) &&
          isDeepStrictEqual(candidate.prefixes, zone.prefixes);
        if (
          choice &&
          (!same ||
            previous?.action !== "pending" ||
            set.summary?.status !== "blocked")
        )
          return 409;
        if (!choice && same) continue;
        const ids = new Set(entry.provenance.map((p) => p.ruleId));
        const edits = source.rules
          .filter((r) => ids.has(r.rule_id) && r.verb !== "create")
          .map((r) => ({ verb: r.verb, rule: r.value, author: r.author_id }));
        const action =
          choice?.choice ?? (edits.length ? "pending" : "automatic");
        const review: NonNullable<ReviewedImport["sourceReview"]> = {
          action,
          at: new Date().toISOString(),
          author: actor.id,
          previous:
            previous?.action === "pending" ? previous.previous : entry.snapshot,
          current,
          edits,
        };
        const pins = candidate.pins;
        const decision = operation.pins.import;
        if (!decision) throw new Error("Missing Import choices");
        pins.import = {
          ...decision,
          acknowledgments: [],
          sourceReview: review,
        };
        if (action === "reimport" || action === "automatic") {
          const independent = draft.candidate.rules.filter(
            (r) => !ids.has(r.id),
          );
          const base = {
            ...draft.candidate,
            rules: independent,
            zones: draft.candidate.zones.filter((z) => z.id !== zone.id),
          };
          const plan = planOnboarding(
            candidate,
            base,
            {
              environmentId: zone.environmentId,
              subnetId: zone.subnetId,
              name: zone.name,
              nsgName: zone.managedNsgId.slice(
                zone.managedNsgId.lastIndexOf("/") + 1,
              ),
              egressPosture: zone.settings.egressPosture,
              includeDns: false,
              proposalKey: "",
              importMode: entry.mode,
              preserveBehaviour: entry.preserveBehaviour,
            },
            actor.id,
            zone.id,
            pinnedInventory(inventory, base.zones, [pins]),
            draft.candidate.internalAddressSpace,
            materializeFolders(
              { rules: source.base.rules, layout: source.folderBase },
              draft.candidate.rules,
              source.rules,
              source.folders.at(-1),
            ).membership,
          );
          if (
            plan.status !== 200 ||
            !plan.pins.import ||
            plan.zone.managedNsgId.toLowerCase() !==
              zone.managedNsgId.toLowerCase()
          )
            return 409;
          pins.import = { ...plan.pins.import, sourceReview: review };
          for (const kind of ["addresses", "services"] as const) {
            for (const value of plan[kind])
              await trx
                .insertInto("object_operation")
                .values({
                  set_id: active.id,
                  revision: ++active.revision,
                  author_id: actor.id,
                  author_tenant: tenant,
                  verb: "create",
                  object_id: value.id,
                  kind,
                  value: JSON.stringify(value),
                })
                .execute();
          }
          const operations: Operation[] = draft.candidate.rules
            .filter((r) => ids.has(r.id))
            .map((value) => ({
              verb: "delete",
              value,
              previous_id: null,
              next_id: null,
            }));
          const existing = new Set(independent.map((r) => r.id));
          for (const [i, value] of plan.rules.entries()) {
            if (!existing.has(value.id))
              operations.push({
                verb: "create",
                value,
                placement_folder_id: plan.importedFolders.get(value.id) ?? "",
                previous_id: plan.rules[i - 1]?.id ?? null,
                next_id: plan.rules[i + 1]?.id ?? null,
              });
          }
          await appendRuleOperations(
            trx,
            active,
            { ...actor, tenant },
            operations,
          );
        }
        await trx
          .insertInto("zone_pin_revision")
          .values({
            set_id: active.id,
            zone_id: zone.id,
            revision: ++active.revision,
            pins: JSON.stringify(pins),
          })
          .execute();
        await setCurrentRevision(
          trx,
          { tenant_id: tenant, owner_id: actor.id },
          active,
        );
        record({
          tenantId: tenant,
          actorId: actor.id,
          actor: actor.name ?? actor.id,
          kind: "changeSets",
          action: "refreshImport",
          setId: active.id,
          scopes: zoneScopes([zone]),
          subject: entry.nsgId,
          reason: action,
          result: "newRevision",
        });
        return 200;
      }
      return choice ? 409 : 204;
    },
  );
}
