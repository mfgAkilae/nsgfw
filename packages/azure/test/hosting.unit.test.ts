import { expect, it } from "vitest";
import { checkHosting, type HostingResource } from "./hosting-fixture.js";

const host = "fixture.postgres.database.azure.com";
function template(
  role: string,
  image: string,
  generation = "first",
  server = host,
) {
  return {
    containers: [
      {
        name: role === "tool" ? "nsgfw" : "migrate",
        image,
        ...(role === "migrator" && { args: ["--role", "migrate"] }),
        env: [
          {
            name: "DATABASE_URL",
            value: `postgresql://nsgfw_${role}@${server}/postgres?sslmode=verify-full`,
          },
          { name: "NSGFW_DATABASE_GENERATION", value: generation },
        ],
      },
    ],
  };
}
function revision(image: string, weight: number) {
  return {
    name: image,
    properties: {
      active: true,
      healthState: "Healthy",
      trafficWeight: weight,
      createdTime: "2026-01-02",
      template: template("tool", image),
    },
  };
}
function job(image: string): HostingResource {
  return {
    status: "Succeeded",
    endTime: "2026-01-01",
    template: template("migrator", image),
  };
}
it("checks every revision receiving traffic, including both sides of a split", () => {
  const revisions = [revision("old", 30), revision("new", 70)];
  const runs = new Map([
    ["old", job("old")],
    ["new", job("new")],
  ]);
  checkHosting(revisions, runs, host, "first");
  runs.delete("old");
  expect(() => {
    checkHosting(revisions, runs, host, "first");
  }).toThrow();
});
it("rejects an inactive serving revision and unaccounted traffic", () => {
  const item = revision("image", 100);
  const runs = new Map([["image", job("image")]]);
  item.properties.active = false;
  expect(() => {
    checkHosting([item], runs, host, "first");
  }).toThrow();
  item.properties.active = true;
  item.properties.trafficWeight = 0;
  expect(() => {
    checkHosting([item], runs, host, "first");
  }).toThrow();
});
it("requires the migration role on the release entrypoint", () => {
  const check = (command: string[] | null, args: string[] | null) => {
    const containers = template("migrator", "image").containers.map(
      (container) => ({ ...container, command, args }),
    );
    const runs = new Map([
      ["image", { ...job("image"), template: { containers } }],
    ]);
    checkHosting([revision("image", 100)], runs, host, "first");
  };
  check([], ["--role", "migrate"]);
  check(["node", "apps/server/dist/index.js"], ["--role", "migrate"]);
  expect(() => {
    check(["node", "--version"], ["--role", "migrate"]);
  }).toThrow();
  expect(() => {
    check(null, null);
  }).toThrow();
  expect(() => {
    check([], ["--role", "all"]);
  }).toThrow();
});
it("rejects a migration against another server, generation or release", () => {
  for (const resource of [
    { template: template("migrator", "image", "first", "other.example") },
    { template: template("migrator", "image", "older") },
    { template: template("migrator", "other") },
    { status: "Failed" },
    { template: undefined },
  ]) {
    const runs = new Map([
      ["image", { ...job("image"), ...resource } as HostingResource],
    ]);
    expect(() => {
      checkHosting([revision("image", 100)], runs, host, "first");
    }).toThrow();
  }
});
