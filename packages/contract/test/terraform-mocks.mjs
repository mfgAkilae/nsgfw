import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { renderDataContracts } from "../dist/index.js";

const [, , cli = "terraform", major = "4"] = process.argv;
if (!["4", "5"].includes(major))
  throw new Error("Select azurerm major 4 or 5.");
const dir = await mkdtemp(join(tmpdir(), "nsgfw-contract-mock-"));
const rg =
  "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/test";
const network = rg + "/providers/Microsoft.Network/";
const id = network + "networkSecurityGroups/web";
const asg = network + "applicationSecurityGroups/app";
const subnet = network + "virtualNetworks/v/subnets/web";
const nic = network + "networkInterfaces/app";
const rule = {
  name: "default-deny",
  priority: 4096,
  access: "deny",
  protocol: "*",
  source: ["*"],
  destination: ["*"],
  sourcePorts: "*",
  destinationPorts: "*",
  origin: { kind: "system", element: "denyAll" },
};
const target = renderDataContracts({
  instanceId: "sandbox-instance",
  engineVersion: "1",
  revision: "fixture-1",
  roots: [
    {
      root: ".",
      nsgs: [
        {
          policy: {
            zoneId: "web",
            managedNsgId: id,
            inbound: [rule],
            outbound: [],
          },
          contentVersion: 2,
          location: "eastus",
          flushConnection: false,
        },
      ],
      asgs: [{ id: asg, contentVersion: 1, location: "eastus" }],
      subnetAssociations: [{ subnetId: subnet, managedNsgId: id }],
      asgMemberships: [{ networkInterfaceId: nic, asgId: asg }],
    },
  ],
});
try {
  await copyFile(
    new URL("../hcl/nsgfw.tf", import.meta.url),
    join(dir, "nsgfw.tf"),
  );
  await mkdir(join(dir, "matrix"));
  // A child module narrows the selected major without modifying the shipped HCL.
  await writeFile(
    join(dir, "matrix.tf"),
    'module "provider_matrix" { source = "./matrix" }\n',
  );
  await writeFile(
    join(dir, "matrix", "versions.tf"),
    `terraform {
  required_providers {
    azurerm = { source = "hashicorp/azurerm", version = "~> ${major}.0" }
  }
}
`,
  );
  await writeFile(
    join(dir, "nsgfw.contract.json"),
    target["nsgfw.contract.json"],
  );
  await mkdir(join(dir, "tests"));
  await copyFile(
    new URL("./default.tftest.hcl", import.meta.url),
    join(dir, "tests", "default.tftest.hcl"),
  );
  for (const args of [
    ["init", "-backend=false", "-input=false"],
    ["validate"],
    ["test"],
  ])
    execFileSync(cli, args, { cwd: dir, stdio: "inherit" });
} finally {
  await rm(dir, { recursive: true, force: true });
}
