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
