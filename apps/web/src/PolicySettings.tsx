import { Fragment } from "react";
import { SettingsFlowImpact } from "./SettingsFlowImpact.js";
import { useEffect, useState, type SubmitEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ZoneSettings } from "@nsgfw/model";
import { useText } from "./messages.js";
import { isAccessFailure, request, shownData } from "./session.js";
import { afterDraftWrite } from "./draft-events.js";
import { EditWarning } from "./EditWarning.js";

type Settings = ZoneSettings | string[];
type Detail = {
  token: string;
  staged: boolean;
  value: Settings;
  committed: Settings;
  warnings?: {
    kind: "subnet" | "shared";
    prefix: string;
    zone: string;
    otherPrefix: string;
  }[];
};
const defaults = [
  "inboundFromVirtualNetwork",
  "outboundToVirtualNetwork",
  "outboundToInternet",
] as const;

export function PolicySettings({
  encodedId,
  canEdit,
}: {
  encodedId?: string;
  canEdit: boolean;
}) {
  const t = useText(),
    client = useQueryClient();
  const path = encodedId
    ? "/api/zones/" + encodedId + "/settings"
    : "/api/instance/internal-address-space";
  const [editing, setEditing] = useState<{ initial: string; token: string }>();
  const [viewKey] = useState(() => crypto.randomUUID());
  const key = ["policy-settings", path, viewKey];
  const query = useQuery({
    queryKey: key,
    gcTime: 0,
    refetchInterval: 30000,
    queryFn: async ({ signal }) =>
      (await request(path, { signal })).json() as Promise<Detail>,
  });
  useEffect(() => {
    if (query.error && isAccessFailure(query.error))
      void client.invalidateQueries({ queryKey: ["session"] });
  }, [query.error, client]);
  const shown = shownData(query);
  const failure = query.isError && (
    <p role="alert">
      {t("settingsLoadError")}{" "}
      <button onClick={() => void query.refetch()}>{t("retry")}</button>
    </p>
  );
  if (!shown) return failure || <p role="status">{t("loading")}</p>;
  return (
    <>
      {failure}
      {canEdit && encodedId && (
        <EditWarning kind="zone" id={decodeURIComponent(encodedId)} />
      )}
      <SettingsForm
        key={editing?.initial ?? shown.token}
        token={editing?.token ?? shown.token}
        evidencePath={encodedId ? "/api/zones/" + encodedId : undefined}
        onFlowWrite={(token) => {
          void client.cancelQueries({ queryKey: key });
          client.setQueryData<Detail>(key, (current) =>
            current && current.token === shown.token
              ? { ...current, token }
              : current,
          );
          setEditing((current) => current && { ...current, token });
        }}
        startEditing={() => {
          setEditing(
            (current) =>
              current ?? { initial: shown.token, token: shown.token },
          );
        }}
        path={path}
        detail={shown}
        canEdit={canEdit}
        saved={async (data) => {
          await client.cancelQueries({ queryKey: key });
          client.setQueryData(key, data);
          setEditing(undefined);
        }}
        refresh={async () => {
          await query.refetch();
          setEditing(undefined);
        }}
        refreshSession={() =>
          void client.invalidateQueries({ queryKey: ["session"] })
        }
      />
    </>
  );
}

