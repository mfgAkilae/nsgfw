import { isDeepStrictEqual } from "node:util";
import { armDifferences, armMatches } from "@nsgfw/azure";
import { sql } from "kysely";
import { engineVersion } from "@nsgfw/engine";
import {
  ForeignBranch,
  UnverifiableRevision,
  type PullRequest,
  type RepositoryWriter,
} from "@nsgfw/git";
import {
  appendAudit,
  terraformContractHash,
  terraformDriftCheckpoints,
  terraformDriftHash,
  terraformOverwriteStillAllowed,
  terraformOverwriteSuperseded,
  terraformRootFindings,
  verifyHandoverMarkers,
  type AccessActor,
  type openDatabase,
  type TerraformOverwriteFindings,
} from "@nsgfw/db";
import type { ArmTarget, TerraformSettings } from "@nsgfw/model/environments";
import { handoverReader } from "./recovery-handover.js";
import { TerraformMembershipChanged } from "./terraform-membership.js";
import type { DriftDifference } from "@nsgfw/model/deployments";
import { mergedInRecovery, releaseRecoveryPull } from "./terraform-recovery.js";
import {
  aheadWrites,
  importKey,
  importRefusal,
  ipv6CopyRefusal,
  ipv6UnionRefusal,
  rootMembers,
  stageBaselines,
  stageFiles,
  terraformAhead,
  type ArmReader,
  type MemberImport,
  type Stage,
} from "./terraform-stages.js";

type Db = ReturnType<typeof openDatabase>;
interface Overwrite {
  id: string;
  version: number;
  root: string;
  path: string;
  reviewed: string;
  findings: TerraformOverwriteFindings;
  actor: AccessActor | null;
  scopes: string[];
  /** The stage that imports the associations someone attached by hand. The
   * Overwrite's next stage deletes them (ADR 0010). */
  import_position: number | null;
}
const overwriteColumns = sql`id,version,root,path,reviewed,findings,actor,scopes,import_position`;

/** The import stage of an Overwrite, once it has one. */
async function importStage(trx: Db, env: string, overwrite: Overwrite) {
  if (overwrite.import_position === null) return undefined;
  const {
    rows: [stage],
  } = await sql<Pick<Stage, "position" | "files" | "member_imports">>`
    select position,files,member_imports from terraform_stage
    where environment_id=${env} and version=${overwrite.version} and position=${overwrite.import_position}`.execute(
    trx,
  );
  return stage;
}

/** Associations of Managed ASGs that someone attached by hand and the
 * Terraform state does not hold. Creating or removing one is not in an
 * apply's power until the state holds it, so the Overwrite imports them. */
async function attachedByHand(
  trx: Db,
  env: string,
  found: { drift: { resourceId: string; differences: unknown }[] },
  path: string,
) {
  const { rows } = await sql<{
    kind: string;
    key: string;
    resource_id: string;
  }>`select kind,lower(resource_id) key,resource_id from deployed_member where environment_id=${env}`.execute(
    trx,
  );
  const original = new Map(
    rows.map((row) => [row.kind + row.key, row.resource_id]),
  );
  const ahead = await terraformAhead(trx, env, [path]);
  const pairs = new Map<string, MemberImport>();
  for (const drift of found.drift) {
    const nic = drift.resourceId.toLowerCase();
    if (!nic.includes("/providers/microsoft.network/networkinterfaces/"))
      continue;
    for (const difference of drift.differences as DriftDifference[]) {
      const asg = /^applicationSecurityGroups\/(.+)$/.exec(
        difference.field,
      )?.[1];
      const asgId = asg && original.get("asg" + asg.toLowerCase());
      if (
        !asgId ||
        difference.deployed !== "false" ||
        !["true", '"partial"'].includes(difference.azure)
      )
        continue;
      const pair = {
        networkInterfaceId: original.get("nic" + nic) ?? drift.resourceId,
        asgId,
      };
      if (ahead.get(importKey(pair)) !== true) pairs.set(importKey(pair), pair);
    }
  }
  return [...pairs.values()];
}

class OverwriteRejected extends Error {}

