import { useEffect, useRef, useState } from "react";
import type { DriftReport, TerraformDriftRoot } from "@nsgfw/model/deployments";
import { useText } from "./messages.js";

type Root = TerraformDriftRoot;

export function terraformRootKey(root: Root) {
  return root.environmentId + "/" + root.root;
}

export function terraformRootOf(
  report: DriftReport | null | undefined,
  item: DriftReport["resources"][number],
) {
  return report?.terraform?.find(
    (root) =>
      root.environmentId === item.environmentId &&
      root.resources.includes(item.resourceId),
  );
}

export function openTerraformRoots(
  report: DriftReport | null | undefined,
  environment: string | null,
) {
  return (report?.terraform ?? []).filter(
    (root) =>
      (environment === null || root.environmentId === environment) &&
      (root.handEdit !== null ||
        root.resources.length > 0 ||
        root.unavailable ||
        ["queued", "publishing", "open", "merged"].includes(
          root.overwrite?.status ?? "",
        )),
  );
}

function time(value: string | null) {
  return value ? new Date(value).toLocaleString() : "—";
}

const overwriteStates = {
  queued: "driftOverwriteQueued",
  publishing: "driftOverwritePublishing",
  open: "driftOverwriteOpen",
  merged: "driftOverwriteMerged",
  observed: "driftOverwriteObserved",
  applyTimeout: "driftOverwriteApplyTimeout",
  closed: "driftOverwriteClosed",
  failed: "driftOverwriteFailed",
} as const;

function OverwriteDialog({
  root,
  busy,
  failed,
  close,
  confirm,
}: {
  root: Root;
  busy: boolean;
  failed: boolean;
  close: () => void;
  confirm: () => void;
}) {
  const t = useText();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);
  return (
    <dialog
      ref={dialog}
      className="terraform-overwrite"
      aria-labelledby="terraform-overwrite-title"
      onCancel={close}
    >
      <h2 id="terraform-overwrite-title">
        {t("driftTerraformDialogTitle", { path: root.path })}
      </h2>
      <p>{t("driftTerraformDialogBody")}</p>
      {root.handEdit && <p>{t("driftTerraformDialogRestores")}</p>}
      <p>{t("driftTerraformDialogList")}</p>
      <ul className="drift-id">
        {root.resources.map((id) => (
          <li key={id}>{id}</li>
        ))}
      </ul>
      {root.zones.length > 0 && (
        <p>{t("driftTerraformZones", { zones: root.zones.join(", ") })}</p>
      )}
      <p>{t("driftTerraformDialogRules")}</p>
      {failed && <p role="alert">{t("driftOverwriteFailure")}</p>}
      <button className="basic-button" disabled={busy} onClick={close}>
        {t("cancel")}
      </button>
      <button className="primary-button" disabled={busy} onClick={confirm}>
        {t("driftTerraformConfirm")}
      </button>
    </dialog>
  );
}

export function TerraformRoots({
  roots,
  dialogKey,
  openDialog,
  onRequested,
}: {
  roots: Root[];
  dialogKey: string | null;
  openDialog: (key: string | null) => void;
  onRequested: () => void;
}) {
  const t = useText();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [queued, setQueued] = useState<string[]>([]);
  const dialog = roots.find(
    (root) => root.canOverwrite && terraformRootKey(root) === dialogKey,
  );
  async function overwrite(root: Root) {
    setBusy(true);
    setFailed(false);
    try {
      const response = await fetch(
        "/api/deployments/drift/terraform-overwrite",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            environmentId: root.environmentId,
            root: root.root,
            reviewed: root.reviewed,
          }),
        },
      );
      if (!response.ok) {
        setFailed(true);
        return;
      }
      setQueued((keys) => [...keys, root.reviewed]);
      openDialog(null);
      onRequested();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  if (!roots.length) return null;
  return (
    <section aria-labelledby="terraform-roots-title">
      <h3 id="terraform-roots-title">{t("driftContractTitle")}</h3>
      <ul className="drift-list terraform-roots">
        {roots.map((root) => (
          <li key={terraformRootKey(root)} className="drift-detail">
            <strong>{root.path}</strong>
            <span>
              {" · "}
              {root.environmentName}
            </span>
            <p>
              {t("driftContractWritten", {
                revision: root.revision ?? "—",
                time: time(root.writtenAt),
              })}
              {" · "}
              {t("driftContractObserved", { time: time(root.observedAt) })}
              {" · "}
              {t("driftContractChecked", { time: time(root.checkedAt) })}
            </p>
            {root.unavailable && (
              <p role="status">{t("driftContractUnavailable")}</p>
            )}
            {root.handEdit &&
              (root.handEdit.missing ? (
                <p role="status">{t("driftHandEditMissing")}</p>
              ) : root.handEdit.commit ? (
                <p role="status">
                  {t("driftHandEdit", {
                    commit: root.handEdit.commit.slice(0, 12),
                    author: root.handEdit.author ?? "—",
                    time: time(root.handEdit.committedAt),
                  })}
                </p>
              ) : (
                <p role="status">{t("driftHandEditUnknown")}</p>
              ))}
            {root.resources.length > 0 && (
              <>
                <p>{t("driftContractResources")}</p>
                <ul className="drift-id">
                  {root.resources.map((id) => (
                    <li key={id}>{id}</li>
                  ))}
                </ul>
              </>
            )}
            {root.overwrite && (
              <p role="status">
                {t(overwriteStates[root.overwrite.status], {
                  number: root.overwrite.number ?? "—",
                })}
                {root.overwrite.url && (
                  <>
                    {" · "}
                    <a href={root.overwrite.url} rel="noreferrer">
                      {t("depPullRequest", {
                        number: root.overwrite.number ?? "—",
                      })}
                    </a>
                  </>
                )}
                {root.overwrite.error && " · " + root.overwrite.error}
              </p>
            )}
            {root.canOverwrite && (
              <button
                type="button"
                className="basic-button"
                disabled={busy || queued.includes(root.reviewed)}
                onClick={() => {
                  setFailed(false);
                  openDialog(terraformRootKey(root));
                }}
              >
                {t("driftTerraformOverwrite")}
              </button>
            )}
          </li>
        ))}
      </ul>
      {dialog && (
        <OverwriteDialog
          root={dialog}
          busy={busy}
          failed={failed}
          close={() => {
            openDialog(null);
          }}
          confirm={() => void overwrite(dialog)}
        />
      )}
    </section>
  );
}