function SettingsForm({
  path,
  detail,
  canEdit,
  saved,
  refresh,
  refreshSession,
  startEditing,
  token,
  evidencePath,
  onFlowWrite,
}: {
  path: string;
  detail: Detail;
  canEdit: boolean;
  saved: (data: Detail) => Promise<void>;
  refresh: () => Promise<void>;
  refreshSession: () => void;
  startEditing: () => void;
  token: string;
  evidencePath: string | undefined;
  onFlowWrite: (token: string) => void;
}) {
  const t = useText();
  const zone = Array.isArray(detail.value) ? undefined : detail.value;
  const committedZone = Array.isArray(detail.committed)
    ? undefined
    : detail.committed;
  const [posture, setPosture] = useState(zone?.egressPosture);
  const [flags, setFlags] = useState(zone?.inheritedDefaults);
  const [lines, setLines] = useState(
    (Array.isArray(detail.value)
      ? detail.value
      : detail.value.extraPrefixes
    ).join("\n"),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<
    | "settingsStale"
    | "settingsOwnSubnet"
    | "settingsInvalidValue"
    | "settingsConflict"
    | "saveFailure"
  >();
  const prefixes = lines
    .split(/\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const value = zone
    ? {
        egressPosture: posture,
        extraPrefixes: prefixes,
        inheritedDefaults: flags,
      }
    : prefixes;
  const changed =
    JSON.stringify(prefixes) !==
      JSON.stringify(zone?.extraPrefixes ?? detail.value) ||
    (zone &&
      (posture !== zone.egressPosture ||
        defaults.some((key) => flags?.[key] !== zone.inheritedDefaults[key])));
  const outboundTightens =
    zone &&
    flags &&
    ((posture === "strict" && zone.egressPosture !== "strict") ||
      (zone.inheritedDefaults.outboundToVirtualNetwork &&
        !flags.outboundToVirtualNetwork) ||
      (zone.inheritedDefaults.outboundToInternet && !flags.outboundToInternet));
  const inboundTightens =
    zone?.inheritedDefaults.inboundFromVirtualNetwork &&
    flags &&
    !flags.inboundFromVirtualNetwork;
  const selected =
    posture && flags && (outboundTightens || inboundTightens)
      ? {
          egressPosture: posture,
          inheritedDefaults: flags,
          extraPrefixes: prefixes,
        }
      : undefined;
  const prefixChange =
    zone && JSON.stringify(zone.extraPrefixes) !== JSON.stringify(prefixes);
  const stale = token !== detail.token || error === "settingsStale";
  async function submit(e: SubmitEvent) {
    if (e.target !== e.currentTarget) return;
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const res = await fetch(path, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, value }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          reason?: string;
        };
        if (res.status === 403 || res.status === 401) refreshSession();
        if (res.status === 403 || res.status === 404 || res.status === 401)
          await refresh();
        setError(
          res.status === 409
            ? body.reason === "unresolvedConflicts"
              ? "settingsConflict"
              : "settingsStale"
            : res.status === 422
              ? body.reason === "extraPrefixInSubnet"
                ? "settingsOwnSubnet"
                : "settingsInvalidValue"
              : "saveFailure",
        );
        return;
      }
      const data = (await res.json()) as Detail;
      afterDraftWrite(res);
      await saved(data);
    } catch {
      setError("saveFailure");
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="policy-settings"
      onChangeCapture={startEditing}
      onSubmit={(e) => void submit(e)}
    >
      {detail.staged && <p role="status">{t("settingsStaged")}</p>}
      {!zone && <p>{t("spaceEffect")}</p>}
      <fieldset disabled={!canEdit || busy}>
        {zone && flags && committedZone && (
          <>
            <fieldset>
              <legend>{t("zoneEgress")}</legend>
              {(["destination-enforced", "strict"] as const).map((p) => (
                <label key={p}>
                  <input
                    type="radio"
                    name="posture"
                    value={p}
                    checked={posture === p}
                    onChange={() => {
                      setPosture(p);
                    }}
                  />
                  {t(p === "strict" ? "strictZone" : "destinationDecides")}{" "}
                  {p === committedZone.egressPosture && (
                    <small>({t("settingsCommitted")})</small>
                  )}
                  <span>
                    {t(p === "strict" ? "strictEffect" : "destinationEffect")}
                  </span>
                </label>
              ))}
              {posture === "destination-enforced" &&
                committedZone.egressPosture === "strict" && (
                  <p>{t("opensEgress")}</p>
                )}
            </fieldset>
            <fieldset>
              <legend>{t("zoneInherited")}</legend>
              {defaults.map((key) => (
                <Fragment key={key}>
                  <label>
                    <input
                      type="checkbox"
                      role="switch"
                      checked={flags[key]}
                      onChange={(e) => {
                        setFlags({ ...flags, [key]: e.target.checked });
                      }}
                    />
                    {t(key)}
                  </label>
                  {canEdit &&
                    evidencePath &&
                    !stale &&
                    !selected &&
                    zone.inheritedDefaults[key] && (
                      <SettingsFlowImpact
                        path={evidencePath}
                        token={token}
                        change={key}
                        onWrite={onFlowWrite}
                      />
                    )}
                </Fragment>
              ))}
              {committedZone.inheritedDefaults.outboundToInternet &&
                !flags.outboundToInternet && <p>{t("outboundWarning")}</p>}
            </fieldset>
          </>
        )}
        <label>
          {t(zone ? "extraTitle" : "spaceTitle")}
          <textarea
            rows={4}
            value={lines}
            onChange={(e) => {
              setLines(e.target.value);
            }}
            aria-describedby="prefix-format"
          />
        </label>
        <small id="prefix-format">{t("prefixFormat")}</small>
      </fieldset>
      {canEdit && evidencePath && selected && !stale && (
        <fieldset disabled={busy}>
          <legend>{t("flowImpactSelection")}</legend>
          {(inboundTightens || prefixChange) && (
            <SettingsFlowImpact
              path={evidencePath}
              token={token}
              change="inbound"
              settings={selected}
              onWrite={onFlowWrite}
            />
          )}
          {(outboundTightens || prefixChange) && (
            <SettingsFlowImpact
              path={evidencePath}
              token={token}
              change="outbound"
              settings={selected}
              onWrite={onFlowWrite}
            />
          )}
        </fieldset>
      )}
      {detail.warnings
        ?.filter((w) => prefixes.includes(w.prefix))
        .map((w) => (
          <p role="note" key={JSON.stringify(w)}>
            {t(w.kind === "subnet" ? "subnetOverlap" : "sharedExtra", {
              prefix: w.prefix,
              other: w.otherPrefix,
              zone: w.zone,
            })}
          </p>
        ))}
      {(stale || error) && (
        <p role="alert">
          {stale ? t("settingsStale") : error && t(error)}{" "}
          {stale && (
            <button type="button" onClick={() => void refresh()}>
              {t("settingsReload")}
            </button>
          )}
        </p>
      )}
      {canEdit && (
        <button className="basic-button" disabled={busy || !changed || stale}>
          {t("settingsSave")}
        </button>
      )}
    </form>
  );
}
