import { EditWarning } from "./EditWarning.js";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { ZoneOnboardingInput, ZoneProposal } from "@nsgfw/model/inventory";
import { afterDraftWrite } from "./draft-events.js";
import { useText } from "./messages.js";

type Target = Pick<ZoneOnboardingInput, "environmentId" | "subnetId">;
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
    queryFn: async ({ signal }) => {
      const response = await fetch(
        "/api/zones/onboarding?" + new URLSearchParams(target).toString(),
        { signal, cache: "no-store" },
      );
      if (!response.ok) throw new Error("Candidate unavailable");
      return response.json() as Promise<ZoneProposal>;
    },
  });
  if (proposal.isError) return <p role="alert">{t("candidateUnavailable")}</p>;
  if (!proposal.data) return <p role="status">{t("loading")}</p>;
  return (
    <OnboardingForm
      key={proposal.data.token + proposal.data.proposalKey}
      proposal={proposal.data}
      target={target}
      close={close}
      reload={() => void proposal.refetch()}
    />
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
  const [name, setName] = useState(proposal.name),
    [nsg, setNsg] = useState(proposal.nsgName);
  const [posture, setPosture] = useState<ZoneOnboardingInput["egressPosture"]>(
    "destination-enforced",
  );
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
          egressPosture: posture,
          includeDns: dns && proposal.dnsServers.length > 0,
          ...(nsg !== proposal.nsgName && { nsgName: nsg }),
        }),
      }).then(afterDraftWrite);
      if (response.ok) {
        close();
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
      <p>{t(proposal.gateway ? "gatewayEgress" : "outboundWarning")}</p>
      {proposal.unfilteredEndpoints && <p>{t("unfilteredEndpoints")}</p>}
      {error && <p role="alert">{t(error)}</p>}
      <button
        className="basic-button"
        type="submit"
        disabled={busy || !name.trim() || !nsg.trim()}
      >
        {t("onboardZone")}
      </button>
    </form>
  );
}
