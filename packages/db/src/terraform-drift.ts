import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely } from "kysely";
import { hasRole, type AccessGrant } from "@nsgfw/model/access";
import type { TerraformDriftRoot } from "@nsgfw/model/deployments";
import {
  terraformRoot,
  type TerraformSettings,
} from "@nsgfw/model/environments";
import type { Zone } from "@nsgfw/model";
import {
  committedZonePath,
  lockAccess,
  scopeNodes,
  sessionGrants,
  type AccessActor,
} from "./access.js";
import { auditTransaction, zoneScopes } from "./audit-log.js";
import { publicationLock } from "./deployment-plan.js";
import {
  armBaseline,
  deployedArmCheckpoint,
  type DeployedArmCheckpoint,
} from "./deployed-arm-checkpoint.js";
import { recoveryStatus } from "./instance-recovery.js";
import { memberCheckpoint } from "./member-drift.js";
import type { Database } from "./index.js";

type Db = Kysely<Database>;

export function terraformContractPath(root: string) {
  return (root === "." ? "" : root + "/") + "nsgfw.contract.json";
}

export function terraformContractHash(bytes: string) {
  return createHash("sha256").update(bytes).digest("hex");
}

const sections = ["nsgs", "subnetAssociations", "asgs", "asgMemberships"];
const editLimit = 200;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// JSONB returns object fields in its own order.
function sortedFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedFields);
  const object = record(value);
  return object
    ? Object.fromEntries(
        Object.keys(object)
          .sort()
          .map((key) => [key, sortedFields(object[key])]),
      )
    : value;
}

/** Fingerprint of one Drift finding: the Deployed checkpoint and how Azure differs from it. */
export function terraformDriftHash(baseline: unknown, differences: unknown) {
  return terraformContractHash(
    JSON.stringify(sortedFields([baseline, differences])),
  );
}

/** The Deployed checkpoints Drift detection compares Azure with, by lower-case resource ID. */
export async function terraformDriftCheckpoints(db: Db, env: string) {
  const { rows } = await sql<{
    resource_id: string;
    checkpoint: DeployedArmCheckpoint;
  }>`select lower(s.resource_id) resource_id,${deployedArmCheckpoint} checkpoint
    from deployed_state s where s.environment_id=${env}
    union all select lower(m.resource_id),${memberCheckpoint} from deployed_member m
    where m.environment_id=${env}`.execute(db);
  return new Map(
    rows.map((row) => [
      row.resource_id,
      { checkpoint: row.checkpoint, baseline: armBaseline(row.checkpoint) },
    ]),
  );
}

/** Resource keys whose entry differs between the written and the observed Data contract. */
export function terraformContractEdits(
  written: string,
  observed: string | null,
): string[] {
  const left = record(JSON.parse(written));
  if (!left) throw new Error("Invalid written Data contract");
  let right: Record<string, unknown> | undefined;
  try {
    right = observed === null ? undefined : record(JSON.parse(observed));
  } catch {
    right = undefined;
  }
  const changed = new Set<string>();
  const compare = (
    a: Record<string, unknown> | undefined,
    b: Record<string, unknown> | undefined,
  ) => {
    for (const key of new Set([
      ...Object.keys(a ?? {}),
      ...Object.keys(b ?? {}),
    ]))
      if (!isDeepStrictEqual(a?.[key], b?.[key])) changed.add(key);
  };
  const whole =
    !right || !isDeepStrictEqual(left.contractVersion, right.contractVersion);
  for (const section of sections)
    compare(
      record(left[section]),
      whole ? undefined : record(right?.[section]),
    );
  for (const section of ["nsgs", "asgs", "asgMemberships"])
    compare(
      record(record(left.imports)?.[section]),
      whole ? undefined : record(record(right?.imports)?.[section]),
    );
  return [...changed]
    .map((key) => key.toLowerCase().slice(0, 4096))
    .sort()
    .slice(0, editLimit);
}

export async function dueTerraformContractChecks(db: Db, tenant: string) {
  return (
    await sql<{ id: string; tenant_id: string }>`
    select e.id,e.tenant_id from environment e
    left join terraform_contract_check c on c.environment_id=e.id
    where e.tenant_id=${tenant} and e.deployment_mode='Terraform'
      and (c.checked_at is null or c.checked_at<=clock_timestamp()-make_interval(mins=>e.drift_poll_minutes))
      and (c.attempted_at is null or c.attempted_at<=clock_timestamp()-interval '1 minute')
    order by e.id
  `.execute(db)
  ).rows;
}

