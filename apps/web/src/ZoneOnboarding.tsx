import { historyReviewEvent } from "./HistoryDialog.js";
import { ImportNote } from "./ImportNote.js";
import { EditWarning } from "./EditWarning.js";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { ZoneOnboardingInput, ZoneProposal } from "@nsgfw/model/inventory";
import { afterDraftWrite } from "./draft-events.js";
import { request, shownData } from "./session.js";
import { useText } from "./messages.js";

type Target = Pick<
  ZoneOnboardingInput,
  | "environmentId"
  | "subnetId"
  | "recoverySince"
  | "recoveryRevision"
  | "recoveryResourceId"
>;
export function ZoneOnboarding({
  target,
  close,
}: {
  target: Target;
  close: () => void;
}) {
  const t = useText();
  const proposal = useQuery({
    queryKey: ["zone-onboarding", target],
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
    queryFn: async ({ signal }) =>
      (
        await request(
          "/api/zones/onboarding?" + new URLSearchParams(target).toString(),
          { signal },
        )
      ).json() as Promise<ZoneProposal>,
  });
  const shown = shownData(proposal);
  const failure = proposal.isError && (
    <p role="alert">{t("candidateUnavailable")}</p>
  );
  if (!shown) return failure || <p role="status">{t("loading")}</p>;
  return (
    <>
      {failure}
      <OnboardingForm
        proposal={shown}
        target={target}
        close={close}
        reload={() => void proposal.refetch()}
      />
    </>
  );
}

