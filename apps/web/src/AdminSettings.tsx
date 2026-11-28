import { useState, type SubmitEvent, type ReactNode } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { instanceSettingsInput, type InstanceSettings } from "@nsgfw/model";
import {
  environmentSettingsInput,
  operationalDefaults,
  type Environment,
} from "@nsgfw/model/environments";
import { useText } from "./messages.js";
import { request, isAccessFailure } from "./session.js";
import { ApprovalSetting } from "./Versions.js";

export async function readAdmin<T>(
  url: string,
  signal: AbortSignal,
): Promise<T> {
  return (await request(url, { signal })).json() as Promise<T>;
}

function SettingsForm({
  url,
  patch,
  children,
  queryKey,
}: {
  url: string;
  patch: (form: FormData) => object;
  children: ReactNode;
  queryKey: string;
}) {
  const client = useQueryClient(),
    t = useText();
  const save = useMutation({
    mutationFn: async (form: FormData) => {
      const changes = patch(form);
      if (Object.keys(changes).length)
        await request(url, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(changes),
        });
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: [queryKey] });
      await client.invalidateQueries({ queryKey: ["admin-setup"] });
      await client.invalidateQueries({ queryKey: ["admin-readiness"] });
    },
    onError: async (error) => {
      if (isAccessFailure(error))
        await client.invalidateQueries({ queryKey: ["session"] });
    },
  });
  function submit(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault();
    save.mutate(new FormData(e.currentTarget));
  }
  return (
    <form
      className="admin-form"
      onSubmit={submit}
      onChange={() => {
        save.reset();
      }}
    >
      <fieldset disabled={save.isPending}>
        {children}
        <button type="submit">{t("saveSettings")}</button>
      </fieldset>
      {save.isError && <p role="alert">{t("settingsInvalid")}</p>}
      {save.isSuccess && <p role="status">{t("settingsSaved")}</p>}
    </form>
  );
}
const str = (f: FormData, k: string) => {
  const value = f.get(k);
  return typeof value === "string" ? value : "";
};
function changed<T extends object>(before: T, after: Partial<T>) {
  return Object.fromEntries(
    Object.entries(after).filter(
      ([key, v]) =>
        JSON.stringify(before[key as keyof T]) !== JSON.stringify(v),
    ),
  );
}

export function EnvironmentForm({ env }: { env: Environment }) {
  const t = useText(),
    current = { ...operationalDefaults, ...env };
  return (
    <section>
      <h3>{t("editEnvironmentSettings")}</h3>
      <SettingsForm
        url={"/api/environments/" + env.id + "/settings"}
        queryKey="environments"
        patch={(f) => {
          const next = environmentSettingsInput.parse({
            nsgPattern: str(f, "nsgPattern"),
            resourceGroupPattern: str(f, "resourceGroupPattern"),
            driftPollMinutes: Number(f.get("driftPollMinutes")),
            hitsWindowDays: Number(f.get("hitsWindowDays")),
            flushConnection: f.has("flushConnection"),
            automaticOverwrite: f.has("automaticOverwrite"),
          });
          return changed(current, next);
        }}
      >
        {(["nsgPattern", "resourceGroupPattern"] as const).map((k) => (
          <label key={k}>
            {t(k)}
            <input name={k} required defaultValue={current[k]} />
          </label>
        ))}
        {(["driftPollMinutes", "hitsWindowDays"] as const).map((k) => (
          <label key={k}>
            {t(k)}
            <input
              type="number"
              min="1"
              name={k}
              required
              defaultValue={current[k]}
            />
          </label>
        ))}
        <label>
          <input
            type="checkbox"
            name="flushConnection"
            defaultChecked={current.flushConnection}
          />{" "}
          flushConnection
        </label>
        <small>{t("flushHelp")}</small>
        <label>
          <input
            type="checkbox"
            name="automaticOverwrite"
            defaultChecked={current.automaticOverwrite}
          />{" "}
          {t("automaticOverwrite")}
        </label>
      </SettingsForm>
    </section>
  );
}

