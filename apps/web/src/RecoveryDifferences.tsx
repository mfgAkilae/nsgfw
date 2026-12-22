import { driftFlowText, overwriteText } from "./drift-flow-preview.js";
import { ZoneRemoval } from "./ZoneRemoval.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useText } from "./messages.js";
import { request, shownData } from "./session.js";
import { ZoneOnboarding } from "./ZoneOnboarding.js";

interface Difference {
  // Older API replicas and stored differences do not name them.
  overwrites?: string[];
  flowPreview?: import("@nsgfw/model/deployments").DriftReport["resources"][number]["flowPreview"];
  environmentId: string;
  environmentName: string;
  deploymentMode?: "ARM" | "Terraform";
  resourceId: string;
  group: "changed" | "missing" | "unknown";
  revision: string;
  database: { kind?: string; nsgId?: string | null; rules?: unknown[] } | null;
  azure: {
    networkSecurityGroup?: string | null;
    properties?: { subnets?: { id: string }[]; securityRules?: unknown[] };
  } | null;
  present: boolean;
  resolved: boolean;
  confirmed?: boolean;
  adopted?: boolean;
  handoverPending: boolean;
  preparedFields?: string[];
  lostRules: boolean;
  lostRuleFields?: string[];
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
    queryFn: async ({ signal }) => {
      const response = await request("/api/instance/recovery/differences", {
        signal,
      });
      return {
        rows: (await response.json()) as Difference[],
        incomplete: response.headers.get("Recovery-Observation") === "partial",
      };
    },
    refetchInterval: 60000,
  });
}
// Every new dialog element has to open, also for the same difference.
function showDialog(element: HTMLDialogElement | null) {
  element?.showModal();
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
    [importing, setImporting] = useState<{
      revision: string;
      subnetId: string;
    }>(),
    [removing, setRemoving] = useState(""),
    [queued, setQueued] = useState(""),
    [review, setReview] = useState(""),
    [environment, setEnvironment] = useState(""),
    [groupFilter, setGroupFilter] = useState("");
  const shown = shownData(result);
  const filtered = shown?.rows.filter(
    (d) =>
      (!environment || d.environmentId === environment) &&
      (!groupFilter || d.group === groupFilter),
  );
  const active =
    filtered?.find((d) => d.revision === selected) ?? filtered?.[0];
  const selectionKey =
    (active?.revision ?? "") + "/" + (active?.selection?.checkedAt ?? "");
  const before = policyRows(active?.azure?.properties?.securityRules),
    after = policyRows(active?.database?.rules);
  const association = active?.database?.kind === "subnet";
  const membership = active?.database?.kind === "nic";
  const action = useMutation({
    mutationFn: async (
      choice: "leave" | "confirm" | "overwrite" | { field: string },
    ) => {
      if (!active) throw Error("No selected resource");
      const { environmentId, resourceId, revision, selection } = active;
      const decision = choice === "leave" || choice === "confirm";
      if (!decision && !selection) throw Error("Drift observation changed");
      const path =
        choice === "leave"
          ? "/api/instance/recovery/leave"
          : choice === "confirm"
            ? "/api/instance/recovery/confirm"
            : choice === "overwrite"
              ? "/api/deployments/drift/overwrite"
              : "/api/deployments/drift/adopt";
      await request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          environmentId,
          resourceId,
          ...(decision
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
  const failure = result.isError && <p role="alert">{t("failure")}</p>;
  if (!shown) return failure || <p role="status">{t("loading")}</p>;
  const terraform = active?.deploymentMode === "Terraform";
  // Terraform Environments get no pull requests while the mode lasts.
  const terraformOpen = [
    ...shown.rows
      .filter(
        (d) =>
          d.deploymentMode === "Terraform" &&
          d.present &&
          !d.confirmed &&
          !d.adopted,
      )
      .reduce(
        (counts, d) =>
          counts.set(
            d.environmentName,
            (counts.get(d.environmentName) ?? 0) + 1,
          ),
        new Map<string, number>(),
      ),
  ];
  return (
    <div className="recovery-differences">
      <section>
        <h2>{t("recoveryDifferences")}</h2>
        <p>{t("recoveryScope")}</p>
        {failure}
        {terraformOpen.map(([name, count]) => (
          <p key={name} role="status">
            {t("recoveryTerraformOpen", { environment: name, count })}
          </p>
        ))}
        <label>
          {t("environmentName")}{" "}
          <select
            value={environment}
            onChange={(e) => {
              setEnvironment(e.target.value);
              setImporting(undefined);
              setRemoving("");
            }}
          >
            <option value="">{t("recoveryAll")}</option>
            {[
              ...new Map(
                shown.rows.map((d) => [d.environmentId, d.environmentName]),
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
              setImporting(undefined);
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
                          setImporting(undefined);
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
                {!terraform && (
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
                )}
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
                        disabled={
                          active.preparedFields?.includes(d.field) ||
                          (active.lostRuleFields?.includes(d.field) ??
                            active.lostRules)
                        }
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
                  disabled={active.handoverPending}
                  key={subnet.id}
                  onClick={() => {
                    setImporting({
                      revision: active.revision,
                      subnetId: subnet.id,
                    });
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
          {terraform && active.group !== "unknown" && (
            <p>
              <button
                disabled={
                  locked ||
                  action.isPending ||
                  !active.present ||
                  active.confirmed === true ||
                  active.adopted === true
                }
                onClick={() => {
                  action.mutate("confirm");
                }}
              >
                {t(active.confirmed ? "recoveryConfirmed" : "recoveryConfirm")}
              </button>{" "}
              {t("recoveryConfirmHint")}
            </p>
          )}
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
              ref={showDialog}
              aria-label={t("recoveryReview")}
              onCancel={() => {
                setReview("");
              }}
            >
              <h4>{t("recoveryReview")}</h4>
              <p>{active.resourceId}</p>
              <pre>
                {membership
                  ? overwriteText(
                      {
                        overwrites: active.overwrites,
                        flowPreview: active.flowPreview,
                        differences: active.selection?.differences ?? [],
                      },
                      t,
                    )
                  : driftFlowText(active.flowPreview, t)}
              </pre>
              {association ? (
                <section>
                  <h5>{t("recoveryAssociation")}</h5>
                  <p>
                    Azure ·{" "}
                    {active.azure?.networkSecurityGroup ?? t("recoveryNone")}
                  </p>
                  <p>
                    {t("recoveryDatabase")} ·{" "}
                    {active.database?.nsgId ?? t("recoveryNone")}
                  </p>
                </section>
              ) : (
                !membership && <p>{t("recoveryFlowEffect")}</p>
              )}
              {!association &&
                !membership &&
                [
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
          {importing?.revision === active.revision &&
            !active.resolved &&
            !active.handoverPending &&
            active.azure?.properties?.subnets?.some(
              (s) => s.id === importing.subnetId,
            ) &&
            !locked && (
              <ZoneOnboarding
                target={{
                  environmentId: active.environmentId,
                  subnetId: importing.subnetId,
                  recoveryResourceId: active.resourceId,
                  recoveryRevision: active.revision,
                  recoverySince: since,
                }}
                key={active.revision + importing.subnetId}
                close={() => {
                  setImporting(undefined);
                  void client.invalidateQueries({
                    queryKey: ["recovery-differences"],
                  });
                }}
              />
            )}
          {action.isError && <p role="alert">{t("failure")}</p>}
        </section>
      )}
    </div>
  );
}
