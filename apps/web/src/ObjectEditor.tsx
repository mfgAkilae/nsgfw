import { WorkloadPicker } from "./WorkloadPicker.js";
import { EditWarning } from "./EditWarning.js";
import { useState, useEffect, useRef } from "react";
import { useText } from "./Console.js";
import type { MessageId } from "./messages.js";
import { writeObject } from "./object-api.js";
import {
  writeConflict,
  type LibraryObject,
  type RuleWorkspace,
  type FieldError,
} from "./rule-api.js";

const asgErrors = new Set([
  "asgPrivateEndpoint",
  "asgIpv6Configuration",
  "asgIpv6Unverified",
  "asgAdoptTerraform",
  "asgTagged",
  "asgMemberUnsupported",
  "asgWithoutMembers",
] as const);
type AsgError = typeof asgErrors extends Set<infer T> ? T : never;
const isAsgError = (code: string): code is AsgError =>
  asgErrors.has(code as AsgError);

const kinds = [
  "ip",
  "cidr",
  "subnet",
  "vnet",
  "managedAsg",
  "externalAsg",
  "serviceTag",
  "addressGroup",
  "service",
  "serviceGroup",
] as const;
type Kind = (typeof kinds)[number];
type Protocol = Extract<LibraryObject, { kind: "service" }>["protocol"];

export function blankObject(
  kind: Kind,
  id: string = crypto.randomUUID(),
  name = "",
): LibraryObject {
  const common = { id, name };
  switch (kind) {
    case "ip":
      return { ...common, kind, address: "" };
    case "cidr":
      return { ...common, kind, prefix: "" };
    case "subnet":
      return { ...common, kind, subnetId: "" };
    case "managedAsg":
      return { ...common, kind, workloads: [] };
    case "externalAsg":
      return { ...common, kind, asgId: "" };
    case "vnet":
      return { ...common, kind, vnetId: "" };
    case "serviceTag":
      return { ...common, kind, tag: "" };
    case "service":
      return {
        ...common,
        kind,
        protocol: "tcp",
        ports: { from: 443, to: 443 },
      };
    default:
      return { ...common, kind, members: [] };
  }
}

