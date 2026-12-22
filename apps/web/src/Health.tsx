import {
  ArmedPullRequests,
  RecoveryPanel,
  type ArmedPullRequest,
} from "./RecoveryPanel.js";
import { useQuery } from "@tanstack/react-query";
import { useIntl } from "react-intl";
import { hasRole, type AccessGrant } from "@nsgfw/model/access";
import { AuditChain, useAuditChain } from "./AuditChain.js";
import { readAdmin } from "./AdminSettings.js";
import { useText, type MessageId } from "./messages.js";
import { shownData } from "./session.js";

type Problem = {
  id: string;
  name: string;
  inventory: string;
  checkedAt: string | null;
  scope: string | null;
  role: string | null;
  missing: string[] | null;
  unverified: string[] | null;
  zones?: { id: string; name: string }[];
};
const certificateStatus = {
  "not-configured": "healthNotApplicable",
  unavailable: "healthUnavailable",
  valid: "healthOk",
  expiring: "healthExpiring",
  expired: "healthExpired",
} as const;
const jobProblems = [
  ["failed", "healthFailedJobs"],
  ["retrying", "healthRetryingJobs"],
  ["stalled", "healthStalledJobs"],
] as const;
type Named = { id: string; name: string };
type Readiness = {
  problems: Problem[];
  /** ASGs that an External ASG object and a Managed ASG share. */
  asgPairs?: { asgId: string; external: Named[]; managed: Named[] }[];
  alertConfigured?: boolean;
  certificate?: { status: keyof typeof certificateStatus; expiresAt?: string };
  jobs?:
    | { name: string; retrying: number; failed: number; stalled: number }[]
    | null;
  armedPullRequests?: ArmedPullRequest[] | null;
};

function useReadiness(grants: AccessGrant[]) {
  return useQuery({
    queryKey: ["admin-readiness", grants],
    queryFn: ({ signal }) =>
      readAdmin<Readiness>("/api/health/readiness", signal),
    refetchInterval: 60000,
    gcTime: 0,
    retry: false,
  });
}

export function AdminIndicator({ grants }: { grants: AccessGrant[] }) {
  const t = useText();
  const readiness = useReadiness(grants);
  const instance = hasRole(grants, "viewer", ["instance"]);
  const audit = useAuditChain(instance);
  const broken = instance && audit.data?.status === "broken";
  const data = readiness.data;
  const certificate = data?.certificate?.status;
  return broken ||
    data?.problems.length ||
    data?.asgPairs?.length ||
    data?.jobs?.length ||
    data?.jobs === null ||
    data?.armedPullRequests?.length ||
    data?.armedPullRequests === null ||
    data?.alertConfigured === false ||
    (certificate &&
      certificate !== "valid" &&
      certificate !== "not-configured") ? (
    <i
      role="img"
      className={"admin-dot" + (broken ? " broken" : "")}
      aria-label={t("healthAttention")}
      title={t("healthAttention")}
    />
  ) : null;
}

type GroupLabel =
  "healthMissing" | "healthUnverified" | "overlap" | "unreadable";
function permissionGroups(problems: Problem[]) {
  const groups = new Map<
    string,
    { action: string; label: GroupLabel; rows: Map<string, Problem> }
  >();
  function add(label: GroupLabel, action: string, row: Problem) {
    const key = JSON.stringify([label, action]);
    const group = groups.get(key) ?? { action, label, rows: new Map() };
    group.rows.set(JSON.stringify([row.id, row.role, row.scope]), row);
    groups.set(key, group);
  }
  for (const row of problems) {
    for (const action of row.missing ?? []) add("healthMissing", action, row);
    for (const action of row.unverified ?? [])
      add("healthUnverified", action, row);
    if (row.inventory !== "verified")
      add(row.inventory === "overlap" ? "overlap" : "unreadable", "", {
        ...row,
        scope: null,
        role: null,
        zones: [],
      });
  }
  return groups;
}

