import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { azureEnvironmentAccess, azureRead, deploymentArm } from "@nsgfw/azure";
import { sharedReadBudget } from "@nsgfw/db";
import { armSecurityRules, createTranslationSnapshot } from "@nsgfw/engine";
import {
  azureDevOps,
  UnverifiableRevision,
  type RepositoryWriter,
} from "@nsgfw/git";
import type { DriftReport } from "@nsgfw/model/deployments";
import { driftFixture } from "../../../packages/azure/test/drift-fixture.js";
import { driftJobs } from "../src/drift-worker.js";
import { terraformGithubJobs } from "../src/terraform-github.js";
import { azureDevOpsFake } from "./azure-devops-fake.js";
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

async function terraformEnvironment(provider = "GitHub") {
  const devops = azureDevOpsFake();
  if (provider === "AzureDevOps")
    await sql`update instance_commit_policy set azure_devops_enabled=true`.execute(
      db,
    );
  await db
    .updateTable("environment")
    .set({
      deployment_mode: "Terraform",
      terraform_bootstrapped: true,
      terraform_bootstrap_state: JSON.stringify({
        completed: [subscriptionId],
      }),
      terraform_settings: JSON.stringify({
        ...(provider === "AzureDevOps"
          ? devops.settings
          : { owner: "test", name: "terraform", baseBranch: "main" }),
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
  const git =
    provider === "AzureDevOps"
      ? azureDevOps({ credential: devops.credential, fetch: devops.fetch })
      : repository.git;
  return {
    fake,
    devops,
    ...repository,
    terraform: terraformGithubJobs(db, tenantId, git, arm),
    drift: driftJobs(
      db,
      tenantId,
      azureEnvironmentAccess(tenantId, read),
      read,
      arm,
      [],
      git,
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

type Deployed = Awaited<ReturnType<typeof deployed>>;

// Someone edits the Data contract on the base branch; nothing applies it to Azure.
function handEdit(
  scenario: Deployed,
  change: (contract: Contract) => void,
  sha = "c",
) {
  const contract = JSON.parse(scenario.bytes) as Contract;
  change(contract);
  const bytes = JSON.stringify(contract, null, 2) + "\n";
  scenario.revisions.set("main", new Map([[path, bytes]]));
  scenario.commits.set(path, {
    sha: sha.repeat(40),
    author: "j.doe",
    committedAt: "2026-11-30T10:00:00Z",
  });
  return bytes;
}

function nsgEntry(contract: Contract) {
  const entry = contract.nsgs[nsg];
  if (!entry) throw new Error("Missing NSG entry");
  return entry;
}

async function rootOf(cookies: Cookies) {
  const root = (await report(cookies)).terraform?.[0];
  if (!root) throw new Error("Missing Terraform root");
  return root;
}

// A reviewed hand edit of the Zone's NSG, ready for an Overwrite request.
async function editedRoot(scenario: Deployed) {
  await scenario.drift.observe(tenantId, envId);
  handEdit(scenario, (contract) => {
    nsgEntry(contract).flushConnection = true;
  });
  await nextPoll();
  await scenario.drift.observe(tenantId, envId);
  return rootOf(scenario.owner);
}

const automatic = (version: number) =>
  sql`update version_commit set actor_id='tool:fixture' where number=${version}`.execute(
    db,
  );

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
      deploymentMode: "Terraform",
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
  // Zone readers see the finding, but not the repository metadata.
  expect((await report(cookies)).terraform?.[0]).toMatchObject({
    canOverwrite: false,
    reviewed: root.reviewed,
    handEdit: { commit: null, author: null, resources: [nsg] },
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
    actor: null,
  });
  expect((await report(owner)).terraform?.[0]?.overwrite).toMatchObject({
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
    number: null,
    url: null,
  });
  expect((await report(owner)).terraform?.[0]?.overwrite).toMatchObject({
    status: "open",
    number: 2,
    url: "https://github.com/test/terraform/pull/2",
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

it("restores a hand edit that the pipeline never applied to Azure", async () => {
  const scenario = await deployed();
  const { fake, git, pulls, revisions, terraform, drift, owner } = scenario;
  const root = await editedRoot(scenario);
  expect((await report(owner)).resources).toEqual([]);
  expect(root).toMatchObject({
    handEdit: { missing: false, resources: [nsg] },
    resources: [nsg],
    canOverwrite: true,
  });
  expect((await overwrite(owner, root.reviewed)).statusCode).toBe(202);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(2);
  const restored = git.publish.mock.calls[1]?.[1].files.get(path);
  const pull = pulls.get(2);
  if (!restored || !pull) throw new Error("Missing Overwrite pull request");
  pull.state = "merged";
  revisions.set("main", new Map([[path, restored]]));
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect((await rootOf(owner)).overwrite).toMatchObject({
    status: "observed",
    number: 2,
    error: null,
  });
  await drift.observe(tenantId, envId);
  expect(await rootOf(owner)).toMatchObject({
    revision: "v1-step1",
    handEdit: null,
    resources: [],
  });
  expect((await audit("contractDrift")).map((row) => row.result)).toEqual([
    "detected",
    "cleared",
  ]);
  expect(fake.writes).toEqual([]);
}, 60_000);

it("keeps the findings and reports the comparison unavailable while the repository cannot be read", async () => {
  const scenario = await deployed();
  const { git, drift, owner } = scenario;
  const root = await editedRoot(scenario);
  expect(root).toMatchObject({
    unavailable: false,
    canOverwrite: true,
    handEdit: { commit: "c".repeat(40) },
  });
  const unchanged = {
    reviewed: root.reviewed,
    handEdit: root.handEdit,
    resources: [nsg],
    checkedAt: root.checkedAt,
  };

  // GitHub rate-limits the file read.
  git.readFile.mockRejectedValueOnce(new Error("GitHub request failed (403)"));
  await nextPoll();
  await drift.observe(tenantId, envId);
  expect(await rootOf(owner)).toMatchObject({
    ...unchanged,
    unavailable: true,
    canOverwrite: false,
  });
  expect((await overwrite(owner, root.reviewed)).statusCode).toBe(409);

  // The base branch is gone.
  const branch = vi.fn<NonNullable<RepositoryWriter["baseRevision"]>>(() =>
    Promise.reject(new Error("GitHub request failed (404)")),
  );
  Object.assign(git, { baseRevision: branch });
  await nextPoll();
  await drift.observe(tenantId, envId);
  expect(branch).toHaveBeenCalled();
  expect(await rootOf(owner)).toMatchObject({
    ...unchanged,
    unavailable: true,
  });

  branch.mockImplementation((repository) =>
    Promise.resolve(repository.baseBranch),
  );
  await nextPoll();
  await drift.observe(tenantId, envId);
  expect(await rootOf(owner)).toMatchObject({
    reviewed: root.reviewed,
    unavailable: false,
    canOverwrite: true,
  });
  expect((await audit("contractDrift")).map((row) => row.result)).toEqual([
    "detected",
  ]);
}, 60_000);

it("keeps the Overwrite pull request open while an automatic Version waits in the batch window", async () => {
  const scenario = await deployed();
  const { pulls, terraform, owner } = scenario;
  await automatic(1);
  const root = await editedRoot(scenario);
  expect((await overwrite(owner, root.reviewed)).statusCode).toBe(202);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.get(2)?.state).toBe("open");

  const draft = await edit(owner, "tf-batch", "Batched opening", "create", {
    action: "allow",
  });
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  await automatic(2);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.get(2)?.state).toBe("open");
  expect(pulls.size).toBe(2);
  expect((await rootOf(owner)).overwrite).toMatchObject({
    status: "open",
    number: 2,
    error: null,
  });

  // Once the window ends, the newer Version supersedes the Overwrite.
  await sql`update terraform_stage set opened_at=clock_timestamp()-interval '31 minutes'
    where environment_id=${envId} and version=1`.execute(db);
  await terraform.deploy(tenantId, envId);
  expect(pulls.get(2)?.state).toBe("closed");
  expect((await rootOf(owner)).overwrite).toMatchObject({
    status: "closed",
    error: "A newer Deployment superseded the Overwrite pull request.",
  });
}, 60_000);

it("names why a queued Overwrite cannot open its pull request", async () => {
  const scenario = await deployed();
  const { pulls, terraform, owner } = scenario;
  const { reviewed } = await editedRoot(scenario);

  // The Deployment of the same Version continues before the worker takes the request.
  expect((await overwrite(owner, reviewed)).statusCode).toBe(202);
  await sql`update arm_deployment set status='running' where environment_id=${envId} and version=1`.execute(
    db,
  );
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(1);
  expect((await rootOf(owner)).overwrite).toMatchObject({
    status: "failed",
    error:
      "The Deployment of this Version resumed before the Overwrite pull request opened.",
  });
  await terraform.deploy(tenantId, envId);
  expect(await deployment()).toMatchObject({ status: "deployed" });

  // A newer Version outside any batch window supersedes the request.
  expect((await overwrite(owner, reviewed)).statusCode).toBe(202);
  const draft = await edit(owner, "tf-newer", "Newer opening", "create", {
    action: "allow",
  });
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(1);
  expect((await rootOf(owner)).overwrite).toMatchObject({
    status: "failed",
    error: "A newer Deployment superseded the Overwrite pull request.",
  });
}, 60_000);

it("rejects an Overwrite when the Data contract changed after the review", async () => {
  const scenario = await deployed();
  const { pulls, terraform, owner } = scenario;
  const root = await editedRoot(scenario);
  expect((await overwrite(owner, root.reviewed)).statusCode).toBe(202);
  // A second hand edit lands before the worker opens the pull request.
  handEdit(
    scenario,
    (contract) => {
      nsgEntry(contract).flushConnection = true;
      nsgEntry(contract).location = "northeurope";
    },
    "d",
  );
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(1);
  expect((await rootOf(owner)).overwrite).toMatchObject({
    status: "closed",
    number: null,
    error: "The Data contract changed after the review: " + path,
  });
}, 60_000);

it("rejects an Overwrite when the Azure Drift changed after the review", async () => {
  const { fake, pulls, terraform, drift, owner } = await deployed();
  await drift.observe(tenantId, envId);
  const extra = {
    name: "portal-allow-rdp",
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
  const resource = live(fake, nsg);
  resource.properties.securityRules = [
    extra,
    ...(resource.properties.securityRules as unknown[]),
  ];
  fake.changes(nsg);
  await nextPoll();
  await drift.observe(tenantId, envId);
  const root = await rootOf(owner);
  expect(root).toMatchObject({
    resources: [nsg],
    handEdit: null,
    canOverwrite: true,
  });
  expect((await overwrite(owner, root.reviewed)).statusCode).toBe(202);
  // Someone widens the rule in Azure before the worker opens the pull request.
  extra.properties.destinationPortRange = "3389-3390";
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(1);
  expect((await rootOf(owner)).overwrite).toMatchObject({
    status: "closed",
    number: null,
    error: "Azure changed after the review: " + nsg,
  });
  expect(fake.writes).toEqual([]);
}, 60_000);

it("closes an Overwrite pull request with a foreign head and fails a merge nsgfw did not write", async () => {
  const scenario = await deployed();
  const { git, pulls, revisions, terraform, owner } = scenario;
  const { reviewed } = await editedRoot(scenario);
  const opened = async () => {
    expect((await overwrite(owner, reviewed)).statusCode).toBe(202);
    await terraform.deploy(tenantId, envId);
    await terraform.deploy(tenantId, envId);
    const pull = pulls.get(pulls.size);
    if (pull?.state !== "open")
      throw new Error("Missing Overwrite pull request");
    return pull;
  };
  const foreignHead =
    "The Overwrite pull request holds commits nsgfw did not write.";

  // Someone pushes to the open Overwrite branch.
  const pushed = await opened();
  pushed.headSha = "foreign-head";
  const merges = git.mergeWhenAllowed.mock.calls.length;
  await terraform.deploy(tenantId, envId);
  expect(git.mergeWhenAllowed).toHaveBeenCalledTimes(merges);
  expect(git.cancelAutoMerge).toHaveBeenCalledWith(
    expect.anything(),
    pushed.number,
  );
  expect(pushed.state).toBe("closed");
  expect((await rootOf(owner)).overwrite).toMatchObject({
    status: "closed",
    number: pushed.number,
    error: foreignHead,
  });

  // The pull request merges with a head nsgfw did not write.
  const merged = await opened();
  merged.state = "merged";
  merged.headSha = "foreign-merge";
  await terraform.deploy(tenantId, envId);
  expect((await rootOf(owner)).overwrite).toMatchObject({
    status: "failed",
    number: merged.number,
    error: foreignHead,
  });
  const receipt = await sql<{ status: string; head: string }>`
    select status,pull->>'headSha' head from terraform_stage
    where environment_id=${envId} and (pull->>'number')::int=${merged.number}`.execute(
    db,
  );
  expect(receipt.rows).toEqual([
    { status: "closed", head: "head-" + String(merged.number) },
  ]);

  // The merge commit carries other contract bytes than nsgfw wrote.
  const altered = await opened();
  altered.state = "merged";
  revisions.set(altered.mergeSha ?? "", new Map([[path, "{}\n"]]));
  await terraform.deploy(tenantId, envId);
  expect((await rootOf(owner)).overwrite).toMatchObject({
    status: "failed",
    number: altered.number,
    error:
      "The merged Overwrite pull request holds changes nsgfw did not write.",
  });

  // The merge commit also changes a file outside the Overwrite.
  const widened = await opened();
  widened.state = "merged";
  const written = revisions.get(widened.mergeSha ?? "");
  if (!written) throw new Error("Missing Overwrite merge revision");
  revisions.set(
    widened.mergeSha ?? "",
    new Map([...written, ["extra.tf", "resource {}\n"]]),
  );
  await terraform.deploy(tenantId, envId);
  expect(git.changedFiles).toHaveBeenCalledWith(
    expect.anything(),
    widened.mergeSha,
  );
  expect((await rootOf(owner)).overwrite).toMatchObject({
    status: "failed",
    number: widened.number,
    error:
      "The merged Overwrite pull request holds changes nsgfw did not write.",
  });

  // The provider cannot list what the merge commit changed.
  const unlisted = await opened();
  unlisted.state = "merged";
  git.changedFiles.mockRejectedValueOnce(
    new UnverifiableRevision("Repository file listing is incomplete"),
  );
  await terraform.deploy(tenantId, envId);
  expect((await rootOf(owner)).overwrite).toMatchObject({
    status: "failed",
    number: unlisted.number,
    error:
      "The merged Overwrite pull request could not be verified: Repository file listing is incomplete",
  });

  // The provider reports the merge without its commit.
  const uncommitted = await opened();
  uncommitted.state = "merged";
  delete uncommitted.mergeSha;
  await terraform.deploy(tenantId, envId);
  expect((await rootOf(owner)).overwrite).toMatchObject({
    status: "failed",
    number: uncommitted.number,
    error: "The merged Overwrite pull request has no merge commit.",
  });
  expect(await deployment()).toMatchObject({ status: "deployed", error: null });
}, 60_000);

it("names the Azure DevOps author of a hand edit and fails an Overwrite whose merge commit changes files outside it", async () => {
  const { fake, devops, terraform, drift } =
    await terraformEnvironment("AzureDevOps");
  const owner = await session(randomUUID());
  await allowCommit(owner);
  const draft = await edit(owner, "tf-drift", "Terraform drift", "create");
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  const completed = async (number: number) => {
    for (
      let run = 0;
      run < 5 && devops.pulls.get(number)?.status !== "completed";
      run++
    )
      await terraform.deploy(tenantId, envId);
    const pull = devops.pulls.get(number);
    const merge = pull?.lastMergeCommit?.commitId;
    if (!pull || !merge) throw new Error("Missing completed pull request");
    return { pull, merge };
  };
  const step = await completed(1);
  const bytes = devops.file(step.merge, path);
  if (!bytes) throw new Error("Missing merged Data contract");
  apply(fake, bytes);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(await deployment()).toMatchObject({ status: "deployed" });

  const tree = (commit: string) =>
    new Map(
      devops.files(commit).map((file) => [
        file,
        {
          mode: "100644",
          objectId: devops.blob(devops.file(commit, file) ?? ""),
        },
      ]),
    );
  await drift.observe(tenantId, envId);
  const contract = JSON.parse(bytes) as Contract;
  nsgEntry(contract).flushConnection = true;
  const edited = tree(step.merge);
  edited.set(path, {
    mode: "100644",
    objectId: devops.blob(JSON.stringify(contract, null, 2) + "\n"),
  });
  const handEdit = devops.commit(edited, [step.merge], "Hand edit", "J. Doe");
  devops.refs.set("refs/heads/main", handEdit);
  await nextPoll();
  await drift.observe(tenantId, envId);
  const root = await rootOf(owner);
  expect(root.handEdit).toMatchObject({
    commit: handEdit,
    author: "J. Doe",
    resources: [nsg],
  });

  expect((await overwrite(owner, root.reviewed)).statusCode).toBe(202);
  const restore = await completed(2);
  expect(devops.files(restore.merge)).toEqual(["README.md", path]);
  const tampered = tree(restore.merge);
  tampered.set("extra.tf", {
    mode: "100644",
    objectId: devops.blob("resource {}\n"),
  });
  const merge = devops.commit(tampered, [handEdit], "Merged PR 2");
  devops.refs.set("refs/heads/main", merge);
  restore.pull.lastMergeCommit = { commitId: merge };
  await terraform.deploy(tenantId, envId);
  expect((await rootOf(owner)).overwrite).toMatchObject({
    status: "failed",
    number: 2,
    error:
      "The merged Overwrite pull request holds changes nsgfw did not write.",
  });
  expect(await deployment()).toMatchObject({ status: "deployed", error: null });
}, 60_000);

it("keeps repository metadata and resources outside every Zone at the Environment", async () => {
  const scenario = await deployed();
  const { pulls, terraform, drift, owner } = scenario;
  await drift.observe(tenantId, envId);
  const viewerId = randomUUID();
  const editorId = randomUUID();
  const viewer = await session(viewerId, false);
  const editor = await session(editorId, false);
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${"zone:" + zone.id},'user',${viewerId},'viewer','test'),
      (${tenantId},${"zone:" + zone.id},'user',${editorId},'editor','test')`.execute(
    db,
  );

  // A hand edit adds an NSG that belongs to no current Zone.
  const foreign = nsg.replace(/[^/]+$/, "foreign-nsg");
  handEdit(scenario, (contract) => {
    nsgEntry(contract).flushConnection = true;
    contract.nsgs[foreign] = structuredClone(nsgEntry(contract));
  });
  await nextPoll();
  await drift.observe(tenantId, envId);
  const root = await rootOf(owner);
  expect(root).toMatchObject({
    resources: [foreign, nsg].sort(),
    zones: [zone.name],
    canOverwrite: true,
  });
  expect((await report(viewer)).terraform).toBeUndefined();
  expect((await report(editor)).terraform).toBeUndefined();
  expect((await overwrite(editor, root.reviewed)).statusCode).toBe(404);
  expect((await overwrite(owner, root.reviewed)).statusCode).toBe(202);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.get(2)?.state).toBe("open");

  // The foreign NSG leaves the file; the Zone's own edit stays.
  handEdit(
    scenario,
    (contract) => {
      nsgEntry(contract).flushConnection = true;
    },
    "f",
  );
  await nextPoll();
  await drift.observe(tenantId, envId);
  expect((await report(viewer)).terraform?.[0]).toMatchObject({
    resources: [nsg],
    canOverwrite: false,
    handEdit: { commit: null, author: null },
    overwrite: {
      status: "open",
      actor: null,
      number: null,
      url: null,
      error: null,
    },
  });
  const full = await rootOf(owner);
  expect(full).toMatchObject({
    handEdit: { commit: "f".repeat(40), author: "j.doe" },
    overwrite: { status: "open", number: 2 },
  });
  expect(full.overwrite?.actor).toMatch(/^Editor /);
}, 60_000);