export interface TerraformContractObservation {
  root: string;
  path: string;
  written: string;
  revision: string | null;
  writtenAt: Date | null;
  observed: string | null;
  edit: null | {
    commit: string | null;
    author: string | null;
    committedAt: string | null;
    resources: string[];
  };
}

async function currentZones(db: Db, tenant: string, env?: string) {
  return (
    await sql<{ value: Zone }>`
    select z.value from rule_base_value z
    join environment e on e.id::text=z.value->>'environmentId'
    where z.kind='zone' and z.end_version is null and e.tenant_id=${tenant}
      ${env ? sql`and e.id=${env}` : sql``}
  `.execute(db)
  ).rows.map((row) => row.value);
}

/**
 * The current Zones of the resources. A resource outside every current Zone,
 * or a cut-off hand edit list, keeps the finding at the Environment.
 */
function resourceScope(
  zones: readonly Zone[],
  env: string,
  resources: string[],
  truncated: boolean,
) {
  const keys = new Set(resources);
  const affected = zones.filter(
    (zone) =>
      zone.environmentId === env &&
      (keys.has(zone.managedNsgId.toLowerCase()) ||
        keys.has(zone.subnetId.toLowerCase())),
  );
  const zoned = new Set(
    affected.flatMap((zone) => [
      zone.managedNsgId.toLowerCase(),
      zone.subnetId.toLowerCase(),
    ]),
  );
  return {
    zones: affected,
    whole: truncated || resources.some((id) => !zoned.has(id)),
  };
}

function scopeList(env: string, scope: ReturnType<typeof resourceScope>) {
  return [
    ...new Set([
      "environment:" + env,
      ...(scope.whole ? [] : zoneScopes(scope.zones)),
    ]),
  ];
}

/**
 * Store one Data contract comparison of the base branch. `null` records an
 * incomplete read, which keeps the previous findings.
 */
export async function saveTerraformContractCheck(
  db: Db,
  tenant: string,
  env: string,
  revision: number,
  observations: readonly TerraformContractObservation[] | null,
) {
  await auditTransaction(db, async (trx, record) => {
    const {
      rows: [current],
    } = await sql<{ revision: number }>`select revision from environment
      where id=${env} and tenant_id=${tenant} and deployment_mode='Terraform' for share`.execute(
      trx,
    );
    if (current?.revision !== revision) return;
    if (!observations) {
      await sql`insert into terraform_contract_check(environment_id,attempted_at,unavailable)
        values(${env},clock_timestamp(),true)
        on conflict(environment_id) do update set attempted_at=excluded.attempted_at,unavailable=true`.execute(
        trx,
      );
      return;
    }
    const zones = await currentZones(trx, tenant, env);
    const prior = new Map(
      (
        await sql<{
          path: string;
          written: string;
          observed: string | null;
          detected_at: Date | null;
          edit_resources: string[] | null;
        }>`select path,written,observed,detected_at,edit_resources from terraform_contract_file
          where environment_id=${env} for update`.execute(trx)
      ).rows.map((row) => [row.path, row]),
    );
    for (const observation of observations) {
      const previous = prior.get(observation.path);
      const edit = observation.edit;
      const known =
        previous?.written === observation.written &&
        previous.observed === observation.observed
          ? previous.detected_at
          : null;
      const same = Boolean(edit && known);
      await sql`insert into terraform_contract_file(environment_id,path,root,revision,written,written_at,observed,
          edit_commit,edit_author,edit_committed_at,edit_resources,detected_at,checked_at)
        values(${env},${observation.path},${observation.root},${observation.revision},${observation.written},
          ${observation.writtenAt},${observation.observed},${edit?.commit ?? null},${edit?.author ?? null},
          ${edit?.committedAt ?? null}::timestamptz,${edit ? JSON.stringify(edit.resources) : null}::jsonb,
          ${edit ? (known ?? sql`clock_timestamp()`) : null},clock_timestamp())
        on conflict(environment_id,path) do update set root=excluded.root,revision=excluded.revision,
          written=excluded.written,written_at=excluded.written_at,observed=excluded.observed,
          edit_commit=excluded.edit_commit,edit_author=excluded.edit_author,edit_committed_at=excluded.edit_committed_at,
          edit_resources=excluded.edit_resources,detected_at=excluded.detected_at,checked_at=excluded.checked_at`.execute(
        trx,
      );
      if ((edit && !same) || (!edit && previous?.detected_at)) {
        const resources = edit?.resources ?? previous?.edit_resources ?? [];
        record({
          tenantId: tenant,
          actorId: "nsgfw",
          actor: "nsgfw",
          kind: "automatic",
          action: "contractDrift",
          subject: observation.path,
          reason: edit
            ? "The Data contract on the base branch differs from what nsgfw wrote."
            : "The Data contract on the base branch matches what nsgfw wrote.",
          result: edit ? "detected" : "cleared",
          scopes: scopeList(
            env,
            resourceScope(zones, env, resources, resources.length >= editLimit),
          ),
        });
      }
    }
    const paths = observations.map((o) => o.path);
    await sql`delete from terraform_contract_file where environment_id=${env}
      and not (path = any(${paths}::text[]))`.execute(trx);
    await sql`insert into terraform_contract_check(environment_id,attempted_at,checked_at,unavailable)
      values(${env},clock_timestamp(),clock_timestamp(),false)
      on conflict(environment_id) do update set attempted_at=excluded.attempted_at,
        checked_at=excluded.checked_at,unavailable=false`.execute(trx);
  });
}

