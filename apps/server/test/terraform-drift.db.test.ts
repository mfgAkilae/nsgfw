import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { azureEnvironmentAccess, azureRead, deploymentArm } from "@nsgfw/azure";
import {
  checkRecovery,
  publishScheduledCommits,
  sharedReadBudget,
} from "@nsgfw/db";
import { armSecurityRules, createTranslationSnapshot } from "@nsgfw/engine";
import {
  azureDevOps,
  ForeignBranch,
  UnverifiableRevision,
  type PullRequest,
  type RepositoryWriter,
} from "@nsgfw/git";
import type {
  DeploymentDetail,
  DeploymentSummary,
  DriftReport,
  TerraformCommitRootView,
} from "@nsgfw/model/deployments";
import { driftFixture } from "../../../packages/azure/test/drift-fixture.js";
import { commitPrecheck } from "../src/deployment-precheck.js";
import { driftJobs } from "../src/drift-worker.js";
import { terraformGithubJobs } from "../src/terraform-github.js";
import { azureDevOpsFake, reviewerPolicy } from "./azure-devops-fake.js";
import { terraformGitFixture } from "./terraform-git-fixture.js";
import {
  allowCommit,
  app,
  base,
  db,
  edit,
  envId,
  inventory,
  options,
  origin,
  post,
  readyPreview,
  restartServer,
  session,
  subscriptionId,
  tenantId,
  workspace,
  zone,
  type Cookies,
} from "./publication-fixture.js";
import { recoveryProbe } from "../../../scripts/test-recovery-probe.ts";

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
    arm,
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

function terraformRoots(
  cookies: Cookies,
  draft: { setId: string; revision: number },
) {
  return app.inject({
    url:
      "/api/change-sets/" +
      draft.setId +
      "/previews/" +
      String(draft.revision) +
      "/terraform",
    cookies,
  });
}

// What the Commit dialog confirms for each open root module it touches.
async function confirmed<T extends { setId: string; revision: number }>(
  cookies: Cookies,
  draft: T,
) {
  const response = await terraformRoots(cookies, draft);
  expect(response.statusCode, response.body).toBe(200);
  return {
    ...draft,
    terraformConfirmations: response
      .json<TerraformCommitRootView[]>()
      .filter((root) => root.open)
      .map((root) => ({
        environmentId: root.environmentId,
        root: root.root,
        reviewed: root.reviewed ?? "",
      })),
  };
}

const automatic = (version: number) =>
  sql`update version_commit set actor_id='tool:fixture' where number=${version}`.execute(
    db,
  );

