import { isDeepStrictEqual } from "node:util";
import { armDifferences, armMatches } from "@nsgfw/azure";
import { sql } from "kysely";
import { engineVersion } from "@nsgfw/engine";
import {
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
  type AccessActor,
  type openDatabase,
  type TerraformOverwriteFindings,
} from "@nsgfw/db";
import type { ArmTarget, TerraformSettings } from "@nsgfw/model/environments";
import { TerraformMembershipChanged } from "./terraform-membership.js";
import { mergedInRecovery, releaseRecoveryPull } from "./terraform-recovery.js";
import {
  aheadWrites,
  ipv6CopyRefusal,
  ipv6UnionRefusal,
  rootMembers,
  stageBaselines,
  stageFiles,
  terraformAhead,
  type ArmReader,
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
    } =
      await sql<Overwrite>`select id,version,root,path,reviewed,findings,actor,scopes from terraform_overwrite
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
        job.version > active.version && !job.batched,
      );
    return undefined;
  }
  if (deadlineOnly) return null;
  const {
    rows: [pending],
  } =
    await sql<Overwrite>`select id,version,root,path,reviewed,findings,actor,scopes from terraform_overwrite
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
  await sql`update terraform_overwrite set consumed=true,position=${position} where id=${overwrite.id}`.execute(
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
  if (
    (bytes === null ? null : terraformContractHash(bytes)) !==
    findings.contract.observed
  )
    throw new OverwriteRejected(
      "The Data contract changed after the review: " + overwrite.path,
    );
  const reviewed = new Set(findings.resources);
  const checkpoints = await terraformDriftCheckpoints(trx, env);
  const baselines = await stageBaselines(trx, tenant, env, settings, stage);
  const rewritten = aheadWrites(
    await terraformAhead(trx, env, Object.keys(stage.files)),
    stage.files,
  );
  const read = async (id: string) => {
    const live = await armReader.get(id).catch(() => {
      throw new OverwriteRejected("Terraform Overwrite could not read " + id);
    });
    const state = (
      live?.properties as { provisioningState?: unknown } | undefined
    )?.provisioningState;
    if (typeof state === "string" && state.toLowerCase() !== "succeeded")
      throw new OverwriteRejected(
        "Terraform Overwrite found incomplete provisioning for " + id,
      );
    return live;
  };
  const known = new Set([...baselines.keys()].map((id) => id.toLowerCase()));
  for (const id of rewritten) {
    if (known.has(id)) continue;
    const refusal = ipv6CopyRefusal(id, await read(id));
    if (refusal) throw new OverwriteRejected(refusal);
  }
  for (const [id, baseline] of baselines) {
    const live = await read(id);
    const key = id.toLowerCase();
    const refusal = ipv6UnionRefusal(id, live, baseline, rewritten.has(key));
    if (refusal) throw new OverwriteRejected(refusal);
    if (armMatches(live, baseline)) continue;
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
  expectedHead: string,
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
        title: "nsgfw Overwrite " + overwrite.path,
        files: new Map(
          Object.entries(stage.files).sort(([a], [b]) => a.localeCompare(b)),
        ),
      });
    } catch (error) {
      if (
        !(error instanceof OverwriteRejected) &&
        !(error instanceof TerraformMembershipChanged)
      )
        throw error;
      await closeStage(trx, tenant, env, stage, overwrite, error.message);
      return;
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
  const expectedHead = pull.headSha;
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
      ((await mergedInRecovery(trx, env, stage, observed))
        ? recoveryMergeFailure
        : undefined);
  const failed = observed.state === "merged" && rejection !== undefined;
  // The receipt keeps the head nsgfw wrote, whatever the provider reports.
  const receipt = { ...observed, headSha: expectedHead };
  await sql`update terraform_stage set pull=${JSON.stringify(rejection === recoveryMergeFailure ? { ...receipt, recoveryMerge: true } : receipt)}::jsonb,
    status=${failed ? "closed" : observed.state}, merged_at=case when ${observed.state}='merged' then coalesce(${observed.mergedAt ?? null}::timestamptz,clock_timestamp()) end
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
      for (const [id, target] of await rootMembers(
        trx,
        env,
        settings,
        new Set([overwrite.root]),
      ))
        targets.set(id, target);
      const scoped = new Set(
        [
          ...(await stageBaselines(trx, tenant, env, settings, stage)).keys(),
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
