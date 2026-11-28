import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type SubmitEvent } from "react";
import { useIntl } from "react-intl";
import {
  environmentInput,
  environmentView,
  patternDefaults,
  permissionCheck,
  type EnvironmentInput,
  type PermissionCheck,
} from "@nsgfw/model/environments";
import { useText } from "./messages.js";
import "./environments.css";

const endpoint = "/api/environments";
const fields = {
  name: "environmentName",
  scope: "scopeType",
  deploymentMode: "mode",
  nsgPattern: "nsgPattern",
  resourceGroupPattern: "resourceGroupPattern",
} as const;
class FormError extends Error {
  constructor(
    readonly kind:
      | "invalid"
      | "access"
      | "existingInventory"
      | "overlap"
      | "catalogChanged"
      | "failure",
    readonly check?: PermissionCheck,
    readonly fields: string[] = [],
  ) {
    super(kind);
  }
}

function Report({ check }: { check: PermissionCheck }) {
  const t = useText(),
    intl = useIntl();
  return (
    <section className="access-report" aria-label={t("accessCheck")}>
      <p>
        {t("checkedAt")}{" "}
        <time dateTime={check.checkedAt}>
          {intl.formatDate(check.checkedAt, {
            year: "numeric",
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          })}
        </time>
      </p>
      {check.inventory !== "verified" && <p>{t(check.inventory)}</p>}
      {check.roles.map((r) => (
        <div key={r.scope + r.role}>
          <strong>nsgfw {r.role}</strong> <code>{r.scope}</code>
          {r.missing.length + r.unverified.length === 0 && (
            <span> · {t("verified")}</span>
          )}
          {(["missing", "unverified"] as const).map(
            (kind) =>
              r[kind].length > 0 && (
                <div key={kind}>
                  <b>
                    {t(
                      kind === "missing"
                        ? "missingActions"
                        : "unverifiedActions",
                    )}
                  </b>
                  <ul>
                    {r[kind].map((action) => (
                      <li key={action}>
                        <code>{action}</code>
                      </li>
                    ))}
                  </ul>
                </div>
              ),
          )}
        </div>
      ))}
    </section>
  );
}

