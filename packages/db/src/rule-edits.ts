import {
  workloadCatalog,
  bindWorkloads,
  workloadReader,
} from "./managed-asg.js";
import { publishedCatalogRules } from "./rule-base-validation.js";
import {
  flagOptions,
  uncoveredForgottenZones,
  type FlagResolution,
} from "./inventory-flags.js";
import { pinnedWorkspaceFacts } from "./pinned-translation.js";
import { isDeepStrictEqual } from "node:util";
import {
  planRuleOperations,
  pastExpiry,
  replayRules,
  type RuleEdit,
  type Operation,
} from "./rule-operations.js";
import {
  anyAddress,
  anyService,
  defaultInternalAddressSpace,
  type RuleBase,
  type TableAction,
  type TrafficFlow,
} from "@nsgfw/model";
import { sql, type Kysely } from "kysely";
import {
  isRetainedRuleBase,
  publishedRuleBaseReader,
} from "./published-rule-base.js";
import { baseline } from "./version-values.js";
import { asgAutoAdoptEnabled } from "./member-adopt.js";
export { baseline } from "./version-values.js";
import { visibleRuleHits } from "./rule-hits.js";
import type { Database } from "./index.js";
import {
  ruleOperations,
  objectOperations,
  ownRuleEdits,
  archiveOperations,
} from "./effective-operations.js";

import {
  asgPairRefusal,
  externalAsgPins,
  newExternalAsgBinding,
  observedExternalAsg,
} from "./external-asg.js";
import { applyObject, prepareObject, type ObjectEdit } from "./object-edits.js";
import type {
  ZoneOnboardingInput,
  ZoneRemovalProposal,
  ObservedNsg,
} from "@nsgfw/model/inventory";
import {
  onboardingCandidate,
  recoveryImportSource,
  availableNsgId,
  onboardingZoneId,
  pinnedInventory,
  planOnboarding,
  zoneOperations,
  replayZones,
  proposalKey,
} from "./zone-onboarding.js";

import { hasRole } from "@nsgfw/model/access";
import {
  missingEditorScopes,
  scopeNodes,
  committedZonePath,
  type AccessActor,
} from "./access.js";
import { retiredZones } from "./retired-zones.js";
import { planZoneRemoval } from "./zone-removal.js";
import { withCoverage, authoredRules } from "./coverage-access.js";
import { readableRules } from "@nsgfw/engine";
import { changeSetScopes, zoneScopes } from "./audit-log.js";
import {
  lockSelection,
  selection,
  selectDraft,
  selectRemainingDraft,
} from "./change-sets.js";
import {
  editScopes,
  publishedEditScopeResolver,
  usersOfObjects,
} from "./edit-audit-scopes.js";
import {
  policySettings,
  type PolicySettingsRequest,
} from "./policy-settings.js";
import {
  readEditorWarningInputs,
  editorRuleWarnings,
} from "./editor-rule-warnings.js";
import { ruleFromFlow } from "./flow-rule.js";
import { verifiedPrecheckScopes } from "./precheck.js";
import { reviewFolderEdit } from "./approval-review.js";
import {
  inspectWriters,
  writerEvidenceKey,
  writerPath,
} from "./writer-handover.js";
import type { ReadWriterEvidence } from "@nsgfw/model";
import {
  folderOperations,
  materializeFolders,
  planFolderEdit,
  projectFolders,
  versionFolders,
  type FolderEdit,
} from "./folder-layout.js";
type Author = AccessActor & { tenant: string; name?: string };
type Edit =
  | FolderEdit
  | { verb: "folderView"; id: string; closed: boolean }
  | PolicySettingsRequest
  | ({ token: string } & (
      | { verb: "discard" }
      | { verb: "ackImport"; zoneId: string; index: number }
      | {
          verb: "removeZone";
          id: string;
          removeReferences: boolean;
          resolution?: "remove" | "forget" | "rehome";
        }
      | ObjectEdit
      | {
          verb: "ruleFromFlow";
          zone: RuleBase["zones"][number];
          flow: TrafficFlow;
        }
      | RuleEdit
      | TableAction
      | ({ verb: "onboard" } & ZoneOnboardingInput)
    ))
  | { verb: "workloads" }
  | { verb: "inspectRemoval"; id: string }
  | ({ verb: "proposeZone" } & Pick<
      ZoneOnboardingInput,
      | "recoverySince"
      | "recoveryRevision"
      | "recoveryResourceId"
      | "environmentId"
      | "subnetId"
      | "importMode"
      | "preserveBehaviour"
    > &
      Partial<
        Pick<
          ZoneOnboardingInput,
          "name" | "nsgName" | "includeDns" | "egressPosture"
        >
      >)
  | { verb: "warnings"; token: string; id: string; accessContact: string };

export async function appendRuleOperations(
  trx: Kysely<Database>,
  active: { id: string; revision: number },
  author: Pick<Author, "tenant" | "id">,
  pending: Operation[],
  placement?: { layoutOnly?: boolean; folderId?: string },
) {
  // Keep large selections below PostgreSQL's bind-parameter limit. The
  // whole request shares the author's transaction and a single new token.
  for (let i = 0; i < pending.length; i += 500) {
    const entries = pending.slice(i, i + 500).map((op) => ({
      ...op,
      ...(placement?.layoutOnly && { folder_layout: true }),
      ...(placement?.folderId !== undefined && {
        placement_folder_id: placement.folderId,
      }),
      set_id: active.id,
      revision: ++active.revision,
      rule_id: op.value.id,
      author_tenant: author.tenant,
      author_id: author.id,
      value: JSON.stringify(op.value),
    }));
    await trx.insertInto("rule_operation").values(entries).execute();
  }
}

export async function setCurrentRevision(
  trx: Kysely<Database>,
  owner: { tenant_id: string; owner_id: string },
  active: { id: string; revision: number },
) {
  await trx
    .updateTable("change_set")
    .set({ revision: active.revision })
    .where("id", "=", active.id)
    .execute();
  return selectDraft(
    trx,
    { tenant: owner.tenant_id, id: owner.owner_id },
    active.id,
  );
}

const workspaceBaseReaders = new WeakMap<
  Kysely<Database>,
  ReturnType<typeof publishedRuleBaseReader>
>();

