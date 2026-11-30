import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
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

it("opens a pull request per step on Azure DevOps, follows auto-complete and observes the merge in Azure", async () => {
  const { devops, github, git } = await azureDevOpsEnvironment();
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

  // Azure shows the Deployed state until the pipeline applies a merge.
  const applied = new Map<string, unknown>();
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
    const bytes = devops.file(commit, "nsgfw.contract.json");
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
      }[];
    }>();
  };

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
  const retry = await app.inject({
    method: "POST",
    url: "/api/deployments/" + envId + "/1/retry",
    headers: { origin },
    cookies: owner,
  });
  expect(retry.statusCode, retry.body).toBe(202);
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