const assignRole = (principal: string, scope: string, role: string) =>
  sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${scope},'user',${principal},${role},'test')`.execute(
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
  // The worker records the outcome, and the history shows the Overwrite as its own row.
  expect(await audit("terraformOverwrite")).toEqual([
    { subject: path, result: "observed", actorId: "nsgfw" },
  ]);
  const history = (
    await app.inject({ url: "/api/deployments", cookies: owner })
  ).json<DeploymentSummary[]>();
  expect(history).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ version: 1, overwriteId: null }),
      expect.objectContaining({
        version: 1,
        overwriteId: expect.stringMatching(/^terraform\//) as unknown,
        status: "deployed",
        description: path,
        actor: "Editor " + editor,
        totalWrites: 1,
        confirmedWrites: 1,
      }),
    ]),
  );
  // A Zone reader sees the row without repository metadata.
  expect(
    (await app.inject({ url: "/api/deployments", cookies })).json<
      DeploymentSummary[]
    >(),
  ).toContainEqual(
    expect.objectContaining({
      overwriteId: expect.stringMatching(/^terraform\//) as unknown,
      actor: "",
      error: null,
    }),
  );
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
  expect(
    (await post(app, owner, await confirmed(owner, draft))).statusCode,
  ).toBe(201);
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
  expect(
    (await post(app, owner, await confirmed(owner, draft))).statusCode,
  ).toBe(201);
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
  expect(await audit("terraformOverwrite")).toEqual([
    { subject: path, result: "closed", actorId: "nsgfw" },
  ]);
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

it("closes an Overwrite whose branch someone changed before nsgfw stored its pull request, and fails one that merged that way", async () => {
  const scenario = await deployed();
  const { git, pulls, terraform, owner } = scenario;
  const { reviewed } = await editedRoot(scenario);
  const publish = git.publish.getMockImplementation();
  if (!publish) throw new Error("Missing Git fixture");
  const requested = async (error: (pull: PullRequest) => ForeignBranch) => {
    git.publish.mockImplementationOnce(async (repo, change) => {
      const pull = await publish(repo, change);
      const stored = pull && pulls.get(pull.number);
      if (!stored) throw new Error("Missing Overwrite pull request");
      throw error(stored);
    });
    expect((await overwrite(owner, reviewed)).statusCode).toBe(202);
    await terraform.deploy(tenantId, envId);
    await terraform.deploy(tenantId, envId);
    return (await rootOf(owner)).overwrite;
  };
  const foreignHead =
    "The Overwrite pull request holds commits nsgfw did not write.";
  const branch = "The deployment branch contains unexpected changes";

  expect(
    await requested((pull) => {
      pull.headSha = "foreign-head";
      return new ForeignBranch({ ...pull });
    }),
  ).toMatchObject({ status: "closed", number: 2, error: foreignHead });
  expect(pulls.get(2)?.state).toBe("closed");
  expect(git.cancelAutoMerge).toHaveBeenCalledWith(expect.anything(), 2);

  expect(
    await requested((pull) => {
      pull.headSha = "foreign-merge";
      pull.state = "merged";
      return new ForeignBranch({ ...pull });
    }),
  ).toMatchObject({ status: "failed", number: 3, error: foreignHead });

  expect(await requested(() => new ForeignBranch())).toMatchObject({
    status: "closed",
    number: null,
    error: branch,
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

it("asks the Commit to confirm a hand edit and Drift in a touched root module and lets the confirmed Drift through the stage pre-check", async () => {
  const scenario = await deployed();
  const { fake, git, pulls, terraform, drift, owner } = scenario;
  await drift.observe(tenantId, envId);
  // The base branch holds a hand edit, and the subnet of the root module points at another NSG.
  handEdit(scenario, (contract) => {
    nsgEntry(contract).flushConnection = true;
  });
  live(fake, subnet).properties.networkSecurityGroup = {
    id: nsg.replace(/[^/]+$/, "foreign-nsg"),
  };
  fake.changes(subnet);
  await nextPoll();
  await drift.observe(tenantId, envId);
  expect((await report(owner)).resources).toContainEqual(
    expect.objectContaining({ resourceId: subnet, kind: "subnet" }),
  );

  const draft = await edit(owner, "tf-confirm", "Confirmed opening", "create", {
    action: "allow",
  });
  const roots = await terraformRoots(owner, draft);
  expect(roots.statusCode, roots.body).toBe(200);
  expect(roots.json()).toEqual([
    {
      environmentId: envId,
      environmentName: expect.any(String) as unknown,
      root: ".",
      path,
      reviewed: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
      handEdit: true,
      drift: 1,
      open: true,
    },
  ]);
  // Only participants of the Change set read its root modules.
  expect(
    (await terraformRoots(await session(randomUUID()), draft)).statusCode,
  ).toBe(404);

  // Without a confirmation, or with one of older findings, no Version is created.
  const refused = await post(app, owner, draft);
  expect(refused.statusCode).toBe(409);
  expect(refused.json()).toEqual({ reason: "terraformConfirmationRequired" });
  expect(
    (
      await post(app, owner, {
        ...draft,
        terraformConfirmations: [
          { environmentId: envId, root: ".", reviewed: "0".repeat(64) },
        ],
      })
    ).statusCode,
  ).toBe(409);
  const accepted = await post(app, owner, await confirmed(owner, draft));
  expect(accepted.statusCode, accepted.body).toBe(201);
  expect(await audit("confirmTerraformRoot")).toEqual([
    expect.objectContaining({ subject: "V2 · " + path }),
  ]);

  // The stage pre-check accepts the confirmed subnet Drift, and the pull request restores the file.
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(2);
  expect(pulls.get(2)?.state).toBe("open");
  const restored = git.publish.mock.calls[1]?.[1].files.get(path);
  if (!restored) throw new Error("Missing Version 2 Data contract");
  expect(nsgEntry(JSON.parse(restored) as Contract).flushConnection).toBe(
    false,
  );
  expect(await deployment()).not.toMatchObject({ status: "failed" });
}, 60_000);

it("fails the stage on a hand edit pushed after the last Drift poll, and while the comparison is unavailable", async () => {
  const scenario = await deployed();
  const { git, pulls, terraform, drift, owner } = scenario;
  await drift.observe(tenantId, envId);
  const draft = await edit(owner, "tf-late", "Late opening", "create", {
    action: "allow",
  });
  expect((await terraformRoots(owner, draft)).json()).toEqual([
    expect.objectContaining({ handEdit: false, open: false }),
  ]);
  expect((await post(app, owner, draft)).statusCode).toBe(201);

  // The hand edit lands after the last poll; no poll runs before the stage.
  handEdit(scenario, (contract) => {
    nsgEntry(contract).flushConnection = true;
  });
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(1);
  expect(git.publish).toHaveBeenCalledTimes(2);
  expect(await deployment()).toMatchObject({
    status: "failed",
    error:
      "The Data contract file " +
      path +
      " holds a hand edit that the Commit did not confirm. A new Commit must confirm the hand edit.",
  });

  // A comparison the last poll could not make fails the stage as well.
  scenario.revisions.set("main", new Map([[path, scenario.bytes]]));
  await sql`update terraform_contract_check set unavailable=true where environment_id=${envId}`.execute(
    db,
  );
  const retry = await app.inject({
    method: "POST",
    url: "/api/deployments/" + envId + "/2/retry",
    headers: { origin },
    cookies: owner,
  });
  expect(retry.statusCode, retry.body).toBe(202);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(1);
  expect(await deployment()).toMatchObject({
    status: "failed",
    error:
      "The last comparison of the Data contract files was unavailable. A hand edit cannot be ruled out.",
  });

  // Once the comparison is back, the restored file lets the stage open its pull request.
  await sql`update terraform_contract_check set unavailable=false where environment_id=${envId}`.execute(
    db,
  );
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/deployments/" + envId + "/2/retry",
        headers: { origin },
        cookies: owner,
      })
    ).statusCode,
  ).toBe(202);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(2);
  expect(await deployment()).not.toMatchObject({ status: "failed" });
}, 120_000);

it.each(["poll", "stage"] as const)(
  "keeps a confirmed hand edit confirmed when reading its last commit fails once (%s)",
  async (failing) => {
    const scenario = await deployed();
    const { git, pulls, terraform, drift, owner } = scenario;
    await drift.observe(tenantId, envId);
    handEdit(scenario, (contract) => {
      nsgEntry(contract).flushConnection = true;
    });
    await nextPoll();
    const unavailable = () =>
      git.lastCommit.mockRejectedValueOnce(new Error("History unavailable"));
    if (failing === "poll") unavailable();
    await drift.observe(tenantId, envId);
    const draft = await edit(owner, "tf-history", "Opening", "create", {
      action: "allow",
    });
    const committed = await post(app, owner, await confirmed(owner, draft));
    expect(committed.statusCode, committed.body).toBe(201);
    if (failing === "stage") unavailable();
    await terraform.deploy(tenantId, envId);
    await terraform.deploy(tenantId, envId);
    expect(pulls.size).toBe(2);
    expect(await deployment()).not.toMatchObject({ status: "failed" });
  },
  60_000,
);

it("restores a hand edit nobody confirmed with an automatic Version and records that in the Audit log", async () => {
  const scenario = await deployed();
  const { pulls, terraform, drift, owner } = scenario;
  await drift.observe(tenantId, envId);
  const draft = await edit(owner, "tf-automatic", "Automatic", "create", {
    action: "allow",
  });
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  // The tool committed the Version; a hand edit lands before its stage.
  await automatic(2);
  handEdit(scenario, (contract) => {
    nsgEntry(contract).flushConnection = true;
  });
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(2);
  expect(await audit("restoreUnconfirmedHandEdit")).toEqual([
    { subject: "V2 · " + path, result: "restored", actorId: "nsgfw" },
  ]);
  // The merge gate reads the file again without a second entry.
  await terraform.deploy(tenantId, envId);
  expect(await audit("restoreUnconfirmedHandEdit")).toHaveLength(1);
}, 60_000);

// The real GitHub and Azure DevOps writers call
// beforeCreate before the branch write and again before the pull request
// (terraform-azure-devops.unit.test.ts expects two calls). The fixture calls it once.
it("records one restore entry per hand edit when the provider checks before the branch and before the pull request", async () => {
  const scenario = await deployed();
  const { git, pulls, terraform, drift, owner } = scenario;
  const fixturePublish = git.publish.getMockImplementation();
  if (!fixturePublish) throw new Error("Missing fixture publish");
  git.publish.mockImplementation((repo, change) =>
    fixturePublish(repo, {
      ...change,
      ...(change.beforeCreate && {
        beforeCreate: async () => {
          await change.beforeCreate?.(); // before git/refs (GitHub) or pushes (Azure DevOps)
          await change.beforeCreate?.(); // before pulls / pullrequests
        },
      }),
    }),
  );
  await drift.observe(tenantId, envId);
  const draft = await edit(owner, "tf-automatic-2", "Automatic", "create", {
    action: "allow",
  });
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  await automatic(2);
  handEdit(scenario, (contract) => {
    nsgEntry(contract).flushConnection = true;
  });
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(2);
  expect(await audit("restoreUnconfirmedHandEdit")).toEqual([
    { subject: "V2 · " + path, result: "restored", actorId: "nsgfw" },
  ]);
}, 60_000);

// The worker records the restore after the provider requests, in the step's
// transaction. A transient provider error after the pull request opened rolls
// the entry back; the next run finds that pull request without beforeCreate.
it("records the restore of a hand edit when the step transaction rolls back after the pull request opened", async () => {
  const scenario = await deployed();
  const { git, pulls, terraform, drift, owner } = scenario;
  await drift.observe(tenantId, envId);
  const draft = await edit(owner, "tf-automatic-3", "Automatic", "create", {
    action: "allow",
  });
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  await automatic(2);
  handEdit(scenario, (contract) => {
    nsgEntry(contract).flushConnection = true;
  });
  await terraform.deploy(tenantId, envId);
  git.pullRequest.mockRejectedValueOnce(
    new Error("GitHub request failed (502)"),
  );
  await terraform.deploy(tenantId, envId).catch(() => {});
  expect(pulls.size).toBe(2);
  expect(await audit("restoreUnconfirmedHandEdit")).toEqual([]);
  // The failed run keeps its lease until it expires.
  await sql`update arm_environment_lease set expires_at=now() where environment_id=${envId}`.execute(
    db,
  );
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(2);
  expect(await audit("restoreUnconfirmedHandEdit")).toEqual([
    { subject: "V2 · " + path, result: "restored", actorId: "nsgfw" },
  ]);
  await terraform.deploy(tenantId, envId);
  expect(await audit("restoreUnconfirmedHandEdit")).toHaveLength(1);
}, 60_000);

// GitHub stamps mergedAt when the person merged. A worker that was down
// longer than the apply timeout sees the merge only afterwards.
it("reads Azure before it ends a step whose merge the worker saw only after the apply timeout", async () => {
  const scenario = await terraformEnvironment();
  const { git, pulls, revisions, fake, terraform } = scenario;
  const owner = await session(randomUUID());
  await allowCommit(owner);
  const draft = await edit(owner, "tf-late", "Terraform late", "create");
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  const bytes = git.publish.mock.calls[0]?.[1].files.get(path);
  const pull = pulls.get(1);
  if (!bytes || !pull) throw new Error("Missing Deployment pull request");
  // Merged and applied three hours ago, while the worker was down.
  Object.assign(pull, {
    state: "merged",
    mergedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  });
  apply(fake, bytes);
  revisions.set("main", new Map([[path, bytes]]));
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(await deployment()).toMatchObject({ status: "deployed", error: null });
}, 60_000);

// The audit append lock (advisory 1314080582/65) is held
// to commit. It must not be held while the worker waits for GitHub or Azure DevOps,
// or every sign-in and mutation of the Instance waits for that request.
it("does not hold the global audit append lock across the provider's pull request request", async () => {
  const scenario = await deployed();
  const { git, pulls, terraform, drift, owner } = scenario;
  const fixturePublish = git.publish.getMockImplementation();
  if (!fixturePublish) throw new Error("Missing fixture publish");
  const heldDuringRequest: boolean[] = [];
  git.publish.mockImplementation((repo, change) =>
    fixturePublish(repo, {
      ...change,
      ...(change.beforeCreate && {
        beforeCreate: async () => {
          await change.beforeCreate?.();
          // The provider now sends its HTTP request. Look from another session.
          const { rows } = await sql<{ held: boolean }>`select exists(
            select from pg_locks where locktype='advisory' and classid=1314080582
            and objid=65 and granted) as held`.execute(db);
          heldDuringRequest.push(rows[0]?.held ?? false);
        },
      }),
    }),
  );
  await drift.observe(tenantId, envId);
  const draft = await edit(owner, "tf-automatic-3", "Automatic", "create", {
    action: "allow",
  });
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  await automatic(2);
  handEdit(scenario, (contract) => {
    nsgEntry(contract).flushConnection = true;
  });
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(2);
  expect(heldDuringRequest).toEqual([false]);
}, 60_000);

// After the provider opens the pull request, the same step reads it back
// (pullRequest) and may close it. The restore entry must not hold the audit
// append lock across these requests either.
it("does not hold the global audit append lock while the step reads back the pull request it opened", async () => {
  const scenario = await deployed();
  const { git, pulls, terraform, drift, owner } = scenario;
  const fixturePull = git.pullRequest.getMockImplementation();
  if (!fixturePull) throw new Error("Missing fixture pullRequest");
  const heldDuringRequest: boolean[] = [];
  git.pullRequest.mockImplementation(async (repo, number) => {
    // The provider now sends its HTTP request. Look from another session.
    const { rows } = await sql<{ held: boolean }>`select exists(
      select from pg_locks where locktype='advisory' and classid=1314080582
      and objid=65 and granted) as held`.execute(db);
    heldDuringRequest.push(rows[0]?.held ?? false);
    return fixturePull(repo, number);
  });
  await drift.observe(tenantId, envId);
  const draft = await edit(owner, "tf-automatic-4", "Automatic", "create", {
    action: "allow",
  });
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  await automatic(2);
  handEdit(scenario, (contract) => {
    nsgEntry(contract).flushConnection = true;
  });
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(2);
  expect(await audit("restoreUnconfirmedHandEdit")).toEqual([
    { subject: "V2 · " + path, result: "restored", actorId: "nsgfw" },
  ]);
  expect(heldDuringRequest.length).toBeGreaterThan(0);
  expect(heldDuringRequest.every((held) => !held)).toBe(true);
}, 60_000);

it("shows a Zone reader only that a root module has findings outside their Zones, in the Commit dialog and the Deployment history", async () => {
  const { fake, drift, owner } = await deployed();
  await drift.observe(tenantId, envId);
  live(fake, nsg).properties.flushConnection = true;
  fake.changes(nsg);
  await nextPoll();
  await drift.observe(tenantId, envId);
  const readerId = randomUUID();
  const reader = await session(readerId, false);
  await assignRole(readerId, "zone:" + zone.id, "editor");
  const draft = await edit(reader, "tf-zone", "Zone opening", "create", {
    action: "allow",
  });
  // The NSG of another Zone in the same root module shows Drift too.
  const peer = { ...zone, id: "peer", name: "Second" };
  peer.managedNsgId = zone.managedNsgId + "-b";
  peer.subnetId = zone.subnetId + "-b";
  const checkpoint = JSON.stringify({
    kind: "nsg",
    rules: [],
    location: "westeurope",
    tags: {},
    flushConnection: false,
  });
  await sql`insert into rule_base_value(kind,id,value,first_version) values('zone','peer',${JSON.stringify(peer)}::jsonb,1)`.execute(
    db,
  );
  await sql`insert into deployed_state(environment_id,kind,resource_id,value,arm_state)
    values(${envId},'nsg',${peer.managedNsgId},'{}',${checkpoint}::jsonb)`.execute(
    db,
  );
  await sql`insert into resource_drift(environment_id,kind,resource_id,baseline,differences,detected_at,checked_at,source)
    values(${envId},'nsg',${peer.managedNsgId.toLowerCase()},${checkpoint}::jsonb,
      ${JSON.stringify([{ field: "flushConnection", deployed: "false", azure: "true" }])}::jsonb,now(),now(),'poll')`.execute(
    db,
  );
  const roots = async () => {
    const response = await terraformRoots(reader, draft);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<TerraformCommitRootView[]>();
  };
  expect(await roots()).toEqual([
    expect.objectContaining({
      root: ".",
      path: null,
      handEdit: false,
      drift: 0,
      open: true,
      outsideZones: true,
      confirmationForbidden: true,
    }),
  ]);
  const root = await rootOf(owner);
  expect(root.zones).toEqual(expect.arrayContaining([zone.name, "Second"]));
  expect((await overwrite(owner, root.reviewed)).statusCode).toBe(202);
  const history = async () => {
    const response = await app.inject({
      url: "/api/deployments",
      cookies: reader,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response
      .json<DeploymentSummary[]>()
      .filter((row) => row.overwriteId?.startsWith("terraform/"));
  };
  expect(await history()).toEqual([]);

  // A reader of the Environment sees the findings and the Overwrite.
  await assignRole(readerId, "environment:" + envId, "viewer");
  expect(await roots()).toEqual([
    expect.objectContaining({
      path,
      drift: 2,
      open: true,
      confirmationForbidden: true,
    }),
  ]);
  expect(await history()).toEqual([
    expect.objectContaining({ description: path, status: "queued" }),
  ]);

  // The apply would overwrite the Drift in the other Zone: only an editor of
  // both Zones may confirm it.
  await assignRole(readerId, "zone:" + peer.id, "editor");
  expect((await roots())[0]).not.toHaveProperty("confirmationForbidden");
}, 60_000);

// An NSG outside every Zone in the same root module shows Drift.
async function outsideDrift() {
  const other = zone.managedNsgId + "-b";
  const checkpoint = JSON.stringify({
    kind: "nsg",
    rules: [],
    location: "westeurope",
    tags: {},
    flushConnection: false,
  });
  await sql`insert into deployed_state(environment_id,kind,resource_id,value,arm_state)
    select environment_id,kind,${other},jsonb_set(value::jsonb,'{managedNsgId}',to_jsonb(${other}::text)),${checkpoint}::jsonb
    from deployed_state where environment_id=${envId} and resource_id=${zone.managedNsgId}`.execute(
    db,
  );
  await sql`insert into resource_drift(environment_id,kind,resource_id,baseline,differences,detected_at,checked_at,source)
    values(${envId},'nsg',${other.toLowerCase()},${checkpoint}::jsonb,
      ${JSON.stringify([{ field: "flushConnection", deployed: "false", azure: "true" }])}::jsonb,now(),now(),'poll')`.execute(
    db,
  );
}

it("lets only an editor of the Environment confirm that the apply overwrites Drift outside every Zone", async () => {
  const { drift } = await deployed();
  await drift.observe(tenantId, envId);
  const editorId = randomUUID();
  const editor = await session(editorId, false);
  await assignRole(editorId, "zone:" + zone.id, "editor");
  await outsideDrift();
  const draft = await edit(editor, "tf-outside", "Zone opening", "create", {
    action: "allow",
  });
  expect((await terraformRoots(editor, draft)).json()).toEqual([
    expect.objectContaining({
      path: null,
      open: true,
      outsideZones: true,
      confirmationForbidden: true,
    }),
  ]);
  // Neither a Commit nor a schedule takes the confirmation of a Zone editor.
  const reviewed = await confirmed(editor, draft);
  for (const [url, payload] of [
    ["/api/versions", reviewed],
    [
      "/api/versions/schedule",
      {
        ...reviewed,
        schedule: { at: new Date(Date.now() + 3600000).toISOString() },
      },
    ],
  ] as const) {
    const refused = await app.inject({
      method: "POST",
      url,
      headers: { origin },
      cookies: editor,
      payload,
    });
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json()).toEqual({
      reason: "terraformConfirmationForbidden",
    });
  }
  expect(await audit("confirmTerraformRoot")).toEqual([]);

  await assignRole(editorId, "environment:" + envId, "editor");
  expect((await terraformRoots(editor, draft)).json()).toEqual([
    {
      environmentId: envId,
      environmentName: expect.any(String) as unknown,
      root: ".",
      path,
      reviewed: reviewed.terraformConfirmations[0]?.reviewed,
      handEdit: false,
      drift: 1,
      open: true,
    },
  ]);
  const accepted = await post(app, editor, reviewed);
  expect(accepted.statusCode, accepted.body).toBe(201);
  expect(await audit("confirmTerraformRoot")).toEqual([
    expect.objectContaining({ subject: "V2 · " + path }),
  ]);
}, 60_000);

it.each(["confirmed", "unknown"] as const)(
  "fails the stage when the Data contract file changed by hand after the Commit (%s at the Commit)",
  async (atCommit) => {
    const scenario = await deployed();
    const { pulls, terraform, drift, owner } = scenario;
    await drift.observe(tenantId, envId);
    if (atCommit === "confirmed") {
      handEdit(scenario, (contract) => {
        nsgEntry(contract).flushConnection = true;
      });
      await nextPoll();
      await drift.observe(tenantId, envId);
    }
    const draft = await edit(owner, "tf-edit", "Opening", "create", {
      action: "allow",
    });
    const committed = await post(app, owner, await confirmed(owner, draft));
    expect(committed.statusCode, committed.body).toBe(201);
    // Someone edits the file before the pull request opens.
    handEdit(
      scenario,
      (contract) => {
        nsgEntry(contract).location = "northeurope";
      },
      "d",
    );
    await nextPoll();
    await drift.observe(tenantId, envId);
    await terraform.deploy(tenantId, envId);
    await terraform.deploy(tenantId, envId);
    expect(pulls.size).toBe(1);
    expect(await deployment()).toEqual({
      status: "failed",
      error:
        "The Data contract file " +
        path +
        " holds a hand edit that the Commit did not confirm. A new Commit must confirm the hand edit.",
    });
  },
  60_000,
);

it("carries the confirmation into a scheduled Commit and fails the schedule, naming the root module, once the findings changed", async () => {
  const { fake, drift, owner } = await deployed();
  await drift.observe(tenantId, envId);
  const resource = live(fake, nsg);
  resource.properties.flushConnection = true;
  fake.changes(nsg);
  await nextPoll();
  await drift.observe(tenantId, envId);
  const later = () => new Date(Date.now() + 3600000).toISOString();
  const schedule = (payload: object) =>
    app.inject({
      method: "POST",
      url: "/api/versions/schedule",
      headers: { origin },
      cookies: owner,
      payload,
    });
  const run = async (setId: string) => {
    await sql`update scheduled_commit set due_at=clock_timestamp() where set_id=${setId}`.execute(
      db,
    );
    await publishScheduledCommits(db, { tenantId, paths: options.paths }, () =>
      Promise.resolve(null),
    );
  };

  // The schedule needs the confirmation and keeps it until the run.
  const first = await edit(owner, "tf-later", "Scheduled opening", "create", {
    action: "allow",
  });
  const unconfirmed = await schedule({ ...first, schedule: { at: later() } });
  expect(unconfirmed.statusCode).toBe(409);
  expect(unconfirmed.json()).toEqual({
    reason: "terraformConfirmationRequired",
  });
  const queued = await schedule({
    ...(await confirmed(owner, first)),
    schedule: { at: later() },
  });
  expect(queued.statusCode, queued.body).toBe(202);
  await run(first.setId);
  expect(
    (
      await sql<{
        number: number;
      }>`select number from version_commit where set_id=${first.setId}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ number: 2 }]);
  expect(await audit("confirmTerraformRoot")).toEqual([
    expect.objectContaining({ subject: "V2 · " + path }),
  ]);

  // Azure changes after the schedule: the run fails and names the root module.
  const second = await edit(owner, "tf-later-2", "Second opening", "create", {
    action: "allow",
  });
  expect(
    (
      await schedule({
        ...(await confirmed(owner, second)),
        schedule: { at: later() },
      })
    ).statusCode,
  ).toBe(202);
  resource.location = "northeurope";
  fake.changes(nsg);
  await nextPoll();
  await drift.observe(tenantId, envId);
  await run(second.setId);
  expect(
    (
      await sql`select from version_commit where set_id=${second.setId}`.execute(
        db,
      )
    ).rows,
  ).toEqual([]);
  const notices = await app.inject({
    url: "/api/change-sets/schedule-notices",
    cookies: owner,
  });
  expect(notices.json()).toEqual([
    expect.objectContaining({
      setId: second.setId,
      reason: "terraformConfirmationChanged",
      detail: "Versions · " + path,
    }),
  ]);
}, 60_000);

