import { expect, it } from "vitest";
import type { z } from "zod";
import { environmentInput } from "../src/environments.js";
import { ruleBaseFields } from "../src/schemas.js";

// The OpenAPI document publishes these JSON Schemas. A JSON Schema pattern
// carries no regex flags, so a Zod regex with /i must still match every case
// there, or clients that validate against the document reject real values.
function patterns(schema: unknown, property: string): string[] {
  if (!schema || typeof schema !== "object") return [];
  const found: string[] = [];
  const node = schema as Record<string, unknown>;
  const own = (node.properties as Record<string, unknown> | undefined)?.[
    property
  ] as { pattern?: unknown; items?: { pattern?: unknown } } | undefined;
  for (const pattern of [own?.pattern, own?.items?.pattern])
    if (typeof pattern === "string") found.push(pattern);
  for (const value of Object.values(node))
    found.push(...patterns(value, property));
  return found;
}

function accepted(
  schema: z.ZodType,
  property: string,
  value: string,
  io: "input" | "output" = "output",
) {
  const list = patterns(schema.toJSONSchema({ io }), property);
  expect(list.length).toBeGreaterThan(0);
  return list.every((pattern) => new RegExp(pattern, "u").test(value));
}

it("publishes the case-insensitive Azure ID patterns for every case", () => {
  const asgId =
    "/subscriptions/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0/resourcegroups/network/providers/microsoft.network/applicationsecuritygroups/aks";
  const subscription = "0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0";
  // Zod itself accepts every one of these values.
  expect(
    ruleBaseFields.shape.addresses.element.safeParse({
      kind: "externalAsg",
      id: "aks",
      name: "AKS",
      asgId,
    }).success,
  ).toBe(true);
  const environment = {
    name: "Production",
    deploymentMode: "Terraform",
    scope: { kind: "subscriptions", subscriptionIds: [subscription] },
    nsgPattern: "nsg-{vnet}-{subnet}",
    resourceGroupPattern: "{vnetResourceGroup}",
    terraform: {
      owner: "contoso",
      name: "network",
      baseBranch: "Release/V2",
      pathPattern: ".",
    },
  };
  expect(environmentInput.safeParse(environment).success).toBe(true);
  expect(
    environmentInput.safeParse({
      ...environment,
      scope: { kind: "managementGroup", groupId: "Contoso-Root" },
    }).success,
  ).toBe(true);

  expect({
    asgId: accepted(ruleBaseFields.shape.addresses.element, "asgId", asgId),
    subscriptionIds: accepted(
      environmentInput,
      "subscriptionIds",
      subscription,
      "input",
    ),
    groupId: accepted(environmentInput, "groupId", "Contoso-Root", "input"),
    baseBranch: accepted(environmentInput, "baseBranch", "Release/V2", "input"),
  }).toEqual({
    asgId: true,
    subscriptionIds: true,
    groupId: true,
    baseBranch: true,
  });
});
