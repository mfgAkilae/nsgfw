import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useIntl } from "react-intl";
import type { ZoneOverview } from "@nsgfw/model/inventory";
import { useText } from "./messages.js";
import { isAccessFailure, request, shownData } from "./session.js";
import "./zones.css";
import { ZoneRemoval } from "./ZoneRemoval.js";
import { ZoneOnboarding } from "./ZoneOnboarding.js";

export function Zones({ canEdit }: { canEdit: boolean }) {
  const [viewKey] = useState(() => crypto.randomUUID());
  const t = useText(),
    intl = useIntl();
  const client = useQueryClient();
  const [candidates, setCandidates] = useState(false);
  const [selected, setSelected] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  const inventory = useQuery({
    queryKey: ["zones", viewKey],
    gcTime: 0,
    queryFn: async ({ signal }) =>
      (await (
        await request("/api/zones", { signal })
      ).json()) as ZoneOverview[],
    refetchInterval: 30000,
    staleTime: 0,
  });
  useEffect(() => {
    if (inventory.error && isAccessFailure(inventory.error))
      void client.invalidateQueries({ queryKey: ["session"] });
  }, [inventory.error, client]);
  const shown = shownData(inventory);
  const environment = shown?.find((env) =>
    env.subnets.some((s) => s.id === selected),
  );
  const detail = environment?.subnets.find((s) => s.id === selected);
  // Every new dialog element has to open, also for the same subnet.
  const showDialog = useCallback((element: HTMLDialogElement | null) => {
    dialog.current = element;
    element?.showModal();
  }, []);
  const failure = inventory.isError && (
    <div role="alert">
      {t("inventoryError")}{" "}
      <button className="basic-button" onClick={() => void inventory.refetch()}>
        {t("retry")}
      </button>
    </div>
  );
  if (!shown) return failure || <p role="status">{t("inventoryLoading")}</p>;
  return (
    <section className="zone-overview">
      {failure}
      {canEdit && (
        <div className="zone-controls">
          {([false, true] as const).map((value) => (
            <button
              key={String(value)}
              className="basic-button"
              aria-pressed={candidates === value}
              onClick={() => {
                setCandidates(value);
              }}
            >
              {t(value ? "zoneCandidates" : "managedZones")}
            </button>
          ))}
        </div>
      )}
      {!shown.length && <p>{t("noEnvironments")}</p>}
      {shown.map((env) => {
        const rows = env.subnets.filter(
          (s) =>
            (s.classification === "notZone" ||
              s.classification === "notOnboardable") === candidates,
        );
        return (
          <section key={env.environmentId} aria-label={env.environmentName}>
            <h2>{env.environmentName}</h2>
            {env.status !== "complete" && (
              <p role="status">
                {t(
                  env.status === "pending"
                    ? "inventoryPending"
                    : "inventoryIncomplete",
                )}
              </p>
            )}
            {env.observedAt ? (
              <p>
                {t("lastObservation")} ·{" "}
                <time dateTime={env.observedAt}>
                  {intl.formatDate(new Date(env.observedAt), {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </time>
              </p>
            ) : (
              <p>{t("noObservation")}</p>
            )}
            {rows.length ? (
              <div className="zone-columns">
                <table>
                  <thead>
                    <tr>
                      {(
                        [
                          "subnetName",
                          "vnetName",
                          "subnetPrefixes",
                          "classification",
                        ] as const
                      ).map((key) => (
                        <th key={key}>{t(key)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((s) => (
                      <tr key={s.id}>
                        <td>
                          {s.classification === "zone" ? (
                            <a
                              href={`#/zones/${encodeURIComponent(s.zoneId)}/rules`}
                            >
                              {s.zoneName}
                            </a>
                          ) : (
                            <button
                              className="basic-button"
                              onClick={() => {
                                setSelected(s.id);
                              }}
                            >
                              {s.name}
                            </button>
                          )}
                          {s.classification === "zone" && s.inventoryFlag && (
                            <p>{t(s.inventoryFlag)}</p>
                          )}
                          {s.classification === "zone" && s.canRemove && (
                            <button
                              className="basic-button"
                              onClick={() => {
                                setSelected(s.id);
                              }}
                            >
                              {t("removeZone")}
                            </button>
                          )}
                          {s.classification === "retired" && (
                            <small>{s.managedNsgId.split("/").at(-1)}</small>
                          )}
                          {s.zoneName && s.zoneName !== s.name && (
                            <small>{s.name}</small>
                          )}
                        </td>
                        <td>{s.vnetId.split("/").at(-1)}</td>
                        <td>{s.prefixes.join(", ")}</td>
                        <td>
                          {t(s.classification)}
                          {s.reasons.map((r) => (
                            <small key={r.code + r.evidence}>{t(r.code)}</small>
                          ))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              env.observedAt && (
                <p>{t(candidates ? "noCandidates" : "noManagedZones")}</p>
              )
            )}
          </section>
        );
      })}
      {detail && (
        <dialog
          className={
            detail.classification === "notZone" && detail.nsgId
              ? "wide-import"
              : undefined
          }
          ref={showDialog}
          aria-labelledby="subnet-title"
          onClose={() => {
            setSelected(undefined);
          }}
        >
          <h2 id="subnet-title">{detail.zoneName ?? detail.name}</h2>
          <p>{t(detail.classification)}</p>
          <code>{detail.id}</code>
          {detail.classification === "zone" && detail.canRemove && (
            <ZoneRemoval
              id={detail.zoneId}
              close={() => dialog.current?.close()}
            />
          )}
          {detail.classification === "retired" && <p>{detail.managedNsgId}</p>}
          {detail.classification === "retired" && detail.canOnboard && (
            <p>{t("formerZoneAssignments")}</p>
          )}
          {environment?.status === "complete" &&
            (detail.classification === "notZone" ||
              (detail.classification === "retired" && detail.canOnboard)) && (
              <ZoneOnboarding
                target={{
                  environmentId: environment.environmentId,
                  subnetId: detail.id,
                }}
                close={() => dialog.current?.close()}
              />
            )}
          {detail.reasons.length > 0 && (
            <>
              <h3>{t("evidence")}</h3>
              <ul>
                {detail.reasons.map((r) => (
                  <li key={r.code + r.evidence}>
                    {t(r.code)} <code>{r.evidence}</code>
                  </li>
                ))}
              </ul>
              <p>{t("usableSubnet")}</p>
            </>
          )}
          <button
            className="basic-button"
            onClick={() => dialog.current?.close()}
          >
            {t("close")}
          </button>
        </dialog>
      )}
    </section>
  );
}
