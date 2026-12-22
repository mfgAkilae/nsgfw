import { EnvironmentForm, repositoryFields } from "./AdminSettings.js";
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
  type RepositoryProvider,
} from "@nsgfw/model/environments";
import { useText } from "./messages.js";
import { SessionRequestError } from "./session.js";
import { TerraformContractFiles } from "./TerraformContractFiles.js";
import "./environments.css";

const endpoint = "/api/environments";
const fields = {
  name: "environmentName",
  scope: "scopeType",
  deploymentMode: "mode",
  terraform: "terraformRepository",
  asgPattern: "asgPattern",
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
      | "terraformPathPattern"
      | "terraformRepositoryInUse"
      | "gitRepositoryAccess"
      | "gitUnavailable"
      | "azureDevOpsDisabled"
      | "failure",
    readonly check?: PermissionCheck,
    readonly fields: string[] = [],
  ) {
    super(kind);
  }
}

const blankTerraform = () => ({
  provider: "GitHub" as RepositoryProvider,
  owner: "",
  project: "",
  name: "",
  baseBranch: "main",
  pathPattern: "{subscriptionId}",
  autoMerge: false,
  applyTimeoutMinutes: 120,
  contractVersion: 1 as const,
});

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

export function Environments({
  canAdd = true,
  scopeKey = "",
}: {
  canAdd?: boolean;
  scopeKey?: string;
}) {
  const t = useText(),
    client = useQueryClient();
  const [step, setStep] = useState<"list" | "scope" | "settings">("list");
  const [name, setName] = useState(""),
    [kind, setKind] = useState("subscriptions"),
    [ids, setIds] = useState(""),
    [group, setGroup] = useState("");
  const [nsg, setNsg] = useState(patternDefaults.nsgPattern),
    [asg, setAsg] = useState(patternDefaults.asgPattern),
    [rg, setRg] = useState(patternDefaults.resourceGroupPattern);
  const [flushConnection, setFlushConnection] = useState(false);
  const [checked, setChecked] = useState<PermissionCheck>();
  const [mode, setMode] = useState<EnvironmentInput["deploymentMode"]>("ARM");
  const [terraform, setTerraform] = useState(blankTerraform);
  const [allowsAutoMerge, setAllowsAutoMerge] = useState<boolean>();
  const invalidateSession = async (res: Response) => {
    if (res.status === 401 || res.status === 403)
      await client.invalidateQueries({ queryKey: ["session"] });
  };
  const list = useQuery({
    queryKey: ["environments", scopeKey],
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const res = await fetch(endpoint, { signal, cache: "no-store" });
      await invalidateSession(res);
      if (!res.ok) throw new SessionRequestError(res.status);
      return environmentView.array().parse(await res.json());
    },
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
            data.code === "catalogChanged" ||
            data.code === "terraformPathPattern" ||
            data.code === "terraformRepositoryInUse" ||
            data.code === "gitRepositoryAccess" ||
            data.code === "gitUnavailable" ||
            data.code === "azureDevOpsDisabled"
          )
            throw new FormError(data.code);
        }
        throw new FormError("failure");
      }
      if (preview) {
        const response: unknown = await res.json();
        setChecked(permissionCheck.parse(response));
        setAllowsAutoMerge(
          !!response &&
            typeof response === "object" &&
            "repositoryAllowsAutoMerge" in response &&
            response.repositoryAllowsAutoMerge === true,
        );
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
    setMode("ARM");
    setTerraform(blankTerraform());
    setAllowsAutoMerge(undefined);
    setIds("");
    setGroup("");
    setKind("subscriptions");
    setAsg(patternDefaults.asgPattern);
    setNsg(patternDefaults.nsgPattern);
    setRg(patternDefaults.resourceGroupPattern);
    setChecked(undefined);
    setFlushConnection(false);
    setStep("scope");
  }
  function submit(e: SubmitEvent) {
    e.preventDefault();
    const { provider, project, ...repository } = terraform;
    mutation.mutate({
      preview: step === "scope",
      input: {
        name,
        deploymentMode: mode,
        ...(mode === "Terraform" && {
          terraform:
            provider === "AzureDevOps"
              ? { ...repository, provider, project }
              : repository,
        }),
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
          : {
              asgPattern: asg,
              nsgPattern: nsg,
              resourceGroupPattern: rg,
              flushConnection,
            }),
      },
    });
  }
  const error = mutation.error;
  return (
    <div className="environment-admin">
      <div className="environment-heading">
        <h2>{t(step === "list" ? "environments" : "newEnvironment")}</h2>
        {step === "list" && canAdd && (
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
                <strong>{env.name}</strong> · {env.deploymentMode} ·{" "}
                {t(
                  env.check.inventory === "verified" &&
                    env.check.roles.every(
                      (r) =>
                        r.role === "ASG Writer" ||
                        (!r.missing.length && !r.unverified.length),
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
                {t("asgPattern")} ·{" "}
                <code>{env.asgPattern ?? patternDefaults.asgPattern}</code>
              </p>
              <p>
                {t("nsgPattern")} · <code>{env.nsgPattern}</code>
              </p>
              <p>
                {t("resourceGroupPattern")} ·{" "}
                <code>{env.resourceGroupPattern}</code>
              </p>
              {env.terraform && (
                <p>
                  {t(
                    env.terraform.provider === "AzureDevOps"
                      ? "azureDevOpsRepository"
                      : "terraformRepository",
                  )}{" "}
                  ·{" "}
                  <code>
                    {[
                      env.terraform.owner,
                      ...(env.terraform.project ? [env.terraform.project] : []),
                      env.terraform.name,
                    ].join("/")}{" "}
                    · {env.terraform.baseBranch}
                  </code>
                  {env.terraformBootstrap && (
                    <>
                      {" "}
                      ·{" "}
                      <a href={env.terraformBootstrap.url}>
                        {t("bootstrapPullRequest")} #
                        {env.terraformBootstrap.number}
                      </a>{" "}
                      · {env.terraformBootstrap.state}
                    </>
                  )}
                </p>
              )}
              {env.terraformBootstrap?.rejected && (
                <p role="alert">
                  <a href={env.terraformBootstrap.rejected.url}>
                    {t("bootstrapPullRequest")} #
                    {env.terraformBootstrap.rejected.number}
                  </a>
                  :{" "}
                  {t("bootstrapRejected", {
                    files: env.terraformBootstrap.rejected.files.join(", "),
                  })}
                </p>
              )}
              <Report check={env.check} />
              {env.terraform && (
                <TerraformContractFiles environmentId={env.id} />
              )}
              <EnvironmentForm env={env} />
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
                <label>
                  {t("mode")}
                  <select
                    value={mode}
                    onChange={(event) => {
                      setMode(
                        event.target.value === "Terraform"
                          ? "Terraform"
                          : "ARM",
                      );
                    }}
                  >
                    <option value="ARM">ARM</option>
                    <option value="Terraform">Terraform</option>
                  </select>
                  <small>{t("fixedMode")}</small>
                </label>
                {mode === "Terraform" && (
                  <>
                    <label>
                      {t("gitProvider")}
                      <select
                        value={terraform.provider}
                        onChange={(event) => {
                          setTerraform({
                            ...terraform,
                            provider:
                              event.target.value === "AzureDevOps"
                                ? "AzureDevOps"
                                : "GitHub",
                          });
                        }}
                      >
                        <option value="GitHub">GitHub</option>
                        <option value="AzureDevOps">{t("azureDevOps")}</option>
                      </select>
                    </label>
                    {[
                      ...repositoryFields(terraform.provider),
                      ["baseBranch", "baseBranch"] as const,
                      ["pathPattern", "terraformPathPatternLabel"] as const,
                    ].map(([field, label]) => (
                      <label key={field}>
                        {t(label)}
                        <input
                          required
                          value={terraform[field]}
                          onChange={(event) => {
                            setTerraform({
                              ...terraform,
                              [field]: event.target.value,
                            });
                          }}
                        />
                      </label>
                    ))}
                  </>
                )}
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
                {mode === "Terraform" && (
                  <>
                    {allowsAutoMerge === false && (
                      <p>{t("githubAutoMergeUnavailable")}</p>
                    )}
                    <label>
                      <input
                        type="checkbox"
                        checked={terraform.autoMerge}
                        onChange={(event) => {
                          setTerraform({
                            ...terraform,
                            autoMerge: event.target.checked,
                          });
                        }}
                      />
                      {t("githubAutoMerge")}
                    </label>
                    <label>
                      {t("terraformApplyTimeout")}
                      <input
                        required
                        type="number"
                        min={1}
                        max={1440}
                        value={terraform.applyTimeoutMinutes}
                        onChange={(event) => {
                          setTerraform({
                            ...terraform,
                            applyTimeoutMinutes: Number(event.target.value),
                          });
                        }}
                      />
                    </label>
                  </>
                )}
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
                  {t("asgPattern")}
                  <input
                    required
                    value={asg}
                    onChange={(e) => {
                      setAsg(e.target.value);
                    }}
                  />
                  <small>
                    {"{object} · {vnet} · {vnetResourceGroup} · {region}"}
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
                    {t(
                      error.kind === "access"
                        ? "grantReader"
                        : terraform.provider === "AzureDevOps" &&
                            error.kind === "gitRepositoryAccess"
                          ? "azureDevOpsRepositoryAccess"
                          : terraform.provider === "AzureDevOps" &&
                              error.kind === "gitUnavailable"
                            ? "azureDevOpsUnavailable"
                            : error.kind,
                    )}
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