// The worker records how each Overwrite pull request ended.
function auditOutcome(
  trx: Db,
  tenant: string,
  overwrite: Overwrite,
  result: "observed" | "closed" | "applyTimeout",
  reason: string,
) {
  return appendAudit(trx, [
    {
      tenantId: tenant,
      actorId: "nsgfw",
      actor: "nsgfw",
      kind: "deployments",
      action: "terraformOverwrite",
      subject: overwrite.path,
      reason,
      result,
      scopes: overwrite.scopes,
    },
  ]);
}

const applyFailure =
  "Terraform pull request merged, but Azure did not show the contract before the apply timeout.";
const supersededFailure = terraformOverwriteSuperseded;
const resumedFailure =
  "The Deployment of this Version resumed before the Overwrite pull request opened.";
const foreignHeadFailure =
  "The Overwrite pull request holds commits nsgfw did not write.";
const foreignMergeFailure =
  "The merged Overwrite pull request holds changes nsgfw did not write.";
const unverifiedMergeFailure =
  "The merged Overwrite pull request could not be verified: ";
const recoveryMergeFailure =
  "The Overwrite pull request merged during Recovery mode.";

/**
 * Overwrite in Terraform mode is a pull request that writes the Deployed state
 * of one root module with a new revision value. It keeps the single nsgfw pull
 * request of the Environment and never changes a Deployment's writes.
 * Returns null when neither an Overwrite stage nor a request is pending.
 */
export async function terraformOverwriteStep(
  trx: Db,
  tenant: string,
  env: string,
  settings: TerraformSettings,
  git: RepositoryWriter,
  armReader: ArmReader,
  // A batched Version waits for the active stage instead of superseding it.
  job: { version: number; status: string; batched: boolean },
  active: Stage | undefined,
  deadlineOnly: boolean,
): Promise<boolean | undefined | null> {
  if (active) {
    const {
      rows: [overwrite],
    } = await sql<Overwrite>`select ${overwriteColumns} from terraform_overwrite
      where environment_id=${env} and version=${active.version} and position=${active.position}`.execute(
      trx,
    );
    if (!overwrite) return null;
    if (active.status === "merged") {
      if (deadlineOnly && !active.expired) return undefined;
      await observeOverwrite(
        trx,
        tenant,
        env,
        settings,
        git,
        armReader,
        active,
        overwrite,
      );
      return active.expired === true;
    }
    if (!deadlineOnly)
      await publishOverwrite(
        trx,
        tenant,
        env,
        settings,
        git,
        armReader,
        active,
        overwrite,
        active.copied === true ||
          (job.version > active.version && !job.batched),
      );
    return undefined;
  }
  if (deadlineOnly) return null;
  const {
    rows: [pending],
  } = await sql<Overwrite>`select ${overwriteColumns} from terraform_overwrite
    where environment_id=${env} and not consumed for update`.execute(trx);
  if (!pending) return null;
  await dispatchOverwrite(trx, tenant, env, settings, job, pending);
  return undefined;
}

async function dispatchOverwrite(
  trx: Db,
  tenant: string,
  env: string,
  settings: TerraformSettings,
  job: { version: number; status: string; batched: boolean },
  overwrite: Overwrite,
) {
  const reject = (error: string) =>
    sql`update terraform_overwrite set consumed=true,error=${error} where id=${overwrite.id}`.execute(
      trx,
    );
  if (job.version !== overwrite.version) {
    if (!job.batched) return reject(supersededFailure);
  } else if (!["deployed", "failed", "waiting"].includes(job.status))
    return reject(resumedFailure);
  const found = (await terraformRootFindings(trx, tenant, env)).find(
    (f) => f.root === overwrite.root,
  );
  if (!found || found.reviewed !== overwrite.reviewed)
    return reject("The reviewed Drift changed before the pull request opened.");
  if (
    !overwrite.actor ||
    !(await terraformOverwriteStillAllowed(
      trx,
      tenant,
      env,
      found,
      overwrite.actor,
    ))
  )
    return reject("The requester no longer holds the editor Role.");
  const {
    rows: [next],
  } = await sql<{ position: number }>`
    select coalesce(max(position), -1)+1 as position from terraform_stage
    where environment_id=${env} and version=${overwrite.version}
  `.execute(trx);
  const position = next?.position ?? 0;
  const imports = await attachedByHand(trx, env, found, overwrite.path);
  let files: Record<string, string>;
  try {
    files = await stageFiles(
      trx,
      env,
      settings,
      { version: overwrite.version, position },
      [],
      engineVersion,
      [overwrite.root],
      imports,
    );
  } catch (error) {
    return reject(error instanceof Error ? error.message : "Invalid target.");
  }
  if (!isDeepStrictEqual(Object.keys(files), [overwrite.path]))
    return reject("The root module is outside this Environment.");
  await sql`insert into terraform_stage(environment_id,version,position,write_ids,files,member_imports)
    values (${env},${overwrite.version},${position},'{}'::text[],${JSON.stringify(files)}::jsonb,${JSON.stringify(imports)}::jsonb)`.execute(
    trx,
  );
  await sql`update terraform_overwrite set consumed=true,position=${position},
    import_position=${imports.length ? position : null} where id=${overwrite.id}`.execute(
    trx,
  );
}

