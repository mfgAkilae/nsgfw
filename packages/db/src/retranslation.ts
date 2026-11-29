import { isDeepStrictEqual } from "node:util";
import { retainedTranslation, type TranslationSnapshot } from "@nsgfw/engine";
import { committedZonePath, scopeNodes } from "./access.js";
import {
  scopeApprovalLevels,
  effectiveApprovalLevel,
} from "./scoped-approval.js";
import {
  translationValues,
  translationFactKinds,
  type VersionValue,
} from "./version-values.js";
import type { ApprovalLevel } from "./commit-policy.js";
import { sql, type Kysely, type Transaction } from "kysely";
import { ruleBaseSchema, type AuditEvent } from "@nsgfw/model";
import { engineVersion, translateDraft } from "@nsgfw/engine";
import { auditTransaction, zoneScopes } from "./audit-log.js";
import { approvalLevel } from "./commit-policy.js";
import { publicationLock } from "./deployment-plan.js";
import { pinnedTranslation } from "./draft-previews.js";
import { recoveryStatus } from "./instance-recovery.js";
import { baseline } from "./rule-edits.js";
import type { Database } from "./index.js";

export const retranslationPublisher = {
  automatic: true,
  id: "tool:retranslation",
  name: "Re-translation",
} as const;
export const preparedRetranslation = sql`s.retranslation_engine=${engineVersion} and s.owner_id=${retranslationPublisher.id}`;
type Db = Kysely<Database>;

export async function engineTransition(
  db: Db,
  head: number,
): Promise<ReturnType<typeof translateDraft> | undefined> {
  const stamp = await sql<{
    current: boolean;
  }>`select engine_version=${engineVersion} and not translation_pending as current from version_commit where number=${head}`.execute(
    db,
  );
  if (stamp.rows[0]?.current) return;
  const pinned = await pinnedTranslation(db, head);
  if (!pinned) return;
  const base = ruleBaseSchema.parse({
    ...(await baseline(db, head)),
    internalAddressSpace: pinned.internalAddressSpace ?? undefined,
  });
  const upgrade = translateDraft({
    baseline: base,
    candidate: base,
    stored: pinned.stored,
    edits: [],
  });
  if (upgrade.preview.affectedZoneIds.length) return upgrade;
}

/** The caller serializes proposal creation, replacement and publication on the policy row. */
export async function reconcileRetranslation(
  trx: Transaction<Database>,
  tenant: string,
  head: number,
  upgrade: Awaited<ReturnType<typeof engineTransition>>,
  record: (e: AuditEvent) => void,
) {
  const {
    rows: [open],
  } = await sql<{
    id: string;
    engine: string;
  }>`select s.id,s.retranslation_engine as engine from change_set s where s.tenant_id=${tenant} and s.retranslation_engine is not null and not s.discarded and not exists(select from version_commit c where c.set_id=s.id) for no key update`.execute(
    trx,
  );
  if (open && (!upgrade || open.engine !== engineVersion))
    await sql`update change_set set discarded=true where id=${open.id}`.execute(
      trx,
    );
  if (!upgrade) return;
  // Retain approved artifacts as evidence and enqueue a new revision for
  // ordinary drafts that displayed output from the preceding image.
  await sql`select set_config('nsgfw.refresh_review','yes',true)`.execute(trx);
  await sql`update change_set s set revision=s.revision+1 from change_set_preview p
    where (p.set_id,p.revision)=(s.id,s.revision) and s.tenant_id=${tenant}
    and p.summary->>'reviewEngine' is distinct from ${engineVersion}
    and not s.discarded and s.retranslation_engine is null
    and not exists(select from version_commit c where c.set_id=s.id)`.execute(
    trx,
  );
  await sql`select set_config('nsgfw.refresh_review','',true)`.execute(trx);
  if (open?.engine === engineVersion) return;
  const { id, name } = retranslationPublisher;
  await sql`insert into user_preferences(tenant_id,object_id) values(${tenant},${id}) on conflict do nothing`.execute(
    trx,
  );
  const {
    rows: [set],
  } = await sql<{
    id: string;
  }>`insert into change_set(tenant_id,owner_id,revision,base_version,retranslation_engine,description) values(${tenant},${id},1,${head},${engineVersion},${"Re-translation · " + engineVersion}) returning id`.execute(
    trx,
  );
  if (!set) throw new Error("Missing Re-translation Change set");
  await sql`insert into change_set_submission(set_id,revision,submitted_by,policy_pending) values(${set.id},1,${id},true)`.execute(
    trx,
  );
  record({
    tenantId: tenant,
    actorId: id,
    actor: name,
    kind: "changeSets",
    action: "prepareRetranslation",
    setId: set.id,
    subject: "V" + String(head),
    reason: "Translation engine " + engineVersion,
    result: "success",
    scopes: zoneScopes(
      upgrade.snapshot.base.zones.filter((z) =>
        upgrade.preview.affectedZoneIds.includes(z.id),
      ),
    ),
  });
}

