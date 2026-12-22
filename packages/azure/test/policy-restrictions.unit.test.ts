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
        { method: "PUT", target: { kind: "subnet", nsgId: null } },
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

it.each([
  ["Deny", ["delete"], false],
  ["DenyAction", [], false],
  ["DenyAction", ["delete"], true],
] as const)(
  "checks deletion with effect %s and actionNames %j",
  async (effect, actionNames, blocked) => {
    const id =
      group + "/providers/Microsoft.Network/networkSecurityGroups/retired";
    const definition =
      "/providers/Microsoft.Authorization/policyDefinitions/protect";
    const read = vi.fn<Parameters<typeof checkPolicyRestrictions>[0]>(
      (url, body) => {
        if (url.pathname === definition)
          return Promise.resolve({
            properties: {
              policyRule: { then: { effect, details: { actionNames } } },
            },
          });
        if (url.pathname === assignment)
          return Promise.resolve({
            properties: {
              nonComplianceMessages: [{ message: "Critical NSG is protected" }],
            },
          });
        if (url.pathname.endsWith("/policyExemptions"))
          return Promise.resolve({ value: [] });
        expect(body).toMatchObject({
          resourceDetails: {
            resourceContent: { name: "retired", tags: { protected: "yes" } },
          },
        });
        expect(body).not.toHaveProperty("operation");
        return Promise.resolve({
          contentEvaluationResult: {
            policyEvaluations: [
              {
                evaluationResult: "NonCompliant",
                policyInfo: {
                  policyAssignmentId: assignment,
                  policyDefinitionId: definition,
                },
                effectDetails: { policyEffect: effect },
              },
            ],
          },
        });
      },
    );
    const result = await checkPolicyRestrictions(
      read,
      id,
      { tags: { protected: "yes" } },
      { method: "DELETE" },
    );
    expect(result.map((f) => [f.effect, f.reason])).toEqual(
      blocked ? [["DenyAction", "Critical NSG is protected"]] : [],
    );
  },
);

it("describes the evaluated field when the provider omits its reason and assignment message", async () => {
  const read = vi
    .fn<Parameters<typeof checkPolicyRestrictions>[0]>()
    .mockResolvedValueOnce({
      contentEvaluationResult: {
        policyEvaluations: [
          {
            policyInfo: { policyAssignmentId: assignment },
            effectDetails: { policyEffect: "Deny" },
            evaluationDetails: {
              evaluatedExpressions: [
                {
                  expression: "type",
                  operator: "Equals",
                  expressionValue: "sensitive-value",
                  result: "True",
                },
              ],
            },
          },
        ],
      },
    })
    .mockResolvedValueOnce({ value: [] })
    .mockResolvedValueOnce({ properties: {} });
  const result = await checkPolicyRestrictions(
    read,
    subnet,
    { properties: {} },
    { method: "PUT", target: { kind: "subnet", nsgId: null } },
  );
  expect(result[0]?.reason).toBe("Policy evaluated type (Equals = true).");
});

describe("Policy resource names outside ASCII word characters", () => {
  const umlautGroup = group.replace("central", "müller(net)");
  const named = (scope: string, type: string, name: string) =>
    scope + "/providers/Microsoft.Authorization/" + type + "/" + name;
  const nsg =
    umlautGroup + "/providers/Microsoft.Network/networkSecurityGroups/app";
  // Answers only the exact path that ARM knows, percent-encoded once.
  const answers = (resources: Record<string, object>, evaluation: object) =>
    vi.fn<Parameters<typeof checkPolicyRestrictions>[0]>((url) => {
      if (url.pathname.endsWith("/checkPolicyRestrictions"))
        return Promise.resolve({
          contentEvaluationResult: { policyEvaluations: [evaluation] },
        });
      const found = resources[decodeURIComponent(url.pathname)];
      return found
        ? Promise.resolve({ ...found })
        : Promise.reject(new Error("Not found"));
    });
  const exemptions =
    nsg + "/providers/Microsoft.Authorization/policyExemptions";

  it.each(["Require tags", "tags (audit)", "Prüfung, Netz", "100% [tags]?#"])(
    "reports the assignment %s with its metadata and unchanged ID",
    async (name) => {
      const id = named(umlautGroup, "policyAssignments", name);
      const read = answers(
        {
          [exemptions]: { value: [] },
          [id]: { properties: { displayName: "Shown" } },
        },
        {
          policyInfo: { policyAssignmentId: id },
          evaluationResult: "NonCompliant",
          effectDetails: { policyEffect: "Audit" },
        },
      );
      const findings = await checkPolicyRestrictions(read, nsg, null, {
        method: "PUT",
        target: { kind: "asg", tags: {}, location: "eastus" },
      });
      expect(findings).toMatchObject([
        { assignmentId: id, displayName: "Shown", effect: "Audit" },
      ]);
    },
  );

  it("applies an exemption and DoNotEnforce of such an assignment", async () => {
    const id = named(umlautGroup, "policyAssignments", "Require tags");
    const evaluation = {
      policyInfo: { policyAssignmentId: id },
      evaluationResult: "NonCompliant",
      effectDetails: { policyEffect: "Deny" },
    };
    for (const resources of [
      {
        [exemptions]: { value: [{ properties: { policyAssignmentId: id } }] },
      },
      { [id]: { properties: { enforcementMode: "DoNotEnforce" } } },
    ])
      await expect(
        checkPolicyRestrictions(answers(resources, evaluation), nsg, null, {
          method: "PUT",
          target: { kind: "asg", tags: {}, location: "eastus" },
        }),
      ).resolves.toEqual([]);
  });

  it("finds the DenyAction of a definition with such a name", async () => {
    const id = named(umlautGroup, "policyAssignments", "Protect NSGs");
    const definition = named(
      "",
      "policyDefinitions",
      "Löschen verbieten (NSG)",
    );
    const read = answers(
      {
        [definition]: {
          properties: {
            policyRule: { then: { details: { actionNames: ["delete"] } } },
          },
        },
      },
      {
        policyInfo: { policyAssignmentId: id, policyDefinitionId: definition },
        evaluationResult: "NonCompliant",
        effectDetails: { policyEffect: "DenyAction" },
      },
    );
    await expect(
      checkPolicyRestrictions(
        read,
        nsg,
        { properties: {} },
        { method: "DELETE" },
      ),
    ).resolves.toMatchObject([{ assignmentId: id, effect: "DenyAction" }]);
  });

  it.each(["", "a/b", "line\nbreak"])(
    "refuses an evaluation without a usable assignment name (%j)",
    async (name) => {
      const read = answers(
        {},
        {
          policyInfo: {
            policyAssignmentId: named(group, "policyAssignments", name),
          },
          effectDetails: { policyEffect: "Audit" },
        },
      );
      await expect(
        checkPolicyRestrictions(read, nsg, null, {
          method: "PUT",
          target: { kind: "asg", tags: {}, location: "eastus" },
        }),
      ).rejects.toThrow("Incomplete policy evaluation.");
    },
  );
});