/** After Azure showed the import stage, the next stage of the Overwrite
 * writes the root without the imported associations, so its apply deletes
 * them. */
async function dispatchRemoval(
  trx: Db,
  tenant: string,
  env: string,
  settings: TerraformSettings,
  overwrite: Overwrite,
) {
  const {
    rows: [next],
  } = await sql<{ position: number }>`
    select coalesce(max(position), -1)+1 as position from terraform_stage
    where environment_id=${env} and version=${overwrite.version}
  `.execute(trx);
  const position = next?.position ?? 0;
  const reject = async (error: string) => {
    await sql`update terraform_overwrite set error=${error} where id=${overwrite.id}`.execute(
      trx,
    );
    await auditOutcome(trx, tenant, overwrite, "closed", error);
  };
  let files: Record<string, string>;
  try {
    files = await stageFiles(
      trx,
      env,
      settings,
      { version: overwrite.version, position },
      [],
      engineVersion,
      [overwrite.root],
    );
  } catch (error) {
    return reject(error instanceof Error ? error.message : "Invalid target.");
  }
  if (!isDeepStrictEqual(Object.keys(files), [overwrite.path]))
    return reject("The root module is outside this Environment.");
  await sql`insert into terraform_stage(environment_id,version,position,write_ids,files)
    values (${env},${overwrite.version},${position},'{}'::text[],${JSON.stringify(files)}::jsonb)`.execute(
    trx,
  );
  await sql`update terraform_overwrite set position=${position} where id=${overwrite.id}`.execute(
    trx,
  );
}

