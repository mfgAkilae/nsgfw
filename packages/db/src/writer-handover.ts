import type { ObservedNsg } from "@nsgfw/model/inventory";
import { createHash } from "node:crypto";
import { sql, type Kysely } from "kysely";
import {
  hasRole,
  type AccessGrant,
  type AccessRole,
  scopePath,
} from "@nsgfw/model/access";
import type {
  HandoverConfirmation,
  HandoverEvidence,
  HandoverReview,
  ReadWriterEvidence,
  WriterObservation,
  WriterTarget,
} from "@nsgfw/model";
import type { Database } from "./index.js";
import {
  lockAccess,
  scopeNodes,
  sessionGrants,
  zonePath,
  type AccessActor,
} from "./access.js";
import { sameRetainedNsg, zoneOperations } from "./zone-onboarding.js";
import {
  effectiveApprovalLevel,
  scopeApprovalLevels,
} from "./scoped-approval.js";
import { verifiedPrecheckScopes } from "./precheck.js";
import { retiredZones } from "./retired-zones.js";

type Db = Kysely<Database>;
type Zone = Awaited<ReturnType<typeof zoneOperations>>[number]["value"];

export function writerPath(
  nodes: Awaited<ReturnType<typeof scopeNodes>>,
  zone: Pick<Zone, "id" | "vnetId" | "environmentId" | "subnetId">,
  nsgId?: string,
) {
  const subscription = zone.subnetId.toLowerCase().split("/")[2];
  if (
    !subscription ||
    (nsgId && nsgId.toLowerCase().split("/")[2] !== subscription)
  )
    return [];
  const vnet = "vnet:" + zone.vnetId.toLowerCase();
  const environment = "environment:" + zone.environmentId;
  const parent = scopePath(nodes, vnet);
  if (
    !parent.includes(environment) ||
    !parent.includes("subscription:" + subscription)
  )
    return [];
  const path = zonePath(nodes, zone.id, zone);
  return path.includes(vnet) && path.includes(environment) ? path : [];
}

export async function inspectWriters(
  reader: ReadWriterEvidence | undefined,
  target: WriterTarget,
  markers: ObservedNsg["recoveryMarkers"],
) {
  const observed = await reader?.(target).catch(() => []);
  const sources = (["markers", "resourceChanges", "activityLog"] as const).map(
    (source): WriterObservation => {
      const observation = observed?.find((entry) => entry.source === source);
      return observation
        ? { ...observation, findings: [...observation.findings] }
        : { source, status: "unknown", findings: [] };
    },
  );
  const repo = observed?.find((source) => source.source === "repository");
  if (repo) sources.push(repo);
  const liveMarkers = sources.find((source) => source.source === "markers");
  if (liveMarkers?.status === "unknown" && target.nsgId && markers) {
    const resourceId = target.nsgId.toLowerCase();
    const knownOwn =
      target.ownNsg &&
      markers["nsgfw-managed-by"]?.toLowerCase() ===
        target.instanceId.toLowerCase();
    if (!knownOwn) {
      for (const [operation, value] of Object.entries(markers)) {
        if (
          !liveMarkers.findings.some(
            (f) => f.resourceId === resourceId && f.operation === operation,
          )
        )
          liveMarkers.findings.push({ resourceId, operation, value });
      }
    }
  }
  const subnet = target.subnetId.toLowerCase();
  const vnet = subnet.split("/subnets/")[0];
  const nsg = target.nsgId?.toLowerCase();
  return sources.map(({ source, status, repositoryRevision, findings }) => {
    const inScope = findings.filter((finding) => {
      const id = finding.resourceId.toLowerCase();
      return (
        id === subnet ||
        id === vnet ||
        id === nsg ||
        (!!nsg && id.startsWith(nsg + "/securityrules/"))
      );
    });
    return {
      source,
      status: inScope.length === findings.length ? status : "unknown",
      ...(source === "repository" &&
        repositoryRevision && { repositoryRevision }),
      findings: [
        ...new Map(
          inScope.map((finding) => {
            // Normalize field order for the digest across providers and JSONB.
            const { resourceId, value, operation, at, recordId, client } =
              finding;
            const normalized = {
              resourceId: resourceId.toLowerCase(),
              value,
              ...(operation !== undefined && { operation }),
              ...(at !== undefined && { at }),
              ...(recordId !== undefined && { recordId }),
              ...(client !== undefined && { client }),
            };
            return [JSON.stringify(normalized), normalized] as const;
          }),
        ).entries(),
      ]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, finding]) => finding),
    };
  });
}

