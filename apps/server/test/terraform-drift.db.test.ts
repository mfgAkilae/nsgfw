import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { azureEnvironmentAccess, azureRead, deploymentArm } from "@nsgfw/azure";
import { sharedReadBudget } from "@nsgfw/db";
import { armSecurityRules, createTranslationSnapshot } from "@nsgfw/engine";
import type { DriftReport } from "@nsgfw/model/deployments";
import { driftFixture } from "../../../packages/azure/test/drift-fixture.js";
import { driftJobs } from "../src/drift-worker.js";
import { terraformGithubJobs } from "../src/terraform-github.js";
import { terraformGitFixture } from "./terraform-git-fixture.js";
import {
  allowCommit,
  app,
  base,
  db,
  edit,
  envId,
  inventory,
  origin,
  post,
  session,
  subscriptionId,
  tenantId,
  zone,
  type Cookies,
} from "./publication-fixture.js";

const path = "nsgfw.contract.json";
const nsg = zone.managedNsgId.toLowerCase();
const subnet = zone.subnetId.toLowerCase();

interface Contract {
  revision: string;
  nsgs: Record<
    string,
    {
      location: string;
      flushConnection: boolean;
      tags: Record<string, string>;
      securityRules: { name: string; properties: Record<string, unknown> }[];
    }
  >;
}

async function terraformEnvironment() {
  await db
    .updateTable("environment")
    .set({
      deployment_mode: "Terraform",
      terraform_bootstrapped: true,
      terraform_bootstrap_state: JSON.stringify({
        completed: [subscriptionId],
      }),
      terraform_settings: JSON.stringify({
        owner: "test",
        name: "terraform",
        baseBranch: "main",
        pathPattern: ".",
        autoMerge: true,
        contractVersion: 1,
        applyTimeoutMinutes: 120,
      }),
    })
    .where("id", "=", envId)
    .execute();
  const checkpoint = createTranslationSnapshot(base, inventory).nsgs.find(
    (n) => n.zoneId === zone.id,
  );
  if (!checkpoint) throw new Error("Missing initial Terraform checkpoint");
  const rules = armSecurityRules(checkpoint);
  await db
    .updateTable("deployed_state")
    .set({
      arm_state: JSON.stringify({
        kind: "nsg",
        rules,
        location: "westeurope",
        tags: { "nsgfw-version": "0" },
        flushConnection: false,
      }),
    })
    .where("environment_id", "=", envId)
    .where("kind", "=", "nsg")
    .execute();
  const fake = driftFixture(subnet);
  fake.resources.set(nsg, {
    id: nsg,
    location: "westeurope",
    tags: { "nsgfw-version": "0" },
    properties: {
      provisioningState: "Succeeded",
      flushConnection: false,
      securityRules: structuredClone(rules),
    },
  });
  live(fake, subnet).properties.networkSecurityGroup = { id: nsg };
  const credential = {
    getToken: () =>
      Promise.resolve({
        token: "offline",
        expiresOnTimestamp: Date.now() + 60000,
      }),
  };
  const budget = sharedReadBudget(db);
  const read = azureRead(credential, budget, fake.transport);
  const arm = deploymentArm(credential, budget, fake.transport);
  const repository = terraformGitFixture();
  return {
    fake,
    ...repository,
    terraform: terraformGithubJobs(db, tenantId, repository.git, arm),
    drift: driftJobs(
      db,
      tenantId,
      azureEnvironmentAccess(tenantId, read),
      read,
      arm,
      [],
      repository.git,
    ),
  };
}

function live(fake: ReturnType<typeof driftFixture>, id: string) {
  const resource = fake.resources.get(id);
  if (!resource) throw new Error("Missing Azure fixture " + id);
  return resource;
}