function OnboardingForm({
  target,
  proposal,
  close,
  reload,
}: {
  target: Target;
  proposal: ZoneProposal;
  close: () => void;
  reload: () => void;
}) {
  const t = useText();
  // A new proposal keeps what the user chose and replaces the rest.
  const [chosenName, setName] = useState<string>(),
    [chosenNsg, setNsg] = useState<string>();
  const name = chosenName ?? proposal.name;
  const nsg =
    (proposal.needsNsgName ? chosenNsg : undefined) ?? proposal.nsgName;
  const [posture, setPosture] = useState<ZoneOnboardingInput["egressPosture"]>(
    "destination-enforced",
  );
  const [mode, setMode] = useState<"import" | "empty">("import");
  const [preserve, setPreserve] = useState(true);
  const [dns, setDns] = useState(true),
    [busy, setBusy] = useState(false);
  const [error, setError] = useState<
    | "zoneNameTaken"
    | "candidateUnavailable"
    | "invalidNsgName"
    | "missingResourceGroup"
    | "zoneValidation"
    | "workspaceFailure"
    | "staleZoneProposal"
  >();
  const choices = new URLSearchParams({
    ...target,
    importMode: mode,
    ...(name !== proposal.name && { name }),
    preserveBehaviour: String(preserve),
    egressPosture: posture,
    includeDns: String(dns),
    ...(nsg !== proposal.nsgName && { nsgName: nsg }),
  }).toString();
  const analysis = useQuery({
    queryKey: ["zone-import-options", choices, proposal.token],
    enabled: Boolean(proposal.existing),
    queryFn: async ({ signal }) => {
      const response = await fetch("/api/zones/onboarding?" + choices, {
        signal,
        cache: "no-store",
      });
      if (!response.ok) throw new Error("Candidate unavailable");
      return response.json() as Promise<ZoneProposal>;
    },
  });
  const existing = analysis.data?.existing;
  const defaults = existing?.defaults;
  async function submit() {
    setBusy(true);
    setError(undefined);
    try {
      const response = await fetch("/api/zones/onboarding", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...target,
          token: proposal.token,
          proposalKey: proposal.proposalKey,
          name,
          ...(proposal.existing && {
            importMode: mode,
            preserveBehaviour: preserve,
          }),
          egressPosture: posture,
          includeDns: dns && proposal.dnsServers.length > 0,
          ...(nsg !== proposal.nsgName && { nsgName: nsg }),
        }),
      }).then(afterDraftWrite);
      if (response.ok) {
        close();
        if (target.recoveryRevision)
          window.dispatchEvent(new Event(historyReviewEvent));
        return;
      }
      if (response.status === 409) {
        setError("staleZoneProposal");
        reload();
        return;
      }
      const problem = (await response.json()) as { reason?: string };
      switch (problem.reason) {
        case "zoneNameTaken":
        case "invalidNsgName":
        case "missingResourceGroup":
        case "zoneValidation":
          setError(problem.reason);
          break;
        default:
          setError("workspaceFailure");
      }
    } catch {
      setError("workspaceFailure");
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="zone-onboarding"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {proposal.existing && (
        <aside>
          <h3>{t("importSnapshot")}</h3>
          <strong>{proposal.existing.snapshot.name}</strong>
          <p>
            {t(
              proposal.existing.disposition === "adopt"
                ? "adoptNsg"
                : "swapNsg",
            )}
          </p>
          <ul>
            {[
              ...proposal.existing.snapshot.subnetIds,
              ...proposal.existing.snapshot.nicIds,
            ].map((id) => (
              <li key={id}>{id}</li>
            ))}
          </ul>
          <details>
            <summary>
              {t("legacyRules")} ({proposal.existing.snapshot.rules.length})
            </summary>
            <pre>
              {JSON.stringify(proposal.existing.snapshot.rules, null, 2)}
            </pre>
          </details>
        </aside>
      )}
      <div className="import-options">
        {proposal.existing && (
          <>
            <h3>{t("importOptions")}</h3>
            <label>
              {t("legacyRules")}
              <select
                value={mode}
                onChange={(e) => {
                  setMode(e.target.value === "import" ? "import" : "empty");
                }}
              >
                <option value="import">{t("importRules")}</option>
                {!target.recoveryRevision && (
                  <option value="empty">{t("startEmpty")}</option>
                )}
              </select>
            </label>
            <label>
              <input
                type="checkbox"
                checked={preserve}
                onChange={(e) => {
                  setPreserve(e.target.checked);
                }}
              />
              {t("preserveBehaviour")}
            </label>
          </>
        )}
        <EditWarning kind="zone" id={target.subnetId} />
        <label>
          {t("zoneName")}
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
          {t("zoneNsgName")}
          <input
            required
            maxLength={80}
            readOnly={!proposal.needsNsgName}
            value={nsg}
            onChange={(e) => {
              setNsg(e.target.value);
            }}
          />
        </label>
        <p>
          {proposal.needsNsgName && t("invalidNsgName") + " "}
          {t("targetGroup")} · {proposal.resourceGroup}
        </p>
        <label>
          {t("zoneEgress")}
          <select
            value={posture}
            onChange={(e) => {
              setPosture(
                e.target.value === "strict" ? "strict" : "destination-enforced",
              );
            }}
          >
            <option value="destination-enforced">
              {t("destinationDecides")}
            </option>
            <option value="strict">{t("strictZone")}</option>
          </select>
        </label>
        {!!proposal.dnsServers.length && (
          <label>
            <input
              type="checkbox"
              checked={dns}
              onChange={(e) => {
                setDns(e.target.checked);
              }}
            />{" "}
            {t("proposeDns")} · UDP/TCP 53 → {proposal.dnsServers.join(", ")}
          </label>
        )}
        {(proposal.gateway || !proposal.existing || !preserve) && (
          <p>{t(proposal.gateway ? "gatewayEgress" : "outboundWarning")}</p>
        )}
        {proposal.unfilteredEndpoints && <p>{t("unfilteredEndpoints")}</p>}
      </div>
      {proposal.existing && (
        <section aria-label={t("importResult")}>
          <h3>{t("importResult")}</h3>
          {analysis.isError ? (
            <p role="alert">{t("candidateUnavailable")}</p>
          ) : existing && !defaults ? (
            <p role="status">{t(existing.problem ?? "candidateUnavailable")}</p>
          ) : !existing ? (
            <p role="status">{t("loading")}</p>
          ) : (
            <>
              <h4>{t("importRules")}</h4>
              <ul>
                {existing.importedRules.map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
              </ul>
              <h4>{t("importDefaults")}</h4>
              <ul>
                {(
                  [
                    "inboundFromVirtualNetwork",
                    "outboundToVirtualNetwork",
                    "outboundToInternet",
                  ] as const
                ).map((name) => (
                  <li key={name}>
                    {t(name)} · {defaults?.[name] ? "✓" : "–"}
                  </li>
                ))}
              </ul>
              <h4>{t("importNotes")}</h4>
              {!existing.notes.length && <p>{t("noImportNotes")}</p>}
              {existing.notes.map((note, i) => (
                <ImportNote key={i} note={note} />
              ))}
            </>
          )}
        </section>
      )}
      {error && <p role="alert">{t(error)}</p>}
      <button
        className="basic-button"
        type="submit"
        disabled={
          busy ||
          Boolean(proposal.existing && !defaults) ||
          !name.trim() ||
          !nsg.trim()
        }
      >
        {t("onboardZone")}
      </button>
    </form>
  );
}