export function Environments() {
  const t = useText(),
    client = useQueryClient();
  const [step, setStep] = useState<"list" | "scope" | "settings">("list");
  const [name, setName] = useState(""),
    [kind, setKind] = useState("subscriptions"),
    [ids, setIds] = useState(""),
    [group, setGroup] = useState("");
  const [nsg, setNsg] = useState(patternDefaults.nsgPattern),
    [rg, setRg] = useState(patternDefaults.resourceGroupPattern);
  const [flushConnection, setFlushConnection] = useState(false);
  const [checked, setChecked] = useState<PermissionCheck>();
  const invalidateSession = async (res: Response) => {
    if (res.status === 401 || res.status === 403)
      await client.invalidateQueries({ queryKey: ["session"] });
  };
  const list = useQuery({
    queryKey: ["environments"],
    queryFn: async ({ signal }) => {
      const res = await fetch(endpoint, { signal, cache: "no-store" });
      await invalidateSession(res);
      if (!res.ok) throw new Error("Cannot load Environments.");
      return environmentView.array().parse(await res.json());
    },
  });
  const updateFlush = useMutation({
    mutationFn: async ({ id, enabled }: { id: string; enabled: boolean }) => {
      const res = await fetch(endpoint + "/" + id + "/flush-connection", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ flushConnection: enabled }),
      });
      await invalidateSession(res);
      if (!res.ok) throw new Error("Could not update flushConnection.");
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ["environments"] }),
  });
  const mutation = useMutation({
    mutationFn: async ({
      input,
      preview,
    }: {
      input: EnvironmentInput;
      preview: boolean;
    }) => {
      const parsed = environmentInput.safeParse(input);
      if (!parsed.success)
        throw new FormError("invalid", undefined, [
          ...new Set(parsed.error.issues.map((i) => String(i.path[0]))),
        ]);
      const res = await fetch(endpoint + (preview ? "/check" : ""), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(parsed.data),
      });
      await invalidateSession(res);
      if (!res.ok) {
        const data: unknown = await res.json().catch(() => null);
        if (data && typeof data === "object" && "code" in data) {
          if (data.code === "access" && "check" in data)
            throw new FormError("access", permissionCheck.parse(data.check));
          if (
            data.code === "existingInventory" ||
            data.code === "overlap" ||
            data.code === "catalogChanged"
          )
            throw new FormError(data.code);
        }
        throw new FormError("failure");
      }
      if (preview) {
        setChecked(permissionCheck.parse(await res.json()));
        setStep("settings");
      } else {
        await client.invalidateQueries({ queryKey: ["environments"] });
        setStep("list");
      }
    },
  });
  function open() {
    mutation.reset();
    setName("");
    setIds("");
    setGroup("");
    setKind("subscriptions");
    setNsg(patternDefaults.nsgPattern);
    setRg(patternDefaults.resourceGroupPattern);
    setChecked(undefined);
    setFlushConnection(false);
    setStep("scope");
  }
  function submit(e: SubmitEvent) {
    e.preventDefault();
    mutation.mutate({
      preview: step === "scope",
      input: {
        name,
        deploymentMode: "ARM",
        scope:
          kind === "managementGroup"
            ? { kind, groupId: group.trim() }
            : {
                kind: "subscriptions",
                subscriptionIds: ids
                  .trim()
                  .split(/[\s,]+/)
                  .filter(Boolean),
              },
        ...(step === "scope"
          ? patternDefaults
          : { nsgPattern: nsg, resourceGroupPattern: rg, flushConnection }),
      },
    });
  }
  const error = mutation.error;
  return (
    <div className="environment-admin">
      <nav aria-label={t("adminArea")}>
        <a href="#/admin/environments" aria-current="page">
          {t("environments")}
        </a>
      </nav>
      <div className="environment-heading">
        <h2>{t(step === "list" ? "environments" : "newEnvironment")}</h2>
        {step === "list" && (
          <button className="primary-action" onClick={open}>
            {t("newEnvironment")}
          </button>
        )}
      </div>
      {step === "list" ? (
        <>
          {list.isPending && <p role="status">{t("loadingEnvironments")}</p>}
          {list.isError && (
            <p role="alert">
              {t("loadEnvironmentsFailed")}{" "}
              <button onClick={() => void list.refetch()}>{t("retry")}</button>
            </p>
          )}
          {list.data?.length === 0 && <p>{t("noEnvironments")}</p>}
          {list.data?.map((env) => (
            <details key={env.id}>
              <summary>
                <strong>{env.name}</strong> · ARM ·{" "}
                {t(
                  env.check.inventory === "verified" &&
                    env.check.roles.every(
                      (r) => !r.missing.length && !r.unverified.length,
                    )
                    ? "verified"
                    : "incomplete",
                )}
              </summary>
              <p>
                {t("scopeType")} ·{" "}
                {env.scope.kind === "managementGroup"
                  ? env.scope.groupId
                  : t("subscriptions")}
              </p>
              <p>{env.subscriptionIds.join(", ") || t("noSubscriptions")}</p>
              <p>
                {t("nsgPattern")} · <code>{env.nsgPattern}</code>
              </p>
              <p>
                {t("resourceGroupPattern")} ·{" "}
                <code>{env.resourceGroupPattern}</code>
              </p>
              <label>
                <input
                  type="checkbox"
                  checked={env.flushConnection ?? false}
                  disabled={updateFlush.isPending}
                  onChange={(e) => {
                    updateFlush.mutate({
                      id: env.id,
                      enabled: e.target.checked,
                    });
                  }}
                />
                {t("flushConnection")}
              </label>
              {updateFlush.isError && updateFlush.variables.id === env.id && (
                <p role="alert">{t("failure")}</p>
              )}
              <Report check={env.check} />
            </details>
          ))}
        </>
      ) : (
        <form onSubmit={submit}>
          <fieldset disabled={mutation.isPending}>
            {step === "scope" ? (
              <>
                <label>
                  {t("environmentName")}
                  <input
                    required
                    maxLength={128}
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                    }}
                  />
                </label>
                <label>
                  {t("scopeType")}
                  <select
                    value={kind}
                    onChange={(e) => {
                      setKind(e.target.value);
                    }}
                  >
                    <option value="subscriptions">{t("subscriptions")}</option>
                    <option value="managementGroup">
                      {t("managementGroup")}
                    </option>
                  </select>
                </label>
                {kind === "subscriptions" ? (
                  <label>
                    {t("subscriptionIds")}
                    <textarea
                      required
                      value={ids}
                      onChange={(e) => {
                        setIds(e.target.value);
                      }}
                    />
                  </label>
                ) : (
                  <label>
                    {t("groupId")}
                    <input
                      required
                      value={group}
                      onChange={(e) => {
                        setGroup(e.target.value);
                      }}
                    />
                  </label>
                )}
                <p>
                  {t("mode")} · {t("fixedMode")}
                </p>
              </>
            ) : (
              <>
                {checked && !(error instanceof FormError && error.check) && (
                  <>
                    <Report check={checked} />
                    {checked.roles.some(
                      (r) =>
                        r.role === "Writer" &&
                        (r.missing.length || r.unverified.length),
                    ) && <p>{t("writerWarning")}</p>}
                  </>
                )}
                <h3>{t("reviewSettings")}</h3>
                <label>
                  <input
                    type="checkbox"
                    checked={flushConnection}
                    onChange={(e) => {
                      setFlushConnection(e.target.checked);
                    }}
                  />
                  {t("flushConnection")}
                </label>
                <label>
                  {t("nsgPattern")}
                  <input
                    required
                    value={nsg}
                    onChange={(e) => {
                      setNsg(e.target.value);
                    }}
                  />
                  <small>
                    {"{vnet} · {subnet} · {vnetResourceGroup} · {region}"}
                  </small>
                </label>
                <label>
                  {t("resourceGroupPattern")}
                  <input
                    required
                    value={rg}
                    onChange={(e) => {
                      setRg(e.target.value);
                    }}
                  />
                  <small>
                    {"{vnetResourceGroup} · {region} · {subscriptionName}"}
                  </small>
                </label>
              </>
            )}
            {error && (
              <div className="feedback" role="alert">
                {error instanceof FormError ? (
                  <>
                    {t(error.kind === "access" ? "grantReader" : error.kind)}
                    {error.fields.map((f) => (
                      <span key={f}>
                        {" "}
                        ·{" "}
                        {Object.hasOwn(fields, f)
                          ? t(fields[f as keyof typeof fields])
                          : f}
                      </span>
                    ))}
                    {error.check && <Report check={error.check} />}
                  </>
                ) : (
                  t("failure")
                )}
              </div>
            )}
            <div className="environment-actions">
              <button type="submit" className="primary-action">
                {t(
                  step === "scope"
                    ? mutation.isPending
                      ? "workPending"
                      : "checkAccess"
                    : mutation.isPending
                      ? "savePending"
                      : "saveEnvironment",
                )}
              </button>
              {step === "settings" && (
                <button
                  type="button"
                  onClick={() => {
                    mutation.reset();
                    setStep("scope");
                  }}
                >
                  {t("back")}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setStep("list");
                }}
              >
                {t("cancel")}
              </button>
            </div>
          </fieldset>
        </form>
      )}
    </div>
  );
}
