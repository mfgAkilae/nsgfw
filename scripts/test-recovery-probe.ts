// Local provider at the runtime boundary used by PostgreSQL and image fixtures.
export const recoveryProbe = {
  tenantId: "00000000-0000-4000-8000-000000000098",
  clientId: "00000000-0000-4000-8000-000000000001",
  observe: () =>
    Promise.resolve({
      objectId: "00000000-0000-4000-8000-000000000002",
      highest: 0,
    }),
};
if (import.meta.main) {
  const { main } = (await import(
    process.env.NSGFW_IMAGE_FIXTURE
      ? "/app/apps/server/dist/index.js"
      : "../apps/server/dist/index.js"
  )) as typeof import("../apps/server/dist/index.js");
  await main(recoveryProbe);
}
