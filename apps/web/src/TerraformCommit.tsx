import { useEffect, useState } from "react";
import {
  terraformCommitRootSchema,
  type TerraformCommitRootView,
} from "@nsgfw/model/deployments";
import { useText } from "./messages.js";

type Root = TerraformCommitRootView;

export function terraformConfirmationKey(root: Root) {
  return [root.environmentId, root.root, root.reviewed ?? ""].join("\n");
}

/** The Terraform root modules the Change set revision touches. */
export function useTerraformCommitRoots(
  setId: string,
  revision: number,
  enabled = true,
) {
  const [result, setResult] = useState<{
    key: string;
    roots?: Root[];
    failed: boolean;
  }>();
  const [reload, setReload] = useState(0);
  const key = setId + "/" + String(revision) + "/" + String(reload);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void fetch(
      `/api/change-sets/${encodeURIComponent(setId)}/previews/${String(revision)}/terraform`,
      { signal: controller.signal, cache: "no-store" },
    )
      .then(async (response) => {
        if (!response.ok) throw new Error("Terraform roots unavailable");
        const roots = terraformCommitRootSchema
          .array()
          .parse(await response.json());
        if (!controller.signal.aborted)
          setResult({ key, roots, failed: false });
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult({ key, failed: true });
      });
    return () => {
      controller.abort();
    };
  }, [setId, revision, key, enabled]);
  const current = result?.key === key ? result : undefined;
  return {
    roots: current?.roots,
    loading: !current,
    failed: current?.failed ?? false,
    refresh: () => {
      setReload((value) => value + 1);
    },
  };
}

/**
 * Says that each write step is a pull request and asks to confirm what the
 * next pull request and its apply change beyond the Change set.
 */
export function TerraformCommitReview({
  roots,
  failed,
  confirmed,
  setConfirmed,
}: {
  roots: Root[] | undefined;
  failed: boolean;
  confirmed: string[];
  setConfirmed: (keys: string[]) => void;
}) {
  const t = useText();
  if (failed) return <p role="alert">{t("commitTerraformUnavailable")}</p>;
  if (!roots?.length) return null;
  const environments = [
    ...new Map(roots.map((r) => [r.environmentId, r.environmentName])),
  ];
  return (
    <section aria-label="Terraform">
      <h3>Terraform</h3>
      {environments.map(([id, name]) => (
        <p key={id}>{t("commitTerraformSteps", { environment: name })}</p>
      ))}
      {roots
        .filter((root) => root.open)
        .map((root) => {
          const key = terraformConfirmationKey(root);
          return (
            <div key={key}>
              {root.path === null ? (
                <p>
                  {t("commitTerraformOutside", {
                    environment: root.environmentName,
                  })}
                </p>
              ) : (
                <>
                  {root.handEdit && (
                    <p>{t("commitTerraformRestore", { path: root.path })}</p>
                  )}
                  {root.drift > 0 && (
                    <p>
                      {t("commitTerraformOverwrite", {
                        count: root.drift,
                        path: root.path,
                      })}
                    </p>
                  )}
                </>
              )}
              {root.confirmationForbidden ? (
                <p role="alert">{t("commitTerraformForbidden")}</p>
              ) : (
                <label>
                  <input
                    type="checkbox"
                    checked={confirmed.includes(key)}
                    onChange={(event) => {
                      setConfirmed(
                        event.target.checked
                          ? [...confirmed, key]
                          : confirmed.filter((k) => k !== key),
                      );
                    }}
                  />
                  {root.path === null
                    ? t("commitTerraformConfirmOutside", {
                        root: root.root,
                        environment: root.environmentName,
                      })
                    : t("commitTerraformConfirm", {
                        path: root.path,
                        environment: root.environmentName,
                      })}
                </label>
              )}
            </div>
          );
        })}
    </section>
  );
}
