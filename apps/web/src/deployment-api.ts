import { useEffect, useState } from "react";
import type {
  DeploymentEnvironment,
  DeploymentBadge,
  DeploymentSummary,
  DeploymentDetail,
  DriftReport,
} from "@nsgfw/model/deployments";
import { isAccessFailure, request } from "./session.js";

interface VersionRow {
  emergency?: boolean;
  emergencyReview?: {
    reason: string;
    rejected: boolean;
    scopes: { scope: string; decision: string; actor?: string }[];
  };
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
  "/api/change-sets/schedule-notices": {
    setId: string;
    at: string;
    reason: string;
    detail?: string | null;
  }[];
  "/api/versions": VersionRow[];
  "/api/deployments": DeploymentSummary[];
  "/api/deployments/overview": DeploymentEnvironment[];
  "/api/deployments/drift": DriftReport;
  [detail: `/api/deployments/${string}/${string}`]: DeploymentDetail;
}

export function deploymentLink(environmentId: string, version: number) {
  return (
    "#/deployments/" + encodeURIComponent(environmentId) + "/" + String(version)
  );
}

/** A membership Overwrite numbers its earlier writes below its own ID. */
export function overwriteWrites(
  writes: DeploymentDetail["writes"],
  overwriteId: string,
) {
  return writes.filter(
    ({ id }) => id === overwriteId || id.startsWith(overwriteId + "/"),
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
  const [revision, refresh] = useState(0);
  useEffect(() => {
    const changed = () => {
      refresh((value) => value + 1);
    };
    window.addEventListener("deploymentRetry", changed);
    return () => {
      window.removeEventListener("deploymentRetry", changed);
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const response = await request(path, { signal: controller.signal });
        const data = (await response.json()) as Reads[Path];
        if (!controller.signal.aborted)
          setResult({ path, data, failed: false });
      } catch (error) {
        const denied = error instanceof Error && isAccessFailure(error);
        if (!controller.signal.aborted)
          setResult((last) => ({
            path,
            data: !denied && last?.path === path ? last.data : null,
            failed: true,
          }));
      }
      if (!controller.signal.aborted)
        timer = setTimeout(() => void load(), 15000);
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [path, revision]);
  return result?.path === path ? result : undefined;
}

export function useDeploymentOverview() {
  return useDeploymentRead("/api/deployments/overview");
}

export async function retryDeployment(
  environmentId: string,
  version: number,
  writeId?: string,
) {
  const suffix =
    writeId === undefined
      ? ""
      : "?" + new URLSearchParams({ writeId }).toString();
  try {
    await request(
      `/api/deployments/${encodeURIComponent(environmentId)}/${String(version)}/retry` +
        suffix,
      { method: "POST" },
    );
  } finally {
    window.dispatchEvent(new Event("deploymentRetry"));
  }
}
