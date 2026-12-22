import { Drift } from "./Drift.js";
import { useState } from "react";
import { useIntl } from "react-intl";
import type {
  DeploymentBadge,
  DeploymentEnvironment,
  DeploymentSummary,
  DeploymentDetail,
  DeploymentWait,
} from "@nsgfw/model/deployments";
import { useText, type MessageId } from "./messages.js";
import {
  deploymentLink,
  overwriteWrites,
  retryDeployment,
  useDeploymentRead,
  type useDeploymentOverview,
} from "./deployment-api.js";
import "./deployments.css";

const states = {
  waiting: "depWaiting",
  queued: "depQueued",
  running: "depRunning",
  failed: "depFailed",
  deployed: "depDeployed",
  superseded: "depSuperseded",
  skipped: "depSkipped",
  pending: "depPending",
  inflight: "depInflight",
  uncertain: "depUncertain",
  confirmed: "depConfirmed",
} as const;
const operations = {
  createNsg: "depCreateNsg",
  updateNsg: "depUpdateNsg",
  deleteNsg: "depDeleteNsg",
  associateSubnet: "depAssociate",
  createAsg: "depCreateAsg",
  deleteAsg: "depDeleteAsg",
  updateNic: "depUpdateNic",
  memberBarrier: "depMemberBarrier",
} as const;
// A newer API replica can name a kind this console does not know yet.
const operation = (kind: string): MessageId =>
  (operations as Partial<Record<string, MessageId>>)[kind] ?? "depUnknownWrite";
const holds: Partial<Record<string, MessageId>> = {
  handover: "depHeldHandover",
  write: "depHeldWrite",
  drift: "depHeldDrift",
  target: "depHeldTarget",
};

export function VersionDeploymentBadges({
  version,
  badges,
  environments,
}: {
  version: number;
  badges: DeploymentBadge[] | undefined;
  environments: DeploymentEnvironment[];
}) {
  const t = useText();
  // Older API replicas can still serve the Version list during a rolling update.
  if (!badges || (!badges.length && !environments.length)) return <>—</>;
  const affected = new Set(badges.map((b) => b.environmentId));
  return (
    <>
      {badges.map((b) => (
        <a
          key={b.environmentId}
          className="dep-version-link"
          href={deploymentLink(b.environmentId, version)}
        >
          <span className="dep-badge" data-state={b.status}>
            {b.environmentName} ·{" "}
            {b.status === "deployed" || b.status === "superseded"
              ? t(states[b.status])
              : t("depPending") + " · " + t(states[b.status])}
          </span>
        </a>
      ))}
      {environments
        .filter((e) => !affected.has(e.environmentId))
        .map((e) => (
          <small className="dep-version-link" key={e.environmentId}>
            {e.environmentName} · {t("depNoJob")}
          </small>
        ))}
    </>
  );
}

export function DeploymentIndicator({
  environments,
}: {
  environments?: DeploymentEnvironment[] | null | undefined;
}) {
  const t = useText();
  const failed = environments?.some((e) => e.latest?.status === "failed");
  const active = environments?.some(
    (e) =>
      e.latest?.status === "running" ||
      e.latest?.status === "queued" ||
      // Waiting for another Environment has not finished either (console.md).
      e.latest?.status === "waiting",
  );
  if (!failed && !active) return null;
  const label = t(failed ? "depStatusFailed" : "depStatusActive");
  return (
    <span
      className={"deployment-dot " + (failed ? "failed" : "active")}
      role="img"
      aria-label={label}
      title={label}
    />
  );
}

