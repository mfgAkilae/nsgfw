import { expect, it, vi } from "vitest";
import { policyPrecheck } from "../src/policy-precheck.js";

it("collects every planned write even after a Deny, and attributes an indexed NSG rule", async () => {
  const group =
    "/subscriptions/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/resourceGroups/test";
  const network = group + "/providers/Microsoft.Network/";
  const assignmentId =
    group + "/providers/Microsoft.Authorization/policyAssignments/guardrail";
  const seen: string[] = [];
  const gate = policyPrecheck(
    (url, body) => {
      if (url.pathname.endsWith("/policyExemptions"))
        return Promise.resolve({ value: [] });
      if (url.pathname === assignmentId)
        return Promise.resolve({ properties: { displayName: "Guardrail" } });
      expect(url.pathname).toBe(
        group + "/providers/Microsoft.PolicyInsights/checkPolicyRestrictions",
      );
      const { resourceContent } = (
        body as { resourceDetails: { resourceContent: { name: string } } }
      ).resourceDetails;
      seen.push(resourceContent.name);
      return Promise.resolve({
        contentEvaluationResult: {
          policyEvaluations: [
            {
              policyInfo: { policyAssignmentId: assignmentId },
              evaluationResult: "NonCompliant",
              effectDetails: {
                policyEffect: seen.length === 1 ? "Deny" : "Modify",
              },
              evaluationDetails: {
                reason: "Guardrail reason",
                evaluatedExpressions: [
                  { path: "properties.securityRules[0].properties.access" },
                ],
              },
            },
          ],
        },
      });
    },
    { get: vi.fn().mockResolvedValue({ properties: {} }) },
  );
  const nsg = network + "networkSecurityGroups/new";
  const subnet = network + "virtualNetworks/hub/subnets/private";
  const retired = network + "networkSecurityGroups/retired";
  const result = await gate([
    {
      kind: "createNsg",
      resourceId: nsg,
      target: {
        kind: "nsg",
        rules: [{ name: "management" }],
        tags: {},
        location: "west",
        flushConnection: false,
      },
    },
    {
      kind: "associateSubnet",
      resourceId: subnet,
      target: { kind: "subnet", nsgId: nsg },
    },
    { kind: "deleteNsg", resourceId: retired, target: null },
  ]);
  expect(seen).toEqual(["new", "private", "retired"]);
  expect(result.blocked).toBe(true);
  expect(
    result.findings.map((f) => [f.resourceId, f.effect, f.ruleName]),
  ).toEqual([
    [nsg, "Deny", "management"],
    [subnet, "Modify", null],
  ]);
});

it("rejects a missing PUT target before contacting ARM", async () => {
  const read = vi.fn();
  const check = policyPrecheck(read, { get: vi.fn() });
  await expect(
    check([{ kind: "updateNsg", resourceId: "nsg", target: null }]),
  ).rejects.toThrow("planned target");
  expect(read).not.toHaveBeenCalled();
});
