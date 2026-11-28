/// <reference types="vite/client" />
import { lazy, Suspense, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type { AuditChainHealth } from "@nsgfw/model";
import { hasRole, type AccessGrant } from "@nsgfw/model/access";
import { useText, type MessageId } from "./messages.js";
import { request } from "./session.js";
import { RecoveryPanel } from "./RecoveryPanel.js";
import { Access } from "./Access.js";
import { AuditChain } from "./AuditChain.js";
import { AuditLog } from "./AuditLog.js";
import { PolicySettings } from "./PolicySettings.js";
import { Environments } from "./Environments.js";
import { InstancePanel, readAdmin } from "./AdminSettings.js";
import "./admin.css";

const ToolPaths = lazy(async () => ({
  default: (await import("./ToolPaths.js")).ToolPaths,
}));
const url = (id: string) => "#/admin/" + id;
const steps = [
  ["bootstrap", "setupBootstrap", "instance"],
  ["environment", "setupEnvironment", "environments"],
  ["permissions", "setupPermissions", "environments"],
  ["approval", "setupApproval", "instance"],
  ["alert", "setupAlert", "alert-channel"],
  ["overwrite", "setupOverwrite", "environments"],
  ["assignments", "setupAssignments", "access"],
  ["ingress", "setupIngress", "instance"],
  ["zones", "setupZones", "zones"],
] as const;
type Setup = Record<
  Exclude<(typeof steps)[number][0], "ingress"> | "hidden",
  boolean
>;
type Problem = {
  id: string;
  name: string;
  inventory: string;
  checkedAt: string;
  scope: string | null;
  role: string | null;
  missing: string[] | null;
  unverified: string[] | null;
};
type Readiness = { problems: Problem[]; alertConfigured?: boolean };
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
  const t = useText(),
    readiness = useReadiness(grants);
  const health = useQuery({
    queryKey: ["audit-chain"],
    queryFn: ({ signal }) =>
      readAdmin<AuditChainHealth & { canVerify: boolean }>(
        "/api/health/audit-chain",
        signal,
      ),
    enabled: hasRole(grants, "viewer", ["instance"]),
    refetchInterval: 60000,
    gcTime: 0,
    retry: false,
  });
  const broken =
    hasRole(grants, "viewer", ["instance"]) && health.data?.status === "broken";
  return broken ||
    readiness.data?.problems.length ||
    readiness.data?.alertConfigured === false ? (
    <i
      role="img"
      className={"admin-dot" + (broken ? " broken" : "")}
      aria-label={t("healthAttention")}
      title={t("healthAttention")}
    />
  ) : null;
}
function Health({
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
  const t = useText(),
    readiness = useReadiness(grants);
  return (
    <section className="sheet">
      <h2>{t("stepUpHealth")}</h2>
      <RecoveryPanel />
      {chain && <AuditChain />}
      {readiness.data?.alertConfigured === false && (
        <p>{t("alertUnconfigured")}</p>
      )}
      <p role="status">
        {t(
          freshUntil === null
            ? "stepUpUnavailable"
            : fresh
              ? "stepUpHealthy"
              : "stepUpExpired",
        )}
      </p>
      <h3>{t("permissionHealth")}</h3>
      {readiness.isError ? (
        <p role="alert">{t("failure")}</p>
      ) : !readiness.data ? (
        <p>{t("loading")}</p>
      ) : readiness.data.problems.length ? (
        <ul>
          {readiness.data.problems.map((p, i) => (
            <li key={i}>
              <strong>{p.name}</strong> · {p.scope} · {p.role} ·{" "}
              {p.inventory !== "verified" &&
                t(p.inventory === "overlap" ? "overlap" : "unreadable")}
              {[...(p.missing ?? []), ...(p.unverified ?? [])].join(", ")}
            </li>
          ))}
        </ul>
      ) : (
        <p>{t("noPermissionProblems")}</p>
      )}
    </section>
  );
}
export function Admin({
  page,
  grants,
  fresh,
  freshUntil,
  reset,
}: {
  reset: number;
  fresh: boolean;
  freshUntil: number | null;
  page: string;
  grants: AccessGrant[];
}) {
  const t = useText(),
    client = useQueryClient();
  const instance = hasRole(grants, "admin", ["instance"]),
    canAdmin = hasRole(grants, "admin"),
    instanceViewer = hasRole(grants, "viewer", ["instance"]);
  const environment =
    instance ||
    grants.some(
      (g) => g.role === "admin" && g.scope.startsWith("environment:"),
    );
  const setup = useQuery({
    queryKey: ["admin-setup"],
    queryFn: ({ signal }) => readAdmin<Setup>("/api/admin/setup", signal),
    enabled: instance,
    gcTime: 0,
  });
  useEffect(() => {
    if (instance && (page === url("setup") || page === "#/admin"))
      void client.invalidateQueries({ queryKey: ["admin-setup"] });
  }, [instance, page, client]);
  const remaining = steps.filter(
    ([id]) => id !== "ingress" && !setup.data?.[id],
  ).length;
  const showSetup = instance && !setup.data?.hidden && remaining > 0;
  const visibility = useMutation({
    mutationFn: (hidden: boolean) =>
      request("/api/admin/setup/visibility", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hidden }),
      }),
    onSuccess: async (_, hidden) => {
      await client.invalidateQueries({ queryKey: ["admin-setup"] });
      window.location.hash = url(hidden ? "instance" : "setup");
    },
  });
  const tabs: [string, MessageId, boolean][] = [
    ["setup", "setup", showSetup],
    ["access", "accessView", canAdmin],
    ["audit-log", "auditLog", true],
    ["health", "stepUpHealth", true],
    ["environments", "environments", environment],
    ["instance", "instance", instance],
    ["tool-paths", "toolPathsTitle", instance],
    ["internal-address-space", "spaceTitle", instanceViewer],
    ["alert-channel", "alertChannel", instance],
  ];
  const requested = page.slice("#/admin/".length);
  const fallback = showSetup
    ? "setup"
    : environment
      ? "environments"
      : canAdmin
        ? "access"
        : "audit-log";
  const current =
    tabs.some(([id, , allowed]) => id === requested && allowed) ||
    (requested === "setup" && instance && !setup.data?.hidden)
      ? requested
      : requested === "setup" && instance && setup.data?.hidden
        ? "instance"
        : fallback;
  return (
    <>
      <nav className="admin-links" aria-label={t("adminArea")}>
        {tabs
          .filter(([, , allowed]) => allowed)
          .map(([id, label]) => (
            <a
              key={id}
              aria-current={current === id ? "page" : undefined}
              href={url(id)}
            >
              {t(label)}
            </a>
          ))}
      </nav>
      {current === "setup" ? (
        <section className="sheet admin-setup">
          <h2>{t("setup")}</h2>
          {setup.isError ? (
            <p role="alert">{t("failure")}</p>
          ) : !setup.data ? (
            <p>{t("loading")}</p>
          ) : (
            <>
              <p>
                {remaining
                  ? t("setupRemaining", { count: remaining })
                  : t("setupComplete")}
              </p>
              <ul>
                {steps.map(([id, label, to]) => (
                  <li key={id}>
                    <a href={to === "zones" ? "#/zones" : url(to)}>
                      {t(label)}
                    </a>
                    <span>
                      {t(
                        id === "ingress"
                          ? "setupInfo"
                          : setup.data[id]
                            ? "setupDone"
                            : "setupNeeded",
                      )}
                    </span>
                  </li>
                ))}
              </ul>
              <button
                disabled={visibility.isPending}
                onClick={() => {
                  visibility.mutate(true);
                }}
              >
                {t("hideSetup")}
              </button>
            </>
          )}
        </section>
      ) : current === "access" ? (
        <Access fresh={fresh} />
      ) : current === "audit-log" ? (
        <AuditLog showChain={instanceViewer} />
      ) : current === "health" ? (
        <Health
          chain={instanceViewer}
          grants={grants}
          fresh={fresh}
          freshUntil={freshUntil}
        />
      ) : current === "environments" ? (
        <>
          <Environments canAdd={instance} scopeKey={JSON.stringify(grants)} />
          <RecoveryPanel handoversOnly />
        </>
      ) : current === "internal-address-space" ? (
        <section className="sheet">
          <h2>{t("spaceTitle")}</h2>
          <PolicySettings
            key={reset}
            canEdit={hasRole(grants, "editor", ["instance"])}
          />
        </section>
      ) : current === "tool-paths" ? (
        <Suspense fallback={<p>{t("loading")}</p>}>
          <ToolPaths />
        </Suspense>
      ) : current === "alert-channel" ? (
        <InstancePanel key="alert" fresh={fresh} alert />
      ) : (
        <InstancePanel key="instance" fresh={fresh}>
          <RecoveryPanel canStart />
          <h3>{t("paths")}</h3>
          <a href={url("tool-paths")}>{t("managePaths")}</a>
          {" · "}
          <a href={url("internal-address-space")}>{t("spaceTitle")}</a>
          {!showSetup && (
            <button
              disabled={visibility.isPending}
              onClick={() => {
                visibility.mutate(false);
              }}
            >
              {t("showSetup")}
            </button>
          )}
        </InstancePanel>
      )}
      {visibility.isError && <p role="alert">{t("failure")}</p>}
    </>
  );
}
