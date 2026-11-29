import assert from "node:assert/strict";
import { requireLimits, tenantId } from "../estate.mjs";

export const database = "postgresql://postgres@db/workersizing";
export const clientId = "fc75f57b-7db8-42cb-8a6e-000000000003";
export const subscription =
  "/subscriptions/fc75f57b-7db8-42cb-8a6e-000000000005";
const network =
  subscription + "/resourceGroups/bench/providers/Microsoft.Network";
const vnet = network + "/virtualNetworks/estate";
export const resourceIds = {
  vnet,
  subnet: (i) => vnet + "/subnets/s" + i,
  nsg: (i) => network + "/networkSecurityGroups/n" + i,
};
export const origin = "https://bench.invalid";
export const profiles = {
  pilot: { zones: 204, writes: 4 },
  full: { zones: 20000, writes: 201 },
};
export const profile = profiles[process.env.BENCH_PROFILE];
assert(profile, "Specify pilot or full through the runner");
requireLimits();
export const recoveryProbe = {
  tenantId,
  clientId,
  observe: async () => ({
    objectId: "fc75f57b-7db8-42cb-8a6e-000000000004",
    highest: 0,
  }),
};