function checklist(
  sources: WriterObservation[],
  nsgId: string | undefined,
  instanceId: string,
  verifyUnknown: boolean,
) {
  const checks = new Set<HandoverEvidence["checks"][number]>();
  const foreign = new Set(
    sources
      .find((source) => source.source === "markers")
      ?.findings.filter(
        (finding) =>
          finding.operation === "nsgfw-managed-by" &&
          finding.value &&
          finding.value.toLowerCase() !== instanceId.toLowerCase(),
      )
      .map((finding) => finding.resourceId),
  );
  for (const { source, status, findings } of sources) {
    if (verifyUnknown && status === "unknown") checks.add("unknown");
    for (const f of findings) {
      if (
        source === "markers" &&
        f.operation?.startsWith("nsgfw-") &&
        foreign.has(f.resourceId)
      ) {
        checks.add("otherInstance");
      } else if (
        source === "repository" ||
        /terraform/i.test([f.client, f.value].join(" "))
      ) {
        checks.add(
          nsgId &&
            (f.resourceId === nsgId ||
              f.resourceId.startsWith(nsgId + "/securityrules/"))
            ? "terraformResource"
            : "terraformSubnet",
        );
      } else if (
        f.resourceId !== nsgId &&
        /bicep|arm template|azure resource manager|virtualnetworks\/write/i.test(
          [f.client, f.value, f.operation].join(" "),
        )
      ) {
        checks.add("armSubnet");
      } else {
        checks.add("otherWriter");
      }
    }
  }
  return [...checks].sort();
}

export async function handoverState(
  db: Db,
  tenant: string,
  setId: string,
  revision: number,
  grants: AccessGrant[],
  role: AccessRole,
  reader?: ReadWriterEvidence,
  scopes?: ReadonlySet<string>,
) {
  const onboardings = new Map<
    string,
    Awaited<ReturnType<typeof zoneOperations>>[number]
  >();
  for (const op of await zoneOperations(db, setId, revision)) {
    if (op.verb === "onboard") onboardings.set(op.value.id, op);
    if (op.verb === "remove") onboardings.delete(op.value.id);
  }
  const operations = [...onboardings.values()];
  if (!operations.length)
    return {
      evidence: [],
      paths: [],
      required: false,
      restricted: false,
      key: "",
    };
  const set = await db
    .selectFrom("change_set")
    .select("base_version")
    .where("tenant_id", "=", tenant)
    .where("id", "=", setId)
    .executeTakeFirstOrThrow();
  const nodes = await scopeNodes(db, tenant);
  const verified = reader && (await verifiedPrecheckScopes(db, tenant));
  const approvalLevels =
    role === "approver" && !scopes
      ? await scopeApprovalLevels(db, tenant)
      : undefined;
  const instance = await db
    .selectFrom("nsgfw_instance")
    .select("id")
    .executeTakeFirstOrThrow();
  const retired = await retiredZones(db, tenant, set.base_version);
  const evidence: HandoverEvidence[] = [];
  const paths: string[][] = [];
  let restricted = false;
  for (const { value: zone, pins } of operations.sort((a, b) =>
    a.value.id.localeCompare(b.value.id),
  )) {
    if (scopes && !scopes.has("zone:" + zone.id)) continue;
    if (!reader && !pins.import) continue;
    const retained = retired.find((value) => sameRetainedNsg(value, zone));
    if (
      pins.retainedNsg &&
      (!retained || !sameRetainedNsg(pins.retainedNsg, zone))
    ) {
      restricted = true;
      continue;
    }
    const nsgId = (pins.import?.nsgId ?? retained?.managedNsgId)?.toLowerCase();
    const snapshot =
      pins.import?.sourceReview?.current ??
      (nsgId && pins.import
        ? (
            await sql<{ snapshot: ObservedNsg }>`
      select snapshot
      from zone_import_snapshot where set_id=${setId} and nsg_id=${nsgId}`.execute(
              db,
            )
          ).rows[0]?.snapshot
        : undefined);
    if (!reader && !snapshot?.recoveryMarkers) continue;
    const path = writerPath(nodes, zone, nsgId);
    const subscription = zone.subnetId.toLowerCase().split("/")[2] ?? "";
    if (
      !hasRole(grants, role, path) ||
      (verified && verified.get(subscription) !== zone.environmentId) ||
      (approvalLevels &&
        effectiveApprovalLevel(approvalLevels, path) === "none")
    ) {
      restricted = true;
      continue;
    }
    paths.push(path);
    const target = {
      environmentId: zone.environmentId,
      subnetId: zone.subnetId.toLowerCase(),
      ...(nsgId && { nsgId }),
      instanceId: instance.id,
      ownNsg: !!(pins.recoveryImport || retained),
    };
    const sources = await inspectWriters(
      reader,
      target,
      snapshot ? snapshot.recoveryMarkers : undefined,
    );
    evidence.push({
      zoneId: zone.id,
      subnetId: target.subnetId,
      ...(nsgId && { nsgId }),
      disposition: pins.import?.disposition ?? (retained ? "adopt" : "swap"),
      sources,
      checks: checklist(sources, nsgId, instance.id, !!reader),
    });
  }
  const required = evidence.some((entry) => entry.checks.length > 0);
  const key = writerEvidenceKey(setId, revision, evidence);
  return { evidence, required, restricted, key, paths };
}