interface RootFindings {
  environmentId: string;
  environmentName: string;
  root: string;
  path: string;
  drift: { resourceId: string; baseline: unknown; differences: unknown }[];
  file: {
    revision: string | null;
    written: string;
    writtenAt: string | null;
    observed: string | null;
    checkedAt: string;
    edit: null | {
      commit: string | null;
      author: string | null;
      committedAt: string | null;
      detectedAt: string;
      resources: string[];
    };
  } | null;
  unavailable: boolean;
  resources: string[];
  /** The hand edit list reached its limit, so it may omit resources. */
  truncated: boolean;
  reviewed: string;
}

/** Drift and hand edits per Terraform root module, with a fingerprint of what they hold. */
export async function terraformRootFindings(
  db: Db,
  tenant: string,
  env?: string,
) {
  // ARM-only installations never read the Terraform tables.
  const terraform = (
    await sql<{
      id: string;
      name: string;
      settings: TerraformSettings | null;
    }>`select e.id,e.name,e.terraform_settings settings from environment e
      where e.tenant_id=${tenant} and e.deployment_mode='Terraform'
        ${env ? sql`and e.id=${env}` : sql``} order by e.name,e.id`.execute(db)
  ).rows;
  if (!terraform.length) return [];
  const ids = terraform.map((e) => e.id);
  const unavailable = new Set(
    (
      await sql<{
        environment_id: string;
      }>`select environment_id from terraform_contract_check
        where environment_id=any(${ids}::uuid[]) and unavailable`.execute(db)
    ).rows.map((row) => row.environment_id),
  );
  const environments = terraform.map((e) => ({
    ...e,
    unavailable: unavailable.has(e.id),
  }));
  // Every apply of a root writes its confirmed membership (ADR 0010). A
  // deleted network interface leaves through an Adopt instead (ADR 0006).
  // An interface outside every Managed ASG has no association the apply
  // could remove, so its Drift stays with the resource.
  const drift = (
    await sql<{
      environment_id: string;
      resource_id: string;
      baseline: unknown;
      differences: unknown;
    }>`select d.environment_id,d.resource_id,d.baseline,d.differences from resource_drift d
      where d.environment_id=any(${ids}::uuid[]) and (exists(select from deployed_state s
        where s.environment_id=d.environment_id and s.kind=d.kind and lower(s.resource_id)=d.resource_id
        and ${deployedArmCheckpoint}=d.baseline)
        or (d.kind in ('asg','nic') and d.member->>'privateEndpoint' is null
          and not (d.kind='nic' and d.differences @> '[{"field":"resource"}]'::jsonb)
          and exists(select from deployed_member m where m.environment_id=d.environment_id
            and m.kind=d.kind and lower(m.resource_id)=d.resource_id and ${memberCheckpoint}=d.baseline
            and (m.kind='asg' or jsonb_array_length(m.value->'asgs')>0))))
      and not exists(select from arm_resource_write w where w.environment_id=d.environment_id
        and lower(w.resource_id)=d.resource_id and w.status='inflight')
      order by d.resource_id`.execute(db)
  ).rows;
  const files = (
    await sql<{
      environment_id: string;
      path: string;
      root: string;
      revision: string | null;
      written: string;
      written_at: string | null;
      observed: string | null;
      checked_at: string;
      edit_commit: string | null;
      edit_author: string | null;
      edit_committed_at: string | null;
      edit_resources: string[] | null;
      detected_at: string | null;
    }>`select environment_id,path,root,revision,written,to_jsonb(written_at)#>>'{}' written_at,observed,
        to_jsonb(checked_at)#>>'{}' checked_at,edit_commit,edit_author,to_jsonb(edit_committed_at)#>>'{}' edit_committed_at,
        edit_resources,to_jsonb(detected_at)#>>'{}' detected_at
      from terraform_contract_file where environment_id=any(${ids}::uuid[]) order by path`.execute(
      db,
    )
  ).rows;
  const findings = new Map<string, RootFindings>();
  const entry = (environment: (typeof environments)[number], root: string) => {
    const key = environment.id + "\n" + root;
    let found = findings.get(key);
    if (!found) {
      found = {
        environmentId: environment.id,
        environmentName: environment.name,
        root,
        path: terraformContractPath(root),
        drift: [],
        file: null,
        unavailable: environment.unavailable,
        resources: [],
        truncated: false,
        reviewed: "",
      };
      findings.set(key, found);
    }
    return found;
  };
  const byId = new Map(environments.map((e) => [e.id, e]));
  for (const row of files) {
    const environment = byId.get(row.environment_id);
    if (!environment) continue;
    entry(environment, row.root).file = {
      revision: row.revision,
      written: row.written,
      writtenAt: row.written_at,
      observed: row.observed,
      checkedAt: row.checked_at,
      edit:
        row.detected_at && row.edit_resources
          ? {
              commit: row.edit_commit,
              author: row.edit_author,
              committedAt: row.edit_committed_at,
              detectedAt: row.detected_at,
              resources: row.edit_resources,
            }
          : null,
    };
  }
  for (const row of drift) {
    const environment = byId.get(row.environment_id);
    const subscription = row.resource_id.split("/")[2];
    if (!environment?.settings || !subscription) continue;
    entry(
      environment,
      terraformRoot(environment.settings.pathPattern, subscription),
    ).drift.push({
      resourceId: row.resource_id,
      baseline: row.baseline,
      differences: row.differences,
    });
  }
  for (const found of findings.values()) {
    const edit = found.file?.edit;
    found.resources = [
      ...new Set([
        ...found.drift.map((d) => d.resourceId),
        ...(edit?.resources ?? []),
      ]),
    ].sort();
    found.truncated = (edit?.resources.length ?? 0) >= editLimit;
    found.reviewed = terraformContractHash(
      JSON.stringify([
        found.drift.map((d) => [d.resourceId, d.baseline, d.differences]),
        edit && found.file ? [found.file.written, found.file.observed] : null,
      ]),
    );
  }
  return [...findings.values()];
}