export function Health({
  grants,
  chain,
  fresh,
  freshUntil,
}: {
  grants: AccessGrant[];
  chain: boolean;
  fresh: boolean;
  freshUntil: number | null;
}) {
  const t = useText();
  const intl = useIntl();
  const readiness = useReadiness(grants);
  const audit = useAuditChain(chain);
  const data = shownData(readiness);
  // The checks state what is true now; the problems below keep their last read.
  const current = readiness.isError ? undefined : data;
  const certificate = current?.certificate;
  const unknown = readiness.isError ? "healthUnavailable" : "loading";
  const status = (warn: boolean) => (warn ? "healthAttention" : "healthOk");
  const auditStatus = audit.isError
    ? "healthUnavailable"
    : audit.data?.status === "broken"
      ? "healthAttention"
      : audit.data?.pending
        ? "auditPending"
        : audit.data?.status === "intact"
          ? "healthOk"
          : audit.data
            ? "auditUnchecked"
            : "loading";
  const date = (value: string) =>
    intl.formatDate(new Date(value), {
      dateStyle: "medium",
      timeStyle: "short",
    });
  const checks: [MessageId, MessageId, string][] = [
    [
      "healthPermissions",
      current ? status(current.problems.length > 0) : unknown,
      t("healthPermissionCadence"),
    ],
  ];
  if (chain)
    checks.push(
      [
        "healthJobs",
        current?.jobs === null
          ? "healthUnavailable"
          : current?.jobs
            ? status(current.jobs.length > 0)
            : unknown,
        t("healthJobCadence"),
      ],
      ["auditChain", auditStatus, t("healthAuditCadence")],
      [
        "healthCertificate",
        certificate ? certificateStatus[certificate.status] : unknown,
        certificate?.expiresAt
          ? t("healthExpiresAt", { date: date(certificate.expiresAt) })
          : t("healthJobCadence"),
      ],
      [
        "alertChannel",
        current ? status(!current.alertConfigured) : unknown,
        t("healthJobCadence"),
      ],
    );
  return (
    <section className="sheet">
      <h2>{t("stepUpHealth")}</h2>
      <RecoveryPanel />
      {readiness.isError && <p role="alert">{t("failure")}</p>}
      <dl className="health-strip">
        {checks.map(([check, result, cadence]) => (
          <div key={check}>
            <dt>{t(check)}</dt>
            <dd>
              <strong>{t(result)}</strong>
            </dd>
            <dd>{cadence}</dd>
          </div>
        ))}
      </dl>
      <p role="status">
        {t(
          freshUntil === null
            ? "stepUpUnavailable"
            : fresh
              ? "stepUpHealthy"
              : "stepUpExpired",
        )}
      </p>
      {data?.alertConfigured === false && <p>{t("alertUnconfigured")}</p>}
      {data?.certificate?.status === "unavailable" && (
        <p>{t("healthReadCertificate")}</p>
      )}
      {(data?.certificate?.status === "expiring" ||
        data?.certificate?.status === "expired") && (
        <p>{t("healthRotateCertificate")}</p>
      )}
      {data?.jobs === null && <p>{t("healthReadJobs")}</p>}
      <ArmedPullRequests pulls={data?.armedPullRequests} />
      {jobProblems.map(([field, label]) => {
        const affected = data?.jobs?.filter((job) => job[field] > 0);
        if (!affected?.length) return null;
        return (
          <section key={field}>
            <h3>{t(label)}</h3>
            <ul>
              {affected.map((job) => (
                <li key={job.name}>
                  {job.name} ({job[field]})
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {data?.asgPairs?.length ? (
        <section>
          <h3>{t("healthAsgPairs")}</h3>
          <p>{t("healthAsgPairsFix")}</p>
          <ul>
            {data.asgPairs.map((pair) => (
              <li key={pair.asgId}>
                {t("healthAsgPair", {
                  asg: pair.asgId.split("/").at(-1) ?? pair.asgId,
                  external: intl.formatList(pair.external.map((o) => o.name)),
                  managed: intl.formatList(pair.managed.map((o) => o.name)),
                })}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {[...permissionGroups(data?.problems ?? [])].map(
        ([key, { action, label, rows }]) => (
          <section key={key}>
            <h3>{t(label, { action })}</h3>
            <p>
              {t(
                label === "healthMissing"
                  ? "healthGrantPermission"
                  : "healthVerifyPermission",
              )}
            </p>
            <ul>
              {[...rows].map(([id, row]) => (
                <li key={id}>
                  <strong>{row.name}</strong>
                  {row.role && " · " + row.role}
                  {row.scope && " · " + row.scope}
                  {row.checkedAt && " · " + date(row.checkedAt)}
                  {row.zones?.length ? (
                    <div>
                      {t("healthAffectedZones", {
                        zones: intl.formatList(
                          row.zones.map((zone) => zone.name),
                        ),
                      })}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ),
      )}
      {chain && <AuditChain />}
    </section>
  );
}