it("names only the root module in the schedule notice of a Zone editor whose findings reach other Zones", async () => {
  const scenario = await deployed();
  const { drift } = scenario;
  await drift.observe(tenantId, envId);
  const editorId = randomUUID();
  const editor = await session(editorId, false);
  await assignRole(editorId, "zone:" + zone.id, "editor");
  // A hand edit adds an NSG outside every Zone to the Data contract file.
  // Restoring a hand edit needs no editor Role there, unlike Drift.
  const other = (zone.managedNsgId + "-b").toLowerCase();
  const outside = (location: string) => {
    handEdit(
      scenario,
      (contract) => {
        contract.nsgs[other] = { ...nsgEntry(contract), location };
      },
      location === "westeurope" ? "c" : "d",
    );
    return nextPoll().then(() => drift.observe(tenantId, envId));
  };
  await outside("westeurope");
  const draft = await edit(editor, "tf-zone-later", "Zone opening", "create", {
    action: "allow",
  });
  expect((await terraformRoots(editor, draft)).json()).toEqual([
    expect.objectContaining({ path: null, open: true, outsideZones: true }),
  ]);
  const queued = await app.inject({
    method: "POST",
    url: "/api/versions/schedule",
    headers: { origin },
    cookies: editor,
    payload: {
      ...(await confirmed(editor, draft)),
      schedule: { at: new Date(Date.now() + 3600000).toISOString() },
    },
  });
  expect(queued.statusCode, queued.body).toBe(202);
  // The findings change outside the editor's Zones before the run.
  await outside("northeurope");
  await sql`update scheduled_commit set due_at=clock_timestamp() where set_id=${draft.setId}`.execute(
    db,
  );
  await publishScheduledCommits(db, { tenantId, paths: options.paths }, () =>
    Promise.resolve(null),
  );
  const notices = await app.inject({
    url: "/api/change-sets/schedule-notices",
    cookies: editor,
  });
  expect(notices.json()).toEqual([
    expect.objectContaining({
      setId: draft.setId,
      reason: "terraformConfirmationChanged",
      detail: "Versions · .",
    }),
  ]);
}, 60_000);

