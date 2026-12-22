import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { sql } from "kysely";
import { azureDevOps, gitProviders } from "@nsgfw/git";
import { armSecurityRules, createTranslationSnapshot } from "@nsgfw/engine";
import { terraformGithubJobs } from "../src/terraform-github.js";
import { environmentWriterEvidence } from "../src/terraform-writer-evidence.js";
import { terraformGitFixture } from "./terraform-git-fixture.js";
import { azureDevOpsFake, reviewerPolicy } from "./azure-devops-fake.js";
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
} from "./publication-fixture.js";

interface Contract {
  nsgs: Record<
    string,
    {
      location: string;
      flushConnection: boolean;
      tags: Record<string, string>;
      securityRules: unknown[];
    }
  >;
  subnetAssociations: Record<string, { nsgKey: string }>;
}

async function azureDevOpsEnvironment(files?: Record<string, string>) {
  const devops = azureDevOpsFake(files ? { files } : {});
  const github = terraformGitFixture();
  const git = gitProviders({
    GitHub: github.git,
    AzureDevOps: azureDevOps({
      credential: devops.credential,
      fetch: devops.fetch,
    }),
  });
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
      repository_allows_auto_merge: true,
      terraform_settings: JSON.stringify({
        ...devops.settings,
        pathPattern: ".",
        autoMerge: true,
        contractVersion: 1,
        applyTimeoutMinutes: 120,
      }),
    })
    .where("id", "=", envId)
    .execute();
  return { devops, github, git };
}

it("reads Handover evidence from the Azure DevOps repository at one pinned revision", async () => {
  const writer = "network/legacy.tf";
  const { devops, github, git } = await azureDevOpsEnvironment({
    [writer]: [
      'resource "azurerm_subnet_network_security_group_association" "legacy" {',
      '  subnet_id = "' + zone.subnetId + '"',
      '  network_security_group_id = "' + zone.managedNsgId + '"',
      "}",
      "",
    ].join("\n"),
    "README.md": "network\n",
  });
  const revision = devops.head("main");
  const read = environmentWriterEvidence(db, tenantId, git, () =>
    Promise.resolve([]),
  );
  expect(
    await read({
      environmentId: envId,
      subnetId: zone.subnetId,
      instanceId: randomUUID(),
      ownNsg: false,
    }),
  ).toEqual([
    {
      source: "repository",
      status: "complete",
      findings: [
        {
          resourceId: zone.subnetId.toLowerCase(),
          value: writer,
          operation:
            "Terraform azurerm_subnet_network_security_group_association",
          recordId: revision,
        },
      ],
    },
  ]);
  expect(github.git.readFile).not.toHaveBeenCalled();
  const reads = devops.requests.filter(
    (request) => request.path.at(-1) === "items",
  );
  expect(reads.map((request) => request.url.searchParams.get("path"))).toEqual([
    "/" + writer,
  ]);
  expect(reads[0]?.url.searchParams.get("versionDescriptor.version")).toBe(
    revision,
  );
});

async function commitTerraformVersion() {
  const checkpoint = createTranslationSnapshot(base, inventory).nsgs.find(
    (nsg) => nsg.zoneId === zone.id,
  );
  if (!checkpoint) throw new Error("Missing initial Terraform checkpoint");
  await db
    .updateTable("deployed_state")
    .set({
      arm_state: JSON.stringify({
        kind: "nsg",
        rules: armSecurityRules(checkpoint),
        location: "westeurope",
        tags: { "nsgfw-version": "0" },
        flushConnection: false,
      }),
    })
    .where("environment_id", "=", envId)
    .where("kind", "=", "nsg")
    .execute();
  const owner = await session(randomUUID());
  await allowCommit(owner);
  const draft = await edit(
    owner,
    "azure-devops-step",
    "Azure DevOps",
    "create",
  );
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  const view = async () => {
    const response = await app.inject({
      url: "/api/deployments/" + envId + "/1",
      cookies: owner,
    });
    expect(response.statusCode).toBe(200);
    return response.json<{
      status: string;
      error?: string;
      confirmedWrites: number;
      totalWrites: number;
      terraformPullRequests: {
        number: number;
        url: string;
        status: string;
        autoMerge: boolean;
        provider?: string;
        rejectedByPolicy?: boolean;
        foreignMerge?: boolean;
      }[];
    }>();
  };
  const retry = async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/deployments/" + envId + "/1/retry",
      headers: { origin },
      cookies: owner,
    });
    expect(response.statusCode, response.body).toBe(202);
  };
  return { view, retry };
}

