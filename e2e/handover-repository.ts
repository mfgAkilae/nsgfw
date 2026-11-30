import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubApp } from "../packages/git/dist/index.js";
import { importFixture, vnetId } from "./onboarding-fixture.ts";

export const handoverRepository = {
  owner: "fixture",
  name: "network",
  baseBranch: "release/network",
  pathPattern: ".",
  contractVersion: 1,
  autoMerge: false,
  applyTimeoutMinutes: 120,
};

export async function startHandoverRepository(retainedSubnet: string) {
  const directory = await mkdtemp(join(tmpdir(), "nsgfw-handover-git-"));
  function git(...args: string[]) {
    return execFileSync("git", args, { cwd: directory, encoding: "utf8" });
  }
  git("init", "--quiet", "--initial-branch=" + handoverRepository.baseBranch);
  git("config", "user.email", "fixture@nsgfw.invalid");
  git("config", "user.name", "Local Git fixture");
  await mkdir(join(directory, "network"));
  const adopt = importFixture().nsgs?.[0]?.id;
  if (!adopt) throw new Error("Missing import fixture");
  const [, , subscription, , group, , , , vnet, , subnet] =
    retainedSubnet.split("/");
  if (!subscription || !group || !vnet || !subnet)
    throw new Error("Invalid retained subnet fixture");
  await writeFile(
    join(directory, "network/legacy.tf"),
    `
# resource "azapi_update_resource" "comment" { resource_id = "${vnetId}/subnets/adopt" }
/* resource "azurerm_subnet_network_security_group_association" "comment" {
  subnet_id = "${vnetId}/subnets/adopt"
} */
output "reference_only" {
  value = "${vnetId}/subnets/adopt"
}
import {
  to = azurerm_network_security_group.adopt
  id = "${adopt}"
}
resource "azurerm_network_security_group" "adopt" {
  name = "Legacy-adopt"
  location = "eastus"
  resource_group_name = "Legacy"
}
provider "azurerm" {
  alias = "retained"
  subscription_id = "${subscription}"
  features {}
}
resource "azurerm_subnet" "retained" {
  provider = azurerm.retained
  name = "${subnet}"
  virtual_network_name = "${vnet}"
  resource_group_name = "${group}"
  address_prefixes = ["10.0.0.0/24"]
}
`,
  );
  git("add", ".");
  git("commit", "--quiet", "-m", "Existing network writers");

  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let readMode = "available";
  let reads = 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "", "http://localhost");
    const path = decodeURIComponent(url.pathname);
    const repo =
      "/repos/" + handoverRepository.owner + "/" + handoverRepository.name;
    function json(value: unknown) {
      response.setHeader("Content-Type", "application/json");
      return response.end(JSON.stringify(value));
    }
    try {
      if (request.method === "GET" && path === repo + "/installation")
        return json({ id: 1 });
      if (
        request.method === "POST" &&
        path === "/app/installations/1/access_tokens"
      )
        return json({
          token: "local-fixture",
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        });
      if (request.method !== "GET" || !path.startsWith(repo + "/"))
        return response.writeHead(404).end();
      const resource = path.slice(repo.length + 1);
      if (resource === "git/ref/heads/" + handoverRepository.baseBranch) {
        reads++;
        if (readMode === "denied") return response.writeHead(403).end();
        return json({ object: { sha: git("rev-parse", "HEAD").trim() } });
      }
      if (/^git\/commits\/[a-f0-9]{40}$/.test(resource))
        return json({
          tree: {
            sha: git("rev-parse", resource.slice(12) + "^{tree}").trim(),
          },
        });
      if (/^git\/trees\/[a-f0-9]{40}$/.test(resource)) {
        const entries = git("ls-tree", "-rz", resource.slice(10))
          .split("\0")
          .filter(Boolean);
        return json({
          truncated: readMode === "truncated",
          tree: entries.map((entry) => {
            const [metadata, file] = entry.split("\t");
            const [mode, type] = (metadata ?? "").split(" ");
            return { mode, type, path: file };
          }),
        });
      }
      const revision = url.searchParams.get("ref");
      if (
        /^contents\/network\/(?:legacy|current|dynamic|template|modules)\.tf$/.test(
          resource,
        ) &&
        revision &&
        /^[a-f0-9]{40}$/.test(revision)
      ) {
        if (readMode === "missing") return response.writeHead(404).end();
        if (readMode === "moving") {
          git(
            "commit",
            "--quiet",
            "--allow-empty",
            "-m",
            "Concurrent branch change",
          );
          readMode = "available";
        }
        const file = git(
          "show",
          revision + ":" + resource.slice("contents/".length),
        );
        return json({
          encoding: "base64",
          content: Buffer.from(file).toString("base64"),
          size: Buffer.byteLength(file) + (readMode === "partial" ? 1 : 0),
        });
      }
      response.writeHead(404).end();
    } catch {
      response.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing fixture address");
  return {
    reader: githubApp({
      appId: "1",
      privateKeySecret: "local-fixture",
      readSecret: () =>
        Promise.resolve(
          privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        ),
      fetch: (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        return fetch(
          "http://127.0.0.1:" +
            String(address.port) +
            url.pathname +
            url.search,
          init,
        );
      },
    }),
    reads: () => reads,
    revision: () => git("rev-parse", "HEAD").trim(),
    mode: (mode: string) => {
      readMode = mode;
    },
    moveWriter() {
      git("mv", "network/legacy.tf", "network/current.tf");
      git("commit", "--quiet", "-m", "Move existing network writers");
    },
    async addDynamicWriter() {
      await writeFile(
        join(directory, "network/dynamic.tf"),
        `
resource "azurerm_subnet" "dynamic" {
  name = var.subnet_name
  resource_group_name = var.resource_group
  virtual_network_name = var.vnet_name
  address_prefixes = ["10.0.1.0/24"]
}
`,
      );
      git("add", "network/dynamic.tf");
      git("commit", "--quiet", "-m", "Add a dynamic resource");
    },
    removeDynamicWriter() {
      git("rm", "--quiet", "network/dynamic.tf");
      git("commit", "--quiet", "-m", "Remove the dynamic resource");
    },
    async useTemplate() {
      git("mv", "network/legacy.tf", "network/legacy.txt");
      const template = {
        $schema:
          "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
        contentVersion: "1.0.0.0",
        resources: [
          {
            type: "Microsoft.Network/networkSecurityGroups",
            apiVersion: "2024-05-01",
            name: "Legacy-adopt",
            location: "eastus",
          },
        ],
      };
      await writeFile(
        join(directory, "network/template.tf"),
        `
provider "azurerm" {
  subscription_id = "${subscription}"
  features {}
}
resource "azurerm_resource_group_template_deployment" "legacy" {
  name = "legacy"
  resource_group_name = "Legacy"
  deployment_mode = "Incremental"
  template_content = ${JSON.stringify(JSON.stringify(template))}
}
`,
      );
      git("add", ".");
      git(
        "commit",
        "--quiet",
        "-m",
        "Manage the legacy NSG with an ARM template",
      );
    },
    async changeModule(version: string) {
      await writeFile(
        join(directory, "network/modules.tf"),
        `
module "legacy" {
  source = "Azure/network/azurerm"
  version = ${JSON.stringify(version)}
}
`,
      );
      git("add", "network/modules.tf");
      git("commit", "--quiet", "-m", "Switch to a different network module");
    },
    restoreWriter() {
      git("rm", "--quiet", "network/template.tf", "network/modules.tf");
      git("mv", "network/legacy.txt", "network/legacy.tf");
      git("commit", "--quiet", "-m", "Restore the static network writer");
    },
    async close() {
      server.close();
      await rm(directory, { recursive: true });
    },
  };
}
