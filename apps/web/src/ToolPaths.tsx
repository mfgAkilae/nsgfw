import { useEffect, useState } from "react";
import type { ToolPath } from "@nsgfw/model";
import type { Flow, PreviewSummary } from "@nsgfw/engine";
import { useText } from "./messages.js";

type Settings = {
  deployment: ToolPath[];
  ownSubnetIds: string[];
  revision: number;
  additions: ToolPath[];
};
const url = "/api/instance/tool-paths";
function describe(p: Flow) {
  const endpoint = (e: Flow["source"]) =>
    [e.address, e.managedNsgId, ...(e.asgIds ?? [])]
      .filter(Boolean)
      .join(" · ");
  return (
    endpoint(p.source) +
    " → " +
    endpoint(p.destination) +
    " · " +
    p.protocol.toUpperCase() +
    "/" +
    String(p.port)
  );
}

export function PathImpact({
  review,
}: {
  review: PreviewSummary["toolPaths"];
}) {
  const t = useText();
  if (!review) return null;
  return (
    <section>
      <h3>{t("toolPathsTitle")}</h3>
      {review.hold && <p role="alert">{t(review.hold)}</p>}
      <ul>
        {review.results.map((r, i) => (
          <li key={i}>
            {describe(r.path)} ·{" "}
            {t(
              r.status === "closing"
                ? "pathClosing"
                : r.status === "safe"
                  ? "pathSafe"
                  : "pathUnverifiable",
            )}{" "}
            ({r.before} → {r.after})
            {r.closingSource &&
              " · " + t("pathClosingSource", { address: r.closingSource })}
          </li>
        ))}
      </ul>
    </section>
  );
}

function PathFields({
  value,
  update,
}: {
  value: ToolPath;
  update: (p: ToolPath) => void;
}) {
  const t = useText();
  return (
    <>
      {(["source", "destination"] as const).map((side) => {
        const e = value[side];
        function change(
          field: "address" | "managedNsgId" | "asgIds",
          text: string,
        ) {
          const next = { ...e };
          if (field === "address") next.address = text;
          else if (field === "managedNsgId") {
            if (text) next.managedNsgId = text;
            else delete next.managedNsgId;
          } else if (text) next.asgIds = text === "[]" ? [] : text.split(",");
          else delete next.asgIds;
          update({ ...value, [side]: next });
        }
        return (
          <fieldset key={side}>
            <legend>{t(side)}</legend>
            <label>
              {t(side === "source" ? "pathSourceAddress" : "pathAddress")}
              <input
                required
                value={e.address}
                onChange={(ev) => {
                  change("address", ev.target.value);
                }}
              />
            </label>
            <label>
              {t("pathNsg")}
              <input
                value={e.managedNsgId ?? ""}
                onChange={(ev) => {
                  change("managedNsgId", ev.target.value);
                }}
              />
            </label>
            <label>
              {t("pathAsgs")}
              <input
                value={e.asgIds ? e.asgIds.join(",") || "[]" : ""}
                onChange={(ev) => {
                  change("asgIds", ev.target.value);
                }}
              />
            </label>
          </fieldset>
        );
      })}
      <label>
        {t("protocol")}
        <select
          value={value.protocol}
          onChange={(ev) => {
            update({
              ...value,
              protocol: ev.target.value as ToolPath["protocol"],
            });
          }}
        >
          {(["tcp", "udp", "icmp", "esp", "ah"] as const).map((p) => (
            <option key={p} value={p}>
              {p.toUpperCase()}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t("pathPort")}
        <input
          type="number"
          required
          min={0}
          max={65535}
          value={Number.isNaN(value.port) ? "" : value.port}
          onChange={(ev) => {
            update({ ...value, port: ev.target.valueAsNumber });
          }}
        />
      </label>
    </>
  );
}

export function ToolPaths() {
  const t = useText();
  const [settings, setSettings] = useState<Settings>(),
    [additions, setAdditions] = useState<ToolPath[]>([]);
  const [feedback, setFeedback] = useState<
    "pathSaved" | "pathInvalid" | "pathConflict" | "versionFailure" | null
  >(null);
  const [busy, setBusy] = useState(false),
    [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void fetch(url, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const data = (await response.json()) as Settings;
        if (!controller.signal.aborted) {
          setSettings(data);
          setAdditions(data.additions);
          setFeedback(null);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setFeedback("versionFailure");
      });
    return () => {
      controller.abort();
    };
  }, [reload]);
  async function save() {
    if (!settings || busy) return;
    setBusy(true);
    try {
      const response = await fetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ revision: settings.revision, additions }),
      });
      if (!response.ok) {
        setFeedback(
          response.status === 409
            ? "pathConflict"
            : response.status === 400
              ? "pathInvalid"
              : "versionFailure",
        );
        return;
      }
      const saved = (await response.json()) as Pick<
        Settings,
        "revision" | "additions"
      >;
      setSettings({ ...settings, ...saved });
      setAdditions(saved.additions);
      setFeedback("pathSaved");
    } catch {
      setFeedback("versionFailure");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="sheet">
      <h2>{t("toolPathsTitle")}</h2>
      {settings && (
        <>
          <h3>{t("pathDeployment")}</h3>
          <ul>
            {settings.deployment.map((p, i) => (
              <li key={i}>{describe(p)}</li>
            ))}
          </ul>
          <h3>{t("pathOwnSubnets")}</h3>
          <ul>
            {settings.ownSubnetIds.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
          <h3>{t("pathAdditions")}</h3>
          <form
            onSubmit={(ev) => {
              ev.preventDefault();
              void save();
            }}
          >
            <fieldset disabled={busy}>
              {additions.map((p, i) => (
                <fieldset key={i}>
                  <legend>{t("pathNumber", { number: i + 1 })}</legend>
                  <PathFields
                    value={p}
                    update={(value) => {
                      setAdditions(
                        additions.map((old, j) => (i === j ? value : old)),
                      );
                    }}
                  />
                  <button
                    type="button"
                    className="basic-button"
                    onClick={() => {
                      setAdditions(additions.filter((_, j) => i !== j));
                    }}
                  >
                    {t("pathRemove")}
                  </button>
                </fieldset>
              ))}
              <button
                className="basic-button"
                type="button"
                onClick={() => {
                  setAdditions([
                    ...additions,
                    {
                      source: { address: "" },
                      destination: { address: "" },
                      protocol: "tcp",
                      port: 443,
                    },
                  ]);
                }}
              >
                {t("pathAdd")}
              </button>
              <button
                className="basic-button"
                disabled={
                  busy ||
                  additions === settings.additions ||
                  feedback === "pathConflict"
                }
              >
                {t("pathSave")}
              </button>
            </fieldset>
          </form>
        </>
      )}
      {feedback &&
        (feedback !== "pathSaved" || settings?.additions === additions) && (
          <p role="status">{t(feedback)}</p>
        )}
      {(feedback === "pathConflict" || feedback === "versionFailure") && (
        <button
          className="basic-button"
          onClick={() => {
            setReload(reload + 1);
          }}
        >
          {t("pathReload")}
        </button>
      )}
    </section>
  );
}