function editorRoles(
  grants: AccessGrant[],
  nodes: Awaited<ReturnType<typeof scopeNodes>>,
  scope: ReturnType<typeof resourceScope>,
  env: string,
) {
  const environment = ["environment:" + env, "instance"];
  const zones = scope.whole ? [] : scope.zones;
  return {
    visible: zones.length
      ? zones.some((z) =>
          hasRole(grants, "viewer", committedZonePath(nodes, z)),
        )
      : hasRole(grants, "viewer", environment),
    editor: zones.length
      ? zones.every((z) =>
          hasRole(grants, "editor", committedZonePath(nodes, z)),
        )
      : hasRole(grants, "editor", environment),
  };
}

export async function terraformDriftView(
  db: Db,
  tenant: string,
  grants: AccessGrant[],
  overwriteMode: "held" | "normal" | "recovery",
): Promise<TerraformDriftRoot[]> {
  const findings = await terraformRootFindings(db, tenant);
  if (!findings.length) return [];
  const nodes = await scopeNodes(db, tenant);
  const zones = await currentZones(db, tenant);
  const ids = [...new Set(findings.map((f) => f.environmentId))];
  const confirmations = (
    await sql<{
      environment_id: string;
      resource_id: string;
      confirmed_at: string | null;
    }>`select environment_id,lower(resource_id) resource_id,to_jsonb(confirmed_at)#>>'{}' confirmed_at
      from deployed_state where environment_id=any(${ids}::uuid[]) and confirmed_at is not null`.execute(
      db,
    )
  ).rows;
  const overwrites = (
    await sql<{
      environment_id: string;
      root: string;
      consumed: boolean;
      error: string | null;
      requested_at: string;
      actor_name: string;
      status: string | null;
      pull: { number: number; url: string; state: string } | null;
    }>`select distinct on (o.environment_id,o.root) o.environment_id,o.root,o.consumed,o.error,
        to_jsonb(o.requested_at)#>>'{}' requested_at,o.actor_name,s.status,s.pull
      from terraform_overwrite o left join terraform_stage s
        on (s.environment_id,s.version,s.position)=(o.environment_id,o.version,o.position)
      where o.environment_id=any(${ids}::uuid[])
      order by o.environment_id,o.root,o.requested_at desc`.execute(db)
  ).rows;
  const settings = new Map(
    (
      await sql<{ id: string; settings: TerraformSettings | null }>`
      select id,terraform_settings settings from environment where id=any(${ids}::uuid[])`.execute(
        db,
      )
    ).rows.map((row) => [row.id, row.settings]),
  );
  return findings.flatMap((found) => {
    const scope = resourceScope(
      zones,
      found.environmentId,
      found.resources,
      found.truncated,
    );
    const affected = scope.zones;
    const canReadEnvironment = hasRole(grants, "viewer", [
      "environment:" + found.environmentId,
      "instance",
    ]);
    const roles = editorRoles(grants, nodes, scope, found.environmentId);
    const visibleZones = affected.filter((z) =>
      hasRole(grants, "viewer", committedZonePath(nodes, z)),
    );
    if (
      !canReadEnvironment &&
      (scope.whole ||
        !(affected.length && visibleZones.length === affected.length))
    )
      return [];
    const pattern = settings.get(found.environmentId)?.pathPattern;
    const observedAt =
      confirmations
        .filter(
          (row) =>
            row.environment_id === found.environmentId &&
            pattern !== undefined &&
            terraformRoot(pattern, row.resource_id.split("/")[2] ?? "") ===
              found.root &&
            row.confirmed_at,
        )
        .map((row) => row.confirmed_at as string)
        .sort()
        .at(-1) ?? null;
    const overwrite = overwrites.find(
      (o) => o.environment_id === found.environmentId && o.root === found.root,
    );
    const edit = found.file?.edit;
    const open = found.drift.length > 0 || Boolean(edit);
    return [
      {
        environmentId: found.environmentId,
        environmentName: found.environmentName,
        root: found.root,
        path: found.path,
        revision: found.file?.revision ?? null,
        writtenAt: found.file?.writtenAt ?? null,
        observedAt,
        checkedAt: found.file?.checkedAt ?? null,
        unavailable: found.unavailable,
        // Repository metadata follows the Deployment view: Environment readers only.
        handEdit:
          edit && found.file
            ? {
                commit: canReadEnvironment ? edit.commit : null,
                author: canReadEnvironment ? edit.author : null,
                committedAt: edit.committedAt,
                detectedAt: edit.detectedAt,
                missing: found.file.observed === null,
                resources: edit.resources,
              }
            : null,
        resources: found.resources,
        zones: visibleZones.map((z) => z.name),
        canOverwrite:
          open &&
          overwriteMode === "normal" &&
          !found.unavailable &&
          roles.editor,
        reviewed: found.reviewed,
        overwrite: overwrite
          ? {
              status: (!overwrite.consumed
                ? "queued"
                : // A merge nsgfw cannot vouch for closes the stage.
                  overwrite.status === "closed" &&
                    overwrite.pull?.state === "merged"
                  ? "failed"
                  : (overwrite.status ??
                    (overwrite.error
                      ? "failed"
                      : "publishing"))) as NonNullable<
                TerraformDriftRoot["overwrite"]
              >["status"],
              requestedAt: overwrite.requested_at,
              actor: canReadEnvironment ? overwrite.actor_name : null,
              number: canReadEnvironment
                ? (overwrite.pull?.number ?? null)
                : null,
              url: canReadEnvironment ? (overwrite.pull?.url ?? null) : null,
              // A rejection can name a resource outside the reviewed Zones.
              error: canReadEnvironment ? overwrite.error : null,
            }
          : null,
      },
    ];
  });
}

