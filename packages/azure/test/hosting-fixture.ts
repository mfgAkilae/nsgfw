import { expect } from "vitest";

export interface HostingResource {
  status?: string;
  template?: { containers: { image: string }[] };
  latestReadyRevisionName?: string;
  latestRevisionName?: string;
  endTime?: string;
  createdTime?: string;
}
export async function checkHosting(
  read: (path: string) => Promise<HostingResource>,
  name: string,
  run: string,
  image: string,
) {
  const execution = await read(`jobs/${name}-migrate/executions/${run}`);
  expect(execution.status).toBe("Succeeded");
  expect(execution.template?.containers[0]?.image).toBe(image);
  const app = await read(`containerApps/${name}`);
  if (!app.latestReadyRevisionName) throw new Error("No ready revision.");
  expect(app.latestReadyRevisionName).toBe(app.latestRevisionName);
  const revision = await read(
    `containerApps/${name}/revisions/${app.latestReadyRevisionName}`,
  );
  expect(revision.template?.containers[0]?.image).toBe(image);
  expect(Date.parse(execution.endTime ?? "")).toBeLessThanOrEqual(
    Date.parse(revision.createdTime ?? ""),
  );
}
