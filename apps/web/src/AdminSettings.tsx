import {
  useState,
  type ChangeEvent,
  type SubmitEvent,
  type ReactNode,
} from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { instanceSettingsInput, type InstanceSettings } from "@nsgfw/model";
import {
  environmentSettingsInput,
  operationalDefaults,
  type Environment,
  type RepositoryProvider,
} from "@nsgfw/model/environments";
import { useText } from "./messages.js";
import {
  request,
  isAccessFailure,
  SessionRequestError,
  shownData,
} from "./session.js";
import { ApprovalSetting } from "./Versions.js";

export async function readAdmin<T>(
  url: string,
  signal: AbortSignal,
): Promise<T> {
  return (await request(url, { signal })).json() as Promise<T>;
}

function useDraftFields() {
  const [draft, setDraft] = useState(() => new Map<string, string | boolean>());
  function edit(
    name: string,
    current: string | boolean,
    value: string | boolean,
  ) {
    setDraft((previous) => {
      const next = new Map(previous);
      if (current === value) next.delete(name);
      else next.set(name, value);
      return next;
    });
  }
  return {
    text(name: string, current: string | number) {
      return {
        name,
        value: String(draft.get(name) ?? current),
        onChange: (
          event: ChangeEvent<
            HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
          >,
        ) => {
          edit(name, String(current), event.target.value);
        },
      };
    },
    checkbox(name: string, current: boolean) {
      return {
        name,
        checked: Boolean(draft.get(name) ?? current),
        onChange: (event: ChangeEvent<HTMLInputElement>) => {
          edit(name, current, event.target.checked);
        },
      };
    },
    edited(values: Record<string, unknown>) {
      return Object.fromEntries(
        Object.entries(values).filter(([name]) => draft.has(name)),
      );
    },
    isEdited: (name: string) => draft.has(name),
    clear: () => {
      setDraft(new Map());
    },
  };
}

type DraftFields = ReturnType<typeof useDraftFields>;

