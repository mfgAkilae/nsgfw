import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import {
  armDifferences,
  azureEnvironmentAccess,
  azureRead,
} from "@nsgfw/azure";
import {
  confirmedTerraformRoots,
  pendingHandoverMarkers,
  verifyHandoverMarkers,
  runDriftCheck,
  saveNetworkRead,
  saveTerraformCommitConfirmations,
  sharedReadBudget,
} from "@nsgfw/db";
import {
  armSecurityRules,
  createTranslationSnapshot,
  versionWriteState,
  type NsgRule,
  type TranslationSnapshot,
} from "@nsgfw/engine";
import type { AddressObject, Workload, Zone } from "@nsgfw/model";
import type {
  DeploymentDetail,
  DriftReport,
  TerraformCommitRootView,
} from "@nsgfw/model/deployments";
import type { NetworkObservation } from "@nsgfw/model/inventory";
import { driftFixture } from "../../../packages/azure/test/drift-fixture.js";
import { fakeCredential } from "../../../packages/azure/test/inventory-fixture.js";
import { addWorkloads } from "../../../e2e/onboarding-fixture.js";
import { splitRoleGrants } from "../../../scripts/split-role-grants.ts";
import {
  ruleBaseValues,
  translationValues,
} from "../../../packages/db/src/version-values.js";
import { publishVersion } from "../../../packages/db/src/versions.js";
import { publicationLock } from "../../../packages/db/src/deployment-plan.js";
import { up as terraformManagedAsg } from "../../../packages/db/src/migrations/052-terraform-managed-asg.js";
import { fenceTerraformDispatch } from "../../../packages/db/src/migrations/060-handover-markers.js";
import { commitPrecheck } from "../src/deployment-precheck.js";
import { applyHandover } from "../src/recovery-handover.js";
import { driftJobs } from "../src/drift-worker.js";
import { checkTerraformContracts } from "../src/terraform-drift.js";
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
  restartServer,
  schema,
  session,
  subscriptionId,
  tenantId,
  workspace,
  zone,
  type Cookies,
} from "./publication-fixture.js";

import { copyInstance } from "./recovery-fixture.js";

const path = "nsgfw.contract.json";
const actor = { id: randomUUID(), name: "Terraform member step fixture" };
const network =
  "/subscriptions/" +
  subscriptionId +
  "/resourcegroups/test/providers/microsoft.network/";
const nicId = (name: string) => network + "networkinterfaces/" + name;
const asgId = (name: string) =>
  network + "applicationsecuritygroups/asg-" + name + "-estate";
const pair = (nic: string, asg: string) =>
  nicId(nic) + "|" + asgId(asg).toLowerCase();
const data: Zone = {
  ...zone,
  id: "data",
  name: "Data",
  subnetId: zone.vnetId + "/subnets/data",
  managedNsgId: network + "networksecuritygroups/nsg-data",
  prefixes: ["10.0.1.0/24"],
};
const ips: Record<string, string> = {
  "vm-web1": "10.0.0.4",
  "vm-web2": "10.0.0.5",
  "vm-app1": "10.0.0.6",
};
const external = network + "applicationsecuritygroups/asg-team-owned";
const snapshotInventory = {
  ...inventory,
  subnets: [zone, data].map((z) => ({
    id: z.subnetId,
    vnetId: z.vnetId,
    prefixes: z.prefixes,
    region: "eastus",
  })),
};
const first = createTranslationSnapshot(
  { ...base, zones: [zone, data] },
  snapshotInventory,
);

function rule(
  name: string,
  priority: number,
  source: string,
  port: number | "*",
  asg = true,
): NsgRule {
  return {
    name,
    description: "Terraform member step fixture",
    priority,
    source: [source],
    destination: ["*"],
    sourcePartition: asg ? ["asg", 1] : ["prefix", 4],
    destinationPartition: ["any"],
    origin: { kind: "rule", ruleId: name },
    access: "allow",
    protocol: port === "*" ? "*" : "Tcp",
    sourcePorts: "*",
    destinationPorts: port === "*" ? "*" : { from: port, to: port },
  };
}
// The Zone of the network interfaces lets them out, so their membership
// decides at the inbound side of data.
const egress = rule("allow-out", 100, "10.0.0.0/24", "*", false);
function policies(inbound: NsgRule[]) {
  return first.nsgs.map((n) =>
    n.zoneId === zone.id
      ? { ...n, outbound: [egress, ...n.outbound] }
      : { ...n, inbound: [...inbound, ...n.inbound] },
  );
}
type ManagedObject = Extract<AddressObject, { kind: "managedAsg" }>;
function object(
  id: string,
  members: string[],
  moved: Record<string, string> = {},
): ManagedObject {
  return {
    kind: "managedAsg",
    id,
    name: id,
    workloads: members.map((name) => ({
      kind: "nic" as const,
      id: nicId(name),
      name,
      vnetId: zone.vnetId,
      environmentId: envId,
      managedAsgId: asgId(id),
      addresses: [
        { subnetId: zone.subnetId, address: moved[name] ?? ips[name] ?? "" },
      ],
    })),
  };
}
function version(
  addresses: ManagedObject[],
  inbound: NsgRule[],
): TranslationSnapshot {
  return {
    ...first,
    base: { ...first.base, addresses },
    nsgs: policies(inbound),
  };
}
const v1 = version(
  [object("admins", ["vm-web1"]), object("batch", ["vm-web2"])],
  [
    rule("rdp", 101, asgId("admins"), 3389),
    rule("sql", 102, asgId("batch"), 1433),
  ],
);
const v2 = version(
  [object("batch", ["vm-web2", "vm-app1"])],
  [
    rule("sql", 102, asgId("batch"), 1433),
    rule("https", 103, "10.0.0.0/24", 443, false),
  ],
);