export interface ObjectDraft {
  object: LibraryObject;
  creating: boolean;
  family?: "address" | "service";
}
export function ObjectEditor({
  data,
  draft,
  onSave,
  onClose,
  onReload,
}: {
  data: RuleWorkspace;
  draft: ObjectDraft;
  onSave: (data: RuleWorkspace, value: LibraryObject | null) => void;
  onClose: () => void;
  /** Reads the workspace again after a stale write and says why the open
   * Object cannot be written with it, if it cannot. */
  onReload?: () => Promise<MessageId | undefined>;
}) {
  const [value, set] = useState(draft.object);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [stale, setStale] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const t = useText();
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  async function save(remove: boolean) {
    setBusy(true);
    setStale(false);
    try {
      const res = await writeObject(
        data.token,
        remove ? draft.object : value,
        remove ? "delete" : draft.creating ? "create" : "edit",
      );
      if (res.ok) {
        onSave((await res.json()) as RuleWorkspace, remove ? null : value);
        return;
      }
      if (res.status === 422) {
        const body = (await res.json()) as {
          usedBy?: { name: string; kind: string }[];
          errors?: FieldError[];
        };
        const asg = body.errors?.map((e) => e.code).find(isAsgError);
        const pair = body.errors?.find(
          (e) => e.code === "asgExternalAndManaged",
        ) as
          | (FieldError & { params: { objects?: { name: string }[] } })
          | undefined;
        setError(
          pair
            ? t("asgExternalAndManaged", {
                objects: (pair.params.objects ?? [])
                  .map((o) => o.name)
                  .join(", "),
              })
            : asg
              ? t(asg)
              : body.usedBy?.length === 0
                ? t("objectReferenced")
                : body.usedBy
                  ? t("usedBy", {
                      names: body.usedBy
                        .map((o) => o.name + " (" + o.kind + ")")
                        .join(", "),
                    })
                  : t("badField") +
                    " " +
                    (body.errors ?? [])
                      .map((e) => e.params.path.join("."))
                      .join(", "),
        );
      } else if (res.status === 409) {
        const { code, reason } = await writeConflict(res);
        const cause =
          code === "asgAutoAdoptDisabled"
            ? code
            : reason === "unresolvedConflicts"
              ? "settingsConflict"
              : "stale";
        setStale(cause === "stale");
        setError(t(cause));
      } else setError(t("editFailure"));
    } catch {
      setError(t("editFailure"));
    } finally {
      setBusy(false);
    }
  }
  async function reload(read: NonNullable<typeof onReload>) {
    setBusy(true);
    const failure = await read();
    setStale(failure === "workspaceFailure");
    setError(failure ? t(failure) : "");
    setBusy(false);
  }
  function input(
    label: string,
    text: string,
    update: (text: string) => void,
    placeholder?: string,
  ) {
    return (
      <label className="rule-field">
        {label}
        <input
          value={text}
          placeholder={placeholder}
          onChange={(e) => {
            update(e.target.value);
          }}
        />
      </label>
    );
  }
  const memberOptions =
    value.kind === "serviceGroup"
      ? data.objects.filter((o) => o.kind === "service")
      : data.addresses;
  return (
    <dialog
      ref={dialog}
      className="rule-editor"
      aria-labelledby="object-editor-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save(false);
        }}
      >
        <header>
          <h2 id="object-editor-title">
            {t(draft.creating ? "newObject" : "editObject")}
          </h2>
          <EditWarning kind="object" id={value.id} />
          <small>ID · {value.id}</small>
        </header>
        <fieldset disabled={busy}>
          <label className="rule-field">
            {t("objectKind")}
            <select
              disabled={!draft.creating}
              value={value.kind}
              onChange={(e) => {
                const next = blankObject(
                  e.target.value as Kind,
                  value.id,
                  value.name,
                );
                if (
                  (next.kind === "ip" || next.kind === "cidr") &&
                  (value.kind === "ip" || value.kind === "cidr")
                )
                  next.vnetBinding = value.vnetBinding;
                set(next);
              }}
            >
              {kinds
                .filter(
                  (k) =>
                    !draft.family ||
                    (k === "service" || k === "serviceGroup") ===
                      (draft.family === "service"),
                )
                .map((k) => (
                  <option key={k} value={k}>
                    {t(k)}
                  </option>
                ))}
            </select>
          </label>
          {input(t("name"), value.name, (name) => {
            set({ ...value, name });
          })}
          {value.kind === "ip" &&
            input(
              t("ip"),
              value.address,
              (address) => {
                set({ ...value, address });
              },
              t("ipExample"),
            )}
          {value.kind === "cidr" &&
            input(
              t("cidr"),
              value.prefix,
              (prefix) => {
                set({ ...value, prefix });
              },
              t("cidrExample"),
            )}
          {(value.kind === "cidr" || value.kind === "ip") && (
            <label className="rule-field">
              {t("vnetBinding")}
              <textarea
                defaultValue={value.vnetBinding?.join("\n") ?? ""}
                onChange={(e) => {
                  const bindings = e.target.value
                    .split("\n")
                    .map((id) => id.trim())
                    .filter(Boolean);
                  set({
                    ...value,
                    vnetBinding: bindings.length ? bindings : undefined,
                  });
                }}
              />
            </label>
          )}
          {value.kind === "managedAsg" && (
            <WorkloadPicker
              value={value}
              onChange={(workloads) => {
                set({ ...value, workloads });
              }}
            />
          )}
          {value.kind === "subnet" &&
            input("Subnet ID", value.subnetId, (subnetId) => {
              set({ ...value, subnetId });
            })}
          {value.kind === "externalAsg" &&
            input("External ASG ID", value.asgId, (asgId) => {
              set({ ...value, asgId });
            })}
          {value.kind === "externalAsg" &&
            data.externalAsgWarnings?.includes(value.id) && (
              <p role="status">{t("externalAsgIpv6Only")}</p>
            )}
          {(value.kind === "managedAsg" || value.kind === "externalAsg") && (
            <>
              <label className="enabled-check">
                <input
                  type="checkbox"
                  checked={!!value.adoptMemberChanges}
                  disabled={
                    data.asgAutoAdopt === false &&
                    !("adoptMemberChanges" in draft.object)
                  }
                  aria-describedby="adopt-member-changes-hint"
                  onChange={(e) => {
                    const next = { ...value };
                    if (e.target.checked) next.adoptMemberChanges = true;
                    else delete next.adoptMemberChanges;
                    set(next);
                  }}
                />
                {t("adoptMemberChanges")}
              </label>
              <small id="adopt-member-changes-hint">
                {t(
                  data.asgAutoAdopt === false
                    ? "asgAutoAdoptDisabled"
                    : value.kind === "managedAsg"
                      ? "adoptMemberChangesManagedHint"
                      : "adoptMemberChangesHint",
                )}
              </small>
            </>
          )}
          {value.kind === "vnet" &&
            input("VNet ID", value.vnetId, (vnetId) => {
              set({ ...value, vnetId });
            })}
          {value.kind === "serviceTag" && (
            <label className="rule-field">
              {t("serviceTag")}
              <select
                value={value.tag}
                onChange={(e) => {
                  set({ ...value, tag: e.target.value });
                }}
              >
                <option value="">—</option>
                {[
                  ...new Set([
                    ...data.serviceTags,
                    ...(value.tag ? [value.tag] : []),
                  ]),
                ].map((tag) => (
                  <option key={tag}>{tag}</option>
                ))}
              </select>
            </label>
          )}
          {"members" in value && (
            <label className="rule-field">
              {t("members")}
              <select
                multiple
                value={value.members}
                onChange={(e) => {
                  set({
                    ...value,
                    members: Array.from(
                      e.target.selectedOptions,
                      (o) => o.value,
                    ),
                  });
                }}
              >
                {memberOptions
                  .filter((o) => o.id !== value.id)
                  .concat(
                    value.kind === "serviceGroup"
                      ? data.services.filter(
                          (o) => o.id === "builtin:any-service",
                        )
                      : [],
                  )
                  .map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
              </select>
            </label>
          )}
          {value.kind === "service" && (
            <label className="rule-field">
              {t("protocol")}
              <select
                value={value.protocol}
                onChange={(e) => {
                  const protocol = e.target.value as Protocol;
                  const { id, name, kind } = value;
                  set(
                    protocol === "tcp" || protocol === "udp"
                      ? {
                          id,
                          name,
                          kind,
                          protocol,
                          ports:
                            "ports" in value
                              ? value.ports
                              : { from: 443, to: 443 },
                        }
                      : { id, name, kind, protocol },
                  );
                }}
              >
                {["tcp", "udp", "icmp", "esp", "ah"].map((p) => (
                  <option key={p} value={p}>
                    {p.toUpperCase()}
                  </option>
                ))}
              </select>
            </label>
          )}
          {"ports" in value &&
            (["from", "to"] as const).map((key) => (
              <label className="rule-field" key={key}>
                {t(key)}
                <input
                  type="number"
                  required
                  min="0"
                  max="65535"
                  value={Number.isNaN(value.ports[key]) ? "" : value.ports[key]}
                  onChange={(e) => {
                    set({
                      ...value,
                      ports: { ...value.ports, [key]: e.target.valueAsNumber },
                    });
                  }}
                />
              </label>
            ))}
        </fieldset>
        {error && (
          <p role="alert">
            {error}{" "}
            {stale && onReload && (
              <button
                className="basic-button"
                type="button"
                disabled={busy}
                onClick={() => void reload(onReload)}
              >
                {t("reloadWorkspace")}
              </button>
            )}
          </p>
        )}
        <footer>
          {!draft.creating && (
            <button
              className="basic-button"
              type="button"
              disabled={busy}
              onClick={() => void save(true)}
            >
              {t("removeObject")}
            </button>
          )}
          <button
            className="basic-button"
            type="button"
            disabled={busy}
            onClick={onClose}
          >
            {t("cancel")}
          </button>
          <button className="primary-button" disabled={busy}>
            {t("saveObject")}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