/** Azure shows the Deployed state until the pipeline applies a merge. */
function azureView(read: (commit: string, path: string) => string | undefined) {
  const applied = new Map<string, Record<string, unknown>>();
  const get = vi.fn(async (id: string) => {
    const done = applied.get(id.toLowerCase());
    if (done) return done;
    const row = await db
      .selectFrom("deployed_state")
      .selectAll()
      .where("resource_id", "=", id)
      .executeTakeFirst();
    if (row?.arm_state?.kind === "nsg")
      return {
        id,
        location: row.arm_state.location,
        tags: row.arm_state.tags,
        properties: {
          securityRules: row.arm_state.rules,
          flushConnection: row.arm_state.flushConnection,
        },
      };
    return row && "subnetId" in row.value
      ? { id, properties: { networkSecurityGroup: { id: row.value.nsgId } } }
      : null;
  });
  const apply = (commit: string) => {
    const bytes = read(commit, "nsgfw.contract.json");
    if (!bytes) throw new Error("Missing merged Data contract");
    const contract = JSON.parse(bytes) as Contract;
    for (const [id, nsg] of Object.entries(contract.nsgs))
      applied.set(id, {
        id,
        location: nsg.location,
        tags: nsg.tags,
        properties: {
          securityRules: nsg.securityRules,
          flushConnection: nsg.flushConnection,
          provisioningState: "Succeeded",
        },
      });
    for (const [id, association] of Object.entries(contract.subnetAssociations))
      applied.set(id, {
        id,
        properties: { networkSecurityGroup: { id: association.nsgKey } },
      });
  };
  return { get, apply };
}

it("opens a pull request per step on Azure DevOps, follows auto-complete and observes the merge in Azure", async () => {
  const { devops, github, git } = await azureDevOpsEnvironment();
  const { view, retry } = await commitTerraformVersion();
  const { get, apply } = azureView((commit, path) => devops.file(commit, path));

  devops.policies.push({
    isEnabled: true,
    isBlocking: true,
    type: { id: reviewerPolicy },
    settings: { minimumApproverCount: 1 },
  });
  devops.control.policiesSatisfied = false;
  const worker = terraformGithubJobs(db, tenantId, git, { get });
  expect(await worker.due()).toContainEqual({
    id: envId,
    tenant_id: tenantId,
  });
  await worker.deploy(tenantId, envId);
  await Promise.all([
    worker.deploy(tenantId, envId),
    worker.deploy(tenantId, envId),
  ]);
  await worker.deploy(tenantId, envId);
  expect(github.git.publish).not.toHaveBeenCalled();
  expect(devops.pulls.size).toBe(1);
  const first = devops.pulls.get(1);
  if (!first) throw new Error("Missing step pull request");
  const branch = first.sourceRefName.slice("refs/heads/".length);
  expect(branch).toBe("nsgfw/" + envId + "/v1/step-0");
  expect(first).toMatchObject({
    title: "nsgfw Version 1 step 1",
    targetRefName: "refs/heads/main",
    status: "active",
    autoCompleteSetBy: { id: devops.identity },
    completionOptions: { mergeStrategy: "squash" },
  });
  expect(devops.files(branch)).toEqual(["README.md", "nsgfw.contract.json"]);
  expect(devops.file(branch, "nsgfw.contract.json")).toContain(
    zone.managedNsgId.toLowerCase(),
  );
  expect(await view()).toMatchObject({
    status: "running",
    terraformPullRequests: [
      {
        number: 1,
        status: "open",
        autoMerge: true,
        provider: "AzureDevOps",
        url: "https://dev.azure.com/contoso/Network%20Platform/_git/landing%20zones/pullrequest/1",
      },
    ],
  });

  // A person abandons the pull request in Azure DevOps.
  first.status = "abandoned";
  await worker.deploy(tenantId, envId);
  expect(await view()).toMatchObject({
    status: "failed",
    error: "Terraform pull request was closed.",
    terraformPullRequests: [{ number: 1, status: "closed" }],
  });
  await retry();
  await worker.deploy(tenantId, envId);
  await worker.deploy(tenantId, envId);
  await worker.deploy(tenantId, envId);
  const second = devops.pulls.get(2);
  expect(second).toMatchObject({
    status: "active",
    sourceRefName: "refs/heads/nsgfw/" + envId + "/v1/step-1",
    autoCompleteSetBy: { id: devops.identity },
  });

  devops.satisfyPolicies();
  const merge = devops.head("main");
  if (!merge || second?.lastMergeCommit?.commitId !== merge)
    throw new Error("Missing completed merge");
  await worker.deploy(tenantId, envId);
  expect(await view()).toMatchObject({
    status: "running",
    confirmedWrites: 0,
    terraformPullRequests: [
      { number: 1, status: "closed" },
      { number: 2, status: "merged" },
    ],
  });
  await worker.deploy(tenantId, envId);
  expect((await view()).confirmedWrites).toBe(0);

  apply(merge);
  await worker.deploy(tenantId, envId);
  const deployed = await view();
  expect(deployed).toMatchObject({
    status: "deployed",
    terraformPullRequests: [
      { number: 1, status: "closed" },
      { number: 2, status: "observed", provider: "AzureDevOps" },
    ],
  });
  expect(deployed.confirmedWrites).toBe(deployed.totalWrites);
  expect(
    devops.requests.some(
      (request) =>
        request.path.at(-1) === "items" &&
        request.url.searchParams.get("versionDescriptor.version") === merge,
    ),
  ).toBe(true);
  expect(await worker.due()).not.toContainEqual({
    id: envId,
    tenant_id: tenantId,
  });
  expect(devops.pulls.size).toBe(2);
}, 60000);

