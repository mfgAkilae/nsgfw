import { expect, it } from "vitest";
import { checkHosting } from "./hosting-fixture.js";

async function fixture(status: string, jobImage: string) {
  const name = "fixture";
  const image = "release";
  const template = { containers: [{ image }] };
  return checkHosting(
    (path) => {
      switch (path) {
        case "jobs/fixture-migrate/executions/fixture-run":
          return Promise.resolve({
            status,
            template: { containers: [{ image: jobImage }] },
            endTime: "2026-01-01T00:01:00Z",
          });
        case "containerApps/fixture":
          return Promise.resolve({
            latestReadyRevisionName: "revision",
            latestRevisionName: "revision",
          });
        case "containerApps/fixture/revisions/revision":
          return Promise.resolve({
            template,
            createdTime: "2026-01-01T00:02:00Z",
          });
        default:
          throw new Error(path);
      }
    },
    name,
    "fixture-run",
    image,
  );
}
it("checks the named release execution before accepting the ready revision", async () => {
  await fixture("Succeeded", "release");
  await expect(fixture("Failed", "release")).rejects.toThrow();
  await expect(fixture("Succeeded", "previous")).rejects.toThrow();
});