async function publish(
  number: number,
  snapshot: TranslationSnapshot,
  previous = number - 1,
) {
  const setId = randomUUID();
  await db.transaction().execute(async (trx) => {
    await publicationLock.execute(trx);
    await sql`insert into user_preferences(tenant_id,object_id) values(${tenantId},${actor.id}) on conflict do nothing`.execute(
      trx,
    );
    await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision) values(${setId},${tenantId},${actor.id},${previous},1)`.execute(
      trx,
    );
    await publishVersion(
      trx,
      number,
      actor,
      { setId, revision: 1, token: "test", description: "Member steps" },
      ruleBaseValues(snapshot.base),
      [
        ...translationValues(snapshot),
        { kind: "setting", id: "settleSeconds", value: 1 },
      ],
      "0".repeat(64),
      snapshot,
      () => {},
    );
  });
}

async function terraformEnvironment(bootstrapped = true) {
  await db
    .updateTable("environment")
    .set({
      deployment_mode: "Terraform",
      terraform_bootstrapped: bootstrapped,
      terraform_bootstrap_state: JSON.stringify({
        completed: bootstrapped ? [subscriptionId] : [],
      }),
      terraform_settings: JSON.stringify({
        owner: "test",
        name: "terraform",
        baseBranch: "main",
        pathPattern: ".",
        autoMerge: false,
        contractVersion: 1,
        applyTimeoutMinutes: 120,
      }),
    })
    .where("id", "=", envId)
    .execute();
}

interface Resource {
  id: string;
  location?: string;
  tags?: Record<string, string>;
  properties: Record<string, unknown>;
}
interface IpConfiguration {
  name: string;
  properties: {
    privateIPAddress: string;
    privateIPAddressVersion: string;
    subnet: { id: string };
    applicationSecurityGroups: { id: string }[];
  };
}
interface Contract {
  revision: string;
  nsgs: Record<
    string,
    {
      location: string;
      flushConnection: boolean;
      tags: Record<string, string>;
      securityRules: { name: string }[];
    }
  >;
  subnetAssociations: Record<string, { nsgKey: string }>;
  asgs: Record<string, { location: string; tags: Record<string, string> }>;
  asgMemberships: Record<
    string,
    { networkInterfaceId: string; asgKey: string }
  >;
  imports: { asgMemberships: Record<string, string> };
}

/** Azure in a Terraform Environment whose NSGs, subnets and network
 * interfaces match the Deployed state. */
async function estate() {
  await terraformEnvironment();
  const { id: instance } = await db
    .selectFrom("nsgfw_instance")
    .select("id")
    .executeTakeFirstOrThrow();
  const azure = new Map<string, Resource>();
  const deployed = versionWriteState({ ...first, nsgs: policies([]) });
  for (const z of [zone, data]) {
    const policy = deployed.nsgs.find((n) => n.zoneId === z.id);
    const subnet = deployed.subnets.find((s) => s.zoneId === z.id);
    if (!policy || !subnet) throw Error("Missing baseline");
    const baseline = {
      kind: "nsg",
      location: "eastus",
      rules: armSecurityRules(policy),
      tags: {
        "nsgfw-managed-by": instance,
        "nsgfw-zone": z.id,
        "nsgfw-version": "0",
      },
      flushConnection: false,
    };
    for (const [kind, id, value, state] of [
      ["nsg", z.managedNsgId, policy, baseline],
      ["subnet", z.subnetId, subnet, null],
    ] as const)
      await sql`insert into deployed_state(environment_id,kind,resource_id,value,arm_state) values(${envId},${kind},${id},${JSON.stringify(value)}::jsonb,${state && JSON.stringify(state)}::jsonb)
        on conflict(environment_id,kind,resource_id) do update set value=excluded.value,arm_state=excluded.arm_state`.execute(
        db,
      );
    azure.set(z.subnetId.toLowerCase(), {
      id: z.subnetId,
      properties: {
        addressPrefix: z.prefixes[0],
        networkSecurityGroup: { id: z.managedNsgId },
        provisioningState: "Succeeded",
      },
    });
    azure.set(z.managedNsgId.toLowerCase(), {
      id: z.managedNsgId,
      location: "eastus",
      tags: { ...baseline.tags },
      properties: {
        securityRules: structuredClone(baseline.rules),
        provisioningState: "Succeeded",
        flushConnection: false,
      },
    });
  }
  for (const [name, ip] of Object.entries(ips)) {
    const configurations: IpConfiguration[] = [
      {
        name: "primary",
        properties: {
          privateIPAddress: ip,
          privateIPAddressVersion: "IPv4",
          subnet: { id: zone.subnetId },
          applicationSecurityGroups:
            name === "vm-web1" ? [{ id: external }] : [],
        },
      },
    ];
    if (name === "vm-web1")
      configurations.push({
        name: "v6",
        properties: {
          privateIPAddress: "2001:db8::4",
          privateIPAddressVersion: "IPv6",
          subnet: { id: zone.subnetId },
          applicationSecurityGroups: [],
        },
      });
    azure.set(nicId(name), {
      id: nicId(name),
      location: "eastus",
      properties: {
        provisioningState: "Succeeded",
        ipConfigurations: configurations,
      },
    });
  }
  return azure;
}

/** The repository pipeline applies a merged Data contract. Like
 * azurerm_network_interface_application_security_group_association (v4 and
 * v5), a membership collects the ASGs of every IP configuration of the
 * network interface, IPv6 included, and writes them on the IPv4 ones. Terraform
 * creates an association of its state again when Azure lost it. An association
 * outside the state that Azure already holds must be imported: creating it
 * fails, and an import of one Azure lacks fails too. */
function apply(
  azure: Map<string, Resource>,
  contract: Contract,
  prior: Contract | undefined,
) {
  for (const [id, nsg] of Object.entries(contract.nsgs)) {
    const live = azure.get(id) ?? { id, properties: {} };
    azure.set(id, live);
    live.location = nsg.location;
    live.tags = { ...live.tags, ...nsg.tags };
    live.properties = {
      ...live.properties,
      securityRules: structuredClone(nsg.securityRules),
      flushConnection: nsg.flushConnection,
    };
  }
  for (const [id, association] of Object.entries(contract.subnetAssociations))
    (azure.get(id) ?? { properties: {} }).properties.networkSecurityGroup = {
      id: association.nsgKey,
    };
  // Terraform destroys what its state holds and the contract leaves out.
  for (const id of Object.keys(prior?.subnetAssociations ?? {}))
    if (!(id in contract.subnetAssociations))
      delete azure.get(id)?.properties.networkSecurityGroup;
  for (const id of Object.keys(prior?.nsgs ?? {}))
    if (!(id in contract.nsgs)) azure.delete(id);
  for (const [id, asg] of Object.entries(contract.asgs))
    azure.set(id, {
      id,
      location: asg.location,
      tags: { ...asg.tags },
      properties: { provisioningState: "Succeeded" },
    });
  const configurations = (entry: Contract["asgMemberships"][string]) => {
    const nic = azure.get(entry.networkInterfaceId.toLowerCase());
    if (!nic) throw Error("Missing network interface");
    return nic.properties.ipConfigurations as IpConfiguration[];
  };
  const ipv4 = (config: IpConfiguration) =>
    config.properties.privateIPAddressVersion === "IPv4";
  const member = (entry: Contract["asgMemberships"][string], join: boolean) => {
    // The refresh drops an association whose network interface is gone.
    if (!join && !azure.has(entry.networkInterfaceId.toLowerCase())) return;
    const configs = configurations(entry);
    const held = new Map(
      configs.flatMap((config) =>
        config.properties.applicationSecurityGroups.map(
          (ref) => [ref.id.toLowerCase(), ref.id] as const,
        ),
      ),
    );
    if (join) held.set(entry.asgKey, entry.asgKey);
    else held.delete(entry.asgKey);
    for (const config of configs.filter(ipv4))
      config.properties.applicationSecurityGroups = [...held.values()].map(
        (id) => ({ id }),
      );
  };
  const holds = (entry: Contract["asgMemberships"][string]) =>
    configurations(entry)
      .filter(ipv4)
      .every((config) =>
        config.properties.applicationSecurityGroups.some(
          (ref) => ref.id.toLowerCase() === entry.asgKey,
        ),
      );
  const exists = (entry: Contract["asgMemberships"][string]) =>
    configurations(entry).some((config) =>
      config.properties.applicationSecurityGroups.some(
        (ref) => ref.id.toLowerCase() === entry.asgKey,
      ),
    );
  // Terraform destroys an association before the Managed ASG it references.
  for (const [key, entry] of Object.entries(prior?.asgMemberships ?? {}))
    if (!(key in contract.asgMemberships)) member(entry, false);
  for (const [key, entry] of Object.entries(contract.asgMemberships)) {
    if (key in (prior?.asgMemberships ?? {})) {
      if (!holds(entry)) member(entry, true);
    } else if (key in contract.imports.asgMemberships) {
      if (!exists(entry))
        throw Error("Cannot import non-existent remote object " + key);
    } else if (exists(entry))
      throw Error(
        "A resource with the ID " + key + " already exists - import it",
      );
    else member(entry, true);
  }
  for (const id of Object.keys(prior?.asgs ?? {}))
    if (!(id in contract.asgs)) azure.delete(id);
}

// The previous Deployment finished long ago: its writes leave no Settle
// barrier that would set the writes of the next one apart.
async function settledBefore() {
  await sql`update arm_resource_write set confirmed_at=confirmed_at-interval '1 minute',
    succeeded_at=succeeded_at-interval '1 minute' where environment_id=${envId} and status='confirmed'`.execute(
    db,
  );
}

async function job() {
  return (
    await sql<{
      status: string;
      version: number;
      error: string | null;
    }>`select status,version,error from arm_deployment where environment_id=${envId}
    order by version desc limit 1`.execute(db)
  ).rows[0];
}

function pipeline(azure: Map<string, Resource>) {
  const repository = terraformGitFixture();
  const terraform = terraformGithubJobs(db, tenantId, repository.git, {
    get: (id) => Promise.resolve(azure.get(id.toLowerCase()) ?? null),
  });
  let applied: Contract | undefined;
  /** The pipeline applies a merged contract to Azure. */
  function applyContract(contract: Contract) {
    apply(azure, contract, applied);
    applied = contract;
  }
  /** Merge the next pull request once nsgfw opened it, and apply it unless
   * the pipeline runs late. */
  async function step(pipelineRuns = true) {
    const number = repository.pulls.size + 1;
    await expect
      .poll(
        async () => {
          await terraform.deploy(tenantId, envId);
          return repository.pulls.size;
        },
        { timeout: 20000, interval: 100 },
      )
      .toBe(number);
    const bytes = repository.revisions
      .get("merge-" + String(number))
      ?.get(path);
    const pull = repository.pulls.get(number);
    if (!bytes || !pull) throw Error("Missing Terraform pull request");
    const contract = JSON.parse(bytes) as Contract;
    pull.state = "merged";
    repository.revisions.set("main", new Map([[path, bytes]]));
    if (pipelineRuns) applyContract(contract);
    return contract;
  }
  async function settle(number: number, status = "deployed") {
    await expect
      .poll(
        async () => {
          await terraform.deploy(tenantId, envId);
          return job();
        },
        { timeout: 20000, interval: 100 },
      )
      .toMatchObject({ version: number, status });
  }
  async function deploy(number: number, steps: number) {
    const contracts: Contract[] = [];
    for (let index = 0; index < steps; index++) contracts.push(await step());
    await settle(number);
    return contracts;
  }
  return {
    ...repository,
    terraform,
    step,
    settle,
    deploy,
    apply: applyContract,
  };
}

/** The Drift poll compares Azure with the Deployed state, as in ARM mode. */
async function driftPoll(azure: Map<string, Resource>) {
  await runDriftCheck(db, tenantId, envId, {
    authorize: async () => {},
    authorizeMembership: async () => {},
    changes: () => Promise.resolve(new Set()),
    observe: (id, target) =>
      Promise.resolve(
        armDifferences(azure.get(id.toLowerCase()) ?? null, target),
      ),
    securityLayers: () =>
      Promise.resolve({
        avnm: new Map(),
        nic: new Map(),
        applicability: new Map(),
      }),
  });
}

function ipConfigurations(azure: Map<string, Resource>, name: string) {
  const nic = azure.get(nicId(name));
  if (!nic) throw Error("Missing network interface " + name);
  return nic.properties.ipConfigurations as IpConfiguration[];
}

async function detail(number: number) {
  const response = await app.inject({
    url: "/api/deployments/" + envId + "/" + String(number),
    cookies: await session(randomUUID()),
  });
  expect(response.statusCode).toBe(200);
  return response.json<DeploymentDetail>();
}

/** The Terraform root on Deployments → Drift. */
async function driftRoot(cookies: Cookies) {
  const response = await app.inject({ url: "/api/deployments/drift", cookies });
  expect(response.statusCode, response.body).toBe(200);
  const report = response.json<DriftReport>();
  const found = report.terraform?.[0];
  if (!found) throw Error("Missing Terraform root");
  return { report, root: found };
}

async function requestOverwrite(cookies: Cookies, reviewed: string) {
  const requested = await app.inject({
    method: "POST",
    url: "/api/deployments/drift/terraform-overwrite",
    headers: { origin },
    cookies,
    payload: { environmentId: envId, root: ".", reviewed },
  });
  expect(requested.statusCode, requested.body).toBe(202);
}

/** Someone puts an ASG on the IPv6 IP configuration of vm-web1 alone. */
function foreignIpv6Asg(azure: Map<string, Resource>) {
  const foreign = network + "applicationsecuritygroups/asg-foreign";
  const v6 = ipConfigurations(azure, "vm-web1").find(
    (c) => c.properties.privateIPAddressVersion === "IPv6",
  );
  if (!v6) throw Error("Missing IPv6 IP configuration");
  v6.properties.applicationSecurityGroups = [{ id: foreign }];
  return foreign;
}

const memberships = (contract: Contract | undefined) =>
  Object.keys(contract?.asgMemberships ?? {}).sort();
const managedAsgs = (contract: Contract | undefined) =>
  Object.keys(contract?.asgs ?? {}).sort();
const ruleNames = (contract: Contract | undefined) =>
  (contract?.nsgs[data.managedNsgId.toLowerCase()]?.securityRules ?? []).map(
    (r) => r.name,
  );

it("previews and commits a Managed ASG in a bootstrapped Terraform root through REST and plans it empty in the first pull request", async () => {
  await terraformEnvironment(false);
  const admin = await session(randomUUID());
  await allowCommit(admin);
  const subnet = {
    id: zone.subnetId,
    vnetId: zone.vnetId,
    name: "edge",
    region: "eastus",
    prefixes: zone.prefixes,
    privateEndpointNetworkPolicies: "Enabled" as const,
    privateEndpointIps: [],
    nsgId: zone.managedNsgId,
    reasons: [],
  };
  const observed: NetworkObservation = {
    vnets: [
      {
        id: zone.vnetId,
        name: "estate",
        region: "eastus",
        addressSpaces: ["10.0.0.0/16"],
        peerings: [],
      },
    ],
    subnets: [
      subnet,
      {
        ...subnet,
        id: subnet.id + "-idle",
        prefixes: ["10.0.7.0/24"],
        nsgId: null,
      },
    ],
    networkInterfaces: [],
    privateEndpoints: [],
    privateEndpointSubnetIds: [],
    externalAsgs: [],
  };
  addWorkloads(observed, zone.subnetId, subnet.id + "-idle");
  const { revision } = await db
    .selectFrom("environment")
    .select("revision")
    .where("id", "=", envId)
    .executeTakeFirstOrThrow();
  await saveNetworkRead(db, envId, revision, observed);
  const baseline = await edit(admin, "initial", "Initial inventory", "create", {
    enabled: false,
  });
  expect((await post(app, admin, baseline)).statusCode).toBe(201);
  const catalog = (
    await app.inject({ url: "/api/objects/workloads", cookies: admin })
  ).json<{ workload: Workload }[]>();
  const nic = catalog.find((c) => c.workload.name === "web-primary")?.workload;
  if (!nic) throw Error("Missing workload candidate");
  const created = await app.inject({
    method: "PUT",
    url: "/api/objects/addresses/payments",
    cookies: admin,
    headers: { origin },
    payload: {
      token: (await workspace(admin)).token,
      verb: "create",
      object: {
        id: "payments",
        name: "Payments",
        kind: "managedAsg",
        workloads: [nic.id],
      },
    },
  });
  expect(created.statusCode, created.body).toBe(200);
  // Without a bootstrapped root no pull request can carry the membership.
  await expect
    .poll(
      async () =>
        (
          await app.inject({
            url: "/api/change-sets/current/preview",
            cookies: admin,
          })
        ).json<{ summary: { reason?: string } | null }>().summary?.reason,
      { timeout: 10000 },
    )
    .toBe("managedAsgWriterRequired");
  await terraformEnvironment();
  const draft = await edit(admin, "access", "Payments access", "create", {
    source: ["payments"],
    destination: [zone.id],
    action: "allow",
  });
  const preview = (
    await app.inject({
      url:
        "/api/change-sets/" +
        draft.setId +
        "/previews/" +
        String(draft.revision),
      cookies: admin,
    })
  ).json<{ artifact: import("@nsgfw/engine").DraftPreview }>().artifact;
  expect(preview.status).toBe("ready");
  if (preview.status !== "ready") throw Error("Preview blocked");
  const asg = network + "applicationsecuritygroups/asg-payments-estate";
  expect(preview.preview.managedAsgs).toMatchObject([
    { kind: "added", after: { id: asg, members: [{ id: nic.id }] } },
  ]);
  const committed = await post(app, admin, draft);
  expect(committed.statusCode, committed.body).toBe(201);

  const { git, terraform } = pipeline(new Map());
  await terraform.deploy(tenantId, envId);
  expect(git.publish).not.toHaveBeenCalled();
  // The ASG is created empty in the first pull request, the join follows in
  // its own, and the NSG that references the ASG comes last.
  expect(
    (
      await sql`select id,terraform_step from arm_resource_write where environment_id=${envId} and version=2 order by position`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    { id: "asg:" + asg, terraform_step: 0 },
    { id: "nic1:" + nic.id.toLowerCase(), terraform_step: 1 },
    { id: "nsg:" + zone.managedNsgId.toLowerCase(), terraform_step: 2 },
  ]);
  const {
    rows: [stage],
  } = await sql<{
    files: Record<string, string>;
  }>`select files from terraform_stage where environment_id=${envId} and version=2 and position=0`.execute(
    db,
  );
  const contract = JSON.parse(stage?.files[path] ?? "{}") as Contract;
  expect(managedAsgs(contract)).toEqual([asg]);
  expect(contract.asgs[asg]?.tags).toMatchObject({ "nsgfw-version": "2" });
  expect(contract.asgMemberships).toEqual({});
}, 60000);

it("puts each member step into its own pull request after Azure shows the previous one, and deletes the emptied ASG in the last", async () => {
  const azure = await estate();
  const { terraform, deploy } = pipeline(azure);
  await publish(1, v1);
  const created = await deploy(1, 3);
  expect(created.map((c) => c.revision)).toEqual([
    "v1-step0",
    "v1-step1",
    "v1-step2",
  ]);
  // Both ASGs are created empty, the joins follow, and the NSG rules that
  // reference the ASGs come last. Every pull request carries the whole root.
  expect(created.map(managedAsgs)).toEqual([
    [asgId("admins"), asgId("batch")],
    [asgId("admins"), asgId("batch")],
    [asgId("admins"), asgId("batch")],
  ]);
  expect(created.map(memberships)).toEqual([
    [],
    [pair("vm-web1", "admins"), pair("vm-web2", "batch")],
    [pair("vm-web1", "admins"), pair("vm-web2", "batch")],
  ]);
  expect(created.map((c) => ruleNames(c).includes("rdp"))).toEqual([
    false,
    false,
    true,
  ]);

  await settledBefore();
  await publish(2, v2);
  const changed = await deploy(2, 3);
  // The leave only closes, so it goes first. The emptied ASG goes with the
  // join in the last pull request.
  expect(changed.map(memberships)).toEqual([
    [pair("vm-web2", "batch")],
    [pair("vm-web2", "batch")],
    [pair("vm-app1", "batch"), pair("vm-web2", "batch")],
  ]);
  expect(changed.map(managedAsgs)).toEqual([
    [asgId("admins"), asgId("batch")],
    [asgId("admins"), asgId("batch")],
    [asgId("batch")],
  ]);
  expect(changed.map((c) => ruleNames(c).includes("https"))).toEqual([
    false,
    true,
    true,
  ]);
  const { rows: stages } = await sql<{
    position: number;
    write_ids: string[];
    opened_at: Date;
    succeeded: Date;
  }>`select s.position,s.write_ids,s.opened_at,
      (select max(w.succeeded_at) from arm_resource_write w where w.environment_id=s.environment_id
        and w.version=s.version and w.id=any(s.write_ids)) succeeded
    from terraform_stage s where s.environment_id=${envId} and s.version=2 order by s.position`.execute(
    db,
  );
  expect(stages.map((s) => [...s.write_ids].sort())).toEqual([
    ["nic1:" + nicId("vm-web1")],
    ["nsg:" + data.managedNsgId.toLowerCase()],
    ["asg:" + asgId("admins"), "nic2:" + nicId("vm-app1")],
  ]);
  // A step behind a member-step boundary opens a Settle time after Azure
  // showed the step before it.
  for (const [before, after] of [
    [stages[0], stages[1]],
    [stages[1], stages[2]],
  ])
    expect(
      (after?.opened_at.getTime() ?? 0) - (before?.succeeded.getTime() ?? 0),
    ).toBeGreaterThanOrEqual(1000);
  const view = await detail(2);
  expect(view.status).toBe("deployed");
  expect(view.writes.map((w) => [w.kind, w.status])).toEqual([
    ["updateNic", "confirmed"],
    ["updateNsg", "confirmed"],
    ["updateNic", "confirmed"],
    ["deleteAsg", "confirmed"],
  ]);
  // The leave kept the team's ASG and the IPv6 IP configuration.
  const web1 = azure.get(nicId("vm-web1"))?.properties
    .ipConfigurations as IpConfiguration[];
  expect(
    web1.map((c) => c.properties.applicationSecurityGroups.map((a) => a.id)),
  ).toEqual([[external], []]);
  expect(azure.has(asgId("admins"))).toBe(false);
  expect(
    (
      await sql`select kind,lower(resource_id) id,value->'asgs' asgs from deployed_member order by kind,resource_id`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    { kind: "asg", id: asgId("batch"), asgs: null },
    { kind: "nic", id: nicId("vm-app1"), asgs: [asgId("batch")] },
    { kind: "nic", id: nicId("vm-web1"), asgs: [] },
    { kind: "nic", id: nicId("vm-web2"), asgs: [asgId("batch")] },
  ]);
  expect(await terraform.due()).not.toContainEqual({
    id: envId,
    tenant_id: tenantId,
  });
  // The Drift poll compares the confirmed membership with Azure as in ARM
  // mode and finds nothing after the pipeline applied every step (#112).
  const observed: string[] = [];
  await runDriftCheck(db, tenantId, envId, {
    authorize: async () => {},
    authorizeMembership: async () => {},
    changes: () => Promise.resolve(new Set()),
    observe: (id, target) => {
      observed.push(id);
      return Promise.resolve(
        armDifferences(azure.get(id.toLowerCase()) ?? null, target),
      );
    },
    securityLayers: () =>
      Promise.resolve({
        avnm: new Map(),
        nic: new Map(),
        applicability: new Map(),
      }),
  });
  expect(observed).toEqual(
    expect.arrayContaining([
      asgId("batch"),
      nicId("vm-app1"),
      nicId("vm-web2"),
      data.managedNsgId.toLowerCase(),
    ]),
  );
  expect(
    (
      await sql`select resource_id,differences from resource_drift where environment_id=${envId}`.execute(
        db,
      )
    ).rows,
  ).toEqual([]);
}, 90000);

/** The Zone of the network interfaces references both ASGs, so every
 * leave of blue bounds every join of green: one barrier, not six edges
 * (#221). */
function tiers(blue: string[], green: string[], withBlue: boolean) {
  return {
    ...first,
    base: {
      ...first.base,
      addresses: [
        ...(blue.length ? [object("blue", blue)] : []),
        object("green", green),
      ],
    },
    nsgs: first.nsgs.map((n) =>
      n.zoneId === zone.id
        ? {
            ...n,
            inbound: [
              ...(withBlue
                ? [rule("blue-metrics", 101, asgId("blue"), 9100)]
                : []),
              rule("green-metrics", 102, asgId("green"), 9101),
              ...n.inbound,
            ],
            outbound: [egress, ...n.outbound],
          }
        : {
            ...n,
            inbound: [
              ...(withBlue ? [rule("blue-pg", 101, asgId("blue"), 5432)] : []),
              rule("green-sql", 102, asgId("green"), 1433),
              ...n.inbound,
            ],
          },
    ),
  };
}

it("opens no pull request for a member-step barrier and opens the joins behind it a Settle time after the leaves (#221)", async () => {
  const azure = await estate();
  const { deploy } = pipeline(azure);
  await publish(1, tiers(["vm-web1", "vm-web2", "vm-app1"], ["vm-web1"], true));
  await deploy(1, 3);
  await settledBefore();
  await publish(2, tiers([], ["vm-web1", "vm-web2", "vm-app1"], false));
  await deploy(2, 3);
  const { rows } = await sql<{
    id: string;
    kind: string;
    status: string;
    terraform_step: number | null;
  }>`select id,kind,status,terraform_step from arm_resource_write
    where environment_id=${envId} and version=2 order by position,id`.execute(
    db,
  );
  // Issue 230: the leaves hold the two NSG writes through a barrier too.
  const barriers = rows.filter((w) => w.kind === "memberBarrier");
  expect(barriers).toHaveLength(2);
  for (const barrier of barriers)
    expect(barrier).toMatchObject({
      status: "confirmed",
      terraform_step: null,
    });
  const { rows: stages } = await sql<{
    write_ids: string[];
    opened_at: Date;
    succeeded: Date;
  }>`select s.write_ids,s.opened_at,
      (select max(w.succeeded_at) from arm_resource_write w where w.environment_id=s.environment_id
        and w.version=s.version and w.id=any(s.write_ids)) succeeded
    from terraform_stage s where s.environment_id=${envId} and s.version=2 order by s.position`.execute(
    db,
  );
  expect(stages.map((s) => [...s.write_ids].sort())).toEqual([
    ["vm-app1", "vm-web1", "vm-web2"].map((n) => "nic1:" + nicId(n)),
    [
      "nsg:" + data.managedNsgId.toLowerCase(),
      "nsg:" + zone.managedNsgId.toLowerCase(),
    ].sort(),
    [
      "asg:" + asgId("blue"),
      "nic2:" + nicId("vm-app1"),
      "nic2:" + nicId("vm-web2"),
    ],
  ]);
  expect(
    (stages[2]?.opened_at.getTime() ?? 0) -
      (stages[0]?.succeeded.getTime() ?? 0),
  ).toBeGreaterThanOrEqual(1000);
  expect((await detail(2)).totalWrites).toBe(rows.length - barriers.length);
}, 90000);

it("holds a member-step barrier and the joins behind it when its leaves time out, and a Retry of a leave releases them (#221)", async () => {
  const azure = await estate();
  const { pulls, revisions, terraform, deploy, step, settle, apply } =
    pipeline(azure);
  await publish(1, tiers(["vm-web1", "vm-web2", "vm-app1"], ["vm-web1"], true));
  await deploy(1, 3);
  await settledBefore();
  await publish(2, tiers([], ["vm-web1", "vm-web2", "vm-app1"], false));
  // The pipeline does not apply the leaves before the apply timeout.
  await step(false);
  await expect
    .poll(
      async () => {
        await terraform.deploy(tenantId, envId);
        return (
          await sql<{
            status: string;
          }>`select status from terraform_stage where environment_id=${envId} and version=2`.execute(
            db,
          )
        ).rows[0]?.status;
      },
      { timeout: 20000, interval: 100 },
    )
    .toBe("merged");
  await sql`update terraform_stage set merged_at=merged_at-interval '3 hours'
    where environment_id=${envId} and version=2`.execute(db);
  await settle(2, "failed");
  const states = async () =>
    (
      await sql<{
        kind: string;
        status: string;
        error: string | null;
      }>`select kind,status,error from arm_resource_write where environment_id=${envId} and version=2
        and (kind='memberBarrier' or id like 'nic2:%') order by position,id`.execute(
        db,
      )
    ).rows.map((w) => [w.kind, w.status, w.error]);
  /** Merge and apply every pull request the worker opens until the
   * Deployment ends. */
  let merged = pulls.size;
  const run = async () => {
    const limit = pulls.size + 5;
    for (;;) {
      await terraform.deploy(tenantId, envId);
      if ((await job())?.status !== "running") return;
      while (merged < pulls.size) {
        merged++;
        const bytes = revisions.get("merge-" + String(merged))?.get(path);
        const pull = pulls.get(merged);
        if (!bytes || !pull) throw Error("Missing Terraform pull request");
        pull.state = "merged";
        revisions.set("main", new Map([[path, bytes]]));
        apply(JSON.parse(bytes) as Contract);
      }
      if (pulls.size > limit) throw Error("Too many pull requests");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const retry = async (writeId?: string) => {
    const response = await app.inject({
      method: "POST",
      url: "/api/deployments/" + envId + "/2/retry",
      headers: { origin },
      cookies: await session(randomUUID()),
      ...(writeId && { payload: { writeId } }),
    });
    expect(response.statusCode, response.body).toBe(202);
  };
  // The leaves failed as one pull request; the barriers before the NSG
  // writes (issue 230) and before the joins, and the joins, stay unsent.
  expect(await states()).toEqual([
    ["memberBarrier", "pending", null],
    ["memberBarrier", "pending", null],
    ["updateNic", "pending", null],
    ["updateNic", "pending", null],
  ]);
  // A Retry of a leave writes its pull request again and releases them.
  await retry("nic1:" + nicId("vm-web1"));
  await run();
  expect(await job()).toMatchObject({ version: 2, status: "deployed" });
  expect((await states()).map(([, status]) => status)).toEqual([
    "confirmed",
    "confirmed",
    "confirmed",
    "confirmed",
  ]);
}, 90000);

it("ends a Terraform Deployment whose writes are held for member steps as failed, as an ARM Deployment", async () => {
  const azure = await estate();
  const { pulls, terraform, deploy, step, settle } = pipeline(azure);
  await publish(1, v1);
  await deploy(1, 3);
  await settledBefore();
  await publish(2, v2);
  // The worker plans Version 2. A write it cannot order behind the member
  // steps is held, and the join and the ASG delete wait behind it.
  await terraform.deploy(tenantId, envId);
  await sql`update arm_resource_write set status='failed',error='Managed ASG member steps required.'
    where environment_id=${envId} and version=2 and id=${"nsg:" + data.managedNsgId.toLowerCase()}`.execute(
    db,
  );
  const leave = await step();
  expect(memberships(leave)).toEqual([pair("vm-web2", "batch")]);
  await settle(2, "failed");
  expect(await job()).toMatchObject({
    error: "Managed ASG member steps required.",
  });
  expect(pulls.size).toBe(4);
  const view = await detail(2);
  // The writes behind the held one end with it.
  expect(view.writes.map((w) => [w.kind, w.status, w.error])).toEqual([
    ["updateNic", "confirmed", null],
    ["updateNsg", "failed", "Managed ASG member steps required."],
    ["updateNic", "failed", "Dependency failed."],
    ["deleteAsg", "failed", "Dependency failed."],
  ]);
}, 90000);

it("plans a Terraform Environment again when a Commit opens or closes its Managed ASG hold", async () => {
  const azure = await estate();
  const { pulls, terraform, deploy } = pipeline(azure);
  await publish(1, v1);
  await deploy(1, 3);
  // A new IPv4 address of a member changes the hold but no NSG: the rule
  // references the ASG inside its VNet.
  await publish(
    2,
    version(
      [
        object("admins", ["vm-web1"], { "vm-web1": "10.0.0.14" }),
        object("batch", ["vm-web2"]),
      ],
      [
        rule("rdp", 101, asgId("admins"), 3389),
        rule("sql", 102, asgId("batch"), 1433),
      ],
    ),
  );
  expect(
    (
      await sql`select first_version,end_version from managed_asg_hold where id=${envId} order by first_version`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    { first_version: 1, end_version: 2 },
    { first_version: 2, end_version: null },
  ]);
  expect(await job()).toMatchObject({ version: 2, status: "queued" });
  await expect
    .poll(
      async () => {
        await terraform.deploy(tenantId, envId);
        return job();
      },
      { timeout: 20000, interval: 100 },
    )
    .toMatchObject({ version: 2, status: "deployed" });
  expect(pulls.size).toBe(3);
}, 90000);

it("fences a Terraform worker without member steps and plans the Deployment it held again after migration 052", async () => {
  const lease = (...configured: [string, string][]) =>
    db.transaction().execute(async (trx) => {
      await sql`select set_config('nsgfw.inventory_worker','037',true),set_config('nsgfw.peer_worker','1',true),set_config('nsgfw.recovery_worker','027',true),set_config('nsgfw.handover_worker','031',true),set_config('nsgfw.arm_write_order','020',true),set_config('nsgfw.arm_regional_worker','022a',true),
        set_config('nsgfw.managed_asg_planner','042',true),set_config('nsgfw.terraform_worker','054',true),set_config('nsgfw.terraform_providers','045',true)`.execute(
        trx,
      );
      for (const [name, value] of configured)
        await sql`select set_config(${name},${value},true)`.execute(trx);
      const { rows } =
        await sql`insert into arm_environment_lease(environment_id,owner,expires_at)
        values(${envId},${randomUUID()},now()+interval '1 minute') returning owner`.execute(
          trx,
        );
      await sql`delete from arm_environment_lease where environment_id=${envId}`.execute(
        trx,
      );
      return rows.length;
    });
  const azure = await estate();
  expect(await lease()).toBe(0);
  expect(await lease(["nsgfw.terraform_members", "052"])).toBe(0);
  expect(await lease(["nsgfw.terraform_imports", "055"])).toBe(0);
  expect(
    await lease(
      ["nsgfw.terraform_members", "052"],
      ["nsgfw.terraform_imports", "055"],
    ),
  ).toBe(1);

  await publish(1, v1);
  const nsg = data.managedNsgId.toLowerCase();
  // A 045 worker materialized the plan without member steps, held the NSG
  // write and left the Deployment running.
  await sql`update arm_deployment set status='running',write_order_recorded=true,plan_version=1,member_steps_planned=true
    where environment_id=${envId} and version=1`.execute(db);
  await sql`insert into arm_resource_write(environment_id,version,id,position,resource_id,kind,target,engine_value,dependencies,scopes,status,error,terraform_step)
    values(${envId},1,${"nsg:" + nsg},0,${data.managedNsgId},'updateNsg','{}'::jsonb,'{}'::jsonb,'[]'::jsonb,'[]'::jsonb,'failed','Managed ASG member steps required.',0)`.execute(
    db,
  );
  await db.transaction().execute(async (trx) => {
    await terraformManagedAsg(trx);
    // Running 052 again put back its own fence; restore the current one.
    await fenceTerraformDispatch(trx);
  });
  expect(
    (
      await sql`select member_steps_planned from arm_deployment where environment_id=${envId} and version=1`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ member_steps_planned: false }]);
  const { deploy } = pipeline(azure);
  const contracts = await deploy(1, 3);
  expect(contracts.map(memberships)).toEqual([
    [],
    [pair("vm-web1", "admins"), pair("vm-web2", "batch")],
    [pair("vm-web1", "admins"), pair("vm-web2", "batch")],
  ]);
  expect(ruleNames(contracts[2])).toContain("rdp");
}, 90000);

it("refuses a member step on a network interface whose IPv6 IP configuration holds an ASG that its IPv4 ones lack, before the pull request opens", async () => {
  const azure = await estate();
  // The provider would copy this ASG onto the IPv4 IP configuration.
  const foreign = network + "applicationsecuritygroups/asg-foreign";
  const web1 = ipConfigurations(azure, "vm-web1");
  const v6 = web1.find((c) => c.properties.privateIPAddressVersion === "IPv6");
  if (!v6) throw Error("Missing IPv6 IP configuration");
  v6.properties.applicationSecurityGroups = [{ id: foreign }];
  const { pulls, step, settle } = pipeline(azure);
  await publish(1, v1);
  // The ASGs are created empty first; no network interface is written yet.
  expect(memberships(await step())).toEqual([]);
  await settle(1, "failed");
  expect(pulls.size).toBe(1);
  const failure = (await job())?.error ?? "";
  expect(failure).toContain(nicId("vm-web1"));
  expect(failure).toContain(foreign);
  expect(
    web1.map((c) => c.properties.applicationSecurityGroups.map((a) => a.id)),
  ).toEqual([[external], [foreign]]);
}, 90000);

it("shows membership Drift of a Terraform root in its Overwrite, whose pull request restores the lost association", async () => {
  const azure = await estate();
  const { git, pulls, terraform, deploy, step } = pipeline(azure);
  await publish(1, v1);
  await deploy(1, 3);
  // Someone takes vm-web2 out of its Managed ASG by hand.
  const [web2] = ipConfigurations(azure, "vm-web2");
  if (!web2) throw Error("Missing IP configuration");
  web2.properties.applicationSecurityGroups = [];
  await driftPoll(azure);
  await checkTerraformContracts(db, tenantId, envId, git);
  const owner = await session(randomUUID());
  const root = async () => {
    const response = await app.inject({
      url: "/api/deployments/drift",
      cookies: owner,
    });
    expect(response.statusCode, response.body).toBe(200);
    const found = response.json<DriftReport>().terraform?.[0];
    if (!found) throw Error("Missing Terraform root");
    return found;
  };
  const reviewed = await root();
  expect(reviewed).toMatchObject({
    resources: [nicId("vm-web2")],
    canOverwrite: true,
  });
  const requested = await app.inject({
    method: "POST",
    url: "/api/deployments/drift/terraform-overwrite",
    headers: { origin },
    cookies: owner,
    payload: { environmentId: envId, root: ".", reviewed: reviewed.reviewed },
  });
  expect(requested.statusCode, requested.body).toBe(202);
  // The pull request writes the Deployed membership with a new revision.
  const restored = await step();
  expect(pulls.size).toBe(4);
  expect(memberships(restored)).toEqual([
    pair("vm-web1", "admins"),
    pair("vm-web2", "batch"),
  ]);
  expect(web2.properties.applicationSecurityGroups).toEqual([
    { id: asgId("batch").toLowerCase() },
  ]);
  await expect
    .poll(
      async () => {
        await terraform.deploy(tenantId, envId);
        return (await root()).overwrite?.status;
      },
      { timeout: 20000, interval: 100 },
    )
    .toBe("observed");
  expect(
    (
      await sql`select resource_id from resource_drift where environment_id=${envId}`.execute(
        db,
      )
    ).rows,
  ).toEqual([]);
  expect((await root()).resources).toEqual([]);
}, 90000);

it("lets a later Version write a Managed ASG step again that the pipeline applied after the apply timeout", async () => {
  const azure = await estate();
  const { terraform, step, settle, deploy, apply: applyLate } = pipeline(azure);
  await publish(1, v1);
  const created = await step(false);
  expect(managedAsgs(created)).toEqual([asgId("admins"), asgId("batch")]);
  await expect
    .poll(
      async () => {
        await terraform.deploy(tenantId, envId);
        return (
          await sql<{
            status: string;
          }>`select status from terraform_stage where environment_id=${envId} and version=1`.execute(
            db,
          )
        ).rows[0]?.status;
      },
      { timeout: 20000, interval: 100 },
    )
    .toBe("merged");
  await sql`update terraform_stage set merged_at=merged_at-interval '3 hours'
    where environment_id=${envId} and version=1`.execute(db);
  await settle(1, "failed");
  expect(await job()).toMatchObject({
    error:
      "Terraform pull request merged, but Azure did not show the contract before the apply timeout.",
  });
  // The pipeline applies the step after all. Terraform keeps both ASGs in
  // its state; the Deployed state of nsgfw has neither.
  applyLate(created);
  expect(azure.get(asgId("admins"))?.tags).toMatchObject({
    "nsgfw-version": "1",
  });
  await publish(2, v1);
  const contracts = await deploy(2, 3);
  expect(contracts.map(memberships)).toEqual([
    [],
    [pair("vm-web1", "admins"), pair("vm-web2", "batch")],
    [pair("vm-web1", "admins"), pair("vm-web2", "batch")],
  ]);
  expect(azure.get(asgId("admins"))?.tags).toMatchObject({
    "nsgfw-version": "2",
  });
  expect(
    (
      await sql`select kind,lower(resource_id) id from deployed_member order by kind,resource_id`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    { kind: "asg", id: asgId("admins") },
    { kind: "asg", id: asgId("batch") },
    { kind: "nic", id: nicId("vm-web1") },
    { kind: "nic", id: nicId("vm-web2") },
  ]);
}, 90000);

it("holds the whole root while a deleted member network interface is still pinned, until a Version drops it", async () => {
  const azure = await estate();
  const { pulls, deploy, settle } = pipeline(azure);
  const sqlRule = rule("sql", 102, asgId("batch"), 1433);
  const https = rule("https", 103, "10.0.0.0/24", 443, false);
  const ssh = rule("ssh", 104, "10.0.0.0/24", 22, false);
  await publish(
    1,
    version([object("batch", ["vm-web2", "vm-app1"])], [sqlRule]),
  );
  await deploy(1, 3);
  azure.delete(nicId("vm-app1"));
  await settledBefore();
  // A change to an NSG alone still re-applies every membership of the root,
  // so the pre-check of its pull request reads the deleted interface too.
  await publish(
    2,
    version([object("batch", ["vm-web2", "vm-app1"])], [sqlRule, https]),
  );
  await settle(2, "failed");
  expect(await job()).toMatchObject({ error: "Drift: " + nicId("vm-app1") });
  expect(pulls.size).toBe(3);
  // The Version of the inventory Adopt no longer pins the interface, and the
  // inventory poll proved the deletion.
  await publish(
    3,
    version([object("batch", ["vm-web2"])], [sqlRule, https, ssh]),
  );
  await sql`insert into inventory_poll(environment_id,revision,facts)
    values(${envId},1,${JSON.stringify({ deletedMembers: [nicId("vm-app1")] })}::jsonb)
    on conflict(environment_id) do update set facts=inventory_poll.facts||excluded.facts`.execute(
    db,
  );
  const [contract] = await deploy(3, 1);
  expect(memberships(contract)).toEqual([pair("vm-web2", "batch")]);
  expect(ruleNames(contract)).toEqual(
    expect.arrayContaining(["sql", "https", "ssh"]),
  );
}, 90000);

it("treats a join someone made by hand before its pull request as Drift when no merged step that timed out holds it", async () => {
  const azure = await estate();
  const { pulls, step, settle } = pipeline(azure);
  await publish(1, v1);
  expect(memberships(await step())).toEqual([]);
  // Someone puts vm-web2 into its Managed ASG by hand, exactly as the next
  // step plans it. Terraform would not hold that association, so a later
  // leave would destroy nothing.
  const [web2] = ipConfigurations(azure, "vm-web2");
  if (!web2) throw Error("Missing IP configuration");
  web2.properties.applicationSecurityGroups = [{ id: asgId("batch") }];
  await settle(1, "failed");
  expect(await job()).toMatchObject({ error: "Drift: " + nicId("vm-web2") });
  expect(pulls.size).toBe(1);
}, 90000);

it("lets a later Version write joins again that the pipeline applied after the apply timeout of their merged step", async () => {
  const azure = await estate();
  const {
    pulls,
    terraform,
    step,
    settle,
    deploy,
    apply: applyLate,
  } = pipeline(azure);
  await publish(1, v1);
  await step();
  const joined = await step(false);
  const both = [pair("vm-web1", "admins"), pair("vm-web2", "batch")];
  expect(memberships(joined)).toEqual(both);
  await expect
    .poll(
      async () => {
        await terraform.deploy(tenantId, envId);
        return (
          await sql<{
            status: string;
          }>`select status from terraform_stage where environment_id=${envId} and version=1 and position=1`.execute(
            db,
          )
        ).rows[0]?.status;
      },
      { timeout: 20000, interval: 100 },
    )
    .toBe("merged");
  await sql`update terraform_stage set merged_at=merged_at-interval '3 hours'
    where environment_id=${envId} and version=1 and position=1`.execute(db);
  await settle(1, "failed");
  // The pipeline applies the joins after all. Terraform holds both
  // associations; the Deployed state of nsgfw has neither.
  applyLate(joined);
  await settledBefore();
  await publish(2, v1);
  const contracts = await deploy(2, 2);
  expect(contracts.map(memberships)).toEqual([both, both]);
  expect(pulls.size).toBe(4);
  expect(
    (
      await sql`select lower(resource_id) id,value->'asgs' asgs from deployed_member where kind='nic' order by resource_id`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    { id: nicId("vm-web1"), asgs: [asgId("admins")] },
    { id: nicId("vm-web2"), asgs: [asgId("batch")] },
  ]);
}, 90000);

it("lets a step that writes no association pass while a network interface holds an ASG on IPv6 alone, and refuses a membership write on it", async () => {
  const azure = await estate();
  const { pulls, deploy, settle } = pipeline(azure);
  await publish(1, v1);
  await deploy(1, 3);
  const foreign = foreignIpv6Asg(azure);
  await settledBefore();
  // An NSG change alone creates and deletes no association, so the provider
  // writes no network interface.
  await publish(
    2,
    version(
      [object("admins", ["vm-web1"]), object("batch", ["vm-web2"])],
      [
        rule("rdp", 101, asgId("admins"), 3389),
        rule("sql", 102, asgId("batch"), 1433),
        rule("https", 103, "10.0.0.0/24", 443, false),
      ],
    ),
  );
  const [nsgOnly] = await deploy(2, 1);
  expect(memberships(nsgOnly)).toEqual([
    pair("vm-web1", "admins"),
    pair("vm-web2", "batch"),
  ]);
  expect(ruleNames(nsgOnly)).toContain("https");
  // The leave of vm-web1 would copy the foreign ASG onto IPv4.
  await settledBefore();
  await publish(3, v2);
  await settle(3, "failed");
  const failure = (await job())?.error ?? "";
  expect(failure).toContain(nicId("vm-web1"));
  expect(failure).toContain(foreign);
  expect(pulls.size).toBe(4);
  expect(
    ipConfigurations(azure, "vm-web1").map((c) =>
      c.properties.applicationSecurityGroups.map((a) => a.id.toLowerCase()),
    ),
  ).toEqual([[external, asgId("admins")], [foreign]]);
}, 90000);

it("opens an Overwrite that leaves a network interface with an ASG on IPv6 alone untouched, and refuses one that would create its lost association again", async () => {
  const azure = await estate();
  const { git, pulls, terraform, deploy, step } = pipeline(azure);
  await publish(1, v1);
  await deploy(1, 3);
  const foreign = foreignIpv6Asg(azure);
  const owner = await session(randomUUID());
  const overwrite = async () => {
    await terraform.deploy(tenantId, envId);
    return (await driftRoot(owner)).root.overwrite;
  };
  // Someone takes vm-web2 out of its Managed ASG by hand. The Overwrite
  // creates that association alone.
  const [web2] = ipConfigurations(azure, "vm-web2");
  if (!web2) throw Error("Missing IP configuration");
  web2.properties.applicationSecurityGroups = [];
  await driftPoll(azure);
  await checkTerraformContracts(db, tenantId, envId, git);
  const first = (await driftRoot(owner)).root;
  expect(first).toMatchObject({
    resources: [nicId("vm-web2")],
    canOverwrite: true,
  });
  await requestOverwrite(owner, first.reviewed);
  await step();
  expect(pulls.size).toBe(4);
  await expect
    .poll(overwrite, { timeout: 20000, interval: 100 })
    .toMatchObject({ status: "observed" });
  // Then vm-web1 loses its association: creating it again would copy the
  // foreign ASG onto IPv4.
  const [web1] = ipConfigurations(azure, "vm-web1");
  if (!web1) throw Error("Missing IP configuration");
  web1.properties.applicationSecurityGroups = [{ id: external }];
  await sql`update drift_check set polled_through=null,reconciled_through=null
    where environment_id=${envId}`.execute(db);
  await driftPoll(azure);
  await checkTerraformContracts(db, tenantId, envId, git);
  const second = (await driftRoot(owner)).root;
  expect(second).toMatchObject({
    resources: [nicId("vm-web1")],
    canOverwrite: true,
  });
  await requestOverwrite(owner, second.reviewed);
  await expect
    .poll(overwrite, { timeout: 20000, interval: 100 })
    .toMatchObject({ status: "closed" });
  const error = (await overwrite())?.error ?? "";
  expect(error).toContain(nicId("vm-web1"));
  expect(error).toContain(foreign);
  expect(pulls.size).toBe(4);
}, 90000);

it("refuses a member step whose network interface gains an ASG on IPv6 alone after its pull request opened, before the automatic merge", async () => {
  const azure = await estate();
  await sql`update environment set terraform_settings=terraform_settings||'{"autoMerge":true}'::jsonb
    where id=${envId}`.execute(db);
  const { git, pulls, terraform, step, settle } = pipeline(azure);
  await publish(1, v1);
  expect(memberships(await step())).toEqual([]);
  await expect
    .poll(
      async () => {
        await terraform.deploy(tenantId, envId);
        return pulls.size;
      },
      { timeout: 20000, interval: 100 },
    )
    .toBe(2);
  const foreign = foreignIpv6Asg(azure);
  await settle(1, "failed");
  const failure = (await job())?.error ?? "";
  expect(failure).toContain(nicId("vm-web1"));
  expect(failure).toContain(foreign);
  expect(git.mergeWhenAllowed).toHaveBeenCalled();
  expect(pulls.get(2)?.state).toBe("closed");
}, 90000);

const adminsOnly = version(
  [object("admins", ["vm-web1"])],
  [rule("rdp", 101, asgId("admins"), 3389)],
);
// Drops the Managed ASG and changes the NSG; it writes no network interface.
const withoutAdmins = version(
  [],
  [rule("https", 103, "10.0.0.0/24", 443, false)],
);

/** A merged step joins vm-web1, which holds no confirmed membership, to the
 * admins ASG, and the pipeline applies it only after the apply timeout. */
async function lateJoin(azure: Map<string, Resource>) {
  const run = pipeline(azure);
  await publish(1, adminsOnly);
  await run.step();
  const joined = await run.step(false);
  expect(memberships(joined)).toEqual([pair("vm-web1", "admins")]);
  await expect
    .poll(
      async () => {
        await run.terraform.deploy(tenantId, envId);
        return (
          await sql<{
            status: string;
          }>`select status from terraform_stage where environment_id=${envId} and version=1 and position=1`.execute(
            db,
          )
        ).rows[0]?.status;
      },
      { timeout: 20000, interval: 100 },
    )
    .toBe("merged");
  await sql`update terraform_stage set merged_at=merged_at-interval '3 hours'
    where environment_id=${envId} and version=1 and position=1`.execute(db);
  await run.settle(1, "failed");
  run.apply(joined);
  await settledBefore();
  return run;
}

it("refuses a step that drops an association only a timed-out step put into the Terraform state when its network interface holds an ASG on IPv6 alone", async () => {
  const azure = await estate();
  const { pulls, settle } = await lateJoin(azure);
  const foreign = foreignIpv6Asg(azure);
  // The step writes no membership of vm-web1, but its apply deletes the
  // association the Terraform state holds, so the provider writes the
  // network interface.
  await publish(2, withoutAdmins);
  await settle(2, "failed");
  const failure = (await job())?.error ?? "";
  expect(failure).toContain(nicId("vm-web1"));
  expect(failure).toContain(foreign);
  expect(pulls.size).toBe(2);
  expect(
    ipConfigurations(azure, "vm-web1").map((c) =>
      c.properties.applicationSecurityGroups.map((a) => a.id.toLowerCase()),
    ),
  ).toEqual([[external, asgId("admins")], [foreign]]);
}, 90000);

it("lets a step drop an association only a timed-out step put into the Terraform state while its network interface holds no ASG on IPv6 alone", async () => {
  const azure = await estate();
  const { pulls, step, settle } = await lateJoin(azure);
  await publish(2, withoutAdmins);
  const dropped = await step();
  expect(memberships(dropped)).toEqual([]);
  await settle(2);
  expect(pulls.size).toBe(3);
  expect(
    ipConfigurations(azure, "vm-web1").map((c) =>
      c.properties.applicationSecurityGroups.map((a) => a.id.toLowerCase()),
    ),
  ).toEqual([[external], []]);
  expect(azure.has(asgId("admins"))).toBe(false);
}, 90000);

it("refuses an Overwrite whose apply drops an association only a timed-out step put into the Terraform state when its network interface holds an ASG on IPv6 alone", async () => {
  const azure = await estate();
  const { git, pulls, terraform } = await lateJoin(azure);
  const foreign = foreignIpv6Asg(azure);
  // Someone empties the NSG of data by hand.
  const nsg = azure.get(data.managedNsgId.toLowerCase());
  if (!nsg) throw Error("Missing NSG");
  nsg.properties.securityRules = [];
  await driftPoll(azure);
  await checkTerraformContracts(db, tenantId, envId, git);
  const owner = await session(randomUUID());
  const { root } = await driftRoot(owner);
  expect(root).toMatchObject({ canOverwrite: true });
  await requestOverwrite(owner, root.reviewed);
  const overwrite = async () => {
    await terraform.deploy(tenantId, envId);
    return (await driftRoot(owner)).root.overwrite;
  };
  await expect
    .poll(overwrite, { timeout: 20000, interval: 100 })
    .toMatchObject({ status: "closed" });
  const error = (await overwrite())?.error ?? "";
  expect(error).toContain(nicId("vm-web1"));
  expect(error).toContain(foreign);
  expect(pulls.size).toBe(2);
}, 90000);

it("treats a join that a timed-out step put into the Terraform state of the old root path as Drift after the root path moved", async () => {
  const azure = await estate();
  const { pulls, settle } = await lateJoin(azure);
  // The new root module starts with its own Terraform state, which does not
  // hold the association.
  await sql`update environment set terraform_settings=terraform_settings||'{"pathPattern":"moved/{subscriptionId}"}'::jsonb
    where id=${envId}`.execute(db);
  await publish(2, adminsOnly);
  await settle(2, "failed");
  expect(await job()).toMatchObject({ error: "Drift: " + nicId("vm-web1") });
  expect(pulls.size).toBe(2);
}, 90000);

const importKeys = (contract: Contract | undefined) =>
  Object.keys(contract?.imports.asgMemberships ?? {}).sort();
const asgsOf = (azure: Map<string, Resource>, name: string) =>
  ipConfigurations(azure, name).map((c) =>
    c.properties.applicationSecurityGroups.map((a) => a.id.toLowerCase()),
  );

it("removes Managed ASG memberships someone attached by hand through an Overwrite that imports them in one pull request and deletes them in the next", async () => {
  const azure = await estate();
  const { git, pulls, terraform, deploy, step } = pipeline(azure);
  await publish(1, v1);
  await deploy(1, 3);
  // Terraform holds neither association, so a plain apply cannot remove them.
  const [web1] = ipConfigurations(azure, "vm-web1");
  const [web2] = ipConfigurations(azure, "vm-web2");
  if (!web1 || !web2) throw Error("Missing IP configuration");
  web1.properties.applicationSecurityGroups.push({ id: asgId("batch") });
  web2.properties.applicationSecurityGroups.push({ id: asgId("admins") });
  await driftPoll(azure);
  await checkTerraformContracts(db, tenantId, envId, git);
  const owner = await session(randomUUID());
  const { root } = await driftRoot(owner);
  expect(root).toMatchObject({
    resources: [nicId("vm-web1"), nicId("vm-web2")],
    canOverwrite: true,
  });
  await requestOverwrite(owner, root.reviewed);
  const importing = await step();
  expect(pulls.size).toBe(4);
  expect(memberships(importing)).toEqual([
    pair("vm-web1", "admins"),
    pair("vm-web1", "batch"),
    pair("vm-web2", "admins"),
    pair("vm-web2", "batch"),
  ]);
  expect(importKeys(importing)).toEqual([
    pair("vm-web1", "batch"),
    pair("vm-web2", "admins"),
  ]);
  const removing = await step();
  expect(pulls.size).toBe(5);
  expect(memberships(removing)).toEqual([
    pair("vm-web1", "admins"),
    pair("vm-web2", "batch"),
  ]);
  expect(importKeys(removing)).toEqual([]);
  await expect
    .poll(
      async () => {
        await terraform.deploy(tenantId, envId);
        return (await driftRoot(owner)).root.overwrite?.status;
      },
      { timeout: 20000, interval: 100 },
    )
    .toBe("observed");
  expect(asgsOf(azure, "vm-web1")).toEqual([[external, asgId("admins")], []]);
  expect(asgsOf(azure, "vm-web2")).toEqual([[asgId("batch")]]);
  expect(
    (
      await sql`select resource_id from resource_drift where environment_id=${envId}`.execute(
        db,
      )
    ).rows,
  ).toEqual([]);
  expect((await driftRoot(owner)).root.resources).toEqual([]);
}, 90000);

/** Someone attaches batch to vm-web1 by hand, and an owner requests the
 * Overwrite of the root, which imports the association first. */
async function attachedOverwrite(
  azure: Map<string, Resource>,
  git: ReturnType<typeof pipeline>["git"],
) {
  const [web1] = ipConfigurations(azure, "vm-web1");
  if (!web1) throw Error("Missing IP configuration");
  web1.properties.applicationSecurityGroups.push({ id: asgId("batch") });
  await driftPoll(azure);
  await checkTerraformContracts(db, tenantId, envId, git);
  const owner = await session(randomUUID());
  await requestOverwrite(owner, (await driftRoot(owner)).root.reviewed);
}

/** Run the worker until nsgfw opened the given pull request. */
async function opened(
  { terraform, pulls }: ReturnType<typeof pipeline>,
  number: number,
) {
  await expect
    .poll(
      async () => {
        await terraform.deploy(tenantId, envId);
        return pulls.size;
      },
      { timeout: 20000, interval: 100 },
    )
    .toBe(number);
  const pull = pulls.get(number);
  if (pull?.state !== "open") throw Error("Missing open pull request");
  return pull;
}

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

async function withdrawals() {
  return (
    await sql<{
      subject: string;
      result: string;
    }>`select subject,result from audit_entry where action='withdrawAutoMerge' order by id`.execute(
      db,
    )
  ).rows;
}

it("withdraws auto-merge from the pull request that deletes the memberships an Overwrite imported when Recovery mode starts, and fails the Overwrite that someone merges in the mode", async () => {
  const azure = await estate();
  const scenario = pipeline(azure);
  const { git, pulls, revisions, terraform, deploy, step, apply } = scenario;
  await publish(1, v1);
  await deploy(1, 3);
  await attachedOverwrite(azure, git);
  expect(importKeys(await step())).toEqual([pair("vm-web1", "batch")]);
  // Azure cannot show an import, so the deleting pull request opens at once.
  const removal = await opened(scenario, 5);
  const bytes = revisions.get("merge-5")?.get(path);
  if (!bytes) throw Error("Missing Data contract");
  expect(importKeys(JSON.parse(bytes) as Contract)).toEqual([]);

  await startRecoveryMode();
  await terraform.deploy(tenantId, envId);
  expect(git.cancelAutoMerge).toHaveBeenCalledWith(
    expect.objectContaining({ owner: "test" }),
    5,
  );
  expect(await withdrawals()).toEqual([
    { subject: removal.url, result: "withdrawn" },
  ]);

  // Someone merges it in the mode, and the pipeline deletes the association.
  removal.state = "merged";
  revisions.set("main", new Map([[path, bytes]]));
  apply(JSON.parse(bytes) as Contract);
  expect(asgsOf(azure, "vm-web1")).toEqual([[external, asgId("admins")], []]);
  await terraform.deploy(tenantId, envId);
  await sql`update instance_recovery set since=null,reason=null`.execute(db);
  await terraform.deploy(tenantId, envId);
  await terraform.deploy(tenantId, envId);
  // Recovery mode ended every session.
  const reader = await session(randomUUID());
  expect((await driftRoot(reader)).root.overwrite).toMatchObject({
    status: "failed",
    number: 5,
    error: "The Overwrite pull request merged during Recovery mode.",
  });
  expect(
    (
      await sql`select position,status from terraform_stage
        where environment_id=${envId} and position>=3 order by position`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    { position: 3, status: "observed" },
    { position: 4, status: "closed" },
  ]);
  expect(pulls.size).toBe(5);
}, 90000);

it("fails an Overwrite whose import pull request someone merges in Recovery mode, opens no pull request to delete the association, and imports it again in the next Overwrite", async () => {
  const azure = await estate();
  const scenario = pipeline(azure);
  const { git, pulls, revisions, terraform, deploy, step, apply } = scenario;
  await publish(1, v1);
  await deploy(1, 3);
  await attachedOverwrite(azure, git);
  const importing = await opened(scenario, 4);
  const bytes = revisions.get("merge-4")?.get(path);
  if (!bytes) throw Error("Missing Data contract");
  expect(importKeys(JSON.parse(bytes) as Contract)).toEqual([
    pair("vm-web1", "batch"),
  ]);

  await startRecoveryMode();
  await terraform.deploy(tenantId, envId);
  expect(await withdrawals()).toEqual([
    { subject: importing.url, result: "withdrawn" },
  ]);
  // Someone merges it in the mode, and the pipeline imports the association.
  importing.state = "merged";
  revisions.set("main", new Map([[path, bytes]]));
  apply(JSON.parse(bytes) as Contract);
  await terraform.deploy(tenantId, envId);
  await sql`update instance_recovery set since=null,reason=null`.execute(db);
  for (let run = 0; run < 3; run++) await terraform.deploy(tenantId, envId);
  // Recovery mode ended every session.
  const next = await session(randomUUID());
  const { root } = await driftRoot(next);
  expect(root.overwrite).toMatchObject({
    status: "failed",
    number: 4,
    error: "The Overwrite pull request merged during Recovery mode.",
  });
  expect(pulls.size).toBe(4);
  expect(root.resources).toEqual([nicId("vm-web1")]);
  expect(asgsOf(azure, "vm-web1")[0]).toContain(asgId("batch").toLowerCase());

  // The next poll finds the merged import file as a hand edit. nsgfw never
  // counted that import, so the next Overwrite imports again.
  await sql`update terraform_contract_check set checked_at=null,
    attempted_at=now()-interval '1 minute' where environment_id=${envId}`.execute(
    db,
  );
  await driftPoll(azure);
  await checkTerraformContracts(db, tenantId, envId, git);
  const checked = (await driftRoot(next)).root;
  expect(checked.handEdit?.resources).toEqual([pair("vm-web1", "batch")]);
  await requestOverwrite(next, checked.reviewed);
  expect(importKeys(await step())).toEqual([pair("vm-web1", "batch")]);
  expect(importKeys(await step())).toEqual([]);
  await expect
    .poll(
      async () => {
        await terraform.deploy(tenantId, envId);
        return (await driftRoot(next)).root.overwrite?.status;
      },
      { timeout: 20000, interval: 100 },
    )
    .toBe("observed");
  expect(asgsOf(azure, "vm-web1")).toEqual([[external, asgId("admins")], []]);
}, 90000);

it("removes a Managed ASG that someone moved a network interface into by hand, after the import restored the membership it left", async () => {
  const azure = await estate();
  const { git, pulls, terraform, deploy, step } = pipeline(azure);
  await publish(1, v1);
  await deploy(1, 3);
  // Someone moves vm-web1 from admins to batch.
  const [web1] = ipConfigurations(azure, "vm-web1");
  if (!web1) throw Error("Missing IP configuration");
  web1.properties.applicationSecurityGroups = [
    { id: external },
    { id: asgId("batch") },
  ];
  await driftPoll(azure);
  await checkTerraformContracts(db, tenantId, envId, git);
  const owner = await session(randomUUID());
  const { root } = await driftRoot(owner);
  expect(root).toMatchObject({
    resources: [nicId("vm-web1")],
    canOverwrite: true,
  });
  await requestOverwrite(owner, root.reviewed);
  const importing = await step();
  expect(importKeys(importing)).toEqual([pair("vm-web1", "batch")]);
  // The import's apply puts vm-web1 back into admins, so Azure no longer
  // shows what the requester reviewed.
  expect(asgsOf(azure, "vm-web1")[0]?.sort()).toEqual(
    [external, asgId("admins"), asgId("batch")].sort(),
  );
  const removing = await step();
  expect(pulls.size).toBe(5);
  expect(memberships(removing)).toEqual([
    pair("vm-web1", "admins"),
    pair("vm-web2", "batch"),
  ]);
  expect(importKeys(removing)).toEqual([]);
  // The base branch holds the import's file, so the next Drift poll
  // compares it at once.
  expect(
    (
      await sql`select checked_at from terraform_contract_check where environment_id=${envId}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ checked_at: null }]);
  await expect
    .poll(
      async () => {
        await terraform.deploy(tenantId, envId);
        return (await driftRoot(owner)).root.overwrite?.status;
      },
      { timeout: 20000, interval: 100 },
    )
    .toBe("observed");
  expect(asgsOf(azure, "vm-web1")).toEqual([[external, asgId("admins")], []]);
  expect(
    (
      await sql`select resource_id from resource_drift where environment_id=${envId}`.execute(
        db,
      )
    ).rows,
  ).toEqual([]);
}, 90000);

