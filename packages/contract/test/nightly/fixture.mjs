import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { renderDataContracts } from "../../dist/index.js";

const [command, revision, root, location] = process.argv.slice(2);
assert.ok(["1", "2"].includes(revision));
const net = root + "/providers/Microsoft.Network/";
const subnet = net + "virtualNetworks/vnet/subnets/zone";
const original = net + "networkSecurityGroups/original";
const target = net + "networkSecurityGroups/target";
const asg = net + "applicationSecurityGroups/app";
const current = revision === "1" ? original : target;
const contractFile = "nsgfw.contract.json";

function nsg(id, inbound, outbound, contentVersion) {
  return {
    location,
    contentVersion,
    flushConnection: false,
    importExisting: id === original,
    policy: {
      zoneId: id === original ? "original" : "target",
      managedNsgId: id,
      inbound,
      outbound,
    },
  };
}

function render() {
  const deny = {
    name: "deny-outbound",
    priority: 4096,
    access: "deny",
    protocol: "*",
    source: ["*"],
    destination: ["*"],
    sourcePorts: "*",
    destinationPorts: "*",
    origin: { kind: "system", element: "denyAll" },
  };
  const port = revision === "1" ? 443 : 8443;
  const allow = {
    ...deny,
    name: "allow-" + port,
    priority: 200,
    protocol: "Tcp",
    access: "allow",
    source: ["10.179.0.0/16"],
    destinationPorts: { from: port, to: port },
    description: "Nightly HTTPS",
    sourcePartition: ["prefix", 4],
    destinationPartition: ["any"],
    origin: { kind: "rule", ruleId: "https" },
  };
  const files = renderDataContracts({
    instanceId: "contract-nightly",
    engineVersion: "1",
    revision,
    roots: [
      {
        root: ".",
        nsgs: [
          nsg(original, [], [deny], 1),
          nsg(target, [allow], [deny], Number(revision)),
        ],
        subnetAssociations: [{ subnetId: subnet, managedNsgId: current }],
        asgs: [
          {
            id: asg,
            location,
            contentVersion: Number(revision),
            importExisting: true,
          },
        ],
        asgMemberships: [],
      },
    ],
  });
  writeFileSync(contractFile, files[contractFile]);
}

const read = (file) => JSON.parse(readFileSync(file, "utf8"));

// Check the saved plan for the second apply. Any detach or replacement is a failure.
function checkPlan() {
  const changes = read("plan.json").resource_changes.filter(
    (r) => r.mode === "managed" && r.change.actions.some((a) => a !== "no-op"),
  );
  const updates = changes.filter((r) => r.type === "azapi_update_resource");
  assert.equal(updates.length, 1, "Expected one subnet change");
  const [swap] = updates;
  assert.equal(swap.name, "nsgfw_subnet");
  assert.equal(swap.index, subnet.toLowerCase());
  assert.equal(
    swap.change.before.resource_id.toLowerCase(),
    subnet.toLowerCase(),
  );
  assert.equal(
    swap.change.after.resource_id.toLowerCase(),
    subnet.toLowerCase(),
  );
  const plannedNsg = (object) =>
    object.body?.properties?.networkSecurityGroup?.id;
  assert.equal(
    plannedNsg(swap.change.before)?.toLowerCase(),
    original.toLowerCase(),
  );
  // An in-place update of the target NSG can leave its computed ID unknown until apply.
  const afterId = plannedNsg(swap.change.after);
  if (afterId == null) {
    const body = swap.change.after_unknown?.body;
    const props = body?.properties;
    const ref = props?.networkSecurityGroup;
    assert.ok(
      [body, props, ref, ref?.id].includes(true),
      "Plan clears the subnet NSG",
    );
  } else {
    assert.equal(afterId.toLowerCase(), target.toLowerCase());
  }
  const expectedAddresses = new Set([
    `azapi_update_resource.nsgfw_subnet["${subnet.toLowerCase()}"]`,
    ...[original, target].map(
      (id) => `azapi_resource.nsgfw_nsg["${id.toLowerCase()}"]`,
    ),
    `azurerm_application_security_group.nsgfw["${asg.toLowerCase()}"]`,
  ]);
  for (const resource of changes) {
    assert.ok(expectedAddresses.has(resource.address), resource.address);
    assert.deepEqual(resource.change.actions, ["update"], resource.address);
  }
}

function verify() {
  const contract = read(contractFile);
  const subnetState = read("subnet.json").properties;
  assert.equal(
    subnetState.networkSecurityGroup.id.toLowerCase(),
    current.toLowerCase(),
  );
  const prefixes = (subnetState.addressPrefixes ?? []).concat(
    subnetState.addressPrefix ?? [],
  );
  assert.deepEqual([...new Set(prefixes)], ["10.179.8.0/24"]);
  for (const id of [original, target, asg]) {
    const name = id.split("/").at(-1);
    const observed = read(name + ".json");
    assert.equal(observed.id.toLowerCase(), id.toLowerCase());
    const expected = (id === asg ? contract.asgs : contract.nsgs)[
      id.toLowerCase()
    ];
    for (const [key, value] of Object.entries(expected.tags)) {
      assert.equal(observed.tags[key], value, name + " tag " + key);
    }
    if (id !== target)
      assert.equal(observed.tags["external-owner"], "seed", name);
    if (id !== original && revision === "2") {
      assert.equal(observed.tags["external-change"], "between-applies", name);
    }
    if (id === asg) continue;
    const rules = observed.properties.securityRules;
    assert.deepEqual(
      rules.map((r) => r.name).sort(),
      expected.securityRules.map((r) => r.name).sort(),
      name,
    );
    for (const rule of expected.securityRules) {
      const actual = rules.find((r) => r.name === rule.name);
      for (const [key, value] of Object.entries(rule.properties)) {
        assert.deepEqual(
          actual.properties[key],
          value,
          name + " " + rule.name + " " + key,
        );
      }
    }
  }
}

switch (command) {
  case "render":
    render();
    break;
  case "check-plan":
    checkPlan();
    break;
  case "verify":
    verify();
    break;
  default:
    throw new Error("Unknown fixture command");
}
