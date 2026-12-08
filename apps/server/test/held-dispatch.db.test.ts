import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { expect, it, vi } from "vitest";
import { sql } from "kysely";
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

const tables = db.$extendTables<{
  audit_stdout: { singleton: boolean };
  arm_write_budget: { subscription: string; available_at: Date };
  arm_resource_write: {
    environment_id: string;
    id: string;
    resource_id: string;
    status: string;
    error: string | null;
  };
}>();

// The intent commits before Audit delivery, and the dispatch barrier reads
// the Environment again afterwards. A write it holds there never left the
// process. Run one sweep whose Audit delivery blocks after the intent while
// `change` alters the Environment.
async function holdAtDispatch(name: string, change: (env: string) => unknown) {
  const owner = await session(randomUUID());
  await app.inject({
    url: "/api/instance/approval",
    method: "PUT",
    headers: { origin },
    cookies: owner,
    payload: { level: "none" },
  });
  const a = await onboard(owner, name);
  expect((await post(app, owner, a.request)).statusCode).toBe(201);
  const signals = new EventEmitter();
  const held = once(signals, "held"),
    released = once(signals, "release");
  let checked = false,
    blocked = false,
    locking: Promise<unknown> | undefined;
  const original = a.fake.transport.sendRequest.bind(a.fake.transport);
  a.fake.transport.sendRequest = async (req) => {
    const result = await original(req);
    if (new URL(req.url).pathname.endsWith("/usages")) checked = true;
    else if (checked && !blocked && req.method === "GET") {
      // Hold Audit delivery from here on: the next intent commits and waits.
      blocked = true;
      locking = tables.transaction().execute(async (trx) => {
        await trx
          .selectFrom("audit_stdout")
          .select("singleton")
          .forUpdate()
          .executeTakeFirstOrThrow();
        signals.emit("held");
        await released;
      });
      await held;
    }
    return result;
  };
  const pending = a.worker.deploy(tenantId, a.id);
  try {
    await held;
    // The intent and its regional reservation committed together.
    await expect
      .poll(
        async () =>
          !!(await tables
            .selectFrom("arm_write_budget")
            .select("available_at")
            .where("subscription", "=", a.subscription + "/eastus/0")
            .executeTakeFirst()),
      )
      .toBe(true);
    await change(a.id);
    signals.emit("release");
    await locking;
    await pending;
  } finally {
    signals.emit("release");
    await locking;
    await pending;
  }
  const write = () =>
    tables
      .selectFrom("arm_resource_write")
      .select(["status", "error"])
      .where("environment_id", "=", a.id)
      .where("resource_id", "=", a.nsg)
      .executeTakeFirstOrThrow();
  return { ...a, write };
}

// A pending write waits while its Zone is flagged; held at dispatch, it must
// not count as a write in flight that later fences its resource as uncertain.
it("keeps a write pending that the dispatch barrier holds after its intent committed", async () => {
  const a = await holdAtDispatch("Held", (env) =>
    db
      .deleteFrom("environment_member")
      .where("environment_id", "=", env)
      .execute(),
  );
  // The subscription stays out of the Environment past the retry window.
  await sql`update arm_resource_write set due_at=clock_timestamp(),
    retry_started_at=retry_started_at-interval '31 minutes' where environment_id=${a.id}`.execute(
    db,
  );
  await a.worker.deploy(tenantId, a.id);
  expect(a.fake.history.filter((r) => r.method !== "GET")).toEqual([]);
  expect(await a.write()).toEqual({ status: "pending", error: null });
}, 30000);

// Without a Zone flag the barrier reports the Environment change: the write
// fails like a pending one, as nothing reached Azure (H9 in BUGHUNT.md).
it("fails a write held at dispatch by an Environment change without marking it uncertain", async () => {
  const a = await holdAtDispatch("Unreadable", (env) =>
    db
      .updateTable("environment")
      .set({ inventory: "unreadable" })
      .where("id", "=", env)
      .execute(),
  );
  expect(a.fake.history.filter((r) => r.method !== "GET")).toEqual([]);
  expect(await a.write()).toEqual({
    status: "failed",
    error: "Environment membership changed.",
  });
}, 30000);