export interface TerraformOverwriteSelection {
  environmentId: string;
  root: string;
  reviewed: string;
}

/** What the requester reviewed; the worker re-reads both sources against it. */
export interface TerraformOverwriteFindings {
  resources: string[];
  /** terraformDriftHash per resource with Azure Drift. */
  drift: Record<string, string>;
  /** Hashes of the Data contract file nsgfw wrote and the base branch held. */
  contract: { written: string; observed: string | null } | null;
  edit: {
    commit: string | null;
    written: string;
    observed: string | null;
  } | null;
}

function principal(actor: AccessActor) {
  return "sessionHash" in actor
    ? { id: actor.id, sessionHash: actor.sessionHash }
    : {
        id: actor.id,
        tenantId: actor.tenantId,
        instanceAdmin: actor.instanceAdmin,
        expiresAt: actor.expiresAt,
        kind: actor.kind,
      };
}

/** Queue one pull request that restores the Data contract and the Deployed state of a root module. */
export async function requestTerraformOverwrite(
  db: Db,
  tenant: string,
  actor: AccessActor & { name: string },
  selection: TerraformOverwriteSelection,
) {
  const { environmentId: env, root, reviewed } = selection;
  return auditTransaction(db, async (trx, record) => {
    await lockAccess(trx);
    await publicationLock.execute(trx);
    const recovery = await recoveryStatus(trx);
    if (
      !recovery.checkComplete ||
      recovery.identityDecisionRequired ||
      recovery.mode !== "normal"
    )
      return 409;
    const {
      rows: [environment],
    } = await sql<{ inventory: string }>`select inventory from environment
      where id=${env} and tenant_id=${tenant} and deployment_mode='Terraform'`.execute(
      trx,
    );
    if (!environment) return 404;
    const found = (await terraformRootFindings(trx, tenant, env)).find(
      (f) => f.root === root,
    );
    const scope = resourceScope(
      await currentZones(trx, tenant, env),
      env,
      found?.resources ?? [],
      found?.truncated ?? false,
    );
    const roles = editorRoles(
      await sessionGrants(trx, tenant, actor),
      await scopeNodes(trx, tenant),
      scope,
      env,
    );
    if (!roles.visible) return 404;
    if (!roles.editor) return 403;
    if (
      !found ||
      found.reviewed !== reviewed ||
      found.unavailable ||
      (!found.drift.length && !found.file?.edit) ||
      environment.inventory !== "verified"
    )
      return 409;
    const scopes = scopeList(env, scope);
    const findings: TerraformOverwriteFindings = {
      resources: found.resources,
      drift: Object.fromEntries(
        found.drift.map((d) => [
          d.resourceId,
          terraformDriftHash(d.baseline, d.differences),
        ]),
      ),
      contract: found.file
        ? { written: found.file.written, observed: found.file.observed }
        : null,
      edit: found.file?.edit
        ? {
            commit: found.file.edit.commit,
            written: found.file.written,
            observed: found.file.observed,
          }
        : null,
    };
    const result = await sql<{ id: string }>`
      insert into terraform_overwrite(environment_id,version,root,path,reviewed,findings,scopes,actor_name,actor)
      select ${env},j.version,${root},${found.path},${reviewed},${JSON.stringify(
        findings,
      )}::jsonb,${JSON.stringify(scopes)}::jsonb,${actor.name},${JSON.stringify(principal(actor))}::jsonb
      from (select version,status from arm_deployment where environment_id=${env} order by version desc limit 1) j
      where j.status in ('deployed','failed','waiting')
        and not exists(select from recovery_handover h where h.environment_id=${env} and h.confirmed_at is null)
        and not exists(select from terraform_stage s where s.environment_id=${env} and s.status in ('publishing','open','merged'))
      on conflict do nothing returning id`.execute(trx);
    if (!result.rows.length) return 409;
    record({
      tenantId: tenant,
      actorId: actor.id,
      actor: actor.name,
      kind: "deployments",
      action: "overwriteDrift",
      subject: found.path,
      reason:
        "Restore the Data contract and the Deployed state through a pull request.",
      scopes,
      result: "queued",
    });
    return 202;
  });
}

/** The requester must still hold the editor Role when the worker opens the pull request. */
export async function terraformOverwriteStillAllowed(
  db: Db,
  tenant: string,
  env: string,
  found: { resources: string[]; truncated: boolean },
  actor: AccessActor,
) {
  return editorRoles(
    await sessionGrants(db, tenant, actor),
    await scopeNodes(db, tenant),
    resourceScope(
      await currentZones(db, tenant, env),
      env,
      found.resources,
      found.truncated,
    ),
    env,
  ).editor;
}
