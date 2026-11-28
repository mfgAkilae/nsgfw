import {
  cachedZoneFlows,
  scopedRead,
  zoneRules,
  type AccessActor,
} from "@nsgfw/db";
import type {
  Decider,
  FlowDirection,
  TrafficFlow,
  ZoneFlows,
} from "@nsgfw/model";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { SessionOptions } from "./session-routes.js";

type Detail = NonNullable<Awaited<ReturnType<typeof zoneRules>>>;
function matchDecider(
  detail: Detail,
  direction: FlowDirection,
  flow: TrafficFlow,
): Decider {
  const parts = detail.zone.managedNsgId.toLowerCase().split("/");
  const group = flow.aclGroup.toLowerCase();
  if (flow.layer === "avnm") return { kind: "layer" };
  if (
    group !== parts.join("/") &&
    (parts.length !== 9 || group !== [parts[2], parts[4], parts[8]].join("/"))
  )
    return { kind: flow.layer === "nic" ? "layer" : "unknown" };
  const rules = detail.directions?.[direction] ?? [];
  const name = flow.aclRule.toLowerCase();
  const exact = rules.find((r) => r.name.toLowerCase() === name);
  const match =
    exact ??
    rules.find(
      (r) =>
        (r.origin.kind === "azureDefault" ? "defaultrule_" : "userrule_") +
          r.name.toLowerCase() ===
        name,
    );
  if (match?.origin.kind === "rule") {
    const id = match.origin.ruleId;
    const rule = detail.rules.find((r) => r.id === id);
    if (rule) return { kind: "rule", ...rule, emittedName: match.name };
  } else if (match) return { kind: "default", element: match.origin.element };
  return { kind: "unknown" };
}

export function flowRoutes(
  app: FastifyInstance,
  options: SessionOptions | undefined,
  actor: (req: FastifyRequest) => AccessActor,
) {
  app.get<{
    Params: { id: string };
    Querystring: { direction?: string; days?: string };
  }>("/api/zones/:id/flows", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!options) return reply.code(401).send();
    const direction = req.query.direction ?? "inbound";
    const days = req.query.days ?? "1";
    if (
      (direction !== "inbound" && direction !== "outbound") ||
      !["1", "7", "30"].includes(days)
    )
      return reply.code(400).send();
    const lookup = () =>
      scopedRead(
        options.db,
        options.tenantId,
        actor(req),
        "viewer",
        (trx, access) =>
          zoneRules(trx, options.tenantId, access, req.params.id),
      );
    const first = await lookup();
    if (!first.body) return reply.code(first.status).send();
    const target = first.body.zone;
    const reader = options.flows;
    if (!reader) return { status: "noAccess" };
    const raw = await cachedZoneFlows(
      options.db,
      [
        "flow-table-access-v1",
        options.tenantId,
        options.flowIdentity ?? "",
        target.environmentId,
        target.id,
        target.subnetId,
        target.managedNsgId,
        direction,
        days,
      ],
      () =>
        reader.read(
          target,
          direction,
          days === "1" ? 1 : days === "7" ? 7 : 30,
        ),
    );
    // Access or committed Zone placement may change while Azure responds.
    const current = await lookup();
    if (!current.body) return reply.code(current.status).send();
    const detail = current.body;
    if (
      target.environmentId !== detail.zone.environmentId ||
      target.subnetId !== detail.zone.subnetId ||
      target.managedNsgId !== detail.zone.managedNsgId
    )
      return reply.code(409).send();
    if (raw.status === "busy")
      return reply
        .code(429)
        .header("Retry-After", raw.retryAfterSeconds ?? 5)
        .send({ status: "busy" });
    if (raw.status === "unavailable") return reply.code(503).send(raw);
    if (raw.status !== "ready") return raw;
    return {
      ...raw,
      rows: raw.rows.map((flow) => ({
        ...flow,
        decider: matchDecider(detail, direction, flow),
      })),
    } satisfies ZoneFlows;
  });
}