// The repository pipeline applies a merged Data contract.
function apply(fake: ReturnType<typeof driftFixture>, bytes: string) {
  const target = (JSON.parse(bytes) as Contract).nsgs[nsg];
  if (!target) throw new Error("Missing NSG in the Data contract");
  const resource = live(fake, nsg);
  resource.tags = { ...target.tags };
  resource.location = target.location;
  resource.properties.flushConnection = target.flushConnection;
  resource.properties.securityRules = structuredClone(target.securityRules);
}

async function nextPoll() {
  await sql`update drift_check set polled_through=now()-interval '6 minutes' where environment_id=${envId}`.execute(
    db,
  );
  await sql`update terraform_contract_check set checked_at=now()-interval '6 minutes',
    attempted_at=now()-interval '6 minutes' where environment_id=${envId}`.execute(
    db,
  );
}

async function report(cookies: Cookies) {
  const response = await app.inject({
    url: "/api/deployments/drift",
    cookies,
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<DriftReport>();
}

function overwrite(cookies: Cookies, reviewed: string) {
  return app.inject({
    method: "POST",
    url: "/api/deployments/drift/terraform-overwrite",
    headers: { origin },
    cookies,
    payload: { environmentId: envId, root: ".", reviewed },
  });
}

async function deployment() {
  return (
    await sql<{
      status: string;
      error: string | null;
    }>`select status,error from arm_deployment where environment_id=${envId} order by version desc limit 1`.execute(
      db,
    )
  ).rows[0];
}

async function audit(action: string) {
  return (
    await sql<{
      subject: string;
      result: string;
      actorId: string;
    }>`select subject,result,"actorId" from audit_entry where action=${action} order by id`.execute(
      db,
    )
  ).rows;
}

// Deploy one Version through a merged and observed Terraform pull request.
async function deployed() {
  const scenario = await terraformEnvironment();
  const { git, pulls, revisions, fake, terraform } = scenario;
  const owner = await session(randomUUID());
  await allowCommit(owner);
  const draft = await edit(owner, "tf-drift", "Terraform drift", "create");
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(1);
  const bytes = git.publish.mock.calls[0]?.[1].files.get(path);
  if (!bytes) throw new Error("Missing published Data contract");
  const first = pulls.get(1);
  if (!first) throw new Error("Missing Deployment pull request");
  first.state = "merged";
  apply(fake, bytes);
  revisions.set("main", new Map([[path, bytes]]));
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(await deployment()).toMatchObject({ status: "deployed" });
  return { ...scenario, owner, bytes };
}

it("finds a hand edit and Azure Drift in a Terraform root and restores both through one pull request", async () => {
  const {
    fake,
    git,
    pulls,
    revisions,
    commits,
    terraform,
    drift,
    owner,
    bytes,
  } = await deployed();
  const contract = JSON.parse(bytes) as Contract;
  expect(contract.revision).toBe("v1-step0");

  // An unchanged repository and Azure produce no finding and no audit entry.
  expect(await drift.due()).toContainEqual({ id: envId, tenant_id: tenantId });
  await drift.observe(tenantId, envId);
  expect(await drift.due()).toEqual([]);
  const clean = await report(owner);
  expect(clean.resources).toEqual([]);
  expect(clean.terraform).toEqual([
    expect.objectContaining({
      path,
      root: ".",
      revision: "v1-step0",
      handEdit: null,
      resources: [],
      canOverwrite: false,
      unavailable: false,
      overwrite: null,
    }),
  ]);
  expect(clean.terraform?.[0]?.writtenAt).not.toBeNull();
  expect(await audit("contractDrift")).toEqual([]);
  expect(await audit("resourceDrift")).toEqual([]);

  // Someone adds a rule to the Data contract on the base branch and the pipeline applies it.
  const extra = {
    name: "hand-allow-rdp",
    properties: {
      priority: 3000,
      direction: "Inbound",
      access: "Allow",
      protocol: "Tcp",
      sourcePortRange: "*",
      sourceAddressPrefix: "203.0.113.0/24",
      destinationAddressPrefix: "*",
      destinationPortRange: "3389",
    },
  };
  const edited = structuredClone(contract);
  const entry = edited.nsgs[nsg];
  if (!entry) throw new Error("Missing NSG entry");
  entry.securityRules = [extra, ...entry.securityRules];
  const handBytes = JSON.stringify(edited, null, 2) + "\n";
  revisions.set("main", new Map([[path, handBytes]]));
  commits.set(path, {
    sha: "a".repeat(40),
    author: "j.doe",
    committedAt: "2026-11-30T08:00:00Z",
  });
  apply(fake, handBytes);
  fake.changes(nsg);
  await nextPoll();
  await drift.observe(tenantId, envId);
  const found = await report(owner);
  expect(found.resources).toEqual([
    expect.objectContaining({
      resourceId: nsg,
      differences: [
        expect.objectContaining({
          field: "securityRules/hand-allow-rdp",
          deployed: "null",
        }),
      ],
    }),
  ]);
  const root = found.terraform?.[0];
  expect(root).toMatchObject({
    path,
    handEdit: {
      commit: "a".repeat(40),
      author: "j.doe",
      missing: false,
      resources: [nsg],
    },
    resources: [nsg],
    zones: [zone.name],
    canOverwrite: true,
  });
  if (!root?.handEdit?.committedAt) throw new Error("Missing Terraform root");
  expect(new Date(root.handEdit.committedAt).toISOString()).toBe(
    "2026-11-30T08:00:00.000Z",
  );
  expect(await audit("contractDrift")).toEqual([
    expect.objectContaining({ subject: path, result: "detected" }),
  ]);
  // A repeated poll of the same edit keeps the finding without a new audit entry.
  await nextPoll();
  await drift.observe(tenantId, envId);
  expect((await report(owner)).terraform?.[0]?.reviewed).toBe(root.reviewed);
  expect(await audit("contractDrift")).toHaveLength(1);

  // Overwrite needs the editor Role in the Zone and fresh findings, but no Approval.
  const editor = randomUUID();
  const cookies = await session(editor, false);
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${"zone:" + zone.id},'user',${editor},'viewer','test')`.execute(
    db,
  );
  expect((await report(cookies)).terraform?.[0]).toMatchObject({
    canOverwrite: false,
    reviewed: root.reviewed,
  });
  expect((await overwrite(cookies, root.reviewed)).statusCode).toBe(403);
  await sql`update scope_assignment set role='editor' where principal_id=${editor}`.execute(
    db,
  );
  expect((await report(cookies)).terraform?.[0]?.canOverwrite).toBe(true);
  expect((await overwrite(cookies, "0".repeat(64))).statusCode).toBe(409);
  expect((await overwrite(cookies, root.reviewed)).statusCode).toBe(202);
  expect((await overwrite(cookies, root.reviewed)).statusCode).toBe(409);
  expect(await audit("overwriteDrift")).toEqual([
    expect.objectContaining({ result: "HTTP 403", actorId: editor }),
    expect.objectContaining({ result: "HTTP 409", actorId: editor }),
    { subject: path, result: "queued", actorId: editor },
    expect.objectContaining({ result: "HTTP 409", actorId: editor }),
  ]);
  expect((await report(cookies)).terraform?.[0]?.overwrite).toMatchObject({
    status: "queued",
    actor: "Editor " + editor,
  });

  // The worker opens exactly one pull request: the written contract with a new revision.
  expect(await terraform.due()).toContainEqual({
    id: envId,
    tenant_id: tenantId,
  });
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(2);
  expect(git.publish).toHaveBeenCalledTimes(2);
  const change = git.publish.mock.calls[1]?.[1];
  expect(change?.branch).toBe("nsgfw/" + envId + "/v1/overwrite-1");
  expect([...(change?.files.keys() ?? [])]).toEqual([path]);
  const restored = change?.files.get(path);
  expect(restored).toBe(
    bytes.replace('"revision": "v1-step0"', '"revision": "v1-step1"'),
  );
  if (!restored) throw new Error("Missing Overwrite contract");
  expect(git.mergeWhenAllowed).toHaveBeenLastCalledWith(
    expect.anything(),
    2,
    "head-2",
    expect.any(Function),
  );
  expect((await report(cookies)).terraform?.[0]?.overwrite).toMatchObject({
    status: "open",
    number: 2,
  });
  expect(await deployment()).toMatchObject({ status: "deployed" });

  // The pipeline applies the merged pull request and Azure shows the Deployed state again.
  const pull = pulls.get(2);
  if (!pull) throw new Error("Missing Overwrite pull request");
  pull.state = "merged";
  revisions.set("main", new Map([[path, restored]]));
  apply(fake, restored);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  const detail = await app.inject({
    url: "/api/deployments/" + envId + "/1",
    cookies: owner,
  });
  expect(detail.json()).toMatchObject({
    status: "deployed",
    terraformPullRequests: [
      { number: 1, status: "observed" },
      { number: 2, status: "observed" },
    ],
  });
  await drift.observe(tenantId, envId);
  // Without findings, only readers of the Environment see the root module.
  expect((await report(cookies)).terraform).toBeUndefined();
  const resolved = await report(owner);
  expect(resolved.resources).toEqual([]);
  expect(resolved.terraform?.[0]).toMatchObject({
    revision: "v1-step1",
    handEdit: null,
    resources: [],
    canOverwrite: false,
    overwrite: { status: "observed", number: 2 },
  });
  expect((await audit("contractDrift")).map((row) => row.result)).toEqual([
    "detected",
    "cleared",
  ]);
  expect(pulls.size).toBe(2);
  expect(fake.writes).toEqual([]);
}, 60_000);

it("withholds an Overwrite pull request when Azure shows unreviewed Drift and in Recovery mode", async () => {
  const { fake, pulls, revisions, commits, terraform, drift, owner, bytes } =
    await deployed();
  await drift.observe(tenantId, envId);

  // A deleted Data contract file is a hand edit of every resource in it.
  revisions.set("main", new Map());
  commits.set(path, {
    sha: "b".repeat(40),
    author: "j.doe",
    committedAt: "2026-11-30T09:00:00Z",
  });
  await nextPoll();
  await drift.observe(tenantId, envId);
  expect((await report(owner)).terraform?.[0]).toMatchObject({
    handEdit: { missing: true, resources: [nsg, subnet] },
    resources: [nsg, subnet],
    canOverwrite: true,
  });

  // The file comes back with an edit of the NSG entry only.
  const edited = JSON.parse(bytes) as Contract;
  const entry = edited.nsgs[nsg];
  if (!entry) throw new Error("Missing NSG entry");
  entry.flushConnection = true;
  revisions.set(
    "main",
    new Map([[path, JSON.stringify(edited, null, 2) + "\n"]]),
  );
  await nextPoll();
  await drift.observe(tenantId, envId);
  const root = (await report(owner)).terraform?.[0];
  expect(root).toMatchObject({
    handEdit: { missing: false, resources: [nsg] },
    resources: [nsg],
    canOverwrite: true,
  });
  if (!root) throw new Error("Missing Terraform root");
  expect((await audit("contractDrift")).map((row) => row.result)).toEqual([
    "detected",
    "detected",
  ]);
  expect((await overwrite(owner, root.reviewed)).statusCode).toBe(202);

  // Azure changes outside the reviewed findings before the pull request opens.
  live(fake, subnet).properties.networkSecurityGroup = null;
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(1);
  expect((await report(owner)).terraform?.[0]?.overwrite).toMatchObject({
    status: "closed",
    number: null,
    error: "Drift outside the reviewed Overwrite: " + subnet,
  });
  expect(await deployment()).toMatchObject({ status: "deployed", error: null });

  await sql`update instance_recovery set since=now(), reason='restore drill'`.execute(
    db,
  );
  expect((await report(owner)).terraform?.[0]?.canOverwrite).toBe(false);
  expect((await overwrite(owner, root.reviewed)).statusCode).toBe(409);
  expect(fake.writes).toEqual([]);
}, 60_000);