export async function ruleWorkspace(
  db: Kysely<Database>,
  author: Author,
  edit?: Edit,
  ownSubnets: readonly string[] = [],
  flowIdentity?: string,
  readWriters?: ReadWriterEvidence,
  /** "minimal" answers an instance reader's Rule create or edit with the
   * written rows only. Other readers and requests get the workspace. */
  response: "full" | "minimal" = "full",
) {
  const scope = { db, tenant: author.tenant, actor: author };
  const readsSettings =
    (edit?.verb === "zoneSettings" || edit?.verb === "internalSpace") &&
    !("token" in edit);
  const mode =
    !edit ||
    edit.verb === "workloads" ||
    edit.verb === "proposeZone" ||
    edit.verb === "inspectRemoval" ||
    edit.verb === "warnings" ||
    readsSettings
      ? "read"
      : "draft";
  const result = await withCoverage(
    scope,
    mode,
    async (trx, access, record) => {
      const identity = {
        tenantId: author.tenant,
        actorId: author.id,
        actor: author.name ?? author.id,
        kind: "changeSets",
        result: "success",
      };
      const needsEditor =
        !!edit &&
        edit.verb !== "warnings" &&
        edit.verb !== "folderView" &&
        !readsSettings;
      if (!hasRole(access.grants, needsEditor ? "editor" : "viewer"))
        return { status: 403 } as const;
      const owner = { tenant_id: author.tenant, owner_id: author.id };
      if (mode === "draft")
        await lockSelection(trx, author, { discard: edit?.verb === "discard" });
      const selected = await selection(
        trx,
        author,
        hasRole(access.grants, "editor"),
      );
      const { head } = selected;
      let { token, set } = selected;
      if (edit && "token" in edit && edit.token !== token)
        return { status: 409 } as const;
      if (
        edit &&
        (edit.verb === "zoneSettings" || edit.verb === "internalSpace")
      ) {
        const result = await policySettings(
          trx,
          access,
          author.tenant,
          set?.base_version ?? head,
          set?.id,
          edit,
          async (change, audit) => {
            const active = await ensureChangeSet();
            const stamp = {
              set_id: active.id,
              revision: ++active.revision,
              author_id: author.id,
              author_tenant: author.tenant,
            };
            if ("zone" in change) {
              // One effective operation per Zone. Keep earlier reviewed revisions readable.
              await archiveOperations(
                trx,
                "zone",
                active.id,
                active.base_version,
                stamp.revision,
                change.zone.id,
              );
              await trx
                .insertInto("zone_operation")
                .values({
                  ...stamp,
                  zone_id: change.zone.id,
                  verb: "edit",
                  value: JSON.stringify(change.zone),
                  pins: "{}",
                })
                .execute();
            } else {
              await trx
                .insertInto("internal_space_operation")
                .values({ ...stamp, prefixes: change.prefixes })
                .execute();
            }
            await updatePointer(active);
            const action =
              "zone" in change
                ? "editZoneSettings"
                : "editInternalAddressSpace";
            record({
              ...identity,
              ...audit,
              action,
              setId: active.id,
              reason: "Edited settings in Change set",
            });
          },
        );
        return result.status === 200
          ? ({ status: 200, body: { ...result.body, token } } as const)
          : result;
      }
      const version = set?.base_version ?? head;
      const reuseBase =
        !edit ||
        edit.verb === "create" ||
        edit.verb === "edit" ||
        edit.verb === "object";
      let reader = reuseBase ? workspaceBaseReaders.get(db) : undefined;
      if (reuseBase && !reader) {
        reader = publishedRuleBaseReader();
        workspaceBaseReaders.set(db, reader);
      }
      const committed = await (reader
        ? reader(trx, author.tenant, version)
        : baseline(trx, version));
      const layoutBase = {
        rules: committed.rules,
        layout: await versionFolders(trx, set?.base_version ?? head),
      };
      const base =
        reader || edit?.verb === "discard"
          ? {
              ...committed,
              addresses: [...committed.addresses],
              services: [...committed.services],
              serviceGroups: [...committed.serviceGroups],
            }
          : committed;
      const readFacts = () =>
        pinnedWorkspaceFacts(trx, set?.base_version ?? head);
      const spaceEdit =
        (!access.instance || edit?.verb === "warnings") &&
        set &&
        (await trx
          .selectFrom("internal_space_operation")
          .select("prefixes")
          .where("set_id", "=", set.id)
          .orderBy("revision", "desc")
          .executeTakeFirst());
      let facts: ReturnType<typeof readFacts> | undefined;
      function storedFacts() {
        return (facts ??= readFacts());
      }
      const zoneOps = set ? await zoneOperations(trx, set.id) : [];
      const committedZones = base.zones;
      base.zones = replayZones(committedZones, zoneOps);
      if (edit?.verb === "workloads") {
        const catalog = await workloadCatalog(trx, author.tenant, base.zones);
        return { status: 200, body: [...catalog.candidates.values()] } as const;
      }
      const operations = set ? await ruleOperations(trx, set.id) : [];
      let rules = replayRules(base.rules, operations);
      const folderOps = await folderOperations(trx, set?.id);
      let layout = materializeFolders(
        layoutBase,
        rules,
        operations,
        folderOps.at(-1),
      );
      const changed = new Set(operations.map((op) => op.value.id));
      const ownEdits = ownRuleEdits(operations, author);
      const objectOps = set ? await objectOperations(trx, set.id) : [];
      // Capture the Version pin before replay mutates the writable base.
      const originalAddress =
        edit?.verb === "object" && edit.collection === "addresses"
          ? base.addresses.find((o) => o.id === edit.id)
          : undefined;
      for (const op of objectOps)
        applyObject(base, op.kind, op.object_id, op.value);
      const changedObjects = new Set(objectOps.map((op) => op.object_id));
      if (edit?.verb === "discard") {
        if (!set) return { status: 404 } as const;
        if (set.owner_id !== author.id) return { status: 403 } as const;
        // Drafts can predate the Audit log or receive edits from an older replica.
        // Reconstruct Scopes from retained operations on both sides of the edit.
        const inventory = await draftInventory();
        const before = [
          ...committed.rules.filter((r) => changed.has(r.id)),
          ...usersOfObjects(committed, committed.rules, changedObjects),
        ];
        const after = [
          ...operations.map((op) => op.value),
          ...usersOfObjects(base, rules, changedObjects),
        ];
        const scopes = [
          ...(await changeSetScopes(trx, set.id)),
          ...zoneScopes(zoneOps.map((op) => op.value)),
          ...editScopes(committed, before, inventory),
          ...editScopes(base, after, inventory),
        ];
        await trx
          .updateTable("change_set")
          .set({ discarded: true })
          .where("id", "=", set.id)
          .execute();
        await selectRemainingDraft(trx, author);
        record({
          ...identity,
          action: "discardChangeSet",
          setId: set.id,
          subject: set.id,
          reason: "Discarded the current Change set",
          scopes,
        });
        return { status: 204 } as const;
      }
      const publishedAuthors = access.instance
        ? new Set<string>()
        : await authoredRules(
            trx,
            author.tenant,
            author.id,
            set?.base_version ?? head,
          );
      async function visibility() {
        if (access.instance)
          return {
            visible: new Set(rules.map((r) => r.id)),
            throughChangeSet: new Set<string>(),
          };
        const stored = await storedFacts();
        const internalAddressSpace = [
          ...((spaceEdit && spaceEdit.prefixes) ||
            stored?.internal_address_space ||
            defaultInternalAddressSpace),
        ];
        return readableRules(
          { ...base, rules, internalAddressSpace },
          await draftInventory(),
          new Set(base.zones.filter(access.canReadZone).map((z) => z.id)),
          publishedAuthors,
          ownEdits,
        );
      }
      if (edit?.verb === "warnings") {
        const rule = rules.find((row) => row.id === edit.id);
        if (!rule || !(await visibility()).visible.has(rule.id))
          return { status: 404 } as const;
        const stored = await storedFacts();
        return readEditorWarningInputs(
          trx,
          author.tenant,
          access,
          edit.accessContact,
          rule,
          {
            ...base,
            rules,
            internalAddressSpace:
              (spaceEdit && spaceEdit.prefixes) ||
              stored?.internal_address_space ||
              undefined,
          },
          await draftInventory(),
        );
      }
      const catalog = await trx
        .selectFrom("service_tag_catalog")
        .select("names")
        .execute();
      const serviceTags = [
        ...new Set(catalog.flatMap((row) => row.names)),
      ].sort();
      function lostPlacements(
        visible: ReadonlySet<string>,
        projected: ReturnType<typeof projectFolders>,
      ) {
        const lostFolders = new Set<string>();
        for (const op of operations) {
          if (op.verb === "edit") continue;
          if (
            op.placement_folder_lost &&
            visible.has(op.rule_id) &&
            !projected.membership[op.rule_id]
          )
            lostFolders.add(op.rule_id);
          else lostFolders.delete(op.rule_id);
        }
        return lostFolders;
      }
      function changeSetView(visible: ReadonlySet<string>) {
        return set
          ? {
              id: set.id,
              revision: set.revision,
              baseVersion: set.base_version,
              changedRuleIds: [...changed].filter((id) => visible.has(id)),
              changedObjectIds: [...changedObjects],
            }
          : null;
      }
      // The written rows for a client that keeps the rest of its workspace.
      // An instance reader sees every Rule, so no other row changes visibility,
      // number or Rule hit beyond the shift a created row causes.
      function writtenRules(ids: ReadonlySet<string>) {
        const visible = new Set(rules.map((r) => r.id));
        const projected = projectFolders(layout, rules, visible);
        const lostFolders = lostPlacements(visible, projected);
        const written: typeof rules = [];
        const ruleNumbers: Record<string, number> = {};
        for (const [i, rule] of rules.entries())
          if (ids.has(rule.id)) {
            written.push(rule);
            ruleNumbers[rule.id] = i + 1;
          }
        return {
          status: 200,
          minimal: true,
          body: {
            rules: written,
            ruleNumbers,
            ruleFolders: Object.fromEntries(
              written.flatMap(({ id }) => {
                const folder = projected.membership[id];
                return folder === undefined ? [] : [[id, folder]];
              }),
            ) as Record<string, string>,
            folders: projected.folders,
            ...(lostFolders.size && {
              folderPlacementNotices: [...lostFolders],
            }),
            totalRules: rules.length,
            token,
            authorId: author.id,
            changeSet: changeSetView(visible),
          },
        } as const;
      }
      async function workspace() {
        const { visible, throughChangeSet } = await visibility();
        const readable = workloadReader(base.zones, access);
        const projected = projectFolders(layout, rules, visible);
        const closed = projected.folders.length
          ? (
              await sql<{
                folder_id: string;
              }>`select folder_id from closed_folder
            where tenant_id=${author.tenant} and object_id=${author.id}
            and folder_id=any(${projected.folders.map((folder) => folder.id)}::text[])`.execute(
                trx,
              )
            ).rows
          : [];
        const lostFolders = lostPlacements(visible, projected);
        const option = ({ id, name }: { id: string; name: string }) => ({
          id,
          name,
        });
        const external = base.addresses.filter((o) => o.kind === "externalAsg");
        const asgs =
          external.length && access.instance
            ? ((await draftInventory()).externalAsgs ?? [])
            : [];
        const ipv6OnlyAsgs = new Set(
          asgs.flatMap((a) =>
            "members" in a && a.ipv6OnlyMemberIds.length
              ? [a.id.toLowerCase()]
              : [],
          ),
        );
        return {
          status: 200,
          body: {
            externalAsgWarnings: external
              .filter((o) => ipv6OnlyAsgs.has(o.asgId.toLowerCase()))
              .map((o) => o.id),
            asgAutoAdopt: await asgAutoAdoptEnabled(trx),
            rules: rules.filter((r) => visible.has(r.id)),
            totalRules: rules.length,
            folders: projected.folders,
            ruleFolders: projected.membership,
            ...(lostFolders.size && {
              folderPlacementNotices: [...lostFolders],
            }),
            closedFolders: closed.map((row) => row.folder_id),
            ruleHits: await visibleRuleHits(
              trx,
              author.tenant,
              flowIdentity,
              access,
              visible,
              new Set(committed.rules.map(({ id }) => id)),
            ),
            ruleNumbers: Object.fromEntries(
              rules.flatMap((r, i) =>
                visible.has(r.id) ? [[r.id, i + 1]] : [],
              ),
            ) as Record<string, number>,
            throughChangeSet: [...throughChangeSet],
            scoped: !access.instance,
            token,
            authorId: author.id,
            changeSet: changeSetView(visible),
            objects: [
              ...base.addresses.map((o) =>
                o.kind === "managedAsg" && !access.instance
                  ? {
                      ...o,
                      workloads: o.workloads.filter(readable),
                    }
                  : o,
              ),
              ...base.services,
              ...base.serviceGroups,
            ],
            zones: base.zones.filter(access.canReadZone),
            zoneNames: base.zones.map(option),
            serviceTags,
            addresses: [anyAddress, ...base.addresses, ...base.zones].map(
              option,
            ),
            services: [anyService, ...base.services, ...base.serviceGroups].map(
              option,
            ),
          },
        } as const;
      }
      if (!edit) return workspace();
      async function ensureChangeSet() {
        set ??= await trx
          .insertInto("change_set")
          .values({ ...owner, base_version: head })
          .returningAll()
          .executeTakeFirstOrThrow();
        return set;
      }
      async function updatePointer(active: NonNullable<typeof set>) {
        const pointer = await setCurrentRevision(trx, owner, active);
        token = JSON.stringify([pointer.token, active.base_version]);
      }
      async function draftInventory() {
        const stored = await storedFacts();
        return externalAsgPins(
          pinnedInventory(
            stored?.inventory,
            committedZones,
            zoneOps.map((o) => o.pins),
          ),
          base.addresses,
          objectOps,
        );
      }
      if (edit.verb === "folderView") {
        const { visible } = await visibility();
        if (
          !projectFolders(layout, rules, visible).folders.some(
            ({ id }) => id === edit.id,
          )
        )
          return { status: 404 } as const;
        if (edit.closed && !("sessionHash" in author))
          await trx
            .insertInto("user_preferences")
            .values({ tenant_id: author.tenant, object_id: author.id })
            .onConflict((conflict) => conflict.doNothing())
            .execute();
        if (edit.closed)
          await sql`insert into closed_folder values(${author.tenant},${author.id},${edit.id}) on conflict do nothing`.execute(
            trx,
          );
        else
          await sql`delete from closed_folder where tenant_id=${author.tenant} and object_id=${author.id} and folder_id=${edit.id}`.execute(
            trx,
          );
        return workspace();
      }
      if (edit.verb === "folder") {
        const { visible } = await visibility();
        const plan = await planFolderEdit(trx, layout, rules, edit, visible);
        if (plan.status !== undefined) return plan;
        if (!plan.changed) return workspace();
        if (
          set &&
          (
            await sql`select 1 from rebase_conflict where set_id=${set.id} and resolved_revision is null
          and kind in ('rule','position') and (entity_id=any(${plan.members}::text[]) or peer=any(${plan.members}::text[])) limit 1`.execute(
              trx,
            )
          ).rows.length
        )
          return {
            status: 409,
            body: { reason: "unresolvedConflicts" },
          } as const;
        const active = await ensureChangeSet();
        const nextRules = replayRules(rules, plan.operations);
        const review = await reviewFolderEdit(
          trx,
          author.tenant,
          author,
          access.grants,
          active,
          nextRules,
          plan.operations.map((op) => op.value),
          readWriters,
        );
        if (review.forbidden) return { status: 403 } as const;
        await appendRuleOperations(trx, active, author, plan.operations, {
          layoutOnly: review.layoutOnly,
        });
        await sql`insert into folder_operation(set_id,revision,folder_id,name,verb,layout,members,author_id)
          values(${active.id},${++active.revision},${plan.id},${plan.name},${plan.verb},${JSON.stringify(plan.next)}::jsonb,${plan.members},${author.id})`.execute(
          trx,
        );
        if (review.retain)
          await sql`select set_config('nsgfw.folder_layout_edit',${active.id},true)`.execute(
            trx,
          );
        await updatePointer(active);
        if (review.evidence) {
          const key = writerEvidenceKey(
            active.id,
            active.revision,
            review.evidence,
          );
          await sql`update change_set_submission set handover=handover ||
            jsonb_build_object('revision',${active.revision}::integer,'key',${key}::text)
            where set_id=${active.id} and revision=${active.revision}`.execute(
            trx,
          );
        }
        const members = new Set(plan.members);
        record({
          ...identity,
          action: edit.action + "Folder",
          setId: active.id,
          subject: plan.name ? plan.name + " [" + plan.id + "]" : plan.id,
          reason: "Changed Folder layout in the current Change set",
          scopes: editScopes(
            base,
            rules.filter((rule) => members.has(rule.id)),
            await draftInventory(),
          ),
        });
        for (const op of plan.operations) changed.add(op.value.id);
        rules = nextRules;
        layout = plan.next;
        return workspace();
      }
      if (edit.verb === "ackImport") {
        const op = zoneOps.find(
          (o) => o.verb === "onboard" && o.value.id === edit.zoneId,
        );
        const decision = op?.pins.import;
        const note = decision?.notes[edit.index];
        if (!set || !op || !decision || !note) return { status: 404 } as const;
        if (
          (
            await missingEditorScopes(
              trx,
              author.tenant,
              access.grants,
              [op.value.id],
              [op.value],
            )
          ).length
        )
          return { status: 403 } as const;
        if (decision.sourceReview?.action === "pending")
          return { status: 409 } as const;
        if (
          "zoneId" in note &&
          !base.zones.some((z) => z.id === note.zoneId && access.canReadZone(z))
        )
          return { status: 403 } as const;
        if (decision.acknowledgments.some((a) => a.index === edit.index))
          return workspace();
        const at = new Date().toISOString();
        decision.acknowledgments.push({
          index: edit.index,
          author: author.id,
          at,
        });
        await trx
          .insertInto("zone_pin_revision")
          .values({
            set_id: set.id,
            zone_id: op.value.id,
            revision: ++set.revision,
            pins: JSON.stringify(op.pins),
          })
          .execute();
        await updatePointer(set);
        record({
          ...identity,
          action: "acknowledgeImport",
          setId: set.id,
          subject: op.value.name,
          reason: JSON.stringify({ nsg: decision.nsgId, note, at }),
          scopes: zoneScopes([op.value]),
        });
        return workspace();
      }
      if (edit.verb === "inspectRemoval" || edit.verb === "removeZone") {
        const zone = committedZones.find((z) => z.id === edit.id);
        if (!zone) return { status: 404 } as const;
        const nodes = await scopeNodes(trx, author.tenant);
        const environment = "environment:" + zone.environmentId;
        if (!nodes.has(environment)) return { status: 404 } as const;
        if (!hasRole(access.grants, "editor", committedZonePath(nodes, zone)))
          return { status: 403 } as const;
        if (
          (set && set.base_version !== head) ||
          zoneOps.some((op) => op.value.id === zone.id)
        )
          return { status: 409 } as const;
        const plan = planZoneRemoval(base, rules, zone.id);
        const inventory = await draftInventory();
        const flag = await flagOptions(trx, author.tenant, zone, access.grants);
        const body: ZoneRemovalProposal = {
          ...(flag && { flag }),
          gateway: inventory.applicationGatewayV2SubnetIds.some(
            (id) => id.toLowerCase() === zone.subnetId.toLowerCase(),
          ),
          token,
          rules: plan.references,
          groups: plan.groups.map(({ id, name }) => ({ id, name })),
        };
        if (edit.verb === "inspectRemoval")
          return { status: 200, body } as const;
        let resolution: FlagResolution | undefined;
        if (flag || edit.resolution) {
          if (!flag || !edit.resolution) return { status: 409 } as const;
          if (!flag.admin) return { status: 403 } as const;
          if (flag.unavailable) return { status: 409 } as const;
          const action = edit.resolution;
          if (
            (action === "remove") !== (flag.reason === "subnetDeleted") ||
            (action === "rehome" && !flag.destination)
          )
            return { status: 409 } as const;
          resolution = {
            action,
            source: zone.environmentId,
            ...(action === "rehome" && { destination: flag.destination }),
          };
          if (action === "rehome" && flag.destination) {
            const active = await ensureChangeSet();
            await trx
              .insertInto("zone_operation")
              .values({
                set_id: active.id,
                author_tenant: author.tenant,
                author_id: author.id,
                revision: ++active.revision,
                zone_id: zone.id,
                verb: "edit",
                value: JSON.stringify({
                  ...zone,
                  environmentId: flag.destination,
                }),
                pins: JSON.stringify({ resolution }),
              })
              .execute();
            await updatePointer(active);
            record({
              ...identity,
              action: "rehomeZone",
              setId: active.id,
              subject: zone.name,
              reason: "Re-home Zone to verified Environment",
              scopes: [
                ...zoneScopes([zone]),
                "environment:" + flag.destination,
              ],
            });
            return { status: 204 } as const;
          }
        }
        if (!edit.removeReferences && (body.rules.length || body.groups.length))
          return { status: 422, body } as const;
        const expired = plan.operations.find(
          (op) => op.verb === "edit" && pastExpiry(op.value),
        );
        if (expired)
          return {
            status: 422,
            body: { reason: "pastExpiry", id: expired.value.id },
          } as const;
        if (set) {
          const rules = plan.operations.map((op) => op.value.id);
          const groups = plan.groups.map((group) => group.id);
          const conflict =
            await sql`select 1 from rebase_conflict where set_id=${set.id} and resolved_revision is null and (
(kind='zone' and entity_id=${zone.id}) or
(kind='object' and entity_id=any(${groups}::text[])) or
(kind in ('rule','position') and entity_id=any(${rules}::text[])) or
(kind='position' and peer=any(${rules}::text[]))
) limit 1`.execute(trx);
          if (conflict.rows.length)
            return {
              status: 409,
              body: { reason: "unresolvedConflicts" },
            } as const;
        }
        const active = await ensureChangeSet();
        const stamp = {
          set_id: active.id,
          author_tenant: author.tenant,
          author_id: author.id,
        };
        const scopes = [
          ...zoneScopes([zone]),
          ...editScopes(base, plan.usedBy, inventory),
        ];
        await appendRuleOperations(trx, active, author, plan.operations);
        for (const group of plan.groups)
          await trx
            .insertInto("object_operation")
            .values({
              ...stamp,
              revision: ++active.revision,
              object_id: group.id,
              kind: "addresses",
              verb: "edit",
              value: JSON.stringify(group),
            })
            .execute();
        await trx
          .insertInto("zone_operation")
          .values({
            ...stamp,
            revision: ++active.revision,
            zone_id: zone.id,
            verb: "remove",
            value: JSON.stringify(zone),
            pins: JSON.stringify({ resolution }),
          })
          .execute();
        await updatePointer(active);
        record({
          ...identity,
          action: "removeZone",
          setId: active.id,
          subject: zone.name + " [" + zone.id + "]",
          reason: "Removed Zone from the current Change set",
          scopes,
        });
        return { status: 204 } as const;
      }
      if (edit.verb === "proposeZone" || edit.verb === "onboard") {
        if (
          [...base.zones, ...committedZones].some(
            (z) => z.subnetId.toLowerCase() === edit.subnetId.toLowerCase(),
          )
        )
          return { status: 409, body: { reason: "alreadyOnboarded" } } as const;
        if ((await uncoveredForgottenZones(trx, author.tenant, edit)).length)
          return { status: 404 } as const;
        const inventory = await draftInventory();
        const retired = await retiredZones(
          trx,
          author.tenant,
          set?.base_version ?? head,
        );
        const previous = retired.find(
          (z) => z.subnetId.toLowerCase() === edit.subnetId.toLowerCase(),
        );
        if (
          previous &&
          (previous.environmentId !== edit.environmentId ||
            !hasRole(
              access.grants,
              "editor",
              committedZonePath(
                await scopeNodes(trx, author.tenant),
                previous,
                true,
              ),
            ))
        )
          return { status: 404 } as const;
        const selected =
          edit.recoverySince !== undefined ||
          edit.recoveryRevision !== undefined ||
          edit.recoveryResourceId !== undefined;
        const recovery =
          selected && "sessionHash" in author
            ? await recoveryImportSource(
                trx,
                author.tenant,
                author.sessionHash,
                edit,
              )
            : undefined;
        if (
          selected &&
          (!recovery ||
            edit.importMode === "empty" ||
            [...base.zones, ...committedZones].some(
              (z) => z.managedNsgId.toLowerCase() === edit.recoveryResourceId,
            ))
        )
          return {
            status: 409,
            body: { reason: "candidateUnavailable" },
          } as const;
        const candidate = await onboardingCandidate(
          trx,
          author.tenant,
          edit.environmentId,
          edit.subnetId,
          inventory,
          [
            ...retired,
            ...zoneOps
              .filter((op) => op.verb === "remove")
              .map((op) => op.value),
          ],
          ownSubnets,
          recovery?.pin,
        );
        if (!candidate || (recovery && !recovery.matches(candidate.snapshot)))
          return {
            status: 409,
            body: { reason: "candidateUnavailable" },
          } as const;
        const zoneId = await onboardingZoneId(
          trx,
          author.tenant,
          edit.subnetId,
        );
        if (
          candidate.snapshot &&
          (
            await missingEditorScopes(
              trx,
              author.tenant,
              access.grants,
              [zoneId],
              [
                {
                  id: zoneId,
                  environmentId: edit.environmentId,
                  vnetId: candidate.subnet.vnetId,
                },
              ],
            )
          ).length
        )
          return { status: 403 } as const;
        const writerNsg = candidate.snapshot?.id ?? candidate.retainedNsgId;
        const writerZone = {
          id: zoneId,
          ...edit,
          vnetId: candidate.subnet.vnetId,
        };
        const path = writerPath(
          await scopeNodes(trx, author.tenant),
          writerZone,
          writerNsg,
        );
        if (
          (readWriters || candidate.snapshot?.recoveryMarkers) &&
          !hasRole(access.grants, "editor", path)
        )
          return { status: 403 } as const;
        const needsNsgName =
          Boolean(candidate.targetGroup) &&
          !availableNsgId(candidate, base.zones, candidate.nsgName);
        const key = proposalKey(candidate, needsNsgName);
        if (edit.verb === "onboard" && edit.proposalKey !== key)
          return {
            status: 409,
            body: { reason: "staleZoneProposal" },
          } as const;
        const name = base.zones.some(
          (z) => z.name.toLowerCase() === candidate.subnet.name.toLowerCase(),
        )
          ? candidate.vnetName + "-" + candidate.subnet.name
          : candidate.subnet.name;
        if (readWriters) {
          const scopes = await verifiedPrecheckScopes(trx, author.tenant);
          const subscription =
            candidate.subnet.id.toLowerCase().split("/")[2] ?? "";
          if (scopes.get(subscription) !== edit.environmentId)
            return {
              status: 409,
              body: { reason: "candidateUnavailable" },
            } as const;
        }
        const instance =
          readWriters &&
          (await trx
            .selectFrom("nsgfw_instance")
            .select("id")
            .executeTakeFirstOrThrow());
        const writerSources = instance
          ? await inspectWriters(
              readWriters,
              {
                environmentId: edit.environmentId,
                subnetId: candidate.subnet.id.toLowerCase(),
                ...(writerNsg && { nsgId: writerNsg.toLowerCase() }),
                instanceId: instance.id,
                ownNsg: !!(recovery || candidate.retainedNsgId),
              },
              candidate.snapshot?.recoveryMarkers,
            )
          : undefined;
        const proposal = {
          ...(writerSources && { writerSources }),
          name,
          nsgName: candidate.nsgName,
          needsNsgName,
          resourceGroup: candidate.resourceGroup,
          dnsServers: candidate.dnsServers,
          gateway: candidate.gateway,
          unfilteredEndpoints: candidate.unfilteredEndpoints,
          token,
          proposalKey: key,
        };
        if (edit.verb === "proposeZone" && !candidate.snapshot)
          return { status: 200, body: proposal } as const;
        const input = {
          name,
          includeDns: true,
          egressPosture: "destination-enforced" as const,
          proposalKey: key,
          ...edit,
        };
        const storedSpace =
          candidate.snapshot &&
          (await trx
            .selectFrom("version_translation")
            .select("internal_address_space")
            .where("version", "=", set?.base_version ?? head)
            .executeTakeFirst());
        const draftSpace =
          candidate.snapshot &&
          set &&
          (await trx
            .selectFrom("internal_space_operation")
            .select("prefixes")
            .where("set_id", "=", set.id)
            .orderBy("revision", "desc")
            .limit(1)
            .executeTakeFirst());
        const plan = planOnboarding(
          candidate,
          { ...base, rules },
          input,
          author.id,
          zoneId,
          pinnedInventory(inventory, base.zones, [candidate.pins]),
          draftSpace?.prefixes ??
            storedSpace?.internal_address_space ??
            undefined,
          layout.membership,
        );
        if (edit.verb === "proposeZone") {
          const decision = plan.status === 200 && plan.pins.import;
          const readableFolders = decision
            ? new Set(
                projectFolders(
                  layout,
                  rules,
                  (await visibility()).visible,
                ).folders.map((folder) => folder.id),
              )
            : new Set<string>();
          return {
            status: 200,
            body: {
              ...(candidate.snapshot && {
                existing: {
                  snapshot: candidate.snapshot,
                  disposition: candidate.disposition,
                  ...(plan.status !== 200 && { problem: plan.body.reason }),
                  notes: decision
                    ? decision.notes.filter((n) =>
                        n.code === "insideFolder"
                          ? readableFolders.has(n.folderId)
                          : !("zoneId" in n) ||
                            n.zoneId === zoneId ||
                            base.zones.some(
                              (z) => z.id === n.zoneId && access.canReadZone(z),
                            ),
                      )
                    : [],
                  importedRules: decision
                    ? decision.provenance.map((p) => p.origin.name)
                    : [],
                  defaults:
                    plan.status === 200
                      ? plan.zone.settings.inheritedDefaults
                      : null,
                },
              }),
              ...proposal,
            },
          } as const;
        }
        if (plan.status !== 200) return plan;
        const active = await ensureChangeSet();
        if (candidate.snapshot) {
          const id = candidate.snapshot.id.toLowerCase();
          const result =
            await sql`insert into zone_import_snapshot(set_id,nsg_id,snapshot) values(${active.id},${id},${JSON.stringify(candidate.snapshot)}::jsonb) on conflict do nothing`.execute(
              trx,
            );
          if (!result.numAffectedRows) {
            const {
              rows: [capture],
            } = await sql<{
              snapshot: ObservedNsg;
            }>`select snapshot from zone_import_snapshot where set_id=${active.id} and nsg_id=${id}`.execute(
              trx,
            );
            if (!capture || !plan.pins.import)
              throw new Error("Missing shared Import capture");
            if (!isDeepStrictEqual(capture.snapshot, candidate.snapshot)) {
              // Another Zone already retained this NSG's first capture. Bind the
              // new mapping to the source in this proposal without rewriting it.
              plan.pins.import.sourceReview = {
                action: "automatic",
                author: author.id,
                at: new Date().toISOString(),
                previous: capture.snapshot,
                current: candidate.snapshot,
                edits: [],
              };
            }
          }
        }
        const stamp = {
          set_id: active.id,
          author_tenant: author.tenant,
          author_id: author.id,
        };
        await trx
          .insertInto("zone_operation")
          .values({
            ...stamp,
            revision: ++active.revision,
            zone_id: plan.zone.id,
            verb: "onboard",
            value: JSON.stringify(plan.zone),
            pins: JSON.stringify(plan.pins),
          })
          .execute();
        base.zones.push(plan.zone);
        zoneOps.push({
          ...stamp,
          value: plan.zone,
          verb: "onboard",
          pins: plan.pins,
          revision: active.revision,
        });
        for (const kind of ["addresses", "services"] as const) {
          for (const value of plan[kind]) {
            await trx
              .insertInto("object_operation")
              .values({
                ...stamp,
                revision: ++active.revision,
                kind,
                verb: "create",
                object_id: value.id,
                value: JSON.stringify(value),
              })
              .execute();
            applyObject(base, kind, value.id, value);
            changedObjects.add(value.id);
          }
        }
        const old = new Set(rules.map((r) => r.id));
        const added: Operation[] = [];
        let nextExisting: string | null = null;
        for (const [index, value] of [...plan.rules.entries()].reverse()) {
          if (old.has(value.id)) {
            nextExisting = value.id;
            continue;
          }
          added.push({
            value,
            verb: "create",
            previous_id: plan.rules[index - 1]?.id ?? null,
            next_id: nextExisting,
            ...(candidate.snapshot && {
              placement_folder_id: plan.importedFolders.get(value.id) ?? "",
            }),
          });
          changed.add(value.id);
          ownEdits.add(value.id);
        }
        await appendRuleOperations(trx, active, author, added.reverse());
        rules = plan.rules;
        const workspaceOperations = await ruleOperations(trx, active.id);
        layout = materializeFolders(
          layoutBase,
          rules,
          workspaceOperations,
          folderOps.at(-1),
        );
        await updatePointer(active);
        record({
          ...identity,
          action: "onboardZone",
          setId: active.id,
          subject: plan.zone.name + " [" + plan.zone.id + "]",
          reason: plan.pins.import
            ? [
                plan.pins.import.disposition,
                plan.pins.import.nsgId,
                plan.zone.subnetId,
                plan.pins.import.mode,
                "preserveBehaviour=" +
                  String(plan.pins.import.preserveBehaviour),
              ].join(" · ")
            : "Onboarded subnet " + plan.zone.subnetId,
          scopes: zoneScopes([plan.zone]),
        });
        return workspace();
      }
      let fromFlow: ReturnType<typeof ruleFromFlow>;
      if (edit.verb === "ruleFromFlow") {
        const observed = edit.zone;
        const zone = base.zones.find((z) => z.id === observed.id);
        if (!zone || !access.canReadZone(zone)) return { status: 404 } as const;
        const nodes = await scopeNodes(trx, author.tenant);
        if (!hasRole(access.grants, "editor", committedZonePath(nodes, zone)))
          return { status: 403 } as const;
        if (
          zone.subnetId !== observed.subnetId ||
          zone.managedNsgId !== observed.managedNsgId ||
          zone.environmentId !== observed.environmentId
        )
          return { status: 409 } as const;
        fromFlow = ruleFromFlow(base, zone, edit.flow, author.id);
        if (!fromFlow) return { status: 422 } as const;
        base.addresses.push(...fromFlow.addresses);
        base.services.push(...fromFlow.services);
      }
      const ruleEdit = fromFlow
        ? {
            verb: "create" as const,
            id: fromFlow.rule.id,
            value: fromFlow.rule,
          }
        : edit.verb === "ruleFromFlow"
          ? undefined
          : edit;
      if (!ruleEdit) return { status: 422 } as const;
      if (!access.instance && ruleEdit.verb !== "object") {
        const { visible } = await visibility();
        const targets =
          "ids" in ruleEdit
            ? [
                ...ruleEdit.ids,
                ...(ruleEdit.verb === "move" ? [ruleEdit.target] : []),
              ]
            : [
                ...(ruleEdit.verb === "edit" ? [ruleEdit.id] : []),
                ...("after" in ruleEdit ? [ruleEdit.after] : []),
              ];
        if (targets.some((id) => !visible.has(id)))
          return { status: 404 } as const;
      }
      if (set) {
        const ids = "ids" in ruleEdit ? ruleEdit.ids : [ruleEdit.id];
        const kind = ruleEdit.verb === "object" ? "object" : "rule";
        const open =
          await sql`select 1 from rebase_conflict where set_id=${set.id} and resolved_revision is null
and ((kind=${kind} and entity_id=any(${ids}::text[])) or
(${kind}::text=\'rule\' and kind=\'position\' and (entity_id=any(${ids}::text[]) or peer=any(${ids}::text[])))) limit 1`.execute(
            trx,
          );
        if (open.rows.length)
          return {
            status: 409,
            body: { reason: "unresolvedConflicts" },
          } as const;
      }
      if (ruleEdit.verb === "object") {
        const bound = await bindWorkloads(
          trx,
          author.tenant,
          access,
          base,
          ruleEdit.id,
          ruleEdit.value,
          ruleEdit.collection === "addresses"
            ? [
                ...(originalAddress?.kind === "managedAsg"
                  ? originalAddress.workloads
                  : []),
                ...objectOps.flatMap((op) =>
                  op.kind === "addresses" &&
                  op.object_id === ruleEdit.id &&
                  op.value?.kind === "managedAsg"
                    ? op.value.workloads
                    : [],
                ),
              ]
            : [],
        );
        if (bound.status !== undefined) return bound;
        const result = prepareObject(
          { ...base, rules },
          { ...ruleEdit, value: bound.value },
          serviceTags,
        );
        if (result.status === 422 && result.body.usedBy && !access.instance) {
          const { visible } = await visibility();
          return {
            status: 422,
            body: {
              usedBy: result.body.usedBy.filter(
                (ref) => ref.kind !== "rule" || visible.has(ref.id),
              ),
            },
          } as const;
        }
        if (result.status !== 200) return result;
        if (result.unchanged) return workspace();
        if (ruleEdit.collection === "addresses" && result.value) {
          const value = result.value as RuleBase["addresses"][number];
          const refused = asgPairRefusal(
            base.addresses,
            [...base.addresses.filter((o) => o.id !== ruleEdit.id), value],
            value.kind === "externalAsg"
              ? "asgId"
              : ruleEdit.value &&
                  typeof ruleEdit.value === "object" &&
                  "adoptAsgId" in ruleEdit.value
                ? "adoptAsgId"
                : "workloads",
          );
          if (refused) return refused;
        }
        const previous = base[ruleEdit.collection].find(
          (o) => o.id === ruleEdit.id,
        );
        let asgPin;
        const binding = newExternalAsgBinding(previous, result.value);
        if (binding) {
          const observed = await observedExternalAsg(
            trx,
            author.tenant,
            binding,
          );
          if (!observed)
            return {
              status: 422,
              body: {
                errors: [
                  {
                    code: "unknownReference",
                    params: { path: ["asgId"], value: binding },
                  },
                ],
              },
            } as const;
          asgPin = observed.asg;
        }
        const active = await ensureChangeSet();
        await trx
          .insertInto("object_operation")
          .values({
            set_id: active.id,
            revision: ++active.revision,
            object_id: ruleEdit.id,
            author_tenant: author.tenant,
            author_id: author.id,
            kind: ruleEdit.collection,
            verb: ruleEdit.action,
            value: result.value === null ? null : JSON.stringify(result.value),
            ...(asgPin && { asg_pin: JSON.stringify(asgPin) }),
          })
          .execute();
        const usedBy = usersOfObjects(base, rules, [ruleEdit.id]);
        const inventory = usedBy.length ? await draftInventory() : undefined;
        const scopes = editScopes(base, usedBy, inventory);
        applyObject(base, ruleEdit.collection, ruleEdit.id, result.value);
        if (asgPin)
          objectOps.push({
            asg_pin: asgPin,
            set_id: active.id,
            revision: active.revision,
            object_id: ruleEdit.id,
            author_tenant: author.tenant,
            author_id: author.id,
            kind: ruleEdit.collection,
            verb: ruleEdit.action,
            value: result.value,
          });
        const updatedInventory =
          inventory &&
          externalAsgPins(inventory, base.addresses, [
            ...(asgPin && result.value
              ? [{ value: result.value, asg_pin: asgPin }]
              : []),
          ]);
        const memberSubnets = new Set(
          [previous, result.value].flatMap((o) =>
            o?.kind === "managedAsg"
              ? o.workloads.flatMap((w) => w.addresses.map((c) => c.subnetId))
              : [],
          ),
        );
        record({
          ...identity,
          action: ruleEdit.action + "Object",
          setId: active.id,
          subject:
            (result.value?.name ?? previous?.name ?? ruleEdit.id) +
            " [" +
            ruleEdit.id +
            "]",
          reason:
            "Changed " + ruleEdit.collection + " in the current Change set",
          scopes: [
            ...scopes,
            ...editScopes(base, usedBy, updatedInventory),
            ...zoneScopes(
              base.zones.filter((z) =>
                memberSubnets.has(z.subnetId.toLowerCase()),
              ),
            ),
          ],
        });
        changedObjects.add(ruleEdit.id);
        await updatePointer(active);
        return workspace();
      }
      const unchangedCatalog =
        !fromFlow &&
        !zoneOps.length &&
        !objectOps.length &&
        isRetainedRuleBase(committed);
      const prepared = unchangedCatalog
        ? publishedCatalogRules(committed)
        : undefined;
      const plan = planRuleOperations(rules, base, changed, ruleEdit, prepared);
      if ("status" in plan) return plan;
      const pending = plan.operations;
      const first = pending[0]?.value;
      const minimal = response === "minimal" && access.instance && !fromFlow;
      if (!first) return minimal ? writtenRules(new Set()) : workspace();
      const active = await ensureChangeSet();
      const publishedScopes = unchangedCatalog
        ? publishedEditScopeResolver(
            committed,
            (await storedFacts())?.inventory,
          )
        : undefined;
      const inventory = publishedScopes ? undefined : await draftInventory();
      if (fromFlow) {
        for (const kind of ["addresses", "services"] as const) {
          for (const value of fromFlow[kind]) {
            await trx
              .insertInto("object_operation")
              .values({
                set_id: active.id,
                revision: ++active.revision,
                object_id: value.id,
                author_tenant: author.tenant,
                author_id: author.id,
                kind,
                verb: "create",
                value: JSON.stringify(value),
              })
              .execute();
            changedObjects.add(value.id);
            record({
              ...identity,
              action: "createObject",
              setId: active.id,
              subject: value.name + " [" + value.id + "]",
              reason: first.comment,
              scopes: editScopes(base, [first], inventory),
            });
          }
        }
      }
      const anchor =
        ruleEdit.verb === "move"
          ? ruleEdit.target
          : ruleEdit.verb === "create" && "after" in ruleEdit
            ? ruleEdit.after
            : undefined;
      const folderId =
        anchor === undefined || !layout.folders.length
          ? undefined
          : Object.hasOwn(layout.membership, anchor)
            ? layout.membership[anchor]
            : "";
      await appendRuleOperations(
        trx,
        active,
        author,
        pending,
        folderId === undefined ? undefined : { folderId },
      );
      await updatePointer(active);
      const touched = new Set(pending.map((op) => op.value.id));
      const scopeRules = [
        ...rules.filter((r) => touched.has(r.id)),
        ...pending.map((op) => op.value),
      ];
      const subject = pending
        .map((op) => op.value.name + " [" + op.value.id + "]")
        .join(", ");
      record({
        ...identity,
        action: ruleEdit.verb + "Rule",
        setId: active.id,
        subject,
        reason:
          (pending.length === 1 && first.comment.trim()) ||
          "Changed Rules in the current Change set",
        ticket: pending.length === 1 ? first.ticketReference : null,
        scopes: publishedScopes
          ? publishedScopes(scopeRules)
          : editScopes(base, scopeRules, inventory),
      });
      for (const op of pending) {
        changed.add(op.value.id);
        if (op.verb === "create" || op.verb === "edit")
          ownEdits.add(op.value.id);
        if (op.verb === "delete") ownEdits.delete(op.value.id);
      }
      rules = replayRules(rules, pending);
      const workspaceOperations = await ruleOperations(trx, active.id);
      layout = materializeFolders(
        layoutBase,
        rules,
        workspaceOperations,
        folderOps.at(-1),
      );
      if (minimal) return writtenRules(touched);
      const result = await workspace();
      return fromFlow
        ? {
            ...result,
            body: { ...result.body, createdRuleId: fromFlow.rule.id },
          }
        : result;
    },
  );
  // Compile the read snapshot after releasing the author's edit and access locks.
  if ("warningInputs" in result)
    return editorRuleWarnings(result.warningInputs);
  return result;
}