function Retry({ job, writeId }: { job: DeploymentDetail; writeId?: string }) {
  const t = useText();
  const [state, setState] = useState<"idle" | "pending" | "failed">("idle");
  return (
    <>
      <button
        className="basic-button"
        type="button"
        disabled={state === "pending"}
        onClick={() => {
          setState("pending");
          void retryDeployment(job.environmentId, job.version, writeId).then(
            () => {
              setState("idle");
            },
            () => {
              setState("failed");
            },
          );
        }}
      >
        {t(writeId ? "depRetryWrite" : "depRetry")}
      </button>
      {state === "failed" && <p role="alert">{t("depRetryFailure")}</p>}
    </>
  );
}
export function WaitReason({ wait }: { wait: DeploymentWait }) {
  const t = useText(),
    intl = useIntl();
  const reason =
    wait.error ??
    (wait.readyAt
      ? t("depEarliest", {
          time: intl.formatDate(new Date(wait.readyAt), {
            dateStyle: "short",
            timeStyle: "medium",
          }),
        })
      : wait.reason === "target"
        ? t("depTargetMoved")
        : t("depReadbackWait"));
  return (
    <div role="status">
      <p>
        {wait.resourceId && (
          <a
            href={
              wait.environmentId && wait.version
                ? deploymentLink(wait.environmentId, wait.version)
                : undefined
            }
          >
            {t("depWaitingFor", {
              resource:
                wait.version === null
                  ? wait.resourceId
                  : `V${String(wait.version)} · ${wait.resourceId}`,
            })}
          </a>
        )}{" "}
        {reason}
        {wait.kind === "privateEndpointSettle" && (
          <> · {t("depPrivateSettle")}</>
        )}
      </p>
      {wait.crossings.map((flow, i) => (
        <p key={i}>
          {flow.sourceZone} → {flow.destinationZone} · {flow.source} →{" "}
          {flow.destination} · {flow.protocol}/{flow.destinationPort}
        </p>
      ))}
    </div>
  );
}
export function WritePlan({ job }: { job: DeploymentDetail }) {
  const { writes } = job;
  const t = useText();
  return (
    <section className="dep-panel">
      <h2>{t("depPlan")}</h2>
      {writes.length === 0 ? (
        <p>{t("depNoWrites")}</p>
      ) : (
        <ol className="dep-plan">
          {writes.map((write) => (
            <li key={write.id}>
              <div className="dep-write">
                <div>
                  <strong>
                    {t(
                      write.id.startsWith("overwrite/") &&
                        write.kind !== "memberBarrier"
                        ? "driftOverwrite"
                        : operation(write.kind),
                    )}
                  </strong>
                  <code>{write.resourceId}</code>
                </div>
                <div className="dep-write-result">
                  <span data-state={write.status} className="dep-badge">
                    {t(states[write.status])}
                  </span>
                  {write.attempts > 0 && (
                    <small>
                      {t("depAttempts")} · {write.attempts}
                    </small>
                  )}
                </div>
              </div>
              {write.dependencies.length ? (
                <ul
                  className="dep-dependencies"
                  aria-label={t("depDependencies")}
                >
                  {write.dependencies.map((d, index) => (
                    <li
                      key={
                        d.id
                          ? `v${String(d.version ?? job.version)}:${d.id}`
                          : index
                      }
                    >
                      {d.resourceId && d.status
                        ? t("depAfter", {
                            resource: d.version
                              ? `V${String(d.version)} · ${d.resourceId}`
                              : d.resourceId,
                            state: t(states[d.status]),
                          })
                        : t("depUnseen")}
                      {d.seconds > 0 && (
                        <> · {t("depWait", { seconds: d.seconds })}</>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <small>{t("depIndependent")}</small>
              )}
              {write.waits?.map((wait, index) => (
                <WaitReason key={index} wait={wait} />
              ))}
              {write.waitingWrites?.map((peer) => {
                const held = peer.reason && holds[peer.reason];
                return (
                  <p
                    key={
                      peer.environmentId +
                      peer.resourceId +
                      String(peer.version)
                    }
                  >
                    <a href={deploymentLink(peer.environmentId, peer.version)}>
                      {t("depWaitingWrite", {
                        resource: `V${String(peer.version)} · ${
                          peer.kind === "memberBarrier"
                            ? t("depMemberBarrier")
                            : peer.resourceId
                        }`,
                      })}
                    </a>
                    {held && <> · {t(held)}</>}
                  </p>
                );
              })}
              {write.error && <p className="dep-error">{write.error}</p>}
              {write.lastError && write.lastError !== write.error && (
                <p>
                  {t("depPreviousError")}: {write.lastError}
                </p>
              )}
              {write.canRetry && <Retry job={job} writeId={write.id} />}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function Detail({
  environment,
  version,
  siblings,
}: {
  environment: string;
  version: number;
  siblings: DeploymentSummary[];
}) {
  const t = useText();
  const result = useDeploymentRead(
    `/api/deployments/${environment}/${String(version)}`,
  );
  const job = result?.data;
  return (
    <>
      <a href="#/deployments">{t("depBack")}</a>
      {result?.failed && <p role="alert">{t("depFailure")}</p>}
      {!job ? (
        !result?.failed && <p role="status">{t("depLoading")}</p>
      ) : (
        <>
          <nav className="dep-links" aria-label={t("depEnvironments")}>
            {siblings
              .filter((j) => !j.overwriteId && j.version === job.version)
              .map((j) => (
                <a
                  key={j.environmentId}
                  href={deploymentLink(j.environmentId, j.version)}
                  aria-current={
                    job.environmentId === j.environmentId ? "page" : undefined
                  }
                >
                  {j.environmentName}
                </a>
              ))}
          </nav>
          <header className="dep-panel">
            <h2>
              {t("depVersion", { version: job.version })} ·{" "}
              {job.environmentName}
            </h2>
            <p>
              {job.description} · {job.actor}
            </p>
            <span className="dep-badge" data-state={job.status}>
              {t(states[job.status])}
            </span>{" "}
            {t("depProgress", {
              done: job.confirmedWrites,
              total: job.totalWrites,
            })}
            {job.error && <p className="dep-error">{job.error}</p>}
            {job.planVersion && job.planVersion > job.version && (
              <p>{t("depReplanned", { version: job.planVersion })}</p>
            )}
            {job.memberSteps && (
              <>
                <p>
                  {t(
                    job.memberSteps.limit ? "depMemberLimit" : "depMemberSteps",
                  )}
                </p>
                <ul>
                  {job.memberSteps.flows.map((flow) => (
                    <li
                      key={
                        String(flow.step) + flow.nics.map((n) => n.id).join()
                      }
                    >
                      {t("depMemberStep", { step: flow.step })} ·{" "}
                      {flow.nics.map((n) => n.id).join(" ↔ ")}
                      {flow.atoms.map((atom) => (
                        <div key={atom.nicId + atom.asg}>
                          {atom.join ? "+" : "−"} {atom.asg}
                        </div>
                      ))}
                      {flow.witness && (
                        <div>
                          {flow.witness.source} → {flow.witness.destination} ·{" "}
                          {flow.witness.protocol}/{flow.witness.destinationPort}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {job.canRetry && <Retry job={job} />}
            {job.retryQueued && <p role="status">{t("depRetryQueued")}</p>}
          </header>
          {job.terraformPullRequests?.map((pull) => (
            <TerraformPullRequest key={pull.position} pull={pull} />
          ))}
          <WritePlan job={job} />
        </>
      )}
    </>
  );
}

export function TerraformPullRequest({
  pull,
}: {
  pull: NonNullable<DeploymentDetail["terraformPullRequests"]>[number];
}) {
  const t = useText();
  return (
    <section className="dep-panel">
      <a href={pull.url}>{t("depPullRequest", { number: pull.number })}</a>
      <p>
        {t(
          pull.status === "open"
            ? pull.rejectedByPolicy
              ? "depPullRejectedByPolicy"
              : pull.autoMerge
                ? pull.provider === "AzureDevOps"
                  ? "depPullAutoComplete"
                  : "depPullAutoMerge"
                : "depPullManualMerge"
            : pull.status === "merged"
              ? "depPullAwaitAzure"
              : pull.status === "observed"
                ? "depPullObserved"
                : pull.status === "applyTimeout"
                  ? "depPullApplyTimeout"
                  : pull.recoveryMerge
                    ? "depPullRecoveryMerge"
                    : pull.foreignMerge
                      ? "depPullForeignMerge"
                      : "depPullClosed",
        )}
      </p>
    </section>
  );
}

function HistoryWrites({ job }: { job: DeploymentSummary }) {
  const t = useText();
  const result = useDeploymentRead(
    `/api/deployments/${job.environmentId}/${String(job.version)}`,
  );
  if (!result?.data)
    return (
      <p role={result?.failed ? "alert" : "status"}>
        {t(result?.failed ? "depFailure" : "depLoading")}
      </p>
    );
  const detail = result.data;
  return (
    <WritePlan
      job={
        job.overwriteId
          ? {
              ...detail,
              canRetry: false,
              writes: overwriteWrites(detail.writes, job.overwriteId),
            }
          : detail
      }
    />
  );
}

function HistoryRow({ j }: { j: DeploymentSummary }) {
  const t = useText(),
    intl = useIntl(),
    [open, setOpen] = useState(false);
  return (
    <>
      {" "}
      <tr>
        <th>
          {j.overwriteId ? (
            t(
              j.overwriteId.startsWith("terraform/")
                ? "depTerraformOverwrite"
                : "driftOverwrite",
            )
          ) : (
            <a
              href={deploymentLink(j.environmentId, j.version)}
              aria-label={
                t("depOpen") +
                " · V" +
                String(j.version) +
                " · " +
                j.environmentName
              }
            >
              V{j.version}
            </a>
          )}
        </th>
        <td>{j.environmentName}</td>
        <td>{j.description}</td>
        <td>
          <span className="dep-badge" data-state={j.status}>
            {t(states[j.status])}
          </span>
        </td>
        <td>
          <button
            type="button"
            className="basic-button"
            aria-expanded={open}
            onClick={() => {
              setOpen(!open);
            }}
          >
            {t("depProgress", {
              done: j.confirmedWrites,
              total: j.totalWrites,
            })}
          </button>
        </td>
        <td>{j.actor}</td>
        <td>
          <time dateTime={j.committedAt}>
            {intl.formatDate(new Date(j.committedAt), {
              dateStyle: "medium",
              timeStyle: "short",
            })}
          </time>
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={7}>
            {j.overwriteId?.startsWith("terraform/") ? (
              // A Terraform Overwrite is a pull request without writes.
              <p>{j.error ?? j.description}</p>
            ) : (
              <HistoryWrites job={j} />
            )}
          </td>
        </tr>
      )}
    </>
  );
}

export function Deployments({
  path,
  overview,
}: {
  path: string;
  overview: ReturnType<typeof useDeploymentOverview>;
}) {
  const t = useText();
  const history = useDeploymentRead("/api/deployments");
  const drift = useDeploymentRead("/api/deployments/drift");
  const showDrift = path === "#/deployments/drift";
  const [filter, setFilter] = useState<string | null>(null);
  const jobs = history?.data?.filter(
    (j) => !filter || filter === j.environmentId,
  );
  if (!showDrift && path.startsWith("#/deployments/")) {
    const match =
      /^#\/deployments\/([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\/([1-9]\d*)$/i.exec(
        path,
      );
    if (!match?.[1] || Number(match[2]) > 2147483647)
      return (
        <p role="alert">
          <a href="#/deployments">{t("depBack")}</a> · {t("depFailure")}
        </p>
      );
    return (
      <div className="dep-page">
        <Detail
          environment={match[1]}
          version={Number(match[2])}
          siblings={history?.data ?? []}
        />
      </div>
    );
  }
  return (
    <div className="dep-page">
      {overview?.failed && <p role="alert">{t("depFailure")}</p>}
      <section className="dep-strip" aria-label={t("depEnvironments")}>
        {overview?.data?.map((e) => (
          <button
            type="button"
            className="dep-card"
            key={e.environmentId}
            aria-pressed={filter === e.environmentId}
            onClick={() => {
              setFilter(filter === e.environmentId ? null : e.environmentId);
            }}
          >
            <strong>{e.environmentName}</strong>
            <small>{e.deploymentMode}</small>
            {e.latest ? (
              <>
                <span className="dep-badge" data-state={e.latest.status}>
                  {t(states[e.latest.status])} · V{e.latest.version}
                </span>
                <span>
                  {t("depProgress", {
                    done: e.latest.confirmedWrites,
                    total: e.latest.totalWrites,
                  })}
                </span>
              </>
            ) : (
              <span>{t("depNoJob")}</span>
            )}
          </button>
        ))}
      </section>
      <nav className="deployment-tabs" aria-label={t("deployments")}>
        <a
          className="basic-button"
          href="#/deployments"
          aria-current={!showDrift ? "page" : undefined}
        >
          {t("deployments")}
          {jobs && " (" + String(jobs.length) + ")"}
        </a>
        <a
          className="basic-button"
          href="#/deployments/drift"
          aria-current={showDrift ? "page" : undefined}
        >
          {t("driftTab")}
          {drift?.data &&
            " (" +
              String(
                drift.data.resources.filter(
                  (r) => !filter || filter === r.environmentId,
                ).length +
                  (drift.data.terraform ?? []).filter(
                    (r) =>
                      r.handEdit && (!filter || filter === r.environmentId),
                  ).length,
              ) +
              ")"}
        </a>
      </nav>
      {showDrift ? (
        <Drift
          report={drift?.data}
          failed={drift?.failed}
          environment={filter}
        />
      ) : (
        <section className="dep-panel">
          <h2>{t("depHistory")}</h2>
          {filter && (
            <button
              className="basic-button"
              onClick={() => {
                setFilter(null);
              }}
            >
              {t("depAll")}
            </button>
          )}
          {history?.failed && <p role="alert">{t("depFailure")}</p>}
          {!jobs ? (
            !history?.failed && <p role="status">{t("depLoading")}</p>
          ) : !jobs.length ? (
            <p>{t("depEmpty")}</p>
          ) : (
            <div className="version-table">
              <table>
                <thead>
                  <tr>
                    <th>Version</th>
                    <th>Environment</th>
                    <th>{t("versionReason")}</th>
                    <th>{t("depState")}</th>
                    <th>{t("depWrites")}</th>
                    <th>{t("versionActor")}</th>
                    <th>{t("versionTime")}</th>
                  </tr>
                </thead>
                <tbody>
                  {jobs.map((job) => (
                    <HistoryRow
                      key={
                        job.overwriteId ??
                        deploymentLink(job.environmentId, job.version)
                      }
                      j={job}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