it("fails a scheduled Commit whose owner no longer holds the editor Role where the confirmed Drift lies", async () => {
  const { drift } = await deployed();
  await drift.observe(tenantId, envId);
  const editorId = randomUUID();
  const editor = await session(editorId, false);
  await assignRole(editorId, "zone:" + zone.id, "editor");
  await assignRole(editorId, "environment:" + envId, "editor");
  await outsideDrift();
  const draft = await edit(editor, "tf-zone-drift", "Zone opening", "create", {
    action: "allow",
  });
  const queued = await app.inject({
    method: "POST",
    url: "/api/versions/schedule",
    headers: { origin },
    cookies: editor,
    payload: {
      ...(await confirmed(editor, draft)),
      schedule: { at: new Date(Date.now() + 3600000).toISOString() },
    },
  });
  expect(queued.statusCode, queued.body).toBe(202);
  // The owner keeps the Zone but loses the Environment before the run; the
  // findings stay the same.
  await sql`delete from scope_assignment where principal_id=${editorId} and scope=${"environment:" + envId}`.execute(
    db,
  );
  await sql`update scheduled_commit set due_at=clock_timestamp() where set_id=${draft.setId}`.execute(
    db,
  );
  await publishScheduledCommits(db, { tenantId, paths: options.paths }, () =>
    Promise.resolve(null),
  );
  expect(
    (
      await sql`select from version_commit where set_id=${draft.setId}`.execute(
        db,
      )
    ).rows,
  ).toEqual([]);
  const notices = await app.inject({
    url: "/api/change-sets/schedule-notices",
    cookies: editor,
  });
  expect(notices.json()).toEqual([
    expect.objectContaining({
      setId: draft.setId,
      reason: "terraformConfirmationForbidden",
      detail: "Versions · .",
    }),
  ]);
}, 60_000);

it("fails a confirmed Deployment when Azure shows Drift beyond the confirmed findings", async () => {
  const { fake, pulls, terraform, drift, owner } = await deployed();
  await drift.observe(tenantId, envId);
  const association = live(fake, subnet).properties;
  association.networkSecurityGroup = {
    id: nsg.replace(/[^/]+$/, "foreign-nsg"),
  };
  fake.changes(subnet);
  await nextPoll();
  await drift.observe(tenantId, envId);
  const draft = await edit(owner, "tf-stale", "Stale opening", "create", {
    action: "allow",
  });
  expect(
    (await post(app, owner, await confirmed(owner, draft))).statusCode,
  ).toBe(201);
  // Azure changes again after the confirmation.
  association.networkSecurityGroup = {
    id: nsg.replace(/[^/]+$/, "other-nsg"),
  };
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(1);
  expect(await deployment()).toMatchObject({
    status: "failed",
    error: expect.stringMatching(/^Drift: /) as unknown,
  });
}, 60_000);

it("lets the confirmed Drift of a resource the Commit writes through stage 1 and nothing beyond it", async () => {
  const { fake, arm, pulls, terraform, drift, owner } = await deployed();
  await restartServer("app", {
    commitPrecheck: commitPrecheck(db, tenantId, {
      get: (id) => arm.get(id),
      nsgUsage: () => Promise.resolve({ currentValue: 1, limit: 5000 }),
    }),
  });
  await drift.observe(tenantId, envId);
  const resource = live(fake, nsg);
  resource.properties.flushConnection = true;
  fake.changes(nsg);
  await nextPoll();
  await drift.observe(tenantId, envId);
  const draft = await edit(
    owner,
    "tf-written",
    "Opening on the NSG",
    "create",
    {
      action: "allow",
    },
  );
  expect((await terraformRoots(owner, draft)).json()).toEqual([
    expect.objectContaining({ handEdit: false, drift: 1, open: true }),
  ]);
  const request = await confirmed(owner, draft);

  // Azure differs beyond the confirmed findings: stage 1 refuses the Commit.
  const rules = resource.properties.securityRules as unknown[];
  resource.properties.securityRules = [
    {
      name: "portal-ssh",
      properties: {
        priority: 3002,
        direction: "Inbound",
        access: "Allow",
        protocol: "Tcp",
        sourcePortRange: "*",
        sourceAddressPrefix: "203.0.113.0/24",
        destinationAddressPrefix: zone.prefixes[0],
        destinationPortRange: "22",
      },
    },
    ...rules,
  ];
  const blocked = await post(app, owner, request);
  expect(blocked.statusCode).toBe(409);
  expect(blocked.json()).toMatchObject({ reason: "precheckFailed" });
  expect(blocked.json<{ detail: string }>().detail.toLowerCase()).toBe(
    "drift: " + nsg,
  );
  resource.properties.securityRules = rules;
  const committed = await post(app, owner, request);
  expect(committed.statusCode, committed.body).toBe(201);

  // Stage 2 accepts the same confirmed Drift and opens the pull request.
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(2);
  expect(await deployment()).not.toMatchObject({ status: "failed" });
}, 60_000);

