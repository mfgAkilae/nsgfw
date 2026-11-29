import { expect } from "vitest";

interface Container {
  name: string;
  image: string;
  command?: string[] | null;
  args?: string[] | null;
  env?: { name: string; value?: string }[];
}
export interface HostingResource {
  status?: string;
  template?: { containers: Container[] };
  active?: boolean;
  healthState?: string;
  trafficWeight?: number;
  endTime?: string;
  createdTime?: string;
}

export interface Revision {
  name: string;
  properties: HostingResource;
}

function workload(
  resource: HostingResource,
  role: string,
  host: string,
  generation: string,
) {
  const containers = resource.template?.containers;
  if (containers?.length !== 1) throw new Error("Missing workload evidence");
  const container = containers[0];
  if (!container) throw new Error("Missing workload container");
  expect(container.name).toBe(role === "tool" ? "nsgfw" : "migrate");
  if (role === "migrator") {
    expect([[], ["node", "apps/server/dist/index.js"]]).toContainEqual(
      container.command ?? [],
    );
    expect(container.args).toEqual(["--role", "migrate"]);
  }
  const environment = container.env;
  function value(name: string) {
    const fields = environment?.filter((field) => field.name === name);
    if (fields?.length !== 1 || !fields[0]?.value)
      throw new Error("Missing " + name);
    return fields[0].value;
  }
  // Check without including connection strings in assertion failures.
  if (
    value("DATABASE_URL") !==
    `postgresql://nsgfw_${role}@${host}/postgres?sslmode=verify-full`
  )
    throw new Error("Unexpected database target");
  expect(value("NSGFW_DATABASE_GENERATION")).toBe(generation);
  return container.image;
}

export function checkHosting(
  revisions: Revision[],
  executions: Map<string, HostingResource>,
  host: string,
  generation: string,
) {
  const names = new Set<string>();
  const servingImages = new Set<string>();
  let weight = 0;
  for (const { name, properties } of revisions) {
    if (!name || names.has(name)) throw new Error("Invalid revision list");
    names.add(name);
    const share = properties.trafficWeight;
    if (
      share === undefined ||
      !Number.isInteger(share) ||
      share < 0 ||
      share > 100
    )
      throw new Error("Missing or invalid revision traffic weight");
    if (share === 0) continue;
    weight += share;
    expect(properties.active).toBe(true);
    expect(properties.healthState).toBe("Healthy");
    const image = workload(properties, "tool", host, generation);
    servingImages.add(image);
    const execution = executions.get(image);
    if (!execution)
      throw new Error("Missing release execution for a serving revision");
    expect(execution.status).toBe("Succeeded");
    expect(workload(execution, "migrator", host, generation)).toBe(image);
    expect(Date.parse(execution.endTime ?? "")).toBeLessThanOrEqual(
      Date.parse(properties.createdTime ?? ""),
    );
  }
  expect(weight).toBe(100);
  expect(servingImages).toEqual(new Set(executions.keys()));
}
