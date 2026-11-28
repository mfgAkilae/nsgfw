import { ZoneRemoval } from "./ZoneRemoval.js";
import { useState, useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useText } from "./messages.js";
import { request } from "./session.js";
import { ZoneOnboarding } from "./ZoneOnboarding.js";

interface Difference {
  environmentId: string;
  environmentName: string;
  resourceId: string;
  group: "changed" | "missing" | "unknown";
  revision: string;
  database: { rules?: unknown[] } | null;
  azure: {
    properties?: { subnets?: { id: string }[]; securityRules?: unknown[] };
  } | null;
  resolved: boolean;
  handoverPending: boolean;
  lostRules: boolean;
  zoneId: string | null;
  selection: {
    checkedAt: string;
    differences: { field: string; azure: string; deployed: string }[];
  } | null;
}
const groups = {
  changed: "changedAzure",
  unknown: "lostOnboarding",
  missing: "missingAzure",
} as const;
function policyRows(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.map(
    (rule: { name?: string; properties?: Record<string, unknown> }) => {
      const p = rule.properties ?? {};
      const selectors = (...keys: string[]) =>
        keys
          .flatMap((key) => {
            const v: unknown = p[key];
            return v == null
              ? []
              : (Array.isArray(v) ? v : [v]).map((entry: unknown) =>
                  typeof entry === "string" ? entry : JSON.stringify(entry),
                );
          })
          .join(", ");
      return {
        name: rule.name,
        flow: [
          selectors("priority", "direction", "access", "protocol"),
          selectors(
            "sourceAddressPrefix",
            "sourceAddressPrefixes",
            "sourceApplicationSecurityGroups",
          ) +
            ":" +
            selectors("sourcePortRange", "sourcePortRanges"),
          "→",
          selectors(
            "destinationAddressPrefix",
            "destinationAddressPrefixes",
            "destinationApplicationSecurityGroups",
          ) +
            ":" +
            selectors("destinationPortRange", "destinationPortRanges"),
        ].join(" "),
      };
    },
  );
}
export function useRecoveryDifferences(since: string | null | undefined) {
  return useQuery({
    queryKey: ["recovery-differences", since],
    enabled: !!since,
    queryFn: async ({ signal }) =>
      (
        await request("/api/instance/recovery/differences", { signal })
      ).json() as Promise<Difference[]>,
    refetchInterval: 60000,
  });
}
export function RecoveryDifferences({
  since,
  locked,
}: {
  since: string;
  locked: boolean;
}) {
  const t = useText(),
    client = useQueryClient();
  const result = useRecoveryDifferences(since);
  const [selected, select] = useState(""),
    [importing, setImporting] = useState(""),
    [removing, setRemoving] = useState(""),
    [queued, setQueued] = useState(""),
    [review, setReview] = useState(""),
    [environment, setEnvironment] = useState(""),
    [groupFilter, setGroupFilter] = useState("");
  const filtered = result.data?.filter(
    (d) =>
      (!environment || d.environmentId === environment) &&
      (!groupFilter || d.group === groupFilter),
  );
  const active =
    filtered?.find((d) => d.revision === selected) ?? filtered?.[0];
  const selectionKey =
    (active?.revision ?? "") + "/" + (active?.selection?.checkedAt ?? "");
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (review) dialog.current?.showModal();
  }, [review]);
  const before = policyRows(active?.azure?.properties?.securityRules),
    after = policyRows(active?.database?.rules);
  const action = useMutation({
    mutationFn: async (choice: "leave" | "overwrite" | { field: string }) => {
      if (!active) throw Error("No selected resource");
      const { environmentId, resourceId, revision, selection } = active;
      if (choice !== "leave" && !selection)
        throw Error("Drift observation changed");
      const path =
        choice === "leave"
          ? "/api/instance/recovery/leave"
          : choice === "overwrite"
            ? "/api/deployments/drift/overwrite"
            : "/api/deployments/drift/adopt";
      await request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          environmentId,
          resourceId,
          ...(choice === "leave"
            ? { revision, since }
            : {
                checkedAt: selection?.checkedAt,
                ...(choice === "overwrite"
                  ? { recoveryConfirmed: true, recoverySince: since }
                  : { field: choice.field, recoverySince: since }),
              }),
        }),
      });
    },
    onSuccess: async (_result, choice) => {
      if (choice === "overwrite") setQueued(selectionKey);
      await client.invalidateQueries({ queryKey: ["recovery-differences"] });
    },
  });
  if (result.isError) return <p role="alert">{t("failure")}</p>;
  if (!result.data) return <p role="status">{t("loading")}</p>;
  return (
    <div className="recovery-differences">
      <section>
        <h2>{t("recoveryDifferences")}</h2>
        <label>
          {t("environmentName")}{" "}
          <select
            value={environment}
            onChange={(e) => {
              setEnvironment(e.target.value);
              setImporting("");
              setRemoving("");
            }}
          >
            <option value="">{t("recoveryAll")}</option>
            {[
              ...new Map(
                result.data.map((d) => [d.environmentId, d.environmentName]),
              ),
            ].map(([key, name]) => (
              <option key={key} value={key}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("recoveryDifferences")}{" "}
          <select
            value={groupFilter}
            onChange={(e) => {
              setGroupFilter(e.target.value);
              setImporting("");
              setRemoving("");
            }}
          >
            <option value="">{t("recoveryAll")}</option>
            {Object.entries(groups).map(([key, label]) => (
              <option key={key} value={key}>
                {t(label)}
              </option>
            ))}
          </select>
        </label>
        {Object.entries(groups)
          .filter(([key]) => !groupFilter || key === groupFilter)
          .map(([group, label]) => {
            const rows = filtered?.filter((d) => d.group === group) ?? [];
            return (
              <section key={group}>
                <h3>{t(label)}</h3>
                <span>
                  {t("recoveryResolved")}{" "}
                  {rows.filter((d) => d.resolved).length} / {rows.length}
                </span>
                <ul>
                  {rows.map((d) => (
                    <li key={d.revision}>
                      <button
                        aria-pressed={active?.revision === d.revision}
                        onClick={() => {
                          select(d.revision);
                          setImporting("");
                          setRemoving("");
                          setReview("");
                          action.reset();
                        }}
                      >
                        {d.environmentName} · {d.resourceId.split("/").at(-1)}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
      </section>
      {active && (
        <section>
          <h3>{active.resourceId}</h3>
          <details open>
            <summary>{t("recoveryDatabase")}</summary>
            <pre>{JSON.stringify(active.database, null, 2)}</pre>
          </details>
          <details open>
            <summary>Azure</summary>
            <pre>{JSON.stringify(active.azure, null, 2)}</pre>
          </details>
          <fieldset disabled={locked || active.resolved || action.isPending}>
            <legend>{t("recoveryDifferences")}</legend>
            {active.group !== "unknown" && (
              <>
                <button
                  disabled={
                    active.handoverPending ||
                    !active.selection ||
                    queued === selectionKey
                  }
                  onClick={() => {
                    setReview(selectionKey);
                  }}
                >
                  {t(
                    active.group === "missing"
                      ? "recoveryRecreate"
                      : "recoveryOverwrite",
                  )}
                </button>
                {active.group === "missing" && active.zoneId && (
                  <button
                    onClick={() => {
                      setRemoving(active.zoneId ?? "");
                    }}
                  >
                    {t("recoveryRemoveZone")}
                  </button>
                )}
                {active.group === "changed" &&
                  active.selection?.differences
                    .filter((d) => d.field.startsWith("securityRules/"))
                    .map((d) => (
                      <button
                        key={d.field}
                        disabled={active.lostRules}
                        onClick={() => {
                          action.mutate({ field: d.field });
                        }}
                      >
                        {t("recoveryAdopt")} · {d.field}
                      </button>
                    ))}
              </>
            )}
            {active.group === "unknown" &&
              active.azure?.properties?.subnets?.map((subnet) => (
                <button
                  key={subnet.id}
                  onClick={() => {
                    setImporting(subnet.id);
                  }}
                >
                  {t("recoveryImport")} · {subnet.id.split("/").at(-1)}
                </button>
              ))}
            <button
              onClick={() => {
                action.mutate("leave");
              }}
            >
              {t("leaveDrift")}
            </button>
          </fieldset>
          {queued === selectionKey && (
            <p role="status">
              {t("driftQueued")} ·{" "}
              <a href="#/deployments">{t("deployments")}</a>
            </p>
          )}
          {active.group !== "unknown" && !active.selection && (
            <p role="status">{t("recoveryWaitDrift")}</p>
          )}
          {active.lostRules && <p>{t("recoveryLostRules")}</p>}
          {removing && !locked && (
            <ZoneRemoval
              id={removing}
              close={() => {
                setRemoving("");
              }}
            />
          )}
          {review === selectionKey && !locked && !active.handoverPending && (
            <dialog
              ref={dialog}
              aria-label={t("recoveryReview")}
              onCancel={() => {
                setReview("");
              }}
            >
              <h4>{t("recoveryReview")}</h4>
              <p>{active.resourceId}</p>
              <p>{t("recoveryFlowEffect")}</p>
              {[
                { title: "Azure", rules: before, other: after },
                { title: t("recoveryDatabase"), rules: after, other: before },
              ].map(({ title, rules, other }) => (
                <section key={title}>
                  <h5>{title}</h5>
                  <ul>
                    {rules
                      .filter(
                        (r) =>
                          !other.some(
                            (o) => o.name === r.name && o.flow === r.flow,
                          ),
                      )
                      .map((r) => (
                        <li key={r.name}>
                          {r.name} · {r.flow}
                        </li>
                      ))}
                  </ul>
                </section>
              ))}
              <button
                disabled={action.isPending}
                onClick={() => {
                  action.mutate("overwrite");
                  setReview("");
                }}
              >
                {t(
                  active.group === "missing"
                    ? "recoveryRecreate"
                    : "recoveryOverwrite",
                )}
              </button>
              <button
                onClick={() => {
                  setReview("");
                }}
              >
                {t("cancel")}
              </button>
            </dialog>
          )}
          {importing && !locked && (
            <ZoneOnboarding
              target={{
                environmentId: active.environmentId,
                subnetId: importing,
              }}
              close={() => {
                setImporting("");
                setRemoving("");
                setReview("");
              }}
            />
          )}
          {action.isError && <p role="alert">{t("failure")}</p>}
        </section>
      )}
    </div>
  );
}