it("adopts Terraform Drift from Azure, never the Data contract file, and deploys it past both pre-check stages", async () => {
  const scenario = await deployed();
  const { fake, arm, git, pulls, revisions, terraform, drift, owner } =
    scenario;
  // Stage 1 of the Commit reads the same Azure fixture.
  await restartServer("app", {
    commitPrecheck: commitPrecheck(db, tenantId, {
      get: (id) => arm.get(id),
      nsgUsage: () => Promise.resolve({ currentValue: 1, limit: 5000 }),
    }),
  });
  await drift.observe(tenantId, envId);
  const rule = (name: string, priority: number, port: string) => ({
    name,
    properties: {
      priority,
      direction: "Inbound",
      access: "Allow",
      protocol: "Tcp",
      sourcePortRange: "*",
      sourceAddressPrefix: "203.0.113.0/24",
      destinationAddressPrefix: zone.prefixes[0],
      destinationPortRange: port,
    },
  });
  const resource = live(fake, nsg);
  const deployedRules = resource.properties.securityRules as unknown[];
  const azure = (...extra: ReturnType<typeof rule>[]) => {
    resource.properties.securityRules = [...extra, ...deployedRules];
  };
  azure(rule("portal-https", 3000, "443"));
  // The base branch holds another rule, which Azure never shows.
  handEdit(scenario, (contract) => {
    nsgEntry(contract).securityRules.unshift(rule("file-only", 3001, "8443"));
  });
  fake.changes(nsg);
  await nextPoll();
  await drift.observe(tenantId, envId);
  const item = (await report(owner)).resources.find(
    (r) => r.resourceId === nsg,
  );
  if (!item) throw new Error("Missing Terraform Drift");
  expect(item.differences.map((d) => d.field)).toEqual([
    "securityRules/portal-https",
  ]);
  const adopt = await app.inject({
    method: "POST",
    url: "/api/deployments/drift/adopt",
    headers: { origin },
    cookies: owner,
    payload: {
      environmentId: envId,
      resourceId: nsg,
      checkedAt: item.checkedAt,
      field: "securityRules/portal-https",
    },
  });
  expect(adopt.statusCode, adopt.body).toBe(201);
  await readyPreview(owner);
  const ws = await workspace(owner);
  if (!ws.changeSet) throw new Error("Missing Adopt Change set");
  expect(JSON.stringify(ws.rules)).not.toContain("8443");
  const draft = {
    setId: ws.changeSet.id,
    revision: ws.changeSet.revision,
    token: ws.token,
    description: "Adopt portal HTTPS",
  };
  // The adopted Drift needs no confirmation; the hand edit still does.
  expect((await terraformRoots(owner, draft)).json()).toEqual([
    expect.objectContaining({ handEdit: true, drift: 0, open: true }),
  ]);

  // Stage 1 accepts the adopted difference and nothing else on the NSG.
  azure(rule("portal-ssh", 3002, "22"), rule("portal-https", 3000, "443"));
  const blocked = await post(app, owner, await confirmed(owner, draft));
  expect(blocked.statusCode).toBe(409);
  expect(blocked.json()).toMatchObject({ reason: "precheckFailed" });
  azure(rule("portal-https", 3000, "443"));
  const committed = await post(app, owner, await confirmed(owner, draft));
  expect(committed.statusCode, committed.body).toBe(201);

  // Stage 2 fails on Drift the Adopt does not take, and a Retry passes once it is gone.
  azure(rule("portal-ssh", 3002, "22"), rule("portal-https", 3000, "443"));
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(1);
  expect(await deployment()).toMatchObject({
    status: "failed",
    error: expect.stringMatching(/^Drift: /) as unknown,
  });
  azure(rule("portal-https", 3000, "443"));
  const retry = await app.inject({
    method: "POST",
    url: "/api/deployments/" + envId + "/2/retry",
    headers: { origin },
    cookies: owner,
  });
  expect(retry.statusCode, retry.body).toBe(202);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(pulls.size).toBe(2);
  const bytes = git.publish.mock.calls.at(-1)?.[1].files.get(path);
  if (!bytes) throw new Error("Missing Adopt Data contract");
  const rules = nsgEntry(JSON.parse(bytes) as Contract).securityRules;
  expect(rules.map((r) => r.name)).not.toContain("portal-https");
  expect(rules.map((r) => r.name)).not.toContain("file-only");
  expect(rules).toContainEqual(
    expect.objectContaining({
      properties: expect.objectContaining({
        access: "Allow",
        destinationPortRange: "443",
      }) as unknown,
    }),
  );

  // The pipeline applies the merge and Azure shows the adopted Rule.
  const pull = pulls.get(2);
  if (!pull) throw new Error("Missing Adopt pull request");
  pull.state = "merged";
  revisions.set("main", new Map([[path, bytes]]));
  apply(fake, bytes);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(await deployment()).toMatchObject({ status: "deployed" });
}, 120_000);

it.each(["keep", "disable", "delete"] as const)(
  "takes adopted Terraform Drift without confirmation only while the Change set keeps the adopted rule unchanged (%s)",
  async (change) => {
    const { fake, arm, pulls, drift, owner, terraform } = await deployed();
    await restartServer("app", {
      commitPrecheck: commitPrecheck(db, tenantId, {
        get: (id) => arm.get(id),
        nsgUsage: () => Promise.resolve({ currentValue: 1, limit: 5000 }),
      }),
    });
    await drift.observe(tenantId, envId);
    const resource = live(fake, nsg);
    resource.properties.securityRules = [
      {
        name: "portal-https",
        properties: {
          priority: 3000,
          direction: "Inbound",
          access: "Allow",
          protocol: "Tcp",
          sourcePortRange: "*",
          sourceAddressPrefix: "203.0.113.0/24",
          destinationAddressPrefix: zone.prefixes[0],
          destinationPortRange: "443",
        },
      },
      ...(resource.properties.securityRules as unknown[]),
    ];
    fake.changes(nsg);
    await nextPoll();
    await drift.observe(tenantId, envId);
    const item = (await report(owner)).resources.find(
      (r) => r.resourceId === nsg,
    );
    if (!item) throw new Error("Missing Terraform Drift");
    const adopt = await app.inject({
      method: "POST",
      url: "/api/deployments/drift/adopt",
      headers: { origin },
      cookies: owner,
      payload: {
        environmentId: envId,
        resourceId: nsg,
        checkedAt: item.checkedAt,
        field: "securityRules/portal-https",
      },
    });
    expect(adopt.statusCode, adopt.body).toBe(201);
    await readyPreview(owner);
    const ws = await workspace(owner);
    const adopted = ws.rules.find((r) => r.name === "portal-https");
    if (!adopted) throw new Error("Missing adopted rule");
    if (change !== "keep") {
      const action = await app.inject({
        method: "POST",
        url: "/api/rules/actions",
        headers: { origin },
        cookies: owner,
        payload: { token: ws.token, verb: change, ids: [adopted.id] },
      });
      expect(action.statusCode, action.body).toBe(200);
    }
    // Another edit keeps a write on the same NSG.
    const draft = await edit(owner, "tf-extra", "Extra on the NSG", "create");
    const adoptions = async () =>
      (
        await sql`select from drift_adoption where set_id=${draft.setId}`.execute(
          db,
        )
      ).rows.length;
    if (change === "keep") {
      expect((await terraformRoots(owner, draft)).json()).toEqual([
        expect.objectContaining({ drift: 0, open: false }),
      ]);
      const committed = await post(app, owner, draft);
      expect(committed.statusCode, committed.body).toBe(201);
      expect(await adoptions()).toBe(1);
      // A replica without 049 keeps an adoption whose Rule the committed
      // revision no longer holds; the stage does not take its difference.
      await sql`update drift_adoption set adopted=jsonb_set(adopted,'{0,value}','null')
        where set_id=${draft.setId}`.execute(db);
      await terraform.deploy(tenantId, envId);
      await terraform.deploy(tenantId, envId);
      expect(pulls.size).toBe(1);
      expect(await deployment()).toMatchObject({
        status: "failed",
        error: "Drift: " + nsg,
      });
      return;
    }
    // The apply overwrites the foreign rule again, so the Commit asks for it.
    expect((await terraformRoots(owner, draft)).json()).toEqual([
      expect.objectContaining({ drift: 1, open: true }),
    ]);
    const refused = await post(app, owner, draft);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({
      reason: "terraformConfirmationRequired",
    });
    expect(pulls.size).toBe(1);
    // Confirmed like any other Drift, the Commit drops the adoption.
    const committed = await post(app, owner, await confirmed(owner, draft));
    expect(committed.statusCode, committed.body).toBe(201);
    expect(await adoptions()).toBe(0);
  },
  120_000,
);

