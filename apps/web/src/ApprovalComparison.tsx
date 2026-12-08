import type { PolicyRow, previewResources } from "@nsgfw/engine";
import { useEffect, useState } from "react";
import { useText } from "./messages.js";
import { request } from "./session.js";
import { formatPorts } from "./format-ports.js";

// The server puts every address list of these rows in the row.
type Preview = Pick<
  ReturnType<typeof previewResources>,
  "nsgs" | "associations"
>;
interface ArmRule {
  name: string;
  properties: Record<string, unknown>;
}
export interface ApprovalChange {
  legacyPreviewOnly?: boolean;
  scope: string;
  revision: number;
  approver?: string;
  at?: string;
  before: { inbound?: PolicyRow[]; outbound?: PolicyRow[] };
  after: { inbound?: PolicyRow[]; outbound?: PolicyRow[] };
  beforePreview?: Preview;
  afterPreview?: Preview;
  beforeRules?: ArmRule[];
  afterRules?: ArmRule[];
  description?: string;
  ticket?: string;
  currentDescription: string;
  currentTicket: string;
}
function property(value: unknown): string {
  if (Array.isArray(value)) return value.map(property).join(", ");
  if (value && typeof value === "object" && "id" in value)
    return String(value.id);
  return String(value);
}
function policyLine(rule: PolicyRow) {
  return [
    rule.name,
    rule.priority,
    rule.access,
    rule.source.join(", ") + " → " + rule.destination.join(", "),
    rule.protocol,
    formatPorts(rule.sourcePorts ?? "*") +
      " → " +
      formatPorts(rule.destinationPorts),
  ].join(" · ");
}
function previewLines(p: Preview | undefined) {
  if (!p) return [];
  return [
    ...p.nsgs.flatMap((n) =>
      n.rules.length
        ? n.rules.map((rule) => {
            const sides = [];
            if ("before" in rule) sides.push(policyLine(rule.before.rule));
            if ("after" in rule) sides.push(policyLine(rule.after.rule));
            return (
              n.managedNsgId + " · " + rule.kind + " · " + sides.join(" → ")
            );
          })
        : [n.managedNsgId + " · " + n.kind],
    ),
    ...p.associations.map((a) =>
      [
        a.kind,
        ...("before" in a ? [a.before.subnetId, a.before.managedNsgId] : []),
        ...("after" in a ? [a.after.subnetId, a.after.managedNsgId] : []),
      ].join(" · "),
    ),
  ];
}
function policyLines(rules: ArmRule[] | undefined) {
  return (rules ?? []).map(
    (r) =>
      r.name +
      " · " +
      Object.entries(r.properties)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, v]) => key + "=" + property(v))
        .join(" · "),
  );
}
// Approvals from 029 through 034 retain traffic selectors in their artifact.
function legacyLines(artifact: ApprovalChange["before"]) {
  return (["inbound", "outbound"] as const).flatMap((direction) =>
    (artifact[direction] ?? []).map((r) =>
      [
        direction,
        r.access,
        r.source.join(", ") + " → " + r.destination.join(", "),
        r.protocol,
        formatPorts(r.sourcePorts ?? "*") +
          " → " +
          formatPorts(r.destinationPorts),
      ].join(" · "),
    ),
  );
}
export function ApprovalComparison({
  changes,
  description,
  ticket,
  compact = false,
}: {
  changes: ApprovalChange[];
  description?: string;
  ticket?: string;
  compact?: boolean;
}) {
  const t = useText();
  return changes.map((change) => {
    const left = [
      ...previewLines(change.beforePreview),
      ...(change.beforeRules
        ? policyLines(change.beforeRules)
        : legacyLines(change.before)),
    ];
    const right = [
      ...previewLines(change.afterPreview),
      ...(change.afterRules
        ? policyLines(change.afterRules)
        : legacyLines(change.after)),
    ];
    const currentDescription = description ?? change.currentDescription,
      currentTicket = ticket ?? change.currentTicket;
    if (
      change.description !== undefined &&
      change.description !== currentDescription
    ) {
      left.push(t("commitDescription") + " · " + change.description);
      right.push(t("commitDescription") + " · " + currentDescription);
    }
    if (change.ticket !== undefined && change.ticket !== currentTicket) {
      left.push(t("commitTicket") + " · " + change.ticket);
      right.push(t("commitTicket") + " · " + currentTicket);
    }
    const old = new Set(left),
      fresh = new Set(right);
    const differences =
      left.some((l) => !fresh.has(l)) || right.some((l) => !old.has(l));
    return (
      <details
        key={
          change.scope +
          ":" +
          String(change.revision) +
          ":" +
          (change.approver ?? "")
        }
        open={compact && differences}
      >
        <summary>
          {t("approvalChanges", {
            scope: change.scope,
            revision: change.revision,
          })}{" "}
          {change.approver && " · " + change.approver}{" "}
          {change.at && (
            <time dateTime={change.at}>
              {new Date(change.at).toLocaleString()}
            </time>
          )}
        </summary>
        {change.legacyPreviewOnly && <p>{t("legacyPreviewOnly")}</p>}
        <div className="approval-comparison">
          {[left, right].map((lines, index) => {
            const other = index === 0 ? fresh : old;
            const shown = compact ? lines.filter((l) => !other.has(l)) : lines;
            return (
              <section key={index}>
                <strong>
                  {t(index === 0 ? "seenPreview" : "freshPreview")}
                </strong>
                {shown.length ? (
                  <ul>
                    {shown.map((line, i) => (
                      <li key={i}>
                        {other.has(line) ? line : <mark>{line}</mark>}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>{t("previewNoChanges")}</p>
                )}
              </section>
            );
          })}
        </div>
      </details>
    );
  });
}
export function useApprovalComparison(setId: string, revision: number) {
  const [state, setState] = useState<{
    changes: ApprovalChange[];
    failed?: boolean;
  }>();
  useEffect(() => {
    const c = new AbortController();
    void request(
      "/api/change-sets/" +
        encodeURIComponent(setId) +
        "/previews/" +
        String(revision),
      { signal: c.signal },
    )
      .then(async (r) => {
        if (!r.ok) throw Error();
        return (await r.json()) as { approvalChanges?: ApprovalChange[] };
      })
      .then((r) => {
        if (!c.signal.aborted) setState({ changes: r.approvalChanges ?? [] });
      })
      .catch(() => {
        if (!c.signal.aborted) setState({ changes: [], failed: true });
      });
    return () => {
      c.abort();
    };
  }, [setId, revision]);
  return state;
}
