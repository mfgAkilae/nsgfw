import { describe, expect, it, vi } from "vitest";
import { checkPolicyRestrictions } from "../src/policy-restrictions.js";

const group =
  "/subscriptions/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/resourceGroups/central";
const subnet =
  group + "/providers/Microsoft.Network/virtualNetworks/vnet/subnets/private";
const assignment =
  group + "/providers/Microsoft.Authorization/policyAssignments/restrict";
const restriction = {
  fieldRestrictions: [
    {
      restrictions: [
        {
          policy: {
            policyAssignmentId: assignment,
            policyDefinitionReferenceId: "ref",
          },
          result: "Required",
          policyEffect: "Deny",
          reason: "Association required",
        },
      ],
    },
  ],
};

describe("subnet Policy pre-check", () => {
  it.each([
    { properties: { displayName: "Guardrail" }, exemptions: [], blocked: true },
    {
      properties: { enforcementMode: "DoNotEnforce" },
      exemptions: [],
      blocked: false,
    },
    { properties: { notScopes: [group] }, exemptions: [], blocked: false },
    { properties: { notScopes: [group + "2"] }, exemptions: [], blocked: true },
    {
      properties: {},
      exemptions: [
        {
          properties: {
            policyAssignmentId: assignment,
            policyDefinitionReferenceIds: ["ref"],
          },
        },
      ],
      blocked: false,
    },
    {
      properties: {},
      exemptions: [
        {
          properties: {
            policyAssignmentId: assignment,
            expiresOn: "2020-01-01",
          },
        },
      ],
      blocked: true,
    },
  ])(
    "evaluates enforcement for %j",
    async ({ properties, exemptions, blocked }) => {
      const read = vi
        .fn<Parameters<typeof checkPolicyRestrictions>[0]>()
        .mockResolvedValueOnce(restriction)
        .mockResolvedValueOnce({ value: exemptions })
        .mockResolvedValueOnce({ properties });
      const findings = await checkPolicyRestrictions(
        read,
        subnet,
        { properties: { defaultOutboundAccess: false } },
        { kind: "subnet", nsgId: null },
      );
      expect(read.mock.calls[0]?.[0].pathname).toBe(
        group + "/providers/Microsoft.PolicyInsights/checkPolicyRestrictions",
      );
      expect(read.mock.calls[0]?.[1]).toMatchObject({
        includeAuditEffect: true,
        resourceDetails: {
          scope: subnet.split("/subnets/")[0],
          resourceContent: {
            name: "private",
            type: "Microsoft.Network/virtualNetworks/subnets",
            properties: {
              defaultOutboundAccess: false,
              networkSecurityGroup: null,
            },
          },
        },
      });
      if (blocked)
        expect(findings).toEqual([
          {
            assignmentId: assignment,
            displayName:
              "displayName" in properties ? properties.displayName : "restrict",
            effect: "Deny",
            reason: "Association required",
            ruleName: null,
          },
        ]);
      else expect(findings).toEqual([]);
    },
  );
});
