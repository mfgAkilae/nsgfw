import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AuditChainHealth } from "@nsgfw/model";
import { useIntl } from "react-intl";
import { useText } from "./messages.js";
import { isAccessFailure, request } from "./session.js";

const key = ["audit-chain"] as const;

export function useAuditChain(enabled = true) {
  return useQuery({
    queryKey: key,
    queryFn: async ({ signal }) =>
      (await request("/api/health/audit-chain", { signal })).json() as Promise<
        AuditChainHealth & { canVerify: boolean }
      >,
    refetchInterval: (query) => (query.state.data?.pending ? 2000 : 60000),
    gcTime: 0,
    retry: false,
    enabled,
  });
}

export function AuditChain() {
  const client = useQueryClient(),
    t = useText(),
    intl = useIntl();
  const health = useAuditChain();
  const verify = useMutation({
    mutationFn: () => request("/api/audit-log/verify", { method: "POST" }),
    onSuccess: () => client.invalidateQueries({ queryKey: key }),
  });
  const error = health.error ?? verify.error;
  useEffect(() => {
    if (error && isAccessFailure(error))
      void client.invalidateQueries({ queryKey: ["session"] });
  }, [error, client]);
  const data = health.isError ? undefined : health.data;
  return (
    <section className="audit-chain" aria-label={t("auditChain")}>
      <h3>{t("auditChain")}</h3>
      {health.isPending && <p>{t("loading")}</p>}
      {error && <p role="alert">{t("auditChainError")}</p>}
      {data && (
        <>
          <div
            role="status"
            className={data.status === "broken" ? "audit-broken" : undefined}
          >
            <strong>
              {data.status === "broken"
                ? t("auditBroken", { id: data.brokenId ?? "" })
                : t(
                    data.status === "intact" ? "auditIntact" : "auditUnchecked",
                  )}
            </strong>
            {data.checkedAt && (
              <p>
                {t("auditLastCheck", {
                  time: intl.formatDate(new Date(data.checkedAt), {
                    dateStyle: "medium",
                    timeStyle: "medium",
                  }),
                  count: data.checked,
                  through: data.through,
                })}
              </p>
            )}
            {data.recoveryId && (
              <p>{t("auditRecovery", { id: data.recoveryId })}</p>
            )}
            {data.pending && <p>{t("auditPending")}</p>}
          </div>
          {data.canVerify && (
            <button
              type="button"
              disabled={data.pending || verify.isPending}
              onClick={() => {
                verify.mutate();
              }}
            >
              {t("auditVerify")}
            </button>
          )}
        </>
      )}
    </section>
  );
}
