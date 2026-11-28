import { useEffect, useState } from "react";
import type {
  DeploymentEnvironment,
  DeploymentBadge,
  DeploymentSummary,
  DeploymentDetail,
} from "@nsgfw/model/deployments";
import { request } from "./session.js";

interface VersionRow {
  deployments?: DeploymentBadge[];
  number: number;
  committedAt: string | null;
  historyAction: "restore" | "revert" | null;
  historyVersion: number | null;
  actor: string | null;
  description: string | null;
  engineVersion: string | null;
  ticket: string | null;
}
interface Reads {
  "/api/versions": VersionRow[];
  "/api/deployments": DeploymentSummary[];
  "/api/deployments/overview": DeploymentEnvironment[];
  [detail: `/api/deployments/${string}/${string}`]: DeploymentDetail;
}

export function deploymentLink(environmentId: string, version: number) {
  return (
    "#/deployments/" + encodeURIComponent(environmentId) + "/" + String(version)
  );
}

// Refresh from the persisted read model while the view is open. Keep each
// request tied to the route that started it, including during back navigation.
export function useDeploymentRead<Path extends keyof Reads>(path: Path) {
  const [result, setResult] = useState<{
    path: string;
    data: Reads[Path] | null;
    failed: boolean;
  }>();
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const response = await request(path, { signal: controller.signal });
        const data = (await response.json()) as Reads[Path];
        if (!controller.signal.aborted)
          setResult({ path, data, failed: false });
      } catch {
        if (!controller.signal.aborted)
          setResult({ path, data: null, failed: true });
      }
      if (!controller.signal.aborted)
        timer = setTimeout(() => void load(), 15000);
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [path]);
  return result?.path === path ? result : undefined;
}

export function useDeploymentOverview() {
  return useDeploymentRead("/api/deployments/overview");
}