it("records an Overwrite whose apply timed out and lists the Data contract files for Environment readers", async () => {
  const scenario = await deployed();
  const { pulls, terraform, owner } = scenario;
  const root = await editedRoot(scenario);
  expect((await overwrite(owner, root.reviewed)).statusCode).toBe(202);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  const pull = pulls.get(2);
  if (!pull) throw new Error("Missing Overwrite pull request");
  pull.state = "merged";
  await terraform.deploy(tenantId, envId);
  await sql`update terraform_stage set merged_at=clock_timestamp()-interval '3 hours'
    where environment_id=${envId} and version=1 and position=1`.execute(db);
  await terraform.deploy(tenantId, envId);
  expect((await rootOf(owner)).overwrite).toMatchObject({
    status: "applyTimeout",
  });
  expect(await audit("terraformOverwrite")).toEqual([
    { subject: path, result: "applyTimeout", actorId: "nsgfw" },
  ]);
  expect(
    (await app.inject({ url: "/api/deployments", cookies: owner })).json<
      DeploymentSummary[]
    >(),
  ).toContainEqual(
    expect.objectContaining({
      overwriteId: expect.stringMatching(/^terraform\//) as unknown,
      status: "failed",
      error:
        "Terraform pull request merged, but Azure did not show the contract before the apply timeout.",
    }),
  );

  // Admin > Environments lists the file with its revision, last write and last observation.
  const files = await app.inject({
    url: "/api/environments/" + envId + "/terraform-contract",
    cookies: owner,
  });
  expect(files.statusCode, files.body).toBe(200);
  expect(files.json()).toEqual([
    {
      path,
      root: ".",
      revision: "v1-step0",
      writtenAt: expect.any(String) as unknown,
      observedAt: expect.any(String) as unknown,
      checkedAt: expect.any(String) as unknown,
      handEdit: {
        commit: "c".repeat(40),
        author: "j.doe",
        committedAt: expect.any(String) as unknown,
        detectedAt: expect.any(String) as unknown,
        missing: false,
      },
    },
  ]);
  // A Zone reader does not read repository metadata.
  const reader = randomUUID();
  await sql`insert into scope_assignment(tenant_id,scope,kind,principal_id,role,assigned_by)
    values(${tenantId},${"zone:" + zone.id},'user',${reader},'viewer','test')`.execute(
    db,
  );
  expect(
    (
      await app.inject({
        url: "/api/environments/" + envId + "/terraform-contract",
        cookies: await session(reader, false),
      })
    ).statusCode,
  ).toBe(403);
}, 60_000);

it("confirms a Terraform difference in Recovery mode instead of a single-resource Overwrite", async () => {
  const { fake, drift } = await deployed();
  await drift.observe(tenantId, envId);
  live(fake, nsg).properties.flushConnection = true;
  fake.changes(nsg);
  await nextPoll();
  await drift.observe(tenantId, envId);
  // Azure carries a Version tag above the newest Version in the database.
  await checkRecovery(db, {
    ...recoveryProbe,
    observe: () =>
      Promise.resolve({
        objectId: "00000000-0000-4000-8000-000000000002",
        highest: 99,
      }),
  });
  const admin = await session(randomUUID());
  // A lost onboarding: Azure shows an NSG of this Instance the database does not know.
  const instance = await db
    .selectFrom("nsgfw_instance")
    .select("id")
    .executeTakeFirstOrThrow();
  const lost = nsg.replace(/[^/]+$/, "lost-nsg");
  await restartServer("app", {
    recoveryResources: () =>
      Promise.resolve([
        structuredClone(live(fake, nsg)),
        {
          ...structuredClone(live(fake, nsg)),
          id: lost,
          tags: { "nsgfw-managed-by": instance.id },
        },
      ]),
  });
  const state = await app.inject({
    url: "/api/instance/recovery",
    cookies: admin,
  });
  expect(state.json()).toMatchObject({ mode: "recovery" });
  const { since } = state.json<{ since: string }>();
  const differences = async () => {
    const response = await app.inject({
      url: "/api/instance/recovery/differences",
      cookies: admin,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<
      {
        resourceId: string;
        revision: string;
        group: string;
        deploymentMode: string;
        confirmed: boolean;
        adopted: boolean;
        resolved: boolean;
      }[]
    >();
  };
  const difference = (await differences()).find((d) => d.resourceId === nsg);
  if (!difference) throw new Error("Missing Recovery difference");
  expect(difference).toMatchObject({
    deploymentMode: "Terraform",
    confirmed: false,
    adopted: false,
    resolved: false,
  });
  const confirm = () =>
    app.inject({
      method: "POST",
      url: "/api/instance/recovery/confirm",
      headers: { origin },
      cookies: admin,
      payload: {
        environmentId: envId,
        resourceId: nsg,
        revision: difference.revision,
        since,
      },
    });
  // A lost onboarding has no Deployed state to keep as Drift.
  const unknown = (await differences()).find((d) => d.resourceId === lost);
  expect(unknown).toMatchObject({ group: "unknown" });
  const refused = await app.inject({
    method: "POST",
    url: "/api/instance/recovery/confirm",
    headers: { origin },
    cookies: admin,
    payload: {
      environmentId: envId,
      resourceId: lost,
      revision: unknown?.revision,
      since,
    },
  });
  expect(refused.statusCode).toBe(409);
  expect((await confirm()).statusCode).toBe(204);
  expect((await confirm()).statusCode).toBe(204);
  expect((await differences()).find((d) => d.resourceId === nsg)).toMatchObject(
    { confirmed: true, resolved: true },
  );
  expect(await audit("confirmTerraformDifference")).toEqual([
    expect.objectContaining({ subject: nsg, result: difference.revision }),
  ]);
}, 60_000);

async function startRecoveryMode() {
  const response = await app.inject({
    method: "POST",
    url: "/api/instance/recovery",
    headers: { origin },
    cookies: await session(randomUUID()),
    payload: { reason: "restore drill" },
  });
  expect(response.statusCode, response.body).toBe(204);
}

// What the Recovery view and Health show as still armed.
async function armedPullRequests() {
  const cookies = await session(randomUUID());
  const views = await Promise.all(
    ["/api/instance/recovery/workspace", "/api/health/readiness"].map(
      async (url) => {
        const response = await app.inject({ url, cookies });
        expect(response.statusCode, response.body).toBe(200);
        return response.json<{ armedPullRequests?: unknown }>()
          .armedPullRequests;
      },
    ),
  );
  expect(views[1]).toEqual(views[0]);
  return views[0];
}

it("keeps the Recovery view and Health readable when the still armed pull requests cannot be read", async () => {
  await terraformEnvironment();
  await startRecoveryMode();
  await sql`alter table terraform_recovery_pull rename to terraform_recovery_pull_unreadable`.execute(
    db,
  );
  try {
    expect(await armedPullRequests()).toBeNull();
  } finally {
    await sql`alter table terraform_recovery_pull_unreadable rename to terraform_recovery_pull`.execute(
      db,
    );
  }
}, 60_000);

it("withdraws auto-merge from an open GitHub stage when Recovery mode starts, retries a refused withdrawal and distrusts a merge in the mode", async () => {
  const scenario = await deployed();
  const { fake, git, pulls, revisions, terraform, drift, owner } = scenario;
  await drift.observe(tenantId, envId);
  const draft = await edit(owner, "tf-recovery", "Recovery opening", "create");
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  for (
    let run = 0;
    run < 5 && !git.mergeWhenAllowed.mock.calls.some(([, pr]) => pr === 2);
    run++
  )
    await terraform.deploy(tenantId, envId);
  const pull = pulls.get(2);
  const bytes = git.publish.mock.calls[1]?.[1].files.get(path);
  if (pull?.state !== "open" || !bytes)
    throw new Error("Missing open Version 2 pull request");

  await startRecoveryMode();
  // GitHub refuses the first withdrawal.
  git.cancelAutoMerge.mockRejectedValueOnce(
    new Error("Resource not accessible by integration"),
  );
  expect(await terraform.due()).toContainEqual({
    id: envId,
    tenant_id: tenantId,
  });
  await terraform.deploy(tenantId, envId);
  expect(git.cancelAutoMerge).toHaveBeenCalledWith(
    expect.objectContaining({ owner: "test" }),
    2,
  );
  expect(await audit("withdrawAutoMerge")).toEqual([]);
  expect(await armedPullRequests()).toEqual([
    {
      environmentId: envId,
      environmentName: "Versions",
      number: 2,
      url: pull.url,
      error: "Resource not accessible by integration",
    },
  ]);

  // The worker retries until GitHub withdraws the request.
  await terraform.deploy(tenantId, envId);
  expect(git.cancelAutoMerge).toHaveBeenCalledTimes(2);
  expect(await audit("withdrawAutoMerge")).toEqual([
    { subject: pull.url, result: "withdrawn", actorId: "nsgfw" },
  ]);
  expect(await armedPullRequests()).toEqual([]);
  expect(await terraform.due()).not.toContainEqual({
    id: envId,
    tenant_id: tenantId,
  });
  await terraform.deploy(tenantId, envId);
  expect(git.cancelAutoMerge).toHaveBeenCalledTimes(2);

  // Someone merges the pull request in the mode, and the pipeline applies it.
  Object.assign(pull, { state: "merged", mergedAt: new Date().toISOString() });
  revisions.set("main", new Map([[path, bytes]]));
  apply(fake, bytes);
  fake.changes(nsg);
  await terraform.deploy(tenantId, envId);
  await sql`update instance_recovery set since=null,reason=null`.execute(db);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(await deployment()).toMatchObject({
    status: "failed",
    error: "Terraform pull request merged during Recovery mode.",
  });
  const reader = await session(randomUUID());
  expect(
    (
      await app.inject({
        url: "/api/deployments/" + envId + "/2",
        cookies: reader,
      })
    ).json(),
  ).toMatchObject({
    terraformPullRequests: [
      { number: 2, status: "closed", foreignMerge: false, recoveryMerge: true },
    ],
  });
  const checkpoint = await sql<{ version: string }>`
    select arm_state->'tags'->>'nsgfw-version' as version from deployed_state
    where environment_id=${envId} and kind='nsg'`.execute(db);
  expect(checkpoint.rows).toEqual([{ version: "1" }]);
  // Its apply shows as Drift against the Deployed state.
  await nextPoll();
  await drift.observe(tenantId, envId);
  expect((await report(reader)).resources).toContainEqual(
    expect.objectContaining({ resourceId: nsg, deploymentMode: "Terraform" }),
  );
}, 90_000);

it("fails an Overwrite pull request that someone merges in Recovery mode", async () => {
  const scenario = await deployed();
  const { fake, git, pulls, terraform, owner } = scenario;
  const root = await editedRoot(scenario);
  expect((await overwrite(owner, root.reviewed)).statusCode).toBe(202);
  for (
    let run = 0;
    run < 5 && !git.mergeWhenAllowed.mock.calls.some(([, pr]) => pr === 2);
    run++
  )
    await terraform.deploy(tenantId, envId);
  const pull = pulls.get(2);
  const restored = git.publish.mock.calls[1]?.[1].files.get(path);
  if (pull?.state !== "open" || !restored)
    throw new Error("Missing open Overwrite pull request");

  await startRecoveryMode();
  await terraform.deploy(tenantId, envId);
  expect(await audit("withdrawAutoMerge")).toEqual([
    { subject: pull.url, result: "withdrawn", actorId: "nsgfw" },
  ]);
  Object.assign(pull, { state: "merged", mergedAt: new Date().toISOString() });
  apply(fake, restored);
  await sql`update instance_recovery set since=null,reason=null`.execute(db);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect((await rootOf(await session(randomUUID()))).overwrite).toMatchObject({
    status: "failed",
    number: 2,
    error: "The Overwrite pull request merged during Recovery mode.",
  });
  expect(await audit("terraformOverwrite")).toEqual([
    {
      subject: path,
      result: "closed",
      actorId: "nsgfw",
    },
  ]);
  expect(
    (
      await app.inject({
        url: "/api/deployments/" + envId + "/1",
        cookies: await session(randomUUID()),
      })
    ).json<DeploymentDetail>().terraformPullRequests,
  ).toContainEqual(
    expect.objectContaining({
      number: 2,
      status: "closed",
      foreignMerge: false,
      recoveryMerge: true,
    }),
  );
}, 90_000);

it("withdraws auto-complete from an Azure DevOps Overwrite pull request in Recovery mode and leaves it to the next run after the mode", async () => {
  const { fake, devops, terraform, drift } =
    await terraformEnvironment("AzureDevOps");
  const actor = randomUUID();
  const owner = await session(actor);
  await allowCommit(owner);
  const draft = await edit(owner, "tf-drift", "Terraform drift", "create");
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  for (
    let run = 0;
    run < 5 && devops.pulls.get(1)?.status !== "completed";
    run++
  )
    await terraform.deploy(tenantId, envId);
  const step = devops.pulls.get(1)?.lastMergeCommit?.commitId;
  const bytes = step && devops.file(step, path);
  if (!step || !bytes) throw new Error("Missing completed step");
  apply(fake, bytes);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(await deployment()).toMatchObject({ status: "deployed" });

  // A reviewed hand edit, restored by an Overwrite that waits for a reviewer.
  await drift.observe(tenantId, envId);
  const contract = JSON.parse(bytes) as Contract;
  nsgEntry(contract).flushConnection = true;
  const tree = new Map(
    devops.files(step).map((file) => [
      file,
      {
        mode: "100644",
        objectId: devops.blob(devops.file(step, file) ?? ""),
      },
    ]),
  );
  tree.set(path, {
    mode: "100644",
    objectId: devops.blob(JSON.stringify(contract, null, 2) + "\n"),
  });
  devops.refs.set(
    "refs/heads/main",
    devops.commit(tree, [step], "Hand edit", "J. Doe"),
  );
  await nextPoll();
  await drift.observe(tenantId, envId);
  const root = await rootOf(owner);
  devops.policies.push({
    isEnabled: true,
    isBlocking: true,
    type: { id: reviewerPolicy },
    settings: { minimumApproverCount: 1 },
  });
  devops.control.policiesSatisfied = false;
  expect((await overwrite(owner, root.reviewed)).statusCode).toBe(202);
  for (let run = 0; run < 5 && !devops.pulls.get(2)?.autoCompleteSetBy; run++)
    await terraform.deploy(tenantId, envId);
  const pull = devops.pulls.get(2);
  expect(pull).toMatchObject({
    status: "active",
    autoCompleteSetBy: { id: devops.identity },
  });
  if (!pull) throw new Error("Missing Overwrite pull request");
  const url =
    "https://dev.azure.com/contoso/Network%20Platform/_git/landing%20zones/pullrequest/2";

  await startRecoveryMode();
  await terraform.deploy(tenantId, envId);
  expect(pull.autoCompleteSetBy).toBeUndefined();
  expect(
    devops.requests.some(
      (request) =>
        request.method === "PATCH" &&
        (request.body as { autoCompleteSetBy?: { id?: string } })
          .autoCompleteSetBy?.id === "00000000-0000-0000-0000-000000000000",
    ),
  ).toBe(true);
  expect(await audit("withdrawAutoMerge")).toEqual([
    { subject: url, result: "withdrawn", actorId: "nsgfw" },
  ]);
  expect(await armedPullRequests()).toEqual([]);
  // The reviewer approves in the mode; nothing completes the pull request.
  devops.satisfyPolicies();
  expect(pull.status).toBe("active");

  // An admin ends the mode with a fresh sign-in.
  await restartServer("app", {
    identityProvider: {
      authorizationUrl: () => Promise.resolve("https://identity.invalid"),
      redeem: () =>
        Promise.resolve({
          objectId: actor,
          tenantId,
          roles: ["InstanceAdmin"],
          displayName: "Recovery admin",
          authTime: Math.floor(Date.now() / 1000),
        }),
    },
  });
  const admin = await session(actor);
  const { since } = (
    await app.inject({ url: "/api/instance/recovery", cookies: admin })
  ).json<{ since: string }>();
  const end = await app.inject({
    method: "POST",
    url: "/api/instance/recovery/end",
    headers: { origin, prefer: "interactive" },
    cookies: admin,
    payload: { reason: "Checked each resource", since },
  });
  expect(end.statusCode, end.body).toBe(428);
  const callback = await app.inject({
    url:
      "/auth/callback?state=" +
      end.json<{ state: string }>().state +
      "&code=offline",
    cookies: {
      ...admin,
      ...Object.fromEntries(end.cookies.map((c) => [c.name, c.value])),
    },
  });
  expect(callback.headers.location).toContain("/done");
  const reader = await session(actor);
  expect(
    (
      await app.inject({ url: "/api/instance/recovery", cookies: reader })
    ).json(),
  ).toMatchObject({ mode: "normal" });
  // Ending the mode does not set auto-complete again.
  expect(pull).toMatchObject({ status: "active" });
  expect(pull.autoCompleteSetBy).toBeUndefined();

  // The next Deployment run decides, as after any Commit.
  await terraform.deploy(tenantId, envId);
  expect(pull.status).toBe("completed");
  const merge = pull.lastMergeCommit?.commitId;
  const restored = merge && devops.file(merge, path);
  if (!restored) throw new Error("Missing restored Data contract");
  apply(fake, restored);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect((await rootOf(reader)).overwrite).toMatchObject({
    status: "observed",
    number: 2,
  });
}, 90_000);

// Deploy Version 1, then open the stage pull request of Version 2.
async function openSecondPull(name: string) {
  const scenario = await deployed();
  const { git, pulls, terraform, drift, owner } = scenario;
  await drift.observe(tenantId, envId);
  const draft = await edit(owner, name, "Recovery " + name, "create");
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  for (
    let run = 0;
    run < 5 && !git.mergeWhenAllowed.mock.calls.some(([, pr]) => pr === 2);
    run++
  )
    await terraform.deploy(tenantId, envId);
  const pull = pulls.get(2);
  const bytes = git.publish.mock.calls[1]?.[1].files.get(path);
  if (pull?.state !== "open" || !bytes)
    throw new Error("Missing open Version 2 pull request");
  return { ...scenario, pull, bytes };
}

it("withdraws auto-merge only after a step that passed the Recovery gate requested it", async () => {
  const { git, pull, terraform } = await openSecondPull("tf-race");
  const events: string[] = [];
  let reached!: () => void;
  const requesting = new Promise<void>((resolve) => (reached = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  git.mergeWhenAllowed.mockImplementationOnce(
    async (_repo, _number, _head, beforeSend) => {
      await beforeSend?.();
      reached();
      await gate;
      events.push("arm");
    },
  );
  git.cancelAutoMerge.mockImplementation(() => {
    events.push("cancel");
    return Promise.resolve();
  });
  // Worker A passed the Recovery gate and is about to request auto-merge.
  const step = terraform.deploy(tenantId, envId);
  await requesting;
  // Recovery mode starts; its start route drains on another replica.
  await sql`update instance_recovery set since=clock_timestamp(),reason='race drill'`.execute(
    db,
  );
  expect(await terraform.due()).toContainEqual({
    id: envId,
    tenant_id: tenantId,
  });
  // Worker B, on another replica, runs the next sweep.
  const withdrawal = terraform.deploy(tenantId, envId);
  const early = await Promise.race([
    withdrawal.then(() => [...events]),
    new Promise<null>((resolve) =>
      setTimeout(() => {
        resolve(null);
      }, 1000),
    ),
  ]);
  release();
  await Promise.all([step, withdrawal]);
  expect(early).toBeNull();
  expect(events).toEqual(["arm", "cancel"]);
  expect(await audit("withdrawAutoMerge")).toEqual([
    { subject: pull.url, result: "withdrawn", actorId: "nsgfw" },
  ]);
  expect(await armedPullRequests()).toEqual([]);
}, 90_000);

it("fails a running step that sees its pull request merged in Recovery mode before any withdrawal", async () => {
  const { fake, git, pull, bytes, revisions, terraform } =
    await openSecondPull("tf-running");
  const observe = git.pullRequest.getMockImplementation();
  if (!observe) throw new Error("Missing pull request fake");
  git.pullRequest.mockImplementationOnce(async (repo, number) => {
    // Recovery mode starts while the step runs, and someone merges.
    const {
      rows: [mode],
    } = await sql<{ since: Date }>`update instance_recovery
      set since=clock_timestamp(),reason='running step' returning since`.execute(
      db,
    );
    if (!mode) throw new Error("Missing Instance recovery state");
    Object.assign(pull, {
      state: "merged",
      mergedAt: new Date(mode.since.getTime() + 1000).toISOString(),
    });
    return observe(repo, number);
  });
  revisions.set("main", new Map([[path, bytes]]));
  apply(fake, bytes);
  await terraform.deploy(tenantId, envId);
  expect(await deployment()).toMatchObject({
    status: "failed",
    error: "Terraform pull request merged during Recovery mode.",
  });
  expect(
    await sql`select from terraform_recovery_pull`.execute(db),
  ).toMatchObject({ rows: [] });
}, 90_000);

// The provider stamps mergedAt with its clock, the mode start is database time.
it.each([
  { minutes: 2, status: "failed" },
  { minutes: 10, status: "deployed" },
])(
  "takes a merge $minutes minutes before Recovery mode started as $status",
  async ({ minutes, status }) => {
    const { fake, pull, bytes, revisions, terraform } =
      await openSecondPull("tf-skew");
    const {
      rows: [clock],
    } = await sql<{ now: Date }>`select clock_timestamp() as now`.execute(db);
    if (!clock) throw new Error("Missing database clock");
    Object.assign(pull, {
      state: "merged",
      mergedAt: new Date(clock.now.getTime() - minutes * 60_000).toISOString(),
    });
    revisions.set("main", new Map([[path, bytes]]));
    await startRecoveryMode();
    await terraform.deploy(tenantId, envId);
    expect(await audit("withdrawAutoMerge")).toEqual([
      { subject: pull.url, result: "merged", actorId: "nsgfw" },
    ]);
    await sql`update instance_recovery set since=null,reason=null`.execute(db);
    apply(fake, bytes);
    for (let run = 0; run < 3; run++) await terraform.deploy(tenantId, envId);
    expect(await deployment()).toMatchObject(
      status === "failed"
        ? {
            status,
            error: "Terraform pull request merged during Recovery mode.",
          }
        : { status },
    );
  },
  90_000,
);

it("withdraws auto-complete from an Azure DevOps stage pull request in Recovery mode and retries a refused withdrawal", async () => {
  const { devops, terraform } = await terraformEnvironment("AzureDevOps");
  const owner = await session(randomUUID());
  await allowCommit(owner);
  // A reviewer policy holds the stage pull request with auto-complete set.
  devops.policies.push({
    isEnabled: true,
    isBlocking: true,
    type: { id: reviewerPolicy },
    settings: { minimumApproverCount: 1 },
  });
  devops.control.policiesSatisfied = false;
  const draft = await edit(owner, "tf-drift", "Terraform drift", "create");
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  for (let run = 0; run < 5 && !devops.pulls.get(1)?.autoCompleteSetBy; run++)
    await terraform.deploy(tenantId, envId);
  const pull = devops.pulls.get(1);
  expect(pull).toMatchObject({
    status: "active",
    autoCompleteSetBy: { id: devops.identity },
  });
  if (!pull) throw new Error("Missing stage pull request");
  const url =
    "https://dev.azure.com/contoso/Network%20Platform/_git/landing%20zones/pullrequest/1";

  await startRecoveryMode();
  // Azure DevOps refuses the first withdrawal.
  devops.control.fail = (request) =>
    request.method === "PATCH" ? 403 : undefined;
  await terraform.deploy(tenantId, envId);
  expect(pull.autoCompleteSetBy).toEqual({ id: devops.identity });
  expect(await audit("withdrawAutoMerge")).toEqual([]);
  expect(await armedPullRequests()).toEqual([
    {
      environmentId: envId,
      environmentName: "Versions",
      number: 1,
      url,
      error: "Azure DevOps request failed (403)",
    },
  ]);
  expect(await terraform.due()).toContainEqual({
    id: envId,
    tenant_id: tenantId,
  });

  devops.control.fail = () => undefined;
  await terraform.deploy(tenantId, envId);
  expect(pull.autoCompleteSetBy).toBeUndefined();
  expect(await audit("withdrawAutoMerge")).toEqual([
    { subject: url, result: "withdrawn", actorId: "nsgfw" },
  ]);
  expect(await armedPullRequests()).toEqual([]);
  // The reviewer approves in the mode; nothing completes the pull request.
  devops.satisfyPolicies();
  expect(pull.status).toBe("active");
}, 90_000);

it("withdraws auto-merge in each Terraform Environment from its own run", async () => {
  const { git, pull, pulls, terraform } = await openSecondPull("tf-two");
  // A second Terraform Environment with its own repository and open stage.
  const second = randomUUID();
  const other = {
    ...pull,
    number: 7,
    url: "https://github.com/test/second/pull/7",
  };
  pulls.set(other.number, other);
  await sql`insert into environment select (jsonb_populate_record(null::environment,to_jsonb(e)
      ||jsonb_build_object('id',${second}::text,'name','Second',
        'terraform_settings',e.terraform_settings||'{"name":"second"}'::jsonb))).*
    from environment e where e.id=${envId}`.execute(db);
  await sql`insert into arm_deployment select (jsonb_populate_record(null::arm_deployment,to_jsonb(d)
      ||jsonb_build_object('environment_id',${second}::text))).*
    from arm_deployment d where d.environment_id=${envId} and d.version=2`.execute(
    db,
  );
  await sql`insert into terraform_stage select (jsonb_populate_record(null::terraform_stage,to_jsonb(s)
      ||jsonb_build_object('environment_id',${second}::text,
        'pull',s.pull||jsonb_build_object('number',${other.number}::int,'url',${other.url}::text)))).*
    from terraform_stage s where s.environment_id=${envId} and s.status='open'`.execute(
    db,
  );

  await startRecoveryMode();
  const armed = (number: number) =>
    number === 2
      ? {
          environmentId: envId,
          environmentName: "Versions",
          number,
          url: pull.url,
          error: null,
        }
      : {
          environmentId: second,
          environmentName: "Second",
          number,
          url: other.url,
          error: null,
        };
  expect(await armedPullRequests()).toEqual([armed(7), armed(2)]);
  const due = await terraform.due();
  expect(due).toContainEqual({ id: envId, tenant_id: tenantId });
  expect(due).toContainEqual({ id: second, tenant_id: tenantId });

  await terraform.deploy(tenantId, envId);
  expect(git.cancelAutoMerge.mock.calls).toEqual([
    [expect.objectContaining({ name: "terraform" }), 2],
  ]);
  expect(await armedPullRequests()).toEqual([armed(7)]);
  expect(await terraform.due()).toEqual([{ id: second, tenant_id: tenantId }]);

  await terraform.deploy(tenantId, second);
  expect(git.cancelAutoMerge.mock.calls).toEqual([
    [expect.objectContaining({ name: "terraform" }), 2],
    [expect.objectContaining({ name: "second" }), 7],
  ]);
  expect(await armedPullRequests()).toEqual([]);
  expect(await audit("withdrawAutoMerge")).toEqual([
    { subject: pull.url, result: "withdrawn", actorId: "nsgfw" },
    { subject: other.url, result: "withdrawn", actorId: "nsgfw" },
  ]);
}, 90_000);

it("reports Azure Drift on an NSG whose Terraform pull request waits for a person to merge", async () => {
  const { pulls, fake, terraform, drift } = await terraformEnvironment();
  // "Merge pull requests automatically" is off: the pull request waits for a person (ADR 0010).
  await sql`update environment set terraform_settings=terraform_settings||'{"autoMerge":false}'::jsonb where id=${envId}`.execute(
    db,
  );
  const owner = await session(randomUUID());
  await allowCommit(owner);
  const draft = await edit(owner, "tf-wait", "Terraform waits", "create");
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect([...pulls.values()].map((p) => p.state)).toEqual(["open"]);

  // While the pull request waits, someone adds a rule in the portal.
  const resource = live(fake, nsg);
  resource.properties.securityRules = [
    {
      name: "portal-rdp",
      properties: {
        priority: 3000,
        direction: "Inbound",
        access: "Allow",
        protocol: "Tcp",
        sourcePortRange: "*",
        sourceAddressPrefix: "*",
        destinationAddressPrefix: zone.prefixes[0],
        destinationPortRange: "3389",
      },
    },
    ...(resource.properties.securityRules as unknown[]),
  ];
  fake.changes(nsg);
  await drift.observe(tenantId, envId);
  // The merge's apply would revert it; a person must see it first (ADR 0026).
  expect(
    (await report(owner)).resources.map((r) => [r.resourceId, r.kind]),
  ).toContainEqual([nsg, "nsg"]);
}, 60_000);

it("reports Azure Drift while armed auto-merge waits, and skips the NSG once the pull request merged", async () => {
  const { git, pulls, fake, terraform, drift } = await terraformEnvironment();
  const owner = await session(randomUUID());
  await allowCommit(owner);
  const draft = await edit(owner, "tf-armed", "Terraform armed", "create");
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  expect(git.mergeWhenAllowed).toHaveBeenCalledOnce();
  // GitHub holds the armed auto-merge for a review and asks for nothing more.
  git.mergeWhenAllowed.mockImplementation(() => Promise.resolve());
  const [pull] = [...pulls.values()];
  if (!pull) throw new Error("Missing pull request");
  expect(pull.state).toBe("open");

  // The step's own pending change is no Drift.
  fake.changes(nsg);
  await drift.observe(tenantId, envId);
  expect((await report(owner)).resources).toEqual([]);

  const resource = live(fake, nsg);
  resource.properties.securityRules = [
    {
      name: "portal-rdp",
      properties: {
        priority: 3000,
        direction: "Inbound",
        access: "Allow",
        protocol: "Tcp",
        sourcePortRange: "*",
        sourceAddressPrefix: "*",
        destinationAddressPrefix: zone.prefixes[0],
        destinationPortRange: "3389",
      },
    },
    ...(resource.properties.securityRules as unknown[]),
  ];
  fake.changes(nsg);
  await nextPoll();
  await drift.observe(tenantId, envId);
  expect(
    (await report(owner)).resources.map((r) => [r.resourceId, r.kind]),
  ).toContainEqual([nsg, "nsg"]);

  // GitHub merges; the apply may now change Azure at any time.
  pull.state = "merged";
  await terraform.deploy(tenantId, envId);
  fake.changes(nsg);
  await nextPoll();
  await drift.observe(tenantId, envId);
  expect(
    (await report(owner)).resources.map((r) => r.resourceId),
  ).not.toContain(nsg);
}, 60_000);
