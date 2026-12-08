import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { saveNetworkRead, sharedReadBudget } from "@nsgfw/db";
import { deploymentArm, type EnvironmentAccess } from "@nsgfw/azure";
import type { ZoneProposal } from "@nsgfw/model/inventory";
import type { RuleWorkspace } from "../../web/src/rule-api.js";
import { armDeploymentJobs } from "../src/arm-deployment.js";
import { deploymentFixture } from "../../../packages/azure/test/deployment-fixture.js";
import { fakeCredential } from "../../../packages/azure/test/inventory-fixture.js";
import {
  onboardingFixture,
  vnetId as onboardingVnetId,
} from "../../../e2e/onboarding-fixture.js";

// An external call is a test failure.
vi.mock("@nsgfw/azure", async (original) => ({
  ...(await original<typeof import("@nsgfw/azure")>()),
  armCredential() {
    throw new Error("Only the fixture credential is available.");
  },
}));
vi.mock("@nsgfw/git", () => ({}));

import {
  app,
  db,
  origin,
  post,
  session,
  tenantId,
  type Cookies,
} from "./publication-fixture.js";

function access(): EnvironmentAccess {
  return {
    permissions: () =>
      Promise.resolve([
        {
          actions: ["*"],
          notActions: [],
          dataActions: [],
          notDataActions: [],
          conditional: false,
          flowTableCondition: false,
        },
      ]),
    groupInventory: vi.fn(),
    verifySubscription: vi.fn(),
  };
}

async function onboard(owner: Cookies, name: string) {
  const id = randomUUID(),
    subscription = randomUUID();
  const observation = JSON.parse(
    JSON.stringify(onboardingFixture()).replaceAll(
      "aaa00000-0000-4000-8000-000000000002",
      subscription,
    ),
  ) as ReturnType<typeof onboardingFixture>;
  const subnet =
    onboardingVnetId.replace(
      "aaa00000-0000-4000-8000-000000000002",
      subscription,
    ) + "/subnets/blue";
  await db
    .insertInto("environment")
    .values({
      id,
      name,
      tenant_id: tenantId,
      scope: JSON.stringify({
        kind: "subscriptions",
        subscriptionIds: [subscription],
      }),
      deployment_mode: "ARM",
      nsg_pattern: "nsg-{subnet}",
      resource_group_pattern: "{vnetResourceGroup}",
      inventory: "verified",
      checked_at: new Date(),
      next_check_at: new Date(),
    })
    .execute();
  await db
    .insertInto("environment_member")
    .values({ environment_id: id, resource: "/subscriptions/" + subscription })
    .execute();
  await saveNetworkRead(db, id, 1, observation);
  const params = new URLSearchParams({ environmentId: id, subnetId: subnet });
  const proposal = (
    await app.inject({
      url: "/api/zones/onboarding?" + params.toString(),
      cookies: owner,
    })
  ).json<ZoneProposal>();
  const workspace = (
    await app.inject({
      url: "/api/zones/onboarding",
      method: "POST",
      headers: { origin },
      cookies: owner,
      payload: {
        environmentId: id,
        subnetId: subnet,
        token: proposal.token,
        proposalKey: proposal.proposalKey,
        name,
        includeDns: false,
        egressPosture: "strict",
      },
    })
  ).json<RuleWorkspace>();
  const added = workspace.zones.find((z) => z.subnetId === subnet);
  if (!added || !workspace.changeSet)
    throw new Error("Onboarding did not create the Zone.");
  await expect
    .poll(
      async () =>
        (
          await app.inject({
            url: "/api/change-sets/current/preview",
            cookies: owner,
          })
        ).json<{ summary?: { status: string } }>().summary?.status,
      { timeout: 10000 },
    )
    .toBe("ready");
  const fake = deploymentFixture(subnet);
  fake.control.visible = true;
  fake.control.completed = true;
  return {
    id,
    subscription,
    fake,
    nsg: added.managedNsgId,
    request: {
      revision: workspace.changeSet.revision,
      token: workspace.token,
      setId: workspace.changeSet.id,
      description: "Onboard Zone",
    },
    worker: armDeploymentJobs(
      db,
      tenantId,
      access(),
      deploymentArm(fakeCredential, sharedReadBudget(db), fake.transport),
    ),
  };
}

const deployments = db.$extendTables<{
  arm_deployment: {
    environment_id: string;
    status: string;
    precheck_due_at: Date | null;
  };
}>();

// A numeric Retry-After converts to milliseconds without a bound. Past the
// timestamp range of PostgreSQL every deadline the worker stores from it
// fails, the sweep throws, and the next lease holder repeats the read. The
// deadline it stores must also stay readable as a JS Date.
it("stores a deadline for a 429 whose Retry-After lies beyond the timestamp range", async () => {
  const owner = await session(randomUUID());
  await app.inject({
    url: "/api/instance/approval",
    method: "PUT",
    headers: { origin },
    cookies: owner,
    payload: { level: "none" },
  });
  const a = await onboard(owner, "Throttled");
  expect((await post(app, owner, a.request)).statusCode).toBe(201);
  const original = a.fake.transport.sendRequest.bind(a.fake.transport);
  a.fake.transport.sendRequest = async (req) => {
    const result = await original(req);
    if (req.method === "GET" && new URL(req.url).pathname === a.nsg) {
      result.status = 429;
      result.headers.set("retry-after", "10000000000000");
    }
    return result;
  };
  await expect(a.worker.deploy(tenantId, a.id)).resolves.toBeUndefined();
  expect(a.fake.writes).toEqual([]);
  const job = await deployments
    .selectFrom("arm_deployment")
    .select(["status", "precheck_due_at"])
    .where("environment_id", "=", a.id)
    .executeTakeFirstOrThrow();
  expect(job.status).toBe("running");
  expect(job.precheck_due_at?.getTime()).toBeGreaterThan(
    Date.now() + 1000 * 365 * 24 * 3600 * 1000,
  );
}, 30000);
