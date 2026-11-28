export type { PolicyFinding } from "@nsgfw/model/environments";
import type { ArmTarget, PolicyFinding } from "@nsgfw/model/environments";
import { armWritePayload } from "./arm-deployment.js";
import { arm, record, type AzureRead } from "./read.js";

type Document = Record<string, unknown>;

function entries(value: unknown) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("Invalid policy response.");
  return value.map(record);
}

function under(resource: string, scope: string) {
  const id = resource.toLowerCase();
  const prefix = scope.toLowerCase().replace(/\/$/, "");
  return id === prefix || id.startsWith(prefix + "/");
}

function readUrl(id: string, version: string) {
  if (
    !/^\/(?!\/)[\w./()-]+$/u.test(id) ||
    id.split("/").some((part) => part === "." || part === "..")
  )
    throw new Error("Invalid policy resource ID.");
  return new URL(arm + id + "?api-version=" + version);
}

export async function checkPolicyRestrictions(
  read: AzureRead,
  resourceId: string,
  live: Document | null,
  target: ArmTarget | null,
): Promise<PolicyFinding[]> {
  const match =
    /^(\/subscriptions\/[\da-f-]{36}\/resourceGroups\/[\p{L}\p{N}_.()-]+)\/providers\/Microsoft\.Network\/(networkSecurityGroups\/([\w.-]+)|virtualNetworks\/[\w.-]+\/subnets\/([\w.-]+))$/iu.exec(
      resourceId,
    );
  if (
    !match?.[1] ||
    resourceId.split("/").some((part) => part === "." || part === "..")
  )
    throw new Error("Invalid policy target.");
  const scope = match[4]
    ? resourceId.slice(0, resourceId.toLowerCase().lastIndexOf("/subnets/"))
    : match[1];
  const content = {
    ...(target ? armWritePayload(live, target) : {}),
    name: match[3] ?? match[4],
    type:
      "Microsoft.Network/" +
      (match[4] ? "virtualNetworks/subnets" : "networkSecurityGroups"),
  };
  const response = await read(
    new URL(
      arm +
        match[1] +
        "/providers/Microsoft.PolicyInsights/checkPolicyRestrictions?api-version=2024-10-01",
    ),
    {
      resourceDetails: {
        resourceContent: content,
        apiVersion: "2026-01-01",
        scope,
      },
      includeAuditEffect: true,
    },
  );
  const candidates = entries(
    record(response.contentEvaluationResult ?? {}).policyEvaluations,
  ).map((item) => {
    const details = record(item.evaluationDetails ?? {});
    const names = new Set<string>();
    for (const expr of entries(details.evaluatedExpressions)) {
      const index =
        typeof expr.path === "string" &&
        /^properties\.securityRules\[(\d+)\](?:\.|$)/.exec(expr.path);
      if (index && target?.kind === "nsg") {
        const rule = target.rules[Number(index[1])];
        if (rule) {
          const name = record(rule).name;
          if (typeof name === "string") names.add(name);
        }
      }
    }
    return {
      policy: record(item.policyInfo),
      effect: record(item.effectDetails).policyEffect,
      reason: details.reason,
      ruleName: names.size === 1 ? ([...names][0] ?? null) : null,
    };
  });
  for (const field of entries(response.fieldRestrictions)) {
    for (const item of entries(field.restrictions))
      candidates.push({
        policy: record(item.policy),
        effect: item.policyEffect,
        reason: item.reason,
        ruleName: null,
      });
  }
  const findings: PolicyFinding[] = [];
  if (!candidates.length) return findings;
  let exemptions: Document[] = [];
  try {
    const url = readUrl(
      resourceId + "/providers/Microsoft.Authorization/policyExemptions",
      "2022-07-01-preview",
    );
    url.searchParams.set("$filter", "atScope()");
    let page = await read(url);
    exemptions = entries(page.value);
    const seen = new Set([url.href]);
    while (typeof page.nextLink === "string") {
      const next = new URL(page.nextLink, url);
      if (
        next.origin !== url.origin ||
        next.pathname !== url.pathname ||
        seen.has(next.href)
      )
        throw new Error("Invalid exemption continuation.");
      seen.add(next.href);
      page = await read(next);
      exemptions.push(...entries(page.value));
    }
  } catch {
    /* Missing metadata permissions leave findings enforced. */
  }
  const assignments = new Map<string, Document>();
  for (const { policy, effect, reason, ruleName } of candidates) {
    const id = policy.policyAssignmentId;
    if (
      typeof id !== "string" ||
      !/\/providers\/Microsoft\.Authorization\/policyAssignments\/[\w.-]+$/i.test(
        id,
      ) ||
      typeof effect !== "string" ||
      !effect
    )
      throw new Error("Incomplete policy evaluation.");
    if (effect.toLowerCase() === "disabled") continue;
    if (!assignments.has(id)) {
      let props: Document = {};
      try {
        props = record((await read(readUrl(id, "2024-04-01"))).properties);
      } catch {
        /* Retain assignment ID when metadata is unavailable. */
      }
      assignments.set(id, props);
    }
    const assignment = assignments.get(id) ?? {};
    if (
      assignment.enforcementMode === "DoNotEnforce" ||
      (Array.isArray(assignment.notScopes) &&
        assignment.notScopes.some(
          (s) => typeof s === "string" && under(resourceId, s),
        ))
    )
      continue;
    if (
      exemptions.some((exemption) => {
        const props = record(exemption.properties);
        return (
          typeof props.policyAssignmentId === "string" &&
          props.policyAssignmentId.toLowerCase() === id.toLowerCase() &&
          (!props.expiresOn ||
            (typeof props.expiresOn === "string" &&
              Date.parse(props.expiresOn) > Date.now())) &&
          (!Array.isArray(props.resourceSelectors) ||
            !props.resourceSelectors.length) &&
          (!Array.isArray(props.policyDefinitionReferenceIds) ||
            !props.policyDefinitionReferenceIds.length ||
            props.policyDefinitionReferenceIds.includes(
              policy.policyDefinitionReferenceId,
            ))
        );
      })
    )
      continue;
    findings.push({
      assignmentId: id,
      displayName:
        typeof assignment.displayName === "string"
          ? assignment.displayName
          : (id.split("/").at(-1) ?? id),
      effect,
      reason: typeof reason === "string" ? reason : "",
      ruleName,
    });
  }
  return findings;
}