it("lets the worker of split serving roles record the import stage of a Terraform Overwrite and the markers of a Handover", async () => {
  const suffix = randomUUID().replaceAll("-", "");
  const api = "api_" + suffix,
    worker = "runtime_" + suffix;
  await sql.raw(await splitRoleGrants(api, worker)).execute(db);
  expect(
    (
      await sql<{
        worker: boolean;
        api: boolean;
      }>`select has_column_privilege(${worker},'terraform_overwrite','import_position','UPDATE') worker,
        has_any_column_privilege(${api},'terraform_overwrite','UPDATE') api`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ worker: true, api: false }]);
  await sql
    .raw("grant usage on schema " + schema + " to " + worker)
    .execute(db);
  await db.transaction().execute(async (trx) => {
    await sql.raw("set local role " + worker).execute(trx);
    await sql`update terraform_overwrite set consumed=true,position=0,import_position=0 where false`.execute(
      trx,
    );
    await verifyHandoverMarkers(trx, envId, []);
    expect((await pendingHandoverMarkers(trx, tenantId)).size).toBe(0);
  });
});

/** vm-web1 left every Managed ASG, so no association of it is in the
 * Terraform state. Someone puts it into batch by hand. */
async function attachedOutsideEveryAsg(azure: Map<string, Resource>) {
  const run = pipeline(azure);
  await publish(1, v1);
  await run.deploy(1, 3);
  await settledBefore();
  await publish(2, v2);
  await run.deploy(2, 3);
  const [web1] = ipConfigurations(azure, "vm-web1");
  if (!web1) throw Error("Missing IP configuration");
  web1.properties.applicationSecurityGroups = [
    { id: external },
    { id: asgId("batch") },
  ];
  await driftPoll(azure);
  await checkTerraformContracts(db, tenantId, envId, run.git);
  const owner = await session(randomUUID());
  const overwrite = async () => {
    await run.terraform.deploy(tenantId, envId);
    return (await driftRoot(owner)).root.overwrite;
  };
  return { ...run, owner, overwrite };
}