it("cancels auto-complete and closes a step someone pushed to, and fails one Azure DevOps completed with another head", async () => {
  const { devops, git } = await azureDevOpsEnvironment();
  const { view, retry } = await commitTerraformVersion();
  const { get } = azureView((commit, path) => devops.file(commit, path));
  devops.policies.push({
    isEnabled: true,
    isBlocking: true,
    type: { id: reviewerPolicy },
    settings: { minimumApproverCount: 1 },
  });
  devops.control.policiesSatisfied = false;
  const worker = terraformGithubJobs(db, tenantId, git, { get });
  const autoComplete = async (number: number) => {
    for (let run = 0; run < 5 && !devops.pulls.get(number); run++)
      await worker.deploy(tenantId, envId);
    await worker.deploy(tenantId, envId);
    const pull = devops.pulls.get(number);
    expect(pull).toMatchObject({
      status: "active",
      autoCompleteSetBy: { id: devops.identity },
    });
    if (!pull) throw new Error("Missing step pull request");
    return { pull, branch: pull.sourceRefName.slice("refs/heads/".length) };
  };

  const first = await autoComplete(1);
  devops.pushAs(first.branch, "extra.tf", "resource {}\n");
  await worker.deploy(tenantId, envId);
  expect(first.pull.status).toBe("abandoned");
  expect(first.pull.autoCompleteSetBy).toBeUndefined();
  expect(
    devops.requests.some(
      (request) =>
        request.method === "PATCH" &&
        (request.body as { autoCompleteSetBy?: { id?: string } })
          .autoCompleteSetBy?.id === "00000000-0000-0000-0000-000000000000",
    ),
  ).toBe(true);
  expect(await view()).toMatchObject({
    status: "failed",
    error: "Terraform pull request branch changed after publication.",
    terraformPullRequests: [
      { number: 1, status: "closed", foreignMerge: false },
    ],
  });

  // Azure DevOps has not yet moved lastMergeSourceCommit when it completes.
  await retry();
  const second = await autoComplete(2);
  devops.pushAs(second.branch, "extra.tf", "resource {}\n", true);
  await worker.deploy(tenantId, envId);
  expect(second.pull.status).toBe("active");
  devops.satisfyPolicies();
  expect(devops.files("main")).toContain("extra.tf");
  await worker.deploy(tenantId, envId);
  expect(await view()).toMatchObject({
    status: "failed",
    error: "Terraform pull request merged with an unexpected head.",
    terraformPullRequests: [
      { number: 1, status: "closed" },
      { number: 2, status: "closed", foreignMerge: true },
    ],
  });
  const {
    rows: [stage],
  } = await sql<{
    pull: unknown;
  }>`select pull from terraform_stage where environment_id=${envId} and position=1`.execute(
    db,
  );
  expect(stage?.pull).toMatchObject({
    state: "merged",
    headSha: devops.head(second.branch),
  });
  await worker.deploy(tenantId, envId);
  expect((await view()).confirmedWrites).toBe(0);
}, 60000);