function SettingsForm({
  url,
  patch,
  children,
  queryKey,
  conflict,
}: {
  url: string;
  patch: (form: FormData, fields: DraftFields) => object;
  children: (fields: DraftFields) => ReactNode;
  queryKey: string;
  conflict?: "alertChannelBusy" | "repositoryBusy";
}) {
  const client = useQueryClient(),
    t = useText();
  const fields = useDraftFields();
  const save = useMutation({
    mutationFn: async (form: FormData) => {
      const changes = patch(form, fields);
      if (Object.keys(changes).length)
        await request(url, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(changes),
        });
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: [queryKey] });
      fields.clear();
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
        {children(fields)}
        <button type="submit">{t("saveSettings")}</button>
      </fieldset>
      {save.isError && (
        <p role="alert">
          {t(
            conflict &&
              save.error instanceof SessionRequestError &&
              save.error.status === 409
              ? conflict
              : "settingsInvalid",
          )}
        </p>
      )}
      {save.isSuccess && <p role="status">{t("settingsSaved")}</p>}
    </form>
  );
}
const str = (f: FormData, k: string) => {
  const value = f.get(k);
  return typeof value === "string" ? value : "";
};
/** The fields that name a Terraform repository, with their labels. */
export function repositoryFields(provider: RepositoryProvider | undefined) {
  return provider === "AzureDevOps"
    ? ([
        ["owner", "azureDevOpsOrganization"],
        ["project", "azureDevOpsProject"],
        ["name", "azureDevOpsRepository"],
      ] as const)
    : ([
        ["owner", "githubOwner"],
        ["name", "terraformRepository"],
      ] as const);
}
function RepositorySettings({
  env,
  fields,
}: {
  env: Environment;
  fields: DraftFields;
}) {
  const t = useText();
  const provider = fields.text("provider", env.terraform?.provider ?? "GitHub");
  return (
    <>
      <label>
        {t("gitProvider")}
        <select {...provider}>
          <option value="GitHub">GitHub</option>
          <option value="AzureDevOps">{t("azureDevOps")}</option>
        </select>
      </label>
      {[
        ...repositoryFields(
          provider.value === "AzureDevOps" ? "AzureDevOps" : "GitHub",
        ),
        ["baseBranch", "baseBranch"] as const,
        ["pathPattern", "terraformPathPatternLabel"] as const,
      ].map(([field, label]) => (
        <label key={field}>
          {t(label)}
          <input
            required
            {...fields.text(field, env.terraform?.[field] ?? "")}
          />
        </label>
      ))}
    </>
  );
}
export function EnvironmentForm({ env }: { env: Environment }) {
  const t = useText();
  return (
    <section>
      <h3>{t("editEnvironmentSettings")}</h3>
      <SettingsForm
        url={"/api/environments/" + env.id + "/settings"}
        queryKey="environments"
        conflict="repositoryBusy"
        patch={(f, fields) => {
          const terraform = {
            ...fields.edited({
              provider: str(f, "provider"),
              owner: str(f, "owner"),
              name: str(f, "name"),
              baseBranch: str(f, "baseBranch"),
              pathPattern: str(f, "pathPattern"),
              applyTimeoutMinutes: Number(f.get("applyTimeoutMinutes")),
              autoMerge: f.has("autoMerge"),
            }),
            ...(str(f, "provider") === "AzureDevOps" &&
              fields.edited({ project: str(f, "project") })),
          };
          return environmentSettingsInput.partial().parse({
            ...fields.edited({
              asgPattern: str(f, "asgPattern"),
              nsgPattern: str(f, "nsgPattern"),
              resourceGroupPattern: str(f, "resourceGroupPattern"),
              driftPollMinutes: Number(f.get("driftPollMinutes")),
              hitsWindowDays: Number(f.get("hitsWindowDays")),
              flushConnection: f.has("flushConnection"),
              automaticOverwrite: f.has("automaticOverwrite"),
            }),
            ...(Object.keys(terraform).length > 0 && { terraform }),
          });
        }}
      >
        {(fields) => (
          <>
            {(
              ["asgPattern", "nsgPattern", "resourceGroupPattern"] as const
            ).map((k) => (
              <label key={k}>
                {t(k)}
                <input required {...fields.text(k, env[k] ?? "")} />
              </label>
            ))}
            {(["driftPollMinutes", "hitsWindowDays"] as const).map((k) => (
              <label key={k}>
                {t(k)}
                <input
                  type="number"
                  min="1"
                  required
                  {...fields.text(k, env[k] ?? operationalDefaults[k])}
                />
              </label>
            ))}
            <label>
              <input
                type="checkbox"
                {...fields.checkbox(
                  "flushConnection",
                  env.flushConnection ?? operationalDefaults.flushConnection,
                )}
              />{" "}
              flushConnection
            </label>
            <small>{t("flushHelp")}</small>
            {env.terraform && (
              <>
                <RepositorySettings env={env} fields={fields} />
                <label>
                  {t("terraformApplyTimeout")}
                  <input
                    type="number"
                    min="1"
                    max="1440"
                    required
                    {...fields.text(
                      "applyTimeoutMinutes",
                      env.terraform.applyTimeoutMinutes,
                    )}
                  />
                </label>
                <label>
                  <input
                    type="checkbox"
                    {...fields.checkbox("autoMerge", env.terraform.autoMerge)}
                  />
                  {t("githubAutoMerge")}
                </label>
                {env.repositoryAllowsAutoMerge === false && (
                  <p>{t("githubAutoMergeUnavailable")}</p>
                )}
              </>
            )}
            <label>
              <input
                type="checkbox"
                {...fields.checkbox(
                  "automaticOverwrite",
                  env.automaticOverwrite ??
                    operationalDefaults.automaticOverwrite,
                )}
              />{" "}
              {t("automaticOverwrite")}
            </label>
          </>
        )}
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
  fresh,
  alert,
  children,
}: {
  fresh: boolean;
  alert?: boolean;
  children?: ReactNode;
}) {
  const t = useText();
  const data = useQuery({
    queryKey: ["admin-instance"],
    queryFn: ({ signal }) => readAdmin<InstanceView>(path, signal),
    gcTime: 0,
  });
  const view = shownData(data);
  return (
    <section className="sheet admin-settings">
      <h2>{t(alert ? "alertChannel" : "instance")}</h2>
      {data.isError && <p role="alert">{t("failure")}</p>}
      {!view ? (
        !data.isError && <p>{t("loading")}</p>
      ) : alert ? (
        <>
          <ChannelForm current={view.settings.alertChannel} />
          <ChannelDeliveries configured={view.settings.alertChannel !== null} />
        </>
      ) : (
        <>
          <SettingsForm
            url={path}
            queryKey="admin-instance"
            patch={(f, fields) => {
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
              return instanceSettingsInput.partial().parse(
                fields.edited({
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
            {(fields) => (
              <>
                <label>
                  {t("accessContact")}
                  <input
                    required
                    maxLength={512}
                    {...fields.text(
                      "accessContact",
                      view.settings.accessContact,
                    )}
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
                      required
                      min="1"
                      {...fields.text(k, view.settings[k])}
                    />
                  </label>
                ))}
                <label>
                  {t("managementPorts")}
                  <textarea
                    {...fields.text(
                      "managementPorts",
                      view.settings.managementPorts
                        .map(
                          (p) =>
                            p.protocol.toUpperCase() + "/" + String(p.port),
                        )
                        .join("\n"),
                    )}
                  />
                </label>
              </>
            )}
          </SettingsForm>
          <ApprovalSetting fresh={fresh} />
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
  const t = useText();
  return (
    <SettingsForm
      url={path}
      queryKey="admin-instance"
      conflict="alertChannelBusy"
      patch={(f, fields) => {
        if (!Array.from(f.keys()).some(fields.isEdited)) return {};
        const kind = str(f, "kind");
        return {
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
        };
      }}
    >
      {(fields) => {
        const kind = fields.text("kind", current?.kind ?? "none");
        return (
          <>
            <label>
              {t("alertType")}
              <select {...kind}>
                <option value="none">{t("alertNone")}</option>
                <option value="email">{t("alertEmail")}</option>
                <option value="webhook">{t("alertWebhook")}</option>
              </select>
            </label>
            {kind.value === "email" && (
              <label>
                {t("alertAddress")}
                <input
                  type="email"
                  required
                  {...fields.text(
                    "address",
                    current?.kind === "email" ? current.address : "",
                  )}
                />
              </label>
            )}
            {kind.value === "webhook" && (
              <>
                <label>
                  {t("alertFormat")}
                  <select
                    {...fields.text(
                      "format",
                      current?.kind === "webhook" ? current.format : "json",
                    )}
                  >
                    <option value="json">JSON</option>
                    <option value="teams">Teams Workflows</option>
                  </select>
                </label>
                <label>
                  {t("alertSecret")}
                  <input
                    required
                    maxLength={127}
                    pattern="[a-zA-Z0-9\-]+"
                    {...fields.text(
                      "secretName",
                      current?.kind === "webhook" ? current.secretName : "",
                    )}
                  />
                </label>
              </>
            )}
          </>
        );
      }}
    </SettingsForm>
  );
}

function ChannelDeliveries({ configured }: { configured: boolean }) {
  const t = useText();
  const url = "/api/instance/alerts";
  const history = useQuery({
    queryKey: ["admin-alert-deliveries"],
    queryFn: ({ signal }) =>
      readAdmin<
        {
          id: string;
          kind:
            | "test"
            | "newDrift"
            | "deploymentFailed"
            | "expiryNotice"
            | "waitingChangeSet";
          status: "pending" | "retry" | "sent" | "cancelled";
          createdAt: string;
        }[]
      >(url, signal),
    refetchInterval: 5000,
    gcTime: 0,
  });
  const deliveries = shownData(history);
  const test = useMutation({
    mutationFn: () => request(url + "/test", { method: "POST" }),
    onSuccess: () => history.refetch(),
  });
  const states = {
    pending: "alertQueued",
    retry: "alertRetry",
    sent: "alertSent",
    cancelled: "alertCancelled",
  } as const;
  const kinds = {
    test: "alertTestEvent",
    newDrift: "inboxNewDrift",
    deploymentFailed: "inboxDeploymentFailed",
    expiryNotice: "inboxExpiryNotice",
    waitingChangeSet: "inboxWaitingSet",
  } as const;
  return (
    <section>
      <button
        type="button"
        className="basic-button"
        disabled={!configured || test.isPending}
        onClick={() => {
          test.mutate();
        }}
      >
        {t("alertTest")}
      </button>
      {test.isError && <p role="alert">{t("failure")}</p>}
      <h3>{t("alertRecent")}</h3>
      {history.isError && <p role="alert">{t("failure")}</p>}
      {!deliveries ? (
        !history.isError && <p>{t("loading")}</p>
      ) : !deliveries.length ? (
        <p>{t("alertNoDeliveries")}</p>
      ) : (
        <ul>
          {deliveries.map((row) => (
            <li key={row.id}>
              {t(kinds[row.kind])} · {t(states[row.status])} ·{" "}
              <time dateTime={row.createdAt}>
                {new Date(row.createdAt).toLocaleString()}
              </time>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