it("removes a Managed ASG membership someone attached by hand to a network interface outside every Managed ASG", async () => {
  const azure = await estate();
  const { pulls, step, owner, overwrite } =
    await attachedOutsideEveryAsg(azure);
  const { root } = await driftRoot(owner);
  expect(root).toMatchObject({
    resources: [nicId("vm-web1")],
    canOverwrite: true,
  });
  await requestOverwrite(owner, root.reviewed);
  const importing = await step();
  expect(importKeys(importing)).toEqual([pair("vm-web1", "batch")]);
  expect(memberships(importing)).toContain(pair("vm-web1", "batch"));
  const removing = await step();
  expect(memberships(removing)).not.toContain(pair("vm-web1", "batch"));
  expect(importKeys(removing)).toEqual([]);
  expect(pulls.size).toBe(8);
  await expect
    .poll(overwrite, { timeout: 20000, interval: 100 })
    .toMatchObject({ status: "observed" });
  expect(asgsOf(azure, "vm-web1")).toEqual([[external], []]);
  expect((await driftRoot(owner)).root.resources).toEqual([]);
}, 90000);

it("refuses the Overwrite of a membership attached by hand before its import when deleting it would copy an ASG from IPv6 onto IPv4", async () => {
  const azure = await estate();
  const { pulls, owner, overwrite } = await attachedOutsideEveryAsg(azure);
  const foreign = foreignIpv6Asg(azure);
  const { root } = await driftRoot(owner);
  await requestOverwrite(owner, root.reviewed);
  await expect
    .poll(overwrite, { timeout: 20000, interval: 100 })
    .toMatchObject({ status: "closed" });
  const error = (await overwrite())?.error ?? "";
  expect(error).toContain(nicId("vm-web1"));
  expect(error).toContain(foreign);
  expect(pulls.size).toBe(6);
}, 90000);

