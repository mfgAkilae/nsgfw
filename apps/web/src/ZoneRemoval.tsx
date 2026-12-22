import type { ZoneRemovalProposal } from "@nsgfw/model/inventory";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { afterDraftWrite } from "./draft-events.js";
import { useText } from "./messages.js";
import { request, shownData } from "./session.js";

export function ZoneRemoval({ id, close }: { id: string; close: () => void }) {
  const t = useText();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(false);
  const url = "/api/zones/" + encodeURIComponent(id) + "/removal";
  const proposal = useQuery({
    queryKey: ["zone-removal", id],
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) =>
      (await request(url, { signal })).json() as Promise<ZoneRemovalProposal>,
  });
  const failure = proposal.isError && (
    <p role="alert">{t("removalUnavailable")}</p>
  );
  const data = shownData(proposal);
  if (!data) return failure || <p role="status">{t("loading")}</p>;
  const references = Boolean(data.rules.length || data.groups.length);
  async function remove(resolution?: "remove" | "forget" | "rehome") {
    if (!data) return;
    setBusy(true);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token: data.token,
          resolution,
          removeReferences: references,
        }),
      }).then(afterDraftWrite);
      if (response.ok) {
        close();
        return;
      }
      setError(true);
      await proposal.refetch();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {failure}
      <p>{t(data.flag ? data.flag.reason : "retirementEffect")}</p>
      {data.flag?.reason === "subscriptionLeft" && <p>{t("forgetWarning")}</p>}
      {data.gateway && <p>{t("gatewayEgress")}</p>}
      {references && (
        <>
          <h3>{t("removalReferences")}</h3>
          <ul>
            {data.rules.map((rule) => (
              <li key={rule.id}>
                {rule.name}
                {rule.deleted && " · " + t("removesRule")}
              </li>
            ))}
            {data.groups.map((group) => (
              <li key={group.id}>
                {group.name} · {t("addressGroup")}
              </li>
            ))}
          </ul>
        </>
      )}
      {error && <p role="alert">{t("removalUnavailable")}</p>}
      <button
        className="basic-button"
        disabled={
          busy ||
          proposal.isFetching ||
          data.flag?.admin === false ||
          !!data.flag?.unavailable
        }
        onClick={() =>
          void remove(
            data.flag
              ? data.flag.reason === "subscriptionLeft"
                ? "forget"
                : "remove"
              : undefined,
          )
        }
      >
        {t(
          data.flag?.reason === "subscriptionLeft"
            ? "forgetZone"
            : references
              ? "removeFromAll"
              : "stageRemoval",
        )}
      </button>
      {data.flag?.destination && (
        <button
          className="basic-button"
          disabled={busy || proposal.isFetching}
          onClick={() => void remove("rehome")}
        >
          {t("rehomeZone")}
        </button>
      )}
    </>
  );
}