const path = "/api/instance/settings";
interface InstanceView {
  settings: InstanceSettings;
  tenantId: string;
  publicOrigin: string;
  internalAddressSpace: string[];
  toolClientId: string | null;
  toolSubnetIds: string[];
}
export function InstancePanel({
  alert,
  children,
}: {
  alert?: boolean;
  children?: ReactNode;
}) {
  const t = useText();
  const data = useQuery({
    queryKey: ["admin-instance"],
    queryFn: ({ signal }) => readAdmin<InstanceView>(path, signal),
    gcTime: 0,
  });
  const view = data.data;
  return (
    <section className="sheet admin-settings">
      <h2>{t(alert ? "alertChannel" : "instance")}</h2>
      {data.isError ? (
        <p role="alert">{t("failure")}</p>
      ) : !view ? (
        <p>{t("loading")}</p>
      ) : alert ? (
        <ChannelForm current={view.settings.alertChannel} />
      ) : (
        <>
          <SettingsForm
            url={path}
            queryKey="admin-instance"
            patch={(f) => {
              const ports = str(f, "managementPorts").trim();
              const managementPorts = ports
                ? ports.split(/[\n,]+/).map((value) => {
                    const match = /^(tcp|udp)\s*\/\s*(\d+)$/i.exec(
                      value.trim(),
                    );
                    if (!match?.[1]) throw new Error("Invalid port");
                    return {
                      protocol: match[1].toLowerCase(),
                      port: Number(match[2]),
                    };
                  })
                : [];
              return changed(
                view.settings,
                instanceSettingsInput.omit({ alertChannel: true }).parse({
                  accessContact: str(f, "accessContact"),
                  settleSeconds: Number(f.get("settleSeconds")),
                  privateEndpointSettleSeconds: Number(
                    f.get("privateEndpointSettleSeconds"),
                  ),
                  fanOutThreshold: Number(f.get("fanOutThreshold")),
                  managementPorts,
                }),
              );
            }}
          >
            <label>
              {t("accessContact")}
              <input
                required
                maxLength={512}
                name="accessContact"
                defaultValue={view.settings.accessContact}
              />
            </label>
            {(
              [
                "settleSeconds",
                "privateEndpointSettleSeconds",
                "fanOutThreshold",
              ] as const
            ).map((k) => (
              <label key={k}>
                {t(k)}
                <input
                  type="number"
                  name={k}
                  required
                  min="1"
                  defaultValue={view.settings[k]}
                />
              </label>
            ))}
            <label>
              {t("managementPorts")}
              <textarea
                name="managementPorts"
                defaultValue={view.settings.managementPorts
                  .map((p) => p.protocol.toUpperCase() + "/" + String(p.port))
                  .join("\n")}
              />
            </label>
          </SettingsForm>
          <ApprovalSetting />
          <p>{t("ingressInfo", { origin: view.publicOrigin })}</p>
          <dl>
            <dt>{t("internalPrefixes")}</dt>
            <dd>{view.internalAddressSpace.join(", ")}</dd>
            <dt>{t("tenant")}</dt>
            <dd>{view.tenantId}</dd>
            {view.toolClientId && (
              <>
                <dt>{t("toolIdentity")}</dt>
                <dd>{view.toolClientId}</dd>
              </>
            )}
          </dl>
          {children}
        </>
      )}
    </section>
  );
}
function ChannelForm({
  current,
}: {
  current: InstanceSettings["alertChannel"];
}) {
  const t = useText(),
    [kind, setKind] = useState(current?.kind ?? "none");
  return (
    <SettingsForm
      url={path}
      queryKey="admin-instance"
      patch={(f) => ({
        alertChannel: instanceSettingsInput.shape.alertChannel.parse(
          kind === "none"
            ? null
            : kind === "email"
              ? { kind, address: str(f, "address") }
              : {
                  kind,
                  format: str(f, "format"),
                  secretName: str(f, "secretName"),
                },
        ),
      })}
    >
      <label>
        {t("alertType")}
        <select
          value={kind}
          onChange={(e) => {
            setKind(e.target.value);
          }}
        >
          <option value="none">{t("alertNone")}</option>
          <option value="email">{t("alertEmail")}</option>
          <option value="webhook">{t("alertWebhook")}</option>
        </select>
      </label>
      {kind === "email" && (
        <label>
          {t("alertAddress")}
          <input
            type="email"
            required
            name="address"
            defaultValue={current?.kind === "email" ? current.address : ""}
          />
        </label>
      )}
      {kind === "webhook" && (
        <>
          <label>
            {t("alertFormat")}
            <select
              name="format"
              defaultValue={
                current?.kind === "webhook" ? current.format : "json"
              }
            >
              <option value="json">JSON</option>
              <option value="teams">Teams Workflows</option>
            </select>
          </label>
          <label>
            {t("alertSecret")}
            <input
              name="secretName"
              required
              maxLength={127}
              pattern="[a-zA-Z0-9\-]+"
              defaultValue={
                current?.kind === "webhook" ? current.secretName : ""
              }
            />
          </label>
        </>
      )}
      <p>{t("alertDelivery")}</p>
    </SettingsForm>
  );
}