it("keeps a Managed ASG that someone put on the IPv6 IP configuration alone of a network interface outside every Managed ASG out of its root's Overwrite", async () => {
  const azure = await estate();
  const run = pipeline(azure);
  await publish(1, v1);
  await run.deploy(1, 3);
  await settledBefore();
  await publish(2, v2);
  await run.deploy(2, 3);
  // No association can remove it: the provider writes IPv4 IP configurations.
  const v6 = ipConfigurations(azure, "vm-web1").find(
    (c) => c.properties.privateIPAddressVersion === "IPv6",
  );
  if (!v6) throw Error("Missing IPv6 IP configuration");
  v6.properties.applicationSecurityGroups = [{ id: asgId("batch") }];
  await driftPoll(azure);
  await checkTerraformContracts(db, tenantId, envId, run.git);
  const { report, root } = await driftRoot(await session(randomUUID()));
  expect(report.resources.map((r) => r.resourceId)).toContain(nicId("vm-web1"));
  expect(root).toMatchObject({ resources: [], canOverwrite: false });
}, 90000);

it("observes the Overwrite of a network interface outside every Managed ASG until its apply deleted the association a timed-out step put into the Terraform state", async () => {
  const azure = await estate();
  const { git, terraform, step, settle, apply, deploy } = pipeline(azure);
  await publish(1, v1);
  await deploy(1, 3);
  await settledBefore();
  await publish(2, v2);
  await deploy(2, 3);
  await settledBefore();
  // vm-web1 left every Managed ASG. Version 3 puts it into batch again, and
  // the pipeline applies that join only after the apply timeout.
  await publish(
    3,
    version(
      [object("batch", ["vm-web1", "vm-web2", "vm-app1"])],
      [
        rule("sql", 102, asgId("batch"), 1433),
        rule("https", 103, "10.0.0.0/24", 443, false),
      ],
    ),
  );
  const joined = await step(false);
  expect(memberships(joined)).toContain(pair("vm-web1", "batch"));
  await expect
    .poll(
      async () => {
        await terraform.deploy(tenantId, envId);
        return (
          await sql<{
            status: string;
          }>`select status from terraform_stage where environment_id=${envId} and version=3`.execute(
            db,
          )
        ).rows[0]?.status;
      },
      { timeout: 20000, interval: 100 },
    )
    .toBe("merged");
  await sql`update terraform_stage set merged_at=merged_at-interval '3 hours'
    where environment_id=${envId}`.execute(db);
  await settle(3, "failed");
  apply(joined);
  await driftPoll(azure);
  await checkTerraformContracts(db, tenantId, envId, git);
  const owner = await session(randomUUID());
  const { root } = await driftRoot(owner);
  expect(root).toMatchObject({
    resources: [nicId("vm-web1")],
    canOverwrite: true,
  });
  await requestOverwrite(owner, root.reviewed);
  const overwrite = async () => {
    await terraform.deploy(tenantId, envId);
    return (await driftRoot(owner)).root.overwrite;
  };
  // The Terraform state holds the association, so the apply deletes it
  // without an import. The pipeline runs late.
  const removing = await step(false);
  expect(importKeys(removing)).toEqual([]);
  expect(memberships(removing)).not.toContain(pair("vm-web1", "batch"));
  for (let tick = 0; tick < 3; tick++)
    expect(await overwrite()).toMatchObject({ status: "merged" });
  apply(removing);
  await expect
    .poll(overwrite, { timeout: 20000, interval: 100 })
    .toMatchObject({ status: "observed" });
  expect(asgsOf(azure, "vm-web1")).toEqual([[external], []]);
  expect((await driftRoot(owner)).root.resources).toEqual([]);
}, 90000);

