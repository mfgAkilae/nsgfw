import type {
  AdminLayerRule,
  LayerRule,
  ZoneSecurityLayers,
} from "@nsgfw/model";
import { useText } from "./messages.js";
import { useIntl } from "react-intl";

function name(id: string) {
  return id.split("/").at(-1);
}

function LayerTable({ rules }: { rules: LayerRule[] }) {
  const t = useText();
  if (!rules.length) return <p>{t("zoneNoRows")}</p>;
  return (
    <div className="zone-columns">
      <table>
        <thead>
          <tr>
            {(
              [
                "zonePriority",
                "zoneNsgRule",
                "action",
                "source",
                "destination",
                "protocol",
                "zoneLayerSourcePorts",
                "zoneLayerDestinationPorts",
              ] as const
            ).map((key) => (
              <th scope="col" key={key}>
                {t(key)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rules.map((rule) => (
            <tr key={rule.id}>
              <td>{rule.priority}</td>
              <th scope="row">
                <code>{rule.name}</code>
                {rule.defaultRule && <small>{t("zoneLayerDefault")}</small>}
              </th>
              <td>{rule.action}</td>
              <td>{rule.sources.map((a) => a.value).join(", ")}</td>
              <td>{rule.destinations.map((a) => a.value).join(", ")}</td>
              <td>{rule.protocol}</td>
              <td>{rule.sourcePorts.join(", ")}</td>
              <td>{rule.destinationPorts.join(", ")}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AdminRules({ rules }: { rules: AdminLayerRule[] }) {
  return (
    <>
      {rules.length > 0 && (
        <ul>
          {rules.map((rule) => (
            <li key={rule.id}>
              <code>{rule.name}</code> ·{" "}
              <span title={rule.managerId}>{name(rule.managerId)}</span>
              {rule.groupIds.map((group) => (
                <span key={group} title={group}>
                  {" "}
                  · {name(group)}
                </span>
              ))}
              {rule.flag && <span> · {rule.flag}</span>}
            </li>
          ))}
        </ul>
      )}
      <LayerTable rules={rules} />
    </>
  );
}

function ObservationAge({
  observedAt,
  referenceTime,
}: {
  observedAt: string | null | undefined;
  referenceTime: number;
}) {
  const intl = useIntl();
  if (!observedAt) return null;
  const minutes = Math.floor(
    Math.max(0, referenceTime - Date.parse(observedAt)) / 60000,
  );
  const unit = minutes >= 1440 ? "day" : minutes >= 60 ? "hour" : "minute";
  const divisor = unit === "day" ? 1440 : unit === "hour" ? 60 : 1;
  return (
    <time
      dateTime={observedAt}
      title={intl.formatDate(new Date(observedAt), {
        dateStyle: "medium",
        timeStyle: "short",
      })}
    >
      {intl.formatRelativeTime(-Math.floor(minutes / divisor), unit, {
        numeric: "auto",
        style: "short",
      })}
    </time>
  );
}

export function ZoneSecurityBand({
  layers,
  layer,
  direction,
  referenceTime,
}: {
  layers: ZoneSecurityLayers | undefined;
  layer: "avnm" | "nic";
  direction: LayerRule["direction"];
  referenceTime: number;
}) {
  const t = useText();
  const read = layers?.[layer];
  const state = read?.status ?? "pending";
  const status =
    state === "pending" ? t("zoneLayerPending") : t("zoneLayerUnavailable");
  const avnm =
    layers?.avnm.status === "complete"
      ? layers.avnm.facts.filter((rule) => rule.direction === direction)
      : [];
  const nic = layers?.nic.status === "complete" ? layers.nic.facts : null;
  const count = layer === "avnm" ? avnm.length : (nic?.groups.length ?? 0);
  const applicability = layers?.avnmApplicability;
  const applicabilityLabel = {
    applies: "zoneLayerApplies",
    exempt: "zoneLayerExempt",
    unknown: "zoneLayerApplicabilityUnknown",
  } as const;
  return (
    <details className="zone-security-band">
      <summary>
        {t(layer === "avnm" ? "zoneLayerAvnm" : "zoneLayerNic")}
        {state === "complete" ? ` (${String(count)})` : ` · ${status}`}
      </summary>
      {read?.observedAt && (
        <p>
          {t("zoneLayerLastObserved")} ·{" "}
          <ObservationAge
            observedAt={read.observedAt}
            referenceTime={referenceTime}
          />
        </p>
      )}
      {layer === "avnm" && (
        <p>
          {t(applicabilityLabel[applicability?.status ?? "unknown"])}
          {applicability?.observedAt && (
            <>
              {" "}
              ·{" "}
              <ObservationAge
                observedAt={applicability.observedAt}
                referenceTime={referenceTime}
              />
            </>
          )}
        </p>
      )}
      {state !== "complete" ? (
        <p>{status}</p>
      ) : layer === "avnm" ? (
        <AdminRules rules={avnm} />
      ) : nic && nic.groups.length > 0 ? (
        nic.groups.map((group) => (
          <div key={group.id}>
            <h3>
              <code title={group.id}>{name(group.id)}</code>
            </h3>
            <p>
              {t("zoneLayerInterfaces", {
                count: group.interfaceIds.length,
                total: nic.interfaceCount,
              })}
            </p>
            <ul>
              {group.interfaceIds.map((id) => (
                <li key={id}>
                  <code title={id}>{name(id)}</code>
                </li>
              ))}
            </ul>
            <LayerTable
              rules={group.rules.filter((rule) => rule.direction === direction)}
            />
          </div>
        ))
      ) : (
        <p>{t("zoneNoRows")}</p>
      )}
    </details>
  );
}