// The base branch and Azure may differ from nsgfw only as the requester reviewed.
async function overwritePrecheck(
  trx: Db,
  tenant: string,
  env: string,
  settings: TerraformSettings,
  git: Pick<RepositoryWriter, "baseRevision" | "readFile">,
  stage: Stage,
  overwrite: Overwrite,
  armReader: ArmReader,
) {
  const { findings } = overwrite;
  if (!findings.contract)
    throw new OverwriteRejected(
      "The Data contract was not compared before the review.",
    );
  const bytes = await (async () => {
    const revision = await git.baseRevision?.(settings);
    return git.readFile(settings, overwrite.path, revision);
  })().catch(() => {
    throw new OverwriteRejected(
      "Terraform Overwrite could not read " + overwrite.path,
    );
  });
  // After the import stage the base branch holds the file it merged.
  const imported = await importStage(trx, env, overwrite);
  const removal = imported && imported.position !== stage.position;
  const importedBytes = removal ? imported.files[overwrite.path] : undefined;
  if (
    (bytes === null ? null : terraformContractHash(bytes)) !==
    (removal
      ? importedBytes === undefined
        ? undefined
        : terraformContractHash(importedBytes)
      : findings.contract.observed)
  )
    throw new OverwriteRejected(
      "The Data contract changed after the review: " + overwrite.path,
    );
  const reviewed = new Set(findings.resources);
  const checkpoints = await terraformDriftCheckpoints(trx, env);
  const baselines = await stageBaselines(trx, tenant, env, settings, stage);
  // The Overwrite's last stage deletes the imported associations, which
  // writes their network interfaces.
  const attached = new Set(
    (imported?.member_imports ?? []).map((pair) =>
      pair.networkInterfaceId.toLowerCase(),
    ),
  );
  // The import stage's apply writes the confirmed membership of the root,
  // and it leaves each imported association as Azure showed it, on every
  // IPv4 IP configuration or on some.
  const importedAsgs = new Map<string, Set<string>>();
  for (const pair of removal ? imported.member_imports : []) {
    const nic = pair.networkInterfaceId.toLowerCase();
    importedAsgs.set(
      nic,
      (importedAsgs.get(nic) ?? new Set()).add(pair.asgId.toLowerCase()),
    );
  }
  const afterImport = (
    key: string,
    live: Awaited<ReturnType<ArmReader["get"]>>,
  ) => {
    const asgs = importedAsgs.get(key);
    const baseline = checkpoints.get(key)?.baseline;
    if (!asgs || baseline?.kind !== "nic") return false;
    try {
      return armDifferences(live, {
        ...baseline,
        asgs: [...baseline.asgs, ...asgs],
      }).every((difference) => {
        const asg = /^applicationSecurityGroups\/(.+)$/.exec(
          difference.field,
        )?.[1];
        return (
          asg !== undefined && asgs.has(asg) && difference.azure === '"partial"'
        );
      });
    } catch {
      return false;
    }
  };
  const rewritten = new Set([
    ...aheadWrites(
      await terraformAhead(trx, env, Object.keys(stage.files)),
      stage.files,
    ),
    ...attached,
  ]);
  const azure = await handoverReader(trx, tenant, armReader);
  const lives = new Map<string, Awaited<ReturnType<ArmReader["get"]>>>();
  const read = async (id: string) => {
    const known = lives.get(id.toLowerCase());
    if (known !== undefined) return known;
    const live = await azure.get(id).catch(() => {
      throw new OverwriteRejected("Terraform Overwrite could not read " + id);
    });
    const state = (
      live?.properties as { provisioningState?: unknown } | undefined
    )?.provisioningState;
    if (typeof state === "string" && state.toLowerCase() !== "succeeded")
      throw new OverwriteRejected(
        "Terraform Overwrite found incomplete provisioning for " + id,
      );
    lives.set(id.toLowerCase(), live);
    return live;
  };
  const unchanged = (id: string, live: Awaited<ReturnType<typeof read>>) => {
    const key = id.toLowerCase();
    if (!reviewed.has(key))
      throw new OverwriteRejected(
        "Drift outside the reviewed Overwrite: " + id,
      );
    const checkpoint = checkpoints.get(key);
    let current: string | undefined;
    try {
      current = checkpoint?.baseline
        ? terraformDriftHash(
            checkpoint.checkpoint,
            armDifferences(live, checkpoint.baseline),
          )
        : undefined;
    } catch {
      current = undefined;
    }
    if (current === undefined || current !== findings.drift[key])
      throw new OverwriteRejected("Azure changed after the review: " + id);
  };
  const known = new Set([...baselines.keys()].map((id) => id.toLowerCase()));
  for (const id of rewritten) {
    if (known.has(id)) continue;
    const live = await read(id);
    const refusal = ipv6CopyRefusal(id, live);
    if (refusal) throw new OverwriteRejected(refusal);
    if (attached.has(id) && !afterImport(id, live)) unchanged(id, live);
  }
  for (const [id, baseline] of baselines) {
    const live = await read(id);
    const key = id.toLowerCase();
    const refusal = ipv6UnionRefusal(id, live, baseline, rewritten.has(key));
    if (refusal) throw new OverwriteRejected(refusal);
    if (!armMatches(live, baseline) && !afterImport(key, live))
      unchanged(id, live);
  }
  for (const pair of stage.member_imports) {
    const refusal = importRefusal(pair, await read(pair.networkInterfaceId));
    if (refusal) throw new OverwriteRejected(refusal);
  }
}

/**
 * A merged Overwrite counts only when the merge carries exactly what nsgfw
 * wrote: the stage's files, read at the merge commit, and no other path.
 */
export function overwriteMergeRejection(
  stage: Pick<Stage, "files">,
  merged: ReadonlyMap<string, string | null>,
) {
  for (const path of merged.keys())
    if (!(path in stage.files)) return foreignMergeFailure;
  for (const [path, bytes] of Object.entries(stage.files))
    if (merged.get(path) !== bytes) return foreignMergeFailure;
  return undefined;
}