it("imports a membership someone made by hand that the committer confirmed and the Version writes, and a later leave deletes it", async () => {
  const azure = await estate();
  const run = pipeline(azure);
  await publish(1, v1);
  await run.deploy(1, 3);
  const [web2] = ipConfigurations(azure, "vm-web2");
  if (!web2) throw Error("Missing IP configuration");
  web2.properties.applicationSecurityGroups.push({ id: asgId("admins") });
  await driftPoll(azure);
  await checkTerraformContracts(db, tenantId, envId, run.git);
  const { root } = await driftRoot(await session(randomUUID()));
  expect(root.resources).toEqual([nicId("vm-web2")]);
  await settledBefore();
  // The Version keeps vm-web2 in admins, as Azure shows it.
  const kept = version(
    [object("admins", ["vm-web1", "vm-web2"]), object("batch", ["vm-web2"])],
    [
      rule("rdp", 101, asgId("admins"), 3389),
      rule("sql", 102, asgId("batch"), 1433),
    ],
  );
  await publish(2, kept);
  const { rows, missing } = await confirmedTerraformRoots(
    db,
    tenantId,
    randomUUID(),
    1,
    [nicId("vm-web2")],
    [{ environmentId: envId, root: ".", reviewed: root.reviewed }],
    [{ scope: "instance", role: "editor" }],
  );
  expect(missing).toEqual([]);
  await saveTerraformCommitConfirmations(db, 2, rows);
  const [joined] = await run.deploy(2, 1);
  expect(memberships(joined)).toContain(pair("vm-web2", "admins"));
  expect(importKeys(joined)).toEqual([pair("vm-web2", "admins")]);
  expect(
    (
      await sql`select value->'asgs' asgs from deployed_member where kind='nic' and lower(resource_id)=${nicId("vm-web2")}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ asgs: [asgId("admins"), asgId("batch")].sort() }]);
  // Terraform now holds the association, so the leave deletes it.
  await settledBefore();
  await publish(3, v1);
  const [left] = await run.deploy(3, 1);
  expect(memberships(left)).not.toContain(pair("vm-web2", "admins"));
  expect(importKeys(left)).toEqual([]);
  expect(asgsOf(azure, "vm-web2")).toEqual([[asgId("batch")]]);
}, 90000);

it("commits a Version whose membership write meets the confirmed membership Drift of its network interface through stage 1, and refuses it once that Drift changed", async () => {
  const azure = await estate();
  const run = pipeline(azure);
  await publish(1, v1);
  await run.deploy(1, 3);
  const [web2] = ipConfigurations(azure, "vm-web2");
  if (!web2) throw Error("Missing IP configuration");
  const handMade = [{ id: asgId("batch") }, { id: asgId("admins") }];
  web2.properties.applicationSecurityGroups = [...handMade];
  await driftPoll(azure);
  await checkTerraformContracts(db, tenantId, envId, run.git);
  // Version 2 keeps vm-web2 in admins and is not deployed yet, so the next
  // Commit writes that membership.
  await publish(
    2,
    version(
      [object("admins", ["vm-web1", "vm-web2"]), object("batch", ["vm-web2"])],
      [
        rule("rdp", 101, asgId("admins"), 3389),
        rule("sql", 102, asgId("batch"), 1433),
      ],
    ),
  );
  await restartServer("app", {
    commitPrecheck: commitPrecheck(db, tenantId, {
      get: (id) => Promise.resolve(azure.get(id.toLowerCase()) ?? null),
      nsgUsage: () => Promise.resolve({ currentValue: 1, limit: 5000 }),
    }),
  });
  const owner = await session(randomUUID());
  await allowCommit(owner);
  const draft = await edit(owner, "probe", "Probe", "create");
  const roots = await app.inject({
    url:
      "/api/change-sets/" +
      draft.setId +
      "/previews/" +
      String(draft.revision) +
      "/terraform",
    cookies: owner,
  });
  expect(roots.statusCode, roots.body).toBe(200);
  const confirmations = roots
    .json<TerraformCommitRootView[]>()
    .filter((r) => r.open)
    .map((r) => ({
      environmentId: r.environmentId,
      root: r.root,
      reviewed: r.reviewed ?? "",
    }));
  expect(confirmations).toHaveLength(1);
  const request = { ...draft, terraformConfirmations: confirmations };
  // vm-web2 now lacks batch as well, beyond the confirmed finding.
  web2.properties.applicationSecurityGroups = [{ id: asgId("admins") }];
  const blocked = await post(app, owner, request);
  expect(blocked.statusCode).toBe(409);
  expect(blocked.json()).toMatchObject({ reason: "precheckFailed" });
  expect(blocked.json<{ detail: string }>().detail.toLowerCase()).toBe(
    "drift: " + nicId("vm-web2"),
  );
  web2.properties.applicationSecurityGroups = [...handMade];
  const committed = await post(app, owner, request);
  expect(committed.statusCode, committed.body).toBe(201);
}, 90000);

const nsgData = data.managedNsgId.toLowerCase();
const withHttps = version(
  [object("admins", ["vm-web1"]), object("batch", ["vm-web2"])],
  [
    rule("rdp", 101, asgId("admins"), 3389),
    rule("sql", 102, asgId("batch"), 1433),
    rule("https", 103, "10.0.0.0/24", 443, false),
  ],
);

/** Someone lets the NSG of data flush connections and takes vm-web2 out of
 * its Managed ASG. The next Version opens a port on that NSG alone, and its
 * committer confirms the findings of the root as the Commit dialog does. */
async function confirmedRoot(azure: Map<string, Resource>) {
  const run = pipeline(azure);
  await publish(1, v1);
  await run.deploy(1, 3);
  const nsg = azure.get(nsgData);
  const [web2] = ipConfigurations(azure, "vm-web2");
  if (!nsg || !web2) throw Error("Missing Azure fixture");
  nsg.properties.flushConnection = true;
  web2.properties.applicationSecurityGroups = [];
  await driftPoll(azure);
  await checkTerraformContracts(db, tenantId, envId, run.git);
  const { root } = await driftRoot(await session(randomUUID()));
  expect(root.resources).toEqual([nicId("vm-web2"), nsgData]);
  await settledBefore();
  await publish(2, withHttps);
  const { rows, missing } = await confirmedTerraformRoots(
    db,
    tenantId,
    randomUUID(),
    1,
    [data.managedNsgId],
    [{ environmentId: envId, root: ".", reviewed: root.reviewed }],
    [{ scope: "instance", role: "editor" }],
  );
  expect(missing).toEqual([]);
  expect(rows.map((row) => Object.keys(row.drift).sort())).toEqual([
    [nicId("vm-web2"), nsgData],
  ]);
  await saveTerraformCommitConfirmations(db, 2, rows);
  return { ...run, nsg, web2 };
}

it("lets a Commit confirm NSG and membership Drift of a Terraform root through the stage pre-check, and its pull request restores both", async () => {
  const azure = await estate();
  const { pulls, step, settle, nsg, web2 } = await confirmedRoot(azure);
  const contract = await step();
  expect(pulls.size).toBe(4);
  expect(ruleNames(contract)).toContain("https");
  expect(memberships(contract)).toEqual([
    pair("vm-web1", "admins"),
    pair("vm-web2", "batch"),
  ]);
  await settle(2);
  expect(nsg.properties.flushConnection).toBe(false);
  expect(web2.properties.applicationSecurityGroups).toEqual([
    { id: asgId("batch").toLowerCase() },
  ]);
}, 90000);

it("fails the stage pre-check of a confirmed root once its membership Drift changed after the Commit", async () => {
  const azure = await estate();
  const { pulls, settle, web2 } = await confirmedRoot(azure);
  // vm-web2 now holds the admins ASG as well, beyond the confirmed finding.
  web2.properties.applicationSecurityGroups = [{ id: asgId("admins") }];
  await settle(2, "failed");
  expect(await job()).toMatchObject({ error: "Drift: " + nicId("vm-web2") });
  expect(pulls.size).toBe(3);
}, 90000);

/** Someone attaches admins to vm-web2 by hand after Version 1, the committer
 * of Version 2 confirms that Drift of the root, and the Version holds the
 * given membership. */
async function confirmedAttachment(
  azure: Map<string, Resource>,
  snapshot: TranslationSnapshot,
  resourceIds: string[],
) {
  const run = pipeline(azure);
  await publish(1, v1);
  await run.deploy(1, 3);
  const [primary] = ipConfigurations(azure, "vm-web2");
  if (!primary) throw Error("Missing IP configuration");
  primary.properties.applicationSecurityGroups.push({ id: asgId("admins") });
  await driftPoll(azure);
  await checkTerraformContracts(db, tenantId, envId, run.git);
  const { root } = await driftRoot(await session(randomUUID()));
  expect(root.resources).toEqual([nicId("vm-web2")]);
  await settledBefore();
  await publish(2, snapshot);
  const { rows, missing } = await confirmedTerraformRoots(
    db,
    tenantId,
    randomUUID(),
    1,
    resourceIds,
    [{ environmentId: envId, root: ".", reviewed: root.reviewed }],
    [{ scope: "instance", role: "editor" }],
  );
  expect(missing).toEqual([]);
  await saveTerraformCommitConfirmations(db, 2, rows);
  return run;
}

it("fails the stage pre-check of a confirmed root whose Version drops a membership someone attached by hand, which its apply could not delete", async () => {
  const azure = await estate();
  // Version 2 keeps vm-web2 in batch alone and opens a port on data.
  const { pulls, settle } = await confirmedAttachment(azure, withHttps, [
    data.managedNsgId,
  ]);
  await settle(2, "failed");
  const failure = (await job())?.error ?? "";
  expect(failure).toContain(nicId("vm-web2"));
  expect(failure).toContain(asgId("admins").toLowerCase());
  expect(failure).toContain("Overwrite");
  expect(pulls.size).toBe(3);
  expect(asgsOf(azure, "vm-web2")).toEqual([[asgId("batch"), asgId("admins")]]);
}, 90000);

it("fails the stage pre-check of a confirmed root whose Version keeps a membership someone attached by hand to some IPv4 IP configurations only", async () => {
  const azure = await estate();
  const [primary] = ipConfigurations(azure, "vm-web2");
  if (!primary) throw Error("Missing IP configuration");
  ipConfigurations(azure, "vm-web2").push({
    name: "secondary",
    properties: {
      ...primary.properties,
      privateIPAddress: "10.0.0.15",
      applicationSecurityGroups: [],
    },
  });
  // Version 2 keeps vm-web2 in admins, so its step imports the association,
  // and no apply puts it on the secondary IP configuration.
  const { pulls, settle } = await confirmedAttachment(
    azure,
    version(
      [object("admins", ["vm-web1", "vm-web2"]), object("batch", ["vm-web2"])],
      [
        rule("rdp", 101, asgId("admins"), 3389),
        rule("sql", 102, asgId("batch"), 1433),
      ],
    ),
    [nicId("vm-web2")],
  );
  await settle(2, "failed");
  const failure = (await job())?.error ?? "";
  expect(failure).toContain(nicId("vm-web2"));
  expect(failure).toContain(asgId("admins").toLowerCase());
  expect(failure).toContain("Overwrite");
  expect(pulls.size).toBe(3);
}, 90000);

it("lets a confirmed root drop a membership that a timed-out step put into the Terraform state, whose apply deletes it", async () => {
  const azure = await estate();
  const run = pipeline(azure);
  await publish(1, v1);
  await run.deploy(1, 3);
  await settledBefore();
  // Version 2 joins vm-web2 to admins as well, and the pipeline applies that
  // join only after the apply timeout.
  await publish(
    2,
    version(
      [object("admins", ["vm-web1", "vm-web2"]), object("batch", ["vm-web2"])],
      [
        rule("rdp", 101, asgId("admins"), 3389),
        rule("sql", 102, asgId("batch"), 1433),
      ],
    ),
  );
  const joined = await run.step(false);
  expect(memberships(joined)).toContain(pair("vm-web2", "admins"));
  await expect
    .poll(
      async () => {
        await run.terraform.deploy(tenantId, envId);
        return (
          await sql<{
            status: string;
          }>`select status from terraform_stage where environment_id=${envId} and version=2`.execute(
            db,
          )
        ).rows[0]?.status;
      },
      { timeout: 20000, interval: 100 },
    )
    .toBe("merged");
  await sql`update terraform_stage set merged_at=merged_at-interval '3 hours'
    where environment_id=${envId} and version=2`.execute(db);
  await run.settle(2, "failed");
  run.apply(joined);
  expect(asgsOf(azure, "vm-web2")).toEqual([[asgId("batch"), asgId("admins")]]);
  // The Deployed state lacks the association that Azure shows and the Data
  // contract on the base branch holds, and the committer of Version 3
  // confirms that Drift of the root.
  await driftPoll(azure);
  await checkTerraformContracts(db, tenantId, envId, run.git);
  const { root } = await driftRoot(await session(randomUUID()));
  expect(root.resources).toEqual([nicId("vm-web2"), pair("vm-web2", "admins")]);
  await settledBefore();
  // Version 3 keeps vm-web2 in batch alone and opens a port on data.
  await publish(3, withHttps);
  const { rows, missing } = await confirmedTerraformRoots(
    db,
    tenantId,
    randomUUID(),
    1,
    [data.managedNsgId],
    [{ environmentId: envId, root: ".", reviewed: root.reviewed }],
    [{ scope: "instance", role: "editor" }],
  );
  expect(missing).toEqual([]);
  await saveTerraformCommitConfirmations(db, 3, rows);
  const dropped = await run.step();
  expect(memberships(dropped)).toEqual([
    pair("vm-web1", "admins"),
    pair("vm-web2", "batch"),
  ]);
  await run.settle(3);
  expect(run.pulls.size).toBe(5);
  expect(asgsOf(azure, "vm-web2")).toEqual([[asgId("batch")]]);
}, 90000);

const fresh: Zone = {
  ...zone,
  id: "fresh",
  name: "Fresh",
  subnetId: zone.vnetId + "/subnets/fresh",
  managedNsgId: network + "networksecuritygroups/nsg-fresh",
  prefixes: ["10.0.2.0/24"],
};
const onboarded = createTranslationSnapshot(
  { ...base, zones: [zone, data, fresh] },
  {
    ...inventory,
    subnets: [zone, data, fresh].map((z) => ({
      id: z.subnetId,
      vnetId: z.vnetId,
      prefixes: z.prefixes,
      region: "eastus",
    })),
  },
);
const withFresh = (inbound: NsgRule[]): TranslationSnapshot => ({
  ...onboarded,
  nsgs: [
    ...policies(inbound),
    ...onboarded.nsgs.filter((n) => n.zoneId === fresh.id),
  ],
});
const freshIds = {
  nsg: fresh.managedNsgId.toLowerCase(),
  subnet: fresh.subnetId.toLowerCase(),
};
const httpsRule = rule("https", 103, "10.0.0.0/24", 443, false);

/** Version 1 onboards the Zone fresh. Its pull request, which creates and
 * associates the NSG, merges, but the pipeline does not apply it before the
 * apply timeout. */
async function timedOutOnboarding() {
  const azure = await estate();
  const seeded = versionWriteState(onboarded).subnets.find(
    (s) => s.zoneId === fresh.id,
  );
  if (!seeded) throw Error("Missing subnet");
  // The first Commit of a Zone seeds its subnet as observed, without an NSG.
  await sql`insert into deployed_state(environment_id,kind,resource_id,value)
    values(${envId},'subnet',${fresh.subnetId},${JSON.stringify({ ...seeded, nsgId: null })}::jsonb)`.execute(
    db,
  );
  azure.set(freshIds.subnet, {
    id: fresh.subnetId,
    properties: {
      addressPrefix: fresh.prefixes[0],
      provisioningState: "Succeeded",
    },
  });
  const run = pipeline(azure);
  await publish(1, withFresh([]));
  const created = await run.step(false);
  expect(created.nsgs).toHaveProperty([freshIds.nsg]);
  expect(created.subnetAssociations).toHaveProperty([freshIds.subnet]);
  await run.terraform.deploy(tenantId, envId);
  await sql`update terraform_stage set merged_at=merged_at-interval '3 hours'
    where environment_id=${envId} and status='merged'`.execute(db);
  await run.settle(1, "failed");
  expect(await job()).toMatchObject({
    error:
      "Terraform pull request merged, but Azure did not show the contract before the apply timeout.",
  });
  return { azure, run, created };
}
async function retry(number: number) {
  const owner = await session(randomUUID());
  await allowCommit(owner);
  const response = await app.inject({
    method: "POST",
    url: "/api/deployments/" + envId + "/" + String(number) + "/retry",
    headers: { origin },
    cookies: owner,
  });
  expect(response.statusCode, response.body).toBe(202);
}
const freshNsg = (azure: Map<string, Resource>) =>
  azure.get(freshIds.subnet)?.properties.networkSecurityGroup;
async function deployedFresh() {
  return (
    await sql<{ id: string; state: { kind: string } }>`
      select lower(resource_id) id,arm_state state from deployed_state
      where environment_id=${envId} and lower(resource_id)=any(${Object.values(freshIds)}::text[])
        and arm_state is not null order by kind`.execute(db)
  ).rows;
}

it("ends the Deployment of a new Zone with a Retry once Azure shows the NSG that the pipeline created after the apply timeout", async () => {
  const { azure, run, created } = await timedOutOnboarding();
  run.apply(created);
  await retry(1);
  await run.settle(1);
  // Azure shows the merged step already, so no second pull request opens.
  expect(run.pulls.size).toBe(1);
  expect(await job()).toMatchObject({ error: null });
  expect(await deployedFresh()).toMatchObject([
    { id: freshIds.nsg, state: { kind: "nsg" } },
    { id: freshIds.subnet, state: { kind: "subnet", nsgId: freshIds.nsg } },
  ]);
  const { writes, terraformPullRequests } = await detail(1);
  expect(new Set(writes.map((w) => w.status))).toEqual(new Set(["confirmed"]));
  expect(terraformPullRequests).toMatchObject([{ status: "observed" }]);
  expect(freshNsg(azure)).toEqual({ id: freshIds.nsg });
}, 90000);

it("keeps an NSG that the pipeline created after the apply timeout in the contract of the next Version, so that its apply does not destroy it", async () => {
  const { azure, run, created } = await timedOutOnboarding();
  run.apply(created);
  // Version 2 changes only the NSG of another Zone.
  await publish(2, withFresh([httpsRule]));
  const [contract] = await run.deploy(2, 1);
  expect(
    (
      await sql<{
        id: string;
      }>`select lower(resource_id) id from arm_resource_write where environment_id=${envId} and version=2`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ id: nsgData }]);
  expect(contract?.nsgs[freshIds.nsg]).toEqual(created.nsgs[freshIds.nsg]);
  expect(contract?.subnetAssociations).toHaveProperty([freshIds.subnet]);
  expect(ruleNames(contract)).toContain("https");
  expect(azure.has(freshIds.nsg)).toBe(true);
  expect(freshNsg(azure)).toEqual({ id: freshIds.nsg });
}, 90000);

it("lets a Version that was planned before a late apply created the NSG of a new Zone continue with a Retry", async () => {
  const { azure, run, created } = await timedOutOnboarding();
  await publish(2, withFresh([httpsRule]));
  // The worker plans Version 2 and stores its step. The apply of Version 1
  // lands before the pull request opens.
  await run.terraform.deploy(tenantId, envId);
  run.apply(created);
  await run.settle(2, "failed");
  expect((await job())?.error).toContain("Drift: ");
  expect(run.pulls.size).toBe(1);
  await retry(2);
  const [contract] = await run.deploy(2, 1);
  expect(contract?.nsgs).toHaveProperty([freshIds.nsg]);
  expect(freshNsg(azure)).toEqual({ id: freshIds.nsg });
}, 90000);

it("stops a Version whose plan does not know the NSG that a late apply created for a new Zone, and lets the next one plan from it", async () => {
  const { azure, run, created } = await timedOutOnboarding();
  const changed = {
    ...onboarded,
    nsgs: withFresh([]).nsgs.map((n) =>
      n.zoneId === fresh.id ? { ...n, inbound: [httpsRule, ...n.inbound] } : n,
    ),
  };
  await publish(2, changed);
  await run.terraform.deploy(tenantId, envId);
  run.apply(created);
  await run.settle(2, "failed");
  // Its write order starts from a Zone without an NSG.
  await retry(2);
  await run.settle(2, "failed");
  expect((await job())?.error).toContain("Drift: ");
  expect(await deployedFresh()).toEqual([]);
  expect(run.pulls.size).toBe(1);
  await publish(3, changed);
  const [contract] = await run.deploy(3, 1);
  expect(
    contract?.nsgs[freshIds.nsg]?.securityRules.map((r) => r.name),
  ).toContain("https");
  expect(freshNsg(azure)).toEqual({ id: freshIds.nsg });
}, 90000);

it("treats the NSG of a new Zone as Drift when it differs from what the step that timed out wrote", async () => {
  const { azure, run, created } = await timedOutOnboarding();
  run.apply(created);
  const live = azure.get(freshIds.nsg);
  if (!live) throw Error("Missing NSG");
  const written = live.properties.securityRules as unknown[];
  live.properties.securityRules = written.slice(1);
  await retry(1);
  await run.settle(1, "failed");
  expect((await job())?.error).toContain("Drift: ");
  expect(run.pulls.size).toBe(1);
  // Without its NSG the association must not count as deployed either: the
  // next contract would leave both out and destroy them.
  expect(await deployedFresh()).toEqual([]);
  live.properties.securityRules = written;
  await retry(1);
  await run.settle(1);
  expect(await deployedFresh()).toHaveLength(2);
}, 90000);

const marker = "nsgfw-managed-by";
/** The Instance IDs that Azure shows on the NSGs and Managed ASGs. */
const owners = (azure: Map<string, Resource>) => [
  ...new Set([...azure.values()].flatMap((r) => r.tags?.[marker] ?? [])),
];
function setOwner(azure: Map<string, Resource>, id: string, owner: string) {
  const resource = azure.get(id.toLowerCase());
  if (!resource) throw Error("Missing Azure resource " + id);
  resource.tags = { ...resource.tags, [marker]: owner };
}
/** The daily reconcile of the Drift worker, which reads every resource. */
async function reconcile(azure: Map<string, Resource>) {
  const read = azureRead(
    fakeCredential,
    sharedReadBudget(db),
    driftFixture(zone.subnetId).transport,
  );
  const jobs = driftJobs(
    db,
    tenantId,
    azureEnvironmentAccess(tenantId, read),
    read,
    { get: (id) => Promise.resolve(azure.get(id.toLowerCase()) ?? null) },
  );
  await sql`update drift_check set polled_through=now(),reconciled_through=now()-interval '2 days' where environment_id=${envId}`.execute(
    db,
  );
  await jobs.observe(tenantId, envId);
  return (
    await sql<{
      resource_id: string;
      fields: string[];
    }>`select resource_id,array(select f->>'field' from jsonb_array_elements(differences) f) fields
      from resource_drift where environment_id=${envId} order by resource_id`.execute(
      db,
    )
  ).rows;
}

it("releases a copied Terraform Environment with the Handover, and its next pull request carries the new Instance ID", async () => {
  const azure = await estate();
  const run = pipeline(azure);
  await publish(1, v1);
  await run.deploy(1, 3);
  expect(await reconcile(azure)).toEqual([]);
  await settledBefore();
  const { previous, current, confirm } = await copyInstance();
  await publish(10002, v2, 1);
  await run.terraform.deploy(tenantId, envId);
  expect(await job()).toMatchObject({ version: 10002, status: "queued" });

  expect(await confirm()).toMatchObject({ status: 204 });
  // Azure keeps the old marker until the pipeline applies the next pull
  // request. Only that marker is accepted, on the resources that carried it.
  expect(owners(azure)).toEqual([previous]);
  expect(await reconcile(azure)).toEqual([]);
  const check = async () => {
    const {
      rows: [row],
    } = await sql<{
      arm_state: import("@nsgfw/model/environments").ArmBaseline;
    }>`select arm_state from deployed_state where environment_id=${envId} and lower(resource_id)=${data.managedNsgId.toLowerCase()}`.execute(
      db,
    );
    return commitPrecheck(db, tenantId, {
      get: (id) => Promise.resolve(azure.get(id.toLowerCase()) ?? null),
      nsgUsage: () => Promise.resolve({ currentValue: 1, limit: 100 }),
    })(
      [
        {
          resourceId: data.managedNsgId,
          kind: "updateNsg",
          environmentId: envId,
          region: "eastus",
          target: null,
          previous: row?.arm_state ?? null,
        },
      ],
      { stage: "commit", setId: randomUUID(), revision: 1, baseVersion: 1 },
    );
  };
  await sql`update environment set checked_at=now() where id=${envId}`.execute(
    db,
  );
  expect(await check()).toBeNull();
  setOwner(azure, data.managedNsgId, randomUUID());
  setOwner(azure, asgId("batch"), randomUUID());
  expect(await check()).toBe("Drift: " + data.managedNsgId);
  expect(await reconcile(azure)).toEqual(
    [asgId("batch"), data.managedNsgId.toLowerCase()].map((resource_id) => ({
      resource_id,
      fields: ["tags/" + marker],
    })),
  );
  setOwner(azure, data.managedNsgId, previous);
  setOwner(azure, asgId("batch"), previous);
  expect(await reconcile(azure)).toEqual([]);

  const contracts = await run.deploy(10002, 3);
  for (const contract of contracts)
    expect(
      new Set(
        [...Object.values(contract.nsgs), ...Object.values(contract.asgs)].map(
          (r) => r.tags[marker],
        ),
      ),
    ).toEqual(new Set([current]));
  expect(owners(azure)).toEqual([current]);
  expect(await reconcile(azure)).toEqual([]);
  // Azure showed the new marker, so the old one is Drift from now on.
  setOwner(azure, asgId("batch"), previous);
  expect(await reconcile(azure)).toEqual([
    { resource_id: asgId("batch"), fields: ["tags/" + marker] },
  ]);
}, 90000);

it("writes the new Instance ID with an Overwrite between the Handover and the next Deployment", async () => {
  const azure = await estate();
  const run = pipeline(azure);
  await publish(1, v1);
  await run.deploy(1, 3);
  await reconcile(azure);
  const { current, confirm } = await copyInstance();
  expect(await confirm()).toMatchObject({ status: 204 });
  // The step after the sign-in finds the Handover complete and writes nothing.
  const unused = () => Promise.reject(Error("Unexpected Azure call"));
  await applyHandover(db, tenantId, envId, current, unused, {
    handover: unused,
  });
  expect(
    (
      await sql`select action from audit_entry where action in ('approveHandover','completeHandover') order by id`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ action: "approveHandover" }, { action: "completeHandover" }]);
  const nsg = azure.get(data.managedNsgId.toLowerCase());
  if (!nsg) throw Error("Missing NSG");
  nsg.properties.flushConnection = true;
  expect(await reconcile(azure)).toEqual([
    {
      resource_id: data.managedNsgId.toLowerCase(),
      fields: ["flushConnection"],
    },
  ]);
  await checkTerraformContracts(db, tenantId, envId, run.git);
  const owner = await session(randomUUID());
  const { root } = await driftRoot(owner);
  expect(root).toMatchObject({ canOverwrite: true });
  await requestOverwrite(owner, root.reviewed);
  await run.step();
  await expect
    .poll(
      async () => {
        await run.terraform.deploy(tenantId, envId);
        return (await driftRoot(owner)).root.overwrite;
      },
      { timeout: 20000, interval: 100 },
    )
    .toMatchObject({ status: "observed" });
  expect(owners(azure)).toEqual([current]);
  expect(await reconcile(azure)).toEqual([]);
}, 90000);

it("closes the copied pull request of the previous Instance after the Handover instead of merging its Instance ID", async () => {
  const azure = await estate();
  await sql`update environment set terraform_settings=terraform_settings||'{"autoMerge":true}' where id=${envId}`.execute(
    db,
  );
  const run = pipeline(azure);
  await publish(1, v1);
  for (let i = 0; i < 2; i++) await run.terraform.deploy(tenantId, envId);
  expect(run.pulls.get(1)).toMatchObject({ state: "open" });
  const { confirm, current } = await copyInstance();
  run.git.mergeWhenAllowed.mockClear();
  expect(await confirm()).toMatchObject({ status: 204 });
  for (let i = 0; i < 3; i++) await run.terraform.deploy(tenantId, envId);
  expect(run.git.mergeWhenAllowed).not.toHaveBeenCalled();
  expect(run.pulls.get(1)).toMatchObject({ state: "closed" });
  expect(run.pulls.size).toBe(1);
  expect(await job()).toMatchObject({ version: 1, status: "superseded" });
  // The next Version plans what the copied Deployment left open.
  await publish(10002, v1, 1);
  await sql`insert into arm_deployment(environment_id,version) values(${envId},10002) on conflict do nothing`.execute(
    db,
  );
  await run.deploy(10002, 3);
  expect(owners(azure)).toEqual([current]);
}, 90000);

it("leaves a scale-set interface that ARM mode once counted as Deployed out of the Data contract", async () => {
  const run = pipeline(await estate());
  const pool =
    "/subscriptions/" +
    subscriptionId +
    "/resourcegroups/test/providers/microsoft.compute/virtualmachinescalesets/pool/virtualmachines/0/networkinterfaces/pool-nic";
  const value = {
    nicId: pool,
    environmentId: envId,
    vnetId: zone.vnetId.toLowerCase(),
    ips: ["10.0.0.9"],
    asgs: [asgId("admins")],
    region: "eastus",
  };
  const state = {
    kind: "nic",
    asgs: [asgId("admins")],
    managed: [asgId("admins")],
  };
  await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
    values(${envId},'nic',${pool},${JSON.stringify(value)}::jsonb,${JSON.stringify(state)}::jsonb,clock_timestamp())`.execute(
    db,
  );
  await publish(1, v1);
  for (let i = 0; i < 2; i++) await run.terraform.deploy(tenantId, envId);
  expect(run.pulls.get(1)).toMatchObject({ state: "open" });
  const { rows } = await sql<{
    files: Record<string, string>;
  }>`select files from terraform_stage where environment_id=${envId}`.execute(
    db,
  );
  const contract = JSON.parse(rows[0]?.files[path] ?? "{}") as Contract;
  expect(Object.keys(contract.asgs).length).toBeGreaterThan(0);
  expect(JSON.stringify(contract)).not.toContain("pool-nic");
  expect(
    (
      await sql`select id from arm_resource_write where lower(resource_id)=${pool}`.execute(
        db,
      )
    ).rows,
  ).toEqual([]);
}, 60000);

it("keeps a Managed ASG of a subscription that left in the contract of a shared root module and deploys the others", async () => {
  const azure = await estate();
  const run = pipeline(azure);
  const left = asgId("left").replace(subscriptionId, randomUUID());
  const value = {
    id: left,
    environmentId: envId,
    vnetId: left.replace(/applicationsecuritygroups.*/, "virtualnetworks/left"),
    location: "eastus",
  };
  const state = {
    kind: "asg",
    location: "eastus",
    tags: { "nsgfw-managed-by": randomUUID(), "nsgfw-version": "0" },
  };
  await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
    values(${envId},'asg',${left},${JSON.stringify(value)}::jsonb,${JSON.stringify(state)}::jsonb,clock_timestamp())`.execute(
    db,
  );
  await publish(1, v1);
  const contract = await run.step();
  expect(Object.keys(contract.asgs)).toContain(left);
  await run.deploy(1, 2);
  const { rows } =
    await sql`select from arm_resource_write where lower(resource_id)=${left}`.execute(
      db,
    );
  expect(rows).toEqual([]);
}, 60000);

/** The committer of the Version confirms the reviewed Drift of the root. */
async function confirmRoot(version: number, resourceIds: string[]) {
  const { root } = await driftRoot(await session(randomUUID()));
  const { rows, missing } = await confirmedTerraformRoots(
    db,
    tenantId,
    randomUUID(),
    1,
    resourceIds,
    [{ environmentId: envId, root: ".", reviewed: root.reviewed }],
    [{ scope: "instance", role: "editor" }],
  );
  expect(missing).toEqual([]);
  await saveTerraformCommitConfirmations(db, version, rows);
}
async function takenOver(ids: string[]) {
  return (
    await sql<{ id: string; owner: string | null }>`
      select lower(resource_id) id,arm_state#>>'{tags,nsgfw-managed-by}' "owner" from (
        select environment_id,resource_id,arm_state from deployed_state where arm_state is not null
        union all select environment_id,resource_id,arm_state from deployed_member) d
      where environment_id=${envId} and lower(resource_id)=any(${ids}::text[]) order by 1`.execute(
      db,
    )
  ).rows;
}

it("keeps what a copied pull request changed on a deployed NSG as Drift until a committer confirms it", async () => {
  const azure = await estate();
  const run = pipeline(azure);
  const https = { ...first, nsgs: policies([httpsRule]) };
  await publish(1, https);
  const contract = await run.step(false);
  await run.terraform.deploy(tenantId, envId);
  const { previous, current, confirm } = await copyInstance();
  run.apply(contract);
  expect(await confirm()).toMatchObject({ status: 204 });
  const drift = [
    {
      resource_id: nsgData,
      fields: ["securityRules/https", "tags/nsgfw-version"],
    },
  ];
  expect(await reconcile(azure)).toEqual(drift);

  await publish(10002, https, 1);
  await sql`insert into arm_deployment(environment_id,version) values(${envId},10002) on conflict do nothing`.execute(
    db,
  );
  await run.settle(10002, "failed");
  expect((await job())?.error).toContain("Drift: ");
  expect(await reconcile(azure)).toEqual(drift);
  expect(await takenOver([nsgData])).toEqual([{ id: nsgData, owner: current }]);
  expect(run.pulls.size).toBe(1);

  await checkTerraformContracts(db, tenantId, envId, run.git);
  await publish(10003, https);
  await sql`insert into arm_deployment(environment_id,version) values(${envId},10003) on conflict do nothing`.execute(
    db,
  );
  await confirmRoot(10003, [data.managedNsgId]);
  expect(owners(azure)).toEqual([previous]);
  await run.deploy(10003, 1);
  expect(owners(azure)).toEqual([current]);
  expect(await reconcile(azure)).toEqual([]);
}, 90000);

it("keeps the membership that a copied pull request wrote as Drift until a committer confirms it", async () => {
  const azure = await estate();
  const run = pipeline(azure);
  await publish(1, v1);
  await run.deploy(1, 3);
  await settledBefore();
  const v3 = version(
    [object("admins", ["vm-web1", "vm-web2"]), object("batch", ["vm-web2"])],
    [
      rule("rdp", 101, asgId("admins"), 3389),
      rule("sql", 102, asgId("batch"), 1433),
    ],
  );
  await publish(2, v3);
  const joined = await run.step(false);
  await run.terraform.deploy(tenantId, envId);
  expect(memberships(joined)).toContain(pair("vm-web2", "admins"));
  const { current, confirm } = await copyInstance();
  expect(await confirm()).toMatchObject({ status: 204 });
  const next = async (number: number, previous: number) => {
    await publish(number, v3, previous);
    await sql`insert into arm_deployment(environment_id,version) values(${envId},${number}) on conflict do nothing`.execute(
      db,
    );
  };
  // Version 10003 is planned before the late apply and writes the same.
  await next(10003, 2);
  await run.terraform.deploy(tenantId, envId);
  run.apply(joined);
  await run.settle(10003, "failed");
  expect((await job())?.error).toBe("Drift: " + nicId("vm-web2"));
  expect((await reconcile(azure)).map((d) => d.resource_id)).toEqual([
    nicId("vm-web2"),
  ]);

  await checkTerraformContracts(db, tenantId, envId, run.git);
  await next(10004, 10003);
  await confirmRoot(10004, [nicId("vm-web2")]);
  await run.deploy(10004, 1);
  expect(asgsOf(azure, "vm-web2")).toEqual([[asgId("batch"), asgId("admins")]]);
  expect(owners(azure)).toEqual([current]);
  expect(await reconcile(azure)).toEqual([]);
}, 90000);

it.each([
  "merged before the copy",
  "merged in Recovery mode",
  "timed out before the copy",
  "applied after the Handover",
] as const)(
  "takes over the Managed ASGs that a copied pull request created: %s",
  async (order) => {
    const azure = await estate();
    const run = pipeline(azure);
    await publish(1, v1);
    let contract: Contract | undefined;
    if (order !== "merged in Recovery mode") {
      contract = await run.step(false);
      await run.terraform.deploy(tenantId, envId);
    } else
      for (let i = 0; i < 2; i++) await run.terraform.deploy(tenantId, envId);
    if (order === "timed out before the copy") {
      await sql`update terraform_stage set merged_at=merged_at-interval '3 hours' where environment_id=${envId}`.execute(
        db,
      );
      await run.settle(1, "failed");
    }
    const { previous, current, confirm } = await copyInstance();
    if (order === "merged in Recovery mode") {
      // Recovery mode withdrew auto-merge, and the previous Instance's
      // repository merged the pull request all the same.
      await sql`insert into terraform_recovery_pull(environment_id,version,position,recovery_since,number)
        select environment_id,version,position,now()-interval '1 hour',1 from terraform_stage where environment_id=${envId}`.execute(
        db,
      );
      const pull = run.pulls.get(1);
      const files = run.revisions.get("merge-1");
      if (!pull || !files) throw Error("Missing copied pull request");
      pull.state = "merged";
      run.revisions.set("main", files);
      contract = JSON.parse(files.get(path) ?? "") as Contract;
    }
    if (!contract) throw Error("Missing contract");
    expect(managedAsgs(contract)).toEqual([asgId("admins"), asgId("batch")]);
    if (order !== "applied after the Handover") run.apply(contract);
    expect(await confirm()).toMatchObject({ status: 204 });
    await run.terraform.deploy(tenantId, envId);
    if (order === "applied after the Handover") {
      expect(await reconcile(azure)).toEqual([]);
      expect(await takenOver([asgId("admins")])).toEqual([]);
      run.apply(contract);
    }

    // No Drift can show an ASG that the Deployed state lacks, so the poll
    // takes it over. The old marker stays accepted until the next pull request.
    expect(await reconcile(azure)).toEqual([]);
    expect(await takenOver([asgId("admins"), asgId("batch")])).toEqual([
      { id: asgId("admins"), owner: current },
      { id: asgId("batch"), owner: current },
    ]);
    expect(owners(azure)).toEqual([previous]);
    expect(await reconcile(azure)).toEqual([]);

    await publish(10002, v1, 1);
    await sql`insert into arm_deployment(environment_id,version) values(${envId},10002) on conflict do nothing`.execute(
      db,
    );
    const [joins] = await run.deploy(10002, 2);
    expect(managedAsgs(joins)).toEqual([asgId("admins"), asgId("batch")]);
    expect(owners(azure)).toEqual([current]);
    expect(await reconcile(azure)).toEqual([]);
    // From now on the old marker is Drift.
    setOwner(azure, asgId("batch"), previous);
    expect(await reconcile(azure)).toEqual([
      { resource_id: asgId("batch"), fields: ["tags/" + marker] },
    ]);
  },
  90000,
);

it("lets a Version that was planned before a copied pull request created its Managed ASGs continue with a Retry", async () => {
  const azure = await estate();
  const run = pipeline(azure);
  await publish(1, v1);
  const contract = await run.step(false);
  await run.terraform.deploy(tenantId, envId);
  const { current, confirm } = await copyInstance();
  expect(await confirm()).toMatchObject({ status: 204 });
  await publish(10002, v1, 1);
  await sql`insert into arm_deployment(environment_id,version) values(${envId},10002) on conflict do nothing`.execute(
    db,
  );
  // The worker plans Version 10002 and stores its step before the apply.
  await run.terraform.deploy(tenantId, envId);
  run.apply(contract);
  await run.settle(10002, "failed");
  expect((await job())?.error).toContain("Drift: ");
  expect(await reconcile(azure)).toEqual([]);
  expect(await takenOver([asgId("admins")])).toEqual([
    { id: asgId("admins"), owner: current },
  ]);
  await retry(10002);
  await run.deploy(10002, 3);
  expect(owners(azure)).toEqual([current]);
  expect(await reconcile(azure)).toEqual([]);
}, 90000);

it("accepts the marker of the oldest Instance on a Managed ASG that a pull request created before two Copies", async () => {
  const azure = await estate();
  const run = pipeline(azure);
  await publish(1, v1);
  const contract = await run.step(false);
  await run.terraform.deploy(tenantId, envId);
  const oldest = await copyInstance();
  expect(await oldest.confirm()).toMatchObject({ status: 204 });
  const { current, confirm } = await copyInstance();
  expect(await confirm()).toMatchObject({ status: 204 });
  run.apply(contract);
  expect(await reconcile(azure)).toEqual([]);
  expect(await takenOver([asgId("admins"), nsgData])).toEqual([
    { id: asgId("admins"), owner: current },
    { id: nsgData, owner: current },
  ]);
  expect(owners(azure)).toEqual([oldest.previous]);
  setOwner(azure, asgId("batch"), randomUUID());
  expect(await reconcile(azure)).toEqual([
    { resource_id: asgId("batch"), fields: ["tags/" + marker] },
  ]);
}, 90000);

it("does not take over a Managed ASG that differs from what the copied pull request wrote, or that nobody merged", async () => {
  const azure = await estate();
  const run = pipeline(azure);
  await publish(1, v1);
  for (let i = 0; i < 2; i++) await run.terraform.deploy(tenantId, envId);
  const contract = JSON.parse(
    run.revisions.get("merge-1")?.get(path) ?? "",
  ) as Contract;
  const { confirm } = await copyInstance();
  expect(await confirm()).toMatchObject({ status: 204 });
  await run.terraform.deploy(tenantId, envId);
  expect(run.pulls.get(1)).toMatchObject({ state: "closed" });
  // The previous Instance created them on another way.
  run.apply(contract);
  await reconcile(azure);
  expect(await takenOver([asgId("admins"), asgId("batch")])).toEqual([]);
  await sql`update terraform_stage set status='applyTimeout',pull=pull||'{"state":"merged"}' where environment_id=${envId}`.execute(
    db,
  );
  setOwner(azure, asgId("batch"), randomUUID());
  await reconcile(azure);
  expect((await takenOver([asgId("admins"), asgId("batch")])).length).toBe(1);
}, 90000);

it("takes over the NSG and the association that a copied pull request created for a new Zone", async () => {
  const { azure, run, created } = await timedOutOnboarding();
  const { previous, current, confirm } = await copyInstance();
  expect(await confirm()).toMatchObject({ status: 204 });
  run.apply(created);
  expect(await reconcile(azure)).toEqual([]);
  expect(await deployedFresh()).toMatchObject([
    {
      id: freshIds.nsg,
      state: { kind: "nsg", tags: { [marker]: current } },
    },
    { id: freshIds.subnet, state: { kind: "subnet", nsgId: freshIds.nsg } },
  ]);
  expect(azure.get(freshIds.nsg)?.tags?.[marker]).toBe(previous);
  expect(await reconcile(azure)).toEqual([]);
  // The next Commit checks the NSG against the Deployed state.
  await publish(10002, withFresh([httpsRule]), 1);
  const [contract] = await run.deploy(10002, 1);
  expect(contract?.nsgs[freshIds.nsg]?.tags[marker]).toBe(current);
  expect(owners(azure)).toEqual([current]);
  expect(await reconcile(azure)).toEqual([]);
}, 90000);

it("takes over the NSG that a copied pull request created beside a failed newer Version that writes other content, and lets its Retry continue", async () => {
  const { azure, run, created } = await timedOutOnboarding();
  const { current, confirm } = await copyInstance();
  expect(await confirm()).toMatchObject({ status: 204 });
  await publish(
    10002,
    {
      ...onboarded,
      nsgs: withFresh([]).nsgs.map((n) =>
        n.zoneId === fresh.id
          ? { ...n, inbound: [httpsRule, ...n.inbound] }
          : n,
      ),
    },
    1,
  );
  await sql`insert into arm_deployment(environment_id,version) values(${envId},10002) on conflict do nothing`.execute(
    db,
  );
  // Version 10002 is planned before the late apply and creates the NSG with
  // another Rule.
  await run.terraform.deploy(tenantId, envId);
  run.apply(created);
  await run.settle(10002, "failed");
  expect((await job())?.error).toContain("Drift: ");
  const live = azure.get(freshIds.nsg);
  if (!live) throw Error("Missing NSG");
  const written = live.properties.securityRules as unknown[];
  live.properties.securityRules = written.slice(1);
  await reconcile(azure);
  expect(await deployedFresh()).toEqual([]);
  live.properties.securityRules = written;
  expect(await reconcile(azure)).toEqual([]);
  expect(await takenOver([freshIds.nsg])).toEqual([
    { id: freshIds.nsg, owner: current },
  ]);
  expect(await deployedFresh()).toHaveLength(2);

  // The Retry orders its writes from the NSG that exists now.
  await retry(10002);
  const [contract] = await run.deploy(10002, 1);
  expect(await job()).toMatchObject({ error: null });
  expect(
    contract?.nsgs[freshIds.nsg]?.securityRules.map((r) => r.name),
  ).toContain("https");
  expect(contract?.subnetAssociations).toHaveProperty([freshIds.subnet]);
  expect(
    (
      await sql`select kind,status from arm_resource_write where environment_id=${envId} and version=10002 order by kind`.execute(
        db,
      )
    ).rows,
  ).toEqual([
    { kind: "associateSubnet", status: "superseded" },
    { kind: "updateNsg", status: "confirmed" },
  ]);
  expect(owners(azure)).toEqual([current]);
  expect(freshNsg(azure)).toEqual({ id: freshIds.nsg });
  expect(await reconcile(azure)).toEqual([]);
}, 90000);

it("keeps an API and a worker from before migration 060 away from the Handover of a Terraform Environment", async () => {
  await estate();
  const { confirm } = await copyInstance();
  const approve = () =>
    sql`update recovery_handover set approved_actor=${actor.id} where environment_id=${envId} returning environment_id`.execute(
      db,
    );
  expect((await approve()).rows).toEqual([]);
  expect(await confirm()).toMatchObject({ status: 204 });
  const lease = (current: boolean) =>
    db.transaction().execute(async (trx) => {
      for (const [name, value] of [
        ["inventory_worker", "037"],
        ["peer_worker", "1"],
        ["recovery_worker", "027"],
        ["handover_worker", "031"],
        ["arm_write_order", "020"],
        ["arm_regional_worker", "022a"],
        ["managed_asg_planner", "042"],
        ["terraform_worker", "054"],
        ["terraform_members", "052"],
        ["terraform_imports", "055"],
        ...(current ? [["terraform_handover", "060"] as const] : []),
      ] as const)
        await sql`select set_config(${"nsgfw." + name},${value},true)`.execute(
          trx,
        );
      const { rows } =
        await sql`insert into arm_environment_lease(environment_id,owner,expires_at)
          values(${envId},${randomUUID()},now()+interval '1 minute')
          on conflict(environment_id) do update set owner=excluded.owner,expires_at=excluded.expires_at returning owner`.execute(
          trx,
        );
      return rows.length;
    });
  expect(await lease(false)).toBe(0);
  expect(await lease(true)).toBe(1);
});