export function writerEvidenceKey(
  setId: string,
  revision: number,
  evidence: HandoverEvidence[],
) {
  return evidence.length
    ? createHash("sha256")
        .update(JSON.stringify([setId, revision, evidence]))
        .digest("hex")
    : "";
}

export type StoredHandover = Omit<HandoverConfirmation, "id"> & { id?: string };

export async function boundHandover(db: Db, setId: string) {
  return (
    await sql<{ handover: StoredHandover | null }>`
    select handover from change_set_submission where set_id=${setId} and not policy_pending
  `.execute(db)
  ).rows[0]?.handover;
}

export function handoverMatches(
  state: Awaited<ReturnType<typeof handoverState>>,
  confirmation: StoredHandover | null | undefined,
  revision: number,
) {
  return confirmation
    ? !!confirmation.id &&
        confirmation.revision === revision &&
        confirmation.key === state.key
    : !state.required;
}

export async function readHandover(
  db: Db,
  tenant: string,
  actor: AccessActor,
  setId: string,
  revision: number,
  reader?: ReadWriterEvidence,
) {
  return db.transaction().execute(async (trx) => {
    await lockAccess(trx);
    const grants = await sessionGrants(trx, tenant, actor, true);
    const set = (
      await sql<{ owner_id: string; submitted: boolean; participant: boolean }>`
      select s.owner_id, coalesce(u.revision=s.revision and not u.policy_pending, false) as submitted,
        (s.owner_id=${actor.id} or exists(select from change_set_coeditor c where c.set_id=s.id and c.editor_id=lower(${actor.id}))) as participant
      from change_set s left join change_set_submission u on u.set_id=s.id
      where s.tenant_id=${tenant} and s.id=${setId} and s.revision=${revision} and not s.discarded
        and not exists(select from version_commit v where v.set_id=s.id)
      for share of s
    `.execute(trx)
    ).rows[0];
    if (!set || !hasRole(grants, "viewer")) return { status: 404 } as const;
    const owner = set.owner_id === actor.id;
    if (!set.participant && !set.submitted) return { status: 404 } as const;
    const state = await handoverState(
      trx,
      tenant,
      setId,
      revision,
      grants,
      set.participant ? "viewer" : "approver",
      reader,
    );
    if (!set.participant && !state.evidence.length)
      return { status: 404 } as const;
    const currentGrants = await sessionGrants(trx, tenant, actor, true);
    const role = set.participant ? "viewer" : "approver";
    if (
      !hasRole(currentGrants, "viewer") ||
      state.paths.some((path) => !hasRole(currentGrants, role, path))
    )
      return { status: 404 } as const;
    const stored = set.submitted ? await boundHandover(trx, setId) : undefined;
    const visible = new Set(state.evidence.map((entry) => entry.zoneId));
    const canConfirm =
      owner &&
      !state.restricted &&
      state.paths.every((path) => hasRole(currentGrants, "editor", path)) &&
      state.evidence.length > 0;
    const confirmation = stored?.id && {
      ...stored,
      id: stored.id,
      key: owner && !state.restricted ? stored.key : "",
      evidence: stored.evidence.filter((entry) => visible.has(entry.zoneId)),
    };
    const stale =
      !state.restricted &&
      !handoverMatches(state, stored, revision) &&
      set.submitted;
    const body: HandoverReview = {
      evidence: state.evidence,
      canConfirm,
      required: state.required,
      stale,
      ...(canConfirm && { key: state.key }),
      ...(confirmation && confirmation.evidence.length && { confirmation }),
    };
    return { status: 200, body } as const;
  });
}
