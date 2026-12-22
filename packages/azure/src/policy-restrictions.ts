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

// Azure allows spaces, punctuation and non-ASCII letters in the names of
// assignments and definitions, so only the shape of the ID is checked.
function isPolicyResource(id: unknown, type: string): id is string {
  return (
    typeof id === "string" &&
    new RegExp(
      `/providers/Microsoft\\.Authorization/${type}/[^/\\p{Cc}]+$`,
      "iu",
    ).test(id)
  );
}

function readUrl(id: string, version: string) {
  const parts = id.split("/");
  if (
    !/^\/(?!\/)\P{Cc}+$/u.test(id) ||
    parts.some((part) => part === "." || part === "..")
  )
    throw new Error("Invalid policy resource ID.");
  return new URL(
    arm + parts.map(encodeURIComponent).join("/") + "?api-version=" + version,
  );
}

export async function checkPolicyRestrictions(
  read: AzureRead,
  resourceId: string,
  live: Document | null,
  operation: { method: "PUT"; target: ArmTarget } | { method: "DELETE" },
): Promise<PolicyFinding[]> {
  const target = operation.method === "PUT" ? operation.target : null;
  const match =
    /^(\/subscriptions\/[\da-f-]{36}\/resourceGroups\/[\p{L}\p{N}_.()-]+)\/providers\/Microsoft\.Network\/((networkSecurityGroups|applicationSecurityGroups|networkInterfaces)\/([\w.-]+)|virtualNetworks\/[\w.-]+\/subnets\/([\w.-]+))$/iu.exec(
      resourceId,
    );
  if (
    !match?.[1] ||
    resourceId.split("/").some((part) => part === "." || part === "..")
  )
    throw new Error("Invalid policy target.");
  const scope = match[5]
    ? resourceId.slice(0, resourceId.toLowerCase().lastIndexOf("/subnets/"))
    : match[1];
  const types: Record<string, string> = {
    networksecuritygroups: "networkSecurityGroups",
    applicationsecuritygroups: "applicationSecurityGroups",
    networkinterfaces: "networkInterfaces",
  };
  const content = {
    ...(target ? armWritePayload(live, target) : (live ?? {})),
    name: match[4] ?? match[5],
    type:
      "Microsoft.Network/" +
      (match[5]
        ? "virtualNetworks/subnets"
        : (types[match[3]?.toLowerCase() ?? ""] ?? "networkSecurityGroups")),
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
    const fields: string[] = [];
    const names = new Set<string>();
    for (const expr of entries(details.evaluatedExpressions)) {
      const field = expr.path ?? expr.expression;
      if (
        typeof field === "string" &&
        /^[a-z][a-z0-9_./[\]*-]{0,199}$/i.test(field)
      ) {
        const operator =
          typeof expr.operator === "string" &&
          /^(equals|notequals|in|notin|exists|contains|notcontains|like|notlike|match|notmatch|greater|greaterorequals|less|lessorequals)$/i.test(
            expr.operator,
          )
            ? expr.operator
            : null;
        const result =
          typeof expr.result === "string" && /^(true|false)$/i.test(expr.result)
            ? expr.result.toLowerCase()
            : null;
        fields.push(
          operator
            ? field + " (" + operator + (result ? " = " + result : "") + ")"
            : field,
        );
      }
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
      field: fields.join(", "),
      content: item.evaluationResult === "NonCompliant",
      ruleName: names.size === 1 ? ([...names][0] ?? null) : null,
    };
  });
  for (const field of entries(response.fieldRestrictions)) {
    for (const item of entries(field.restrictions))
      candidates.push({
        policy: record(item.policy),
        effect: item.policyEffect,
        reason: item.reason,
        field: typeof field.field === "string" ? field.field : "",
        content: false,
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
  for (const {
    policy,
    effect,
    reason,
    ruleName,
    field,
    content,
  } of candidates) {
    const id = policy.policyAssignmentId;
    if (
      !isPolicyResource(id, "policyAssignments") ||
      typeof effect !== "string" ||
      !effect
    )
      throw new Error("Incomplete policy evaluation.");
    const action = effect.toLowerCase();
    if (action === "disabled") continue;
    if (operation.method === "DELETE") {
      // The restrictions request models resource content, not the HTTP verb.
      // Only a live content evaluation plus a definition targeting DELETE can block it.
      if (
        !live ||
        !content ||
        action !== "denyaction" ||
        !isPolicyResource(policy.policyDefinitionId, "policyDefinitions")
      )
        continue;
      try {
        const definition = record(
          (await read(readUrl(policy.policyDefinitionId, "2023-04-01")))
            .properties,
        );
        const details = record(
          record(record(definition.policyRule).then).details,
        );
        if (
          !Array.isArray(details.actionNames) ||
          !details.actionNames.some(
            (a) => typeof a === "string" && a.toLowerCase() === "delete",
          )
        )
          continue;
      } catch {
        continue;
      } // Unknown protection is reported in Review; ARM enforces the DELETE.
    } else if (action === "denyaction") continue;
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
    const messages = entries(assignment.nonComplianceMessages);
    const message =
      messages.find(
        (m) =>
          m.policyDefinitionReferenceId &&
          m.policyDefinitionReferenceId === policy.policyDefinitionReferenceId,
      )?.message ??
      messages.find((m) => !m.policyDefinitionReferenceId)?.message;
    findings.push({
      assignmentId: id,
      displayName:
        typeof assignment.displayName === "string"
          ? assignment.displayName
          : (id.split("/").at(-1) ?? id),
      effect,
      reason:
        typeof reason === "string" && reason.trim()
          ? reason
          : typeof message === "string" && message.trim()
            ? message
            : field
              ? "Policy evaluated " + field + "."
              : "The assignment applies the " +
                effect +
                " effect to this resource.",
      ruleName,
    });
  }
  return findings;
}