export async function prepareRetranslation(db: Db, tenant: string) {
  await auditTransaction(db, async (trx, record) => {
    if ((await recoveryStatus(trx, "share")).mode !== "normal") return;
    await approvalLevel(trx, true);
    await publicationLock.execute(trx);
    const { number } = await trx
      .selectFrom("rule_base_version")
      .select("number")
      .orderBy("number", "desc")
      .executeTakeFirstOrThrow();
    await reconcileRetranslation(
      trx,
      tenant,
      number,
      await engineTransition(trx, number),
      record,
    );
  });
}

export type RetranslationPublicationContext =
  | {
      automaticAdoptEnvironmentIds: readonly string[];
      carryEnvironmentIds?: never;
    }
  | {
      carryEnvironmentIds: readonly string[];
      automaticAdoptEnvironmentIds?: never;
    };

/** Called by the common publisher under its Access, policy and publication locks. */
export async function scopeTranslationPublication(
  trx: Transaction<Database>,
  setId: string,
  snapshot: TranslationSnapshot,
  facts: VersionValue[],
  context: RetranslationPublicationContext | undefined,
  record: (event: AuditEvent) => void,
) {
  const {
    base_version: head,
    tenant_id: tenant,
    owner_id: owner,
  } = await trx
    .selectFrom("change_set")
    .select(["base_version", "tenant_id", "owner_id"])
    .where("id", "=", setId)
    .executeTakeFirstOrThrow();
  const upgrade = await engineTransition(trx, head);
  let pending = false;
  let carryOwed: { scope: string; path: string[]; level: ApprovalLevel }[] = [];
  if (upgrade) {
    const carry = new Set(
      context?.automaticAdoptEnvironmentIds ??
        context?.carryEnvironmentIds ??
        [],
    );
    const zones = upgrade.previous.base.zones.filter((z) =>
      upgrade.preview.affectedZoneIds.includes(z.id),
    );
    const held = new Set(
      zones
        .filter(
          (z) =>
            owner !== retranslationPublisher.id && !carry.has(z.environmentId),
        )
        .map((z) => z.id),
    );
    pending = held.size > 0;
    if (context?.automaticAdoptEnvironmentIds) {
      // Publication must use the same combined target that passed Stage 1.
      // A producer which passed only its Adopt bytes cannot clear the barrier.
      const expected = translateDraft({
        baseline: upgrade.previous.base,
        candidate: snapshot.base,
        stored: upgrade.previous,
        candidateInventory: snapshot.inventory,
        edits: [],
        engineReview: "carry",
        carryEnvironmentIds: context.automaticAdoptEnvironmentIds,
      });
      const targets = new Set(
        snapshot.base.zones
          .filter((z) => carry.has(z.environmentId))
          .map((z) => z.id),
      );
      const scoped = (nsgs: TranslationSnapshot["nsgs"]) =>
        nsgs
          .filter((n) => targets.has(n.zoneId))
          .sort((a, b) => a.managedNsgId.localeCompare(b.managedNsgId));
      if (
        !isDeepStrictEqual(
          scoped(expected.snapshot.nsgs),
          scoped(snapshot.nsgs),
        )
      )
        throw new Error(
          "Automatic Adopt requires the combined Re-translation write plan",
        );
    }
    if (pending || carry.size) {
      // Keep the candidate bytes already covered by Stage 1 in carried
      // Environments. Only restore the stored output for the pending remainder.
      snapshot = retainedTranslation(snapshot, upgrade.previous, held);
      facts = [
        ...facts.filter((f) => !translationFactKinds.some((k) => k === f.kind)),
        ...translationValues(snapshot),
      ];
    }
    const carried = zones.filter((z) => carry.has(z.environmentId));
    if (carried.length) {
      const nodes = await scopeNodes(trx, tenant),
        levels = await scopeApprovalLevels(trx, tenant);
      carryOwed = carried.map((z) => {
        const resolved = committedZonePath(nodes, z);
        const path = resolved.length ? resolved : ["instance"];
        const levelPath = resolved.length
          ? resolved
          : [
              "zone:" + z.id,
              "vnet:" + z.vnetId.toLowerCase(),
              "subscription:" + (z.vnetId.split("/")[2]?.toLowerCase() ?? ""),
              "environment:" + z.environmentId,
              "instance",
            ];
        return {
          scope: "zone:" + z.id,
          path,
          level: effectiveApprovalLevel(levels, levelPath),
        };
      });
    }
    // A carried proposal closes with this Version. Partial proposals rebase
    // below and receive a fresh Preview for their remaining Environments.
    if (owner !== retranslationPublisher.id)
      await reconcileRetranslation(
        trx,
        tenant,
        head,
        pending ? upgrade : undefined,
        record,
      );
  }
  return { snapshot, facts, pending, carryOwed };
}