async function mergeRejection(
  git: Pick<RepositoryWriter, "readFile" | "changedFiles">,
  settings: TerraformSettings,
  stage: Stage,
  expectedHead: string | undefined,
  pull: PullRequest,
) {
  if (pull.headSha !== expectedHead) return foreignHeadFailure;
  // A merge that cannot be verified fails instead of polling forever;
  // transient provider errors still propagate and retry.
  if (!pull.mergeSha)
    return "The merged Overwrite pull request has no merge commit.";
  let changed: string[];
  try {
    changed = await git.changedFiles(settings, pull.mergeSha);
  } catch (error) {
    if (!(error instanceof UnverifiableRevision)) throw error;
    return unverifiedMergeFailure + error.message;
  }
  // A path outside the stage fails the merge by name; its bytes stay unread.
  const merged = new Map<string, string | null>(
    changed.map((path) => [path, null]),
  );
  for (const path of Object.keys(stage.files))
    merged.set(path, await git.readFile(settings, path, pull.mergeSha));
  return overwriteMergeRejection(stage, merged);
}

async function closeStage(
  trx: Db,
  tenant: string,
  env: string,
  stage: Stage,
  overwrite: Overwrite,
  error: string,
) {
  await sql`update terraform_stage set status='closed' where environment_id=${env}
    and version=${stage.version} and position=${stage.position}`.execute(trx);
  await sql`update terraform_overwrite set error=${error} where id=${overwrite.id}`.execute(
    trx,
  );
  await auditOutcome(trx, tenant, overwrite, "closed", error);
}

async function publishOverwrite(
  trx: Db,
  tenant: string,
  env: string,
  settings: TerraformSettings,
  git: RepositoryWriter,
  armReader: ArmReader,
  stage: Stage,
  overwrite: Overwrite,
  superseded: boolean,
) {
  const precheck = () =>
    overwritePrecheck(
      trx,
      tenant,
      env,
      settings,
      git,
      stage,
      overwrite,
      armReader,
    );
  let pull = stage.pull;
  let foreignBranch = false;
  if (!pull) {
    try {
      pull = await git.publish(settings, {
        branch:
          "nsgfw/" +
          env +
          "/v" +
          String(stage.version) +
          "/overwrite-" +
          String(stage.position),
        recoverOnly: superseded,
        beforeCreate: precheck,
        title:
          "nsgfw Overwrite " +
          overwrite.path +
          (stage.member_imports.length
            ? " (import of attached memberships)"
            : ""),
        files: new Map(
          Object.entries(stage.files).sort(([a], [b]) => a.localeCompare(b)),
        ),
      });
    } catch (error) {
      if (
        !(error instanceof OverwriteRejected) &&
        !(error instanceof TerraformMembershipChanged) &&
        !(error instanceof ForeignBranch)
      )
        throw error;
      if (!(error instanceof ForeignBranch) || !error.pull) {
        await closeStage(trx, tenant, env, stage, overwrite, error.message);
        return;
      }
      // Its pull request takes the way of one with a foreign head.
      pull = error.pull;
      foreignBranch = true;
    }
    if (!pull) {
      await closeStage(
        trx,
        tenant,
        env,
        stage,
        overwrite,
        superseded
          ? supersededFailure
          : "The Data contract already holds this revision.",
      );
      return;
    }
  }
  const expectedHead = foreignBranch ? undefined : pull.headSha;
  let observed = await git.pullRequest(settings, pull.number);
  let rejection: string | undefined;
  if (observed.state === "open") {
    await releaseRecoveryPull(trx, env, stage);
    const foreign = observed.headSha !== expectedHead;
    try {
      if (foreign) throw new OverwriteRejected(foreignHeadFailure);
      if (!superseded) {
        await stageBaselines(trx, tenant, env, settings, stage);
        if (stage.pull && settings.autoMerge)
          await git.mergeWhenAllowed(
            settings,
            observed.number,
            expectedHead,
            precheck,
          );
      }
    } catch (error) {
      if (
        !(error instanceof OverwriteRejected) &&
        !(error instanceof TerraformMembershipChanged)
      )
        throw error;
      rejection = error.message;
    }
    if (superseded || rejection) {
      if (foreign)
        await git.cancelAutoMerge?.(settings, observed.number).catch(() => {});
      await git.close(settings, observed.number);
      observed = await git.pullRequest(settings, observed.number);
    }
  }
  if (observed.state === "merged")
    rejection =
      (await mergeRejection(git, settings, stage, expectedHead, observed)) ??
      (!stage.copied && (await mergedInRecovery(trx, env, stage, observed))
        ? recoveryMergeFailure
        : undefined);
  const failed = observed.state === "merged" && rejection !== undefined;
  // Nobody waits for the apply of a copied pull request, as for a step.
  const status = failed
    ? "closed"
    : stage.copied && observed.state === "merged"
      ? "applyTimeout"
      : observed.state;
  // The receipt keeps the head nsgfw wrote, whatever the provider reports.
  const receipt = { ...observed, headSha: expectedHead ?? observed.headSha };
  // The apply timeout starts when nsgfw sees the merge, as for a step.
  await sql`update terraform_stage set pull=${JSON.stringify(rejection === recoveryMergeFailure ? { ...receipt, recoveryMerge: true } : receipt)}::jsonb,
    status=${status}, merged_at=case when ${observed.state}='merged' then clock_timestamp() end
    where environment_id=${env} and version=${stage.version} and position=${stage.position}`.execute(
    trx,
  );
  if (observed.state === "closed" || failed) {
    const error =
      rejection ??
      (superseded ? supersededFailure : "Terraform pull request was closed.");
    await sql`update terraform_overwrite set error=${error} where id=${overwrite.id}`.execute(
      trx,
    );
    await auditOutcome(trx, tenant, overwrite, "closed", error);
  }
}