/** The worker creates a step's pull request, and the provider then fails one
 * read, so the run rolls back without the receipt. Someone pushes to the
 * branch before the next run. */
async function unrecordedStep() {
  const { devops, git } = await azureDevOpsEnvironment();
  const deployment = await commitTerraformVersion();
  const { get } = azureView((commit, path) => devops.file(commit, path));
  devops.policies.push({
    isEnabled: true,
    isBlocking: true,
    type: { id: reviewerPolicy },
    settings: { minimumApproverCount: 1 },
  });
  devops.control.policiesSatisfied = false;
  const worker = terraformGithubJobs(db, tenantId, git, { get });
  const run = async () => {
    await sql`update arm_environment_lease set expires_at=statement_timestamp() where environment_id=${envId}`.execute(
      db,
    );
    await worker.deploy(tenantId, envId);
  };
  devops.control.fail = (request) =>
    devops.pulls.size === 1 && request.method === "GET" ? 503 : undefined;
  await expect(
    (async () => {
      for (let i = 0; i < 5; i++) await run();
    })(),
  ).rejects.toThrow("503");
  devops.control.fail = () => undefined;
  const pull = devops.pulls.get(1);
  if (!pull) throw new Error("Missing step pull request");
  const branch = pull.sourceRefName.slice("refs/heads/".length);
  devops.pushAs(branch, "extra.tf", "# reviewer\n");
  return { ...deployment, devops, run, pull, branch };
}

it("closes a step whose branch someone changed before nsgfw stored its pull request, and lets a Retry open a new one", async () => {
  const { view, retry, devops, run, pull } = await unrecordedStep();
  await run();
  expect(pull.status).toBe("abandoned");
  expect(await view()).toMatchObject({
    status: "failed",
    error: "Terraform pull request branch changed after publication.",
    terraformPullRequests: [
      { number: 1, status: "closed", foreignMerge: false },
    ],
  });
  await retry();
  for (let i = 0; i < 5 && devops.pulls.size < 2; i++) await run();
  expect(devops.pulls.get(2)).toMatchObject({ status: "active" });
  expect(await view()).toMatchObject({ status: "running" });
}, 60000);

it("fails a step that merged with someone's commit before nsgfw stored its pull request as a foreign merge", async () => {
  const { view, devops, run, branch } = await unrecordedStep();
  devops.control.policiesSatisfied = true;
  devops.complete(1);
  expect(devops.files("main")).toContain("extra.tf");
  await run();
  expect(await view()).toMatchObject({
    status: "failed",
    error: "Terraform pull request merged with an unexpected head.",
    terraformPullRequests: [
      { number: 1, status: "closed", foreignMerge: true },
    ],
  });
  const { rows } = await sql<{
    head: string;
  }>`select pull->>'headSha' head from terraform_stage where environment_id=${envId}`.execute(
    db,
  );
  expect(rows).toEqual([{ head: devops.head(branch) }]);
}, 60000);

it("fails a step whose branch holds someone's commit and no pull request", async () => {
  const { view, retry, devops, run, pull } = await unrecordedStep();
  // As if the worker had stopped between the branch and the pull request.
  devops.pulls.delete(pull.pullRequestId);
  await run();
  expect(await view()).toMatchObject({
    status: "failed",
    error: "The deployment branch contains unexpected changes",
    terraformPullRequests: [],
  });
  await retry();
  for (let i = 0; i < 5 && !devops.pulls.size; i++) await run();
  expect([...devops.pulls.values()]).toMatchObject([
    { sourceRefName: "refs/heads/nsgfw/" + envId + "/v1/step-1" },
  ]);
}, 60000);

it("lets a newer Version supersede a step whose branch someone changed before nsgfw stored its pull request", async () => {
  const { devops, run, pull } = await unrecordedStep();
  const owner = await session(randomUUID());
  await allowCommit(owner);
  const draft = await edit(owner, "newer", "Newer", "create");
  expect((await post(app, owner, draft)).statusCode).toBe(201);
  for (let i = 0; i < 6 && devops.pulls.size < 2; i++) await run();
  expect(pull.status).toBe("abandoned");
  expect(devops.pulls.get(2)).toMatchObject({
    status: "active",
    sourceRefName: "refs/heads/nsgfw/" + envId + "/v2/step-0",
  });
}, 60000);

