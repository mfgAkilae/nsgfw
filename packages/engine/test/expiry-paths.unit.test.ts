import { expect, it } from "vitest";
import { anyAddress } from "@nsgfw/model";
import { createTranslationSnapshot, expiryPathHold } from "../src/index.js";
import { estate, inventory, packet, rule, zone } from "./evaluation-estate.js";

it("holds unknown inherited defaults as well as a definite closure on a managed Tool path", () => {
  const destination = zone("db", "10.1.3.0/24");
  destination.settings.inheritedDefaults.inboundFromVirtualNetwork = true;
  const snapshot = (action?: "allow" | "deny") =>
    createTranslationSnapshot(
      estate(
        action ? [rule("temporary", { action, source: [anyAddress.id] })] : [],
        [destination],
      ),
      { ...inventory, privateEndpointSubnetIds: [] },
    );
  const path = { ...packet, source: { address: "198.51.100.1" } };
  const allow = snapshot("allow"),
    deny = snapshot("deny"),
    inherited = snapshot();
  expect(expiryPathHold(allow, deny, [path])).toBe("closingToolPath");
  expect(expiryPathHold(allow, inherited, [path])).toBe("unknownToolPath");
  expect(expiryPathHold(inherited, deny, [path])).toBe("unknownToolPath");
  expect(expiryPathHold(deny, inherited, [path])).toBe("unknownToolPath");
  expect(expiryPathHold(deny, deny, [path])).toBeNull();
  expect(
    expiryPathHold(allow, allow, [
      { ...path, destination: { address: packet.destination.address } },
    ]),
  ).toBe("unknownToolPath");
  expect(expiryPathHold(allow, allow)).toBe("missingToolPaths");
});

it.each([
  ["192.0.2.0/24", "192.0.2.8", "10.1.3.0/24", "10.1.3.4"],
  ["::192.0.2.0/120", "::192.0.2.8", "fd00:1::/64", "fd00:1::4"],
])(
  "checks hosts inside the protected source prefix %s for expiry",
  (prefix, client, subnet, destination) => {
    const base = estate([], [zone("db", subnet)]);
    base.rules.push(rule("temporary", { source: ["client"] }));
    base.addresses.push({
      kind: "ip",
      id: "client",
      name: "Client",
      address: client,
    });
    const facts = { ...inventory, privateEndpointSubnetIds: [] };
    const before = createTranslationSnapshot(base, facts);
    const after = createTranslationSnapshot({ ...base, rules: [] }, facts);
    const path = {
      ...packet,
      source: { address: prefix },
      destination: { address: destination, managedNsgId: "nsg-db" },
    };
    expect(expiryPathHold(before, before, [path])).toBeNull();
    expect(expiryPathHold(before, after, [path])).toBe("closingToolPath");
    // The destination might bypass its NSG when private endpoint inventory
    // is incomplete. A source prefix needs the same proof as a host.
    const unlocated = createTranslationSnapshot(base, inventory);
    expect(expiryPathHold(unlocated, unlocated, [path])).toBe(
      "unknownToolPath",
    );
  },
);

it("holds a mixed-family path in older settings even when both endpoints are unmanaged", () => {
  const snapshot = createTranslationSnapshot(estate([], []), inventory);
  const path = {
    ...packet,
    source: { address: "192.0.2.1" },
    destination: { address: "2001:db8::1" },
  };
  expect(expiryPathHold(snapshot, snapshot, [path])).toBe("unknownToolPath");
});