async function observeOverwrite(
  trx: Db,
  tenant: string,
  env: string,
  settings: TerraformSettings,
  git: Pick<RepositoryWriter, "readFile" | "pullRequest">,
  armReader: ArmReader,
  stage: Stage,
  overwrite: Overwrite,
) {
  const targets = new Map<string, ArmTarget>();
  const bytes = stage.files[overwrite.path];
  const imported = await importStage(trx, env, overwrite);
  const importing = imported?.position === stage.position;
  const attached = new Set(
    (imported?.member_imports ?? []).map((pair) =>
      pair.networkInterfaceId.toLowerCase(),
    ),
  );
  let matched = false;
  if (!stage.expired && stage.pull && bytes !== undefined) {
    try {
      const mergeSha =
        stage.pull.mergeSha ??
        (await git
          .pullRequest(settings, stage.pull.number)
          .then((pull) =>
            pull.state === "merged" ? pull.mergeSha : undefined,
          ));
      if (!mergeSha) throw new Error("Missing Terraform merge SHA");
      const contract = JSON.parse(bytes) as {
        contractVersion?: unknown;
        engineVersion?: unknown;
        nsgs: Record<
          string,
          {
            location: string;
            flushConnection: boolean;
            tags: Record<string, string>;
            securityRules: Extract<ArmTarget, { kind: "nsg" }>["rules"];
          }
        >;
        subnetAssociations: Record<string, { nsgKey: string }>;
      };
      if (
        contract.contractVersion !== settings.contractVersion ||
        typeof contract.engineVersion !== "string" ||
        !contract.engineVersion ||
        (await git.readFile(settings, overwrite.path, mergeSha)) !== bytes ||
        !isDeepStrictEqual(
          await stageFiles(
            trx,
            env,
            settings,
            stage,
            [],
            contract.engineVersion,
            [overwrite.root],
            stage.member_imports,
          ),
          stage.files,
        )
      )
        throw new Error("Unexpected Terraform Overwrite contract");
      for (const [id, nsg] of Object.entries(contract.nsgs))
        targets.set(id, {
          kind: "nsg",
          location: nsg.location,
          flushConnection: nsg.flushConnection,
          tags: nsg.tags,
          rules: nsg.securityRules,
        });
      for (const [id, association] of Object.entries(
        contract.subnetAssociations,
      ))
        targets.set(id, { kind: "subnet", nsgId: association.nsgKey });
      const members = await rootMembers(
        trx,
        env,
        settings,
        new Set([overwrite.root]),
      );
      for (const [id, target] of members) targets.set(id, target);
      // An import leaves Azure as it is. The last stage must show every
      // network interface with an attached association, and every reviewed
      // one outside every Managed ASG, in its Deployed membership, whatever
      // Managed ASG it holds.
      const outside = Object.keys(overwrite.findings.drift)
        .map((id) => id.toLowerCase())
        .filter(
          (id) =>
            id.includes("/providers/microsoft.network/networkinterfaces/") &&
            !members.has(id),
        );
      const last = new Set([...attached, ...outside]);
      const checkpoints = importing
        ? undefined
        : await terraformDriftCheckpoints(trx, env);
      for (const id of last) {
        const baseline = checkpoints?.get(id)?.baseline;
        if (baseline?.kind === "nic") targets.set(id, baseline);
        else targets.delete(id);
      }
      const scoped = new Set(
        [
          ...(await stageBaselines(trx, tenant, env, settings, stage)).keys(),
          ...(importing ? [] : last),
        ].map((id) => id.toLowerCase()),
      );
      if ([...targets.keys()].some((id) => !scoped.has(id)))
        throw new TerraformMembershipChanged(
          "Terraform target is outside the stage's verified resources.",
        );
      matched = true;
      for (const [id, target] of targets) {
        const live = await armReader.get(id);
        const props = live?.properties as
          { provisioningState?: unknown; securityRules?: unknown } | undefined;
        const state = props?.provisioningState;
        if (
          (live && (!props || typeof props !== "object")) ||
          (target.kind === "nsg" && !Array.isArray(props?.securityRules)) ||
          (state !== undefined &&
            (typeof state !== "string" ||
              state.toLowerCase() !== "succeeded")) ||
          !armMatches(live, target)
        ) {
          matched = false;
          break;
        }
      }
    } catch {
      // An incomplete provider read cannot confirm the Overwrite.
      matched = false;
    }
  }
  const {
    rows: [deadline],
  } = await sql<{ expired: boolean }>`
    select merged_at + ${settings.applyTimeoutMinutes} * interval '1 minute' <= clock_timestamp() as expired
    from terraform_stage where environment_id=${env} and version=${stage.version} and position=${stage.position}
  `.execute(trx);
  if (!matched && !deadline?.expired) return;
  const observed = matched && !deadline?.expired;
  if (observed) await verifyHandoverMarkers(trx, env, [...targets.keys()]);
  if (observed && importing) {
    await sql`update terraform_stage set status='observed'
      where environment_id=${env} and version=${stage.version} and position=${stage.position}`.execute(
      trx,
    );
    // The base branch holds the import's file now.
    await sql`update terraform_contract_check set checked_at=null,attempted_at=clock_timestamp()-interval '1 minute'
      where environment_id=${env}`.execute(trx);
    await dispatchRemoval(trx, tenant, env, settings, overwrite);
    return;
  }
  if (observed && bytes !== undefined) {
    const ids = [...targets.keys()];
    await sql`update deployed_state set confirmed_at=clock_timestamp()
      where environment_id=${env} and lower(resource_id)=any(${ids}::text[])`.execute(
      trx,
    );
    await sql`update deployed_member set confirmed_at=clock_timestamp()
      where environment_id=${env} and lower(resource_id)=any(${ids}::text[])`.execute(
      trx,
    );
    await sql`delete from resource_drift where environment_id=${env} and resource_id=any(${ids}::text[])`.execute(
      trx,
    );
    // The next Drift poll compares the restored file at once and audits the result.
    await sql`update terraform_contract_check set checked_at=null,attempted_at=clock_timestamp()-interval '1 minute'
      where environment_id=${env}`.execute(trx);
  }
  await sql`update terraform_stage set status=${observed ? "observed" : "applyTimeout"}
    where environment_id=${env} and version=${stage.version} and position=${stage.position}`.execute(
    trx,
  );
  if (!observed)
    await sql`update terraform_overwrite set error=${applyFailure} where id=${overwrite.id}`.execute(
      trx,
    );
  await auditOutcome(
    trx,
    tenant,
    overwrite,
    observed ? "observed" : "applyTimeout",
    observed
      ? "Azure shows the Data contract of the merged Overwrite pull request."
      : applyFailure,
  );
}