it("fails a step whose Azure DevOps merge commit changes files outside the step", async () => {
  const { devops, git } = await azureDevOpsEnvironment();
  const { view } = await commitTerraformVersion();
  const { get } = azureView((commit, path) => devops.file(commit, path));
  const parent = devops.head("main");
  if (!parent) throw new Error("Missing base");
  const worker = terraformGithubJobs(db, tenantId, git, { get });
  for (
    let run = 0;
    run < 5 && devops.pulls.get(1)?.status !== "completed";
    run++
  )
    await worker.deploy(tenantId, envId);
  const pull = devops.pulls.get(1);
  const merged = pull?.lastMergeCommit?.commitId;
  if (!pull || !merged) throw new Error("Missing completed merge");
  const files = new Map(
    devops.files(merged).map((path) => [
      path,
      {
        mode: "100644",
        objectId: devops.blob(devops.file(merged, path) ?? ""),
      },
    ]),
  );
  files.set("extra.tf", { mode: "100644", objectId: devops.blob("x\n") });
  const tampered = devops.commit(files, [parent], "Merged PR 1");
  devops.refs.set("refs/heads/main", tampered);
  pull.lastMergeCommit = { commitId: tampered };
  await worker.deploy(tenantId, envId);
  expect(await view()).toMatchObject({
    status: "failed",
    error: "Terraform pull request merged with files outside its step.",
    terraformPullRequests: [
      { number: 1, status: "closed", foreignMerge: true },
    ],
  });
}, 60000);

it("checks the head and the merged files of GitHub steps the same way", async () => {
  const github = terraformGitFixture();
  await db
    .updateTable("environment")
    .set({
      deployment_mode: "Terraform",
      terraform_bootstrapped: true,
      terraform_bootstrap_state: JSON.stringify({
        completed: [subscriptionId],
      }),
      repository_allows_auto_merge: true,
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
  const { view, retry } = await commitTerraformVersion();
  const { get } = azureView(() => undefined);
  const worker = terraformGithubJobs(db, tenantId, github.git, { get });
  const opened = async (number: number) => {
    for (
      let run = 0;
      run < 5 &&
      !github.git.mergeWhenAllowed.mock.calls.some(([, pr]) => pr === number);
      run++
    )
      await worker.deploy(tenantId, envId);
    const pull = github.pulls.get(number);
    expect(pull?.state).toBe("open");
    if (!pull) throw new Error("Missing step pull request");
    return pull;
  };

  const first = await opened(1);
  first.headSha = "pushed-by-someone";
  await worker.deploy(tenantId, envId);
  expect(github.git.cancelAutoMerge).toHaveBeenCalledWith(
    expect.objectContaining({ owner: "test" }),
    1,
  );
  expect(github.git.close).toHaveBeenCalledWith(
    expect.objectContaining({ owner: "test" }),
    1,
  );
  expect(await view()).toMatchObject({
    status: "failed",
    error: "Terraform pull request branch changed after publication.",
  });

  await retry();
  const second = await opened(2);
  Object.assign(second, { state: "merged", headSha: "pushed-by-someone" });
  await worker.deploy(tenantId, envId);
  expect(await view()).toMatchObject({
    status: "failed",
    error: "Terraform pull request merged with an unexpected head.",
    terraformPullRequests: [
      { number: 1, status: "closed", foreignMerge: false },
      { number: 2, status: "closed", foreignMerge: true },
    ],
  });

  await retry();
  const third = await opened(3);
  third.state = "merged";
  const published = github.revisions.get("merge-3");
  if (!published) throw new Error("Missing merge revision");
  github.revisions.set("merge-3", new Map([...published, ["extra.tf", "x\n"]]));
  await worker.deploy(tenantId, envId);
  expect(github.git.changedFiles).toHaveBeenCalledWith(
    expect.objectContaining({ owner: "test" }),
    "merge-3",
  );
  expect(await view()).toMatchObject({
    status: "failed",
    error: "Terraform pull request merged with files outside its step.",
  });
  expect(github.git.cancelAutoMerge).toHaveBeenCalledTimes(1);
}, 60000);
