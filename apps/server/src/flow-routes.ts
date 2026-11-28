import { createHash } from "node:crypto";
import { hasRole } from "@nsgfw/model/access";
import { flowImpact } from "./flow-impact.js";
import {
  cachedZoneFlows,
  committedZonePath,
  flowImpactInput,
  flowTuple,
  ruleWorkspace,
  scopeNodes,
  scopedRead,
  zoneRules,
  type AccessActor,
} from "@nsgfw/db";
import type {
  Decider,
  FlowDirection,
  FlowDays,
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
  if (!options) {
    app.get("/api/zones/:id/flows", (_req, reply) => reply.code(401).send());
    return;
  }
  const { db, tenantId, flows: reader, flowIdentity } = options;
  function lookup(req: FastifyRequest, id: string, token?: string) {
    return scopedRead(
      db,
      tenantId,
      actor(req),
      "viewer",
      async (trx, access) => {
        const detail = await zoneRules(trx, tenantId, access, id);
        if (!detail) return;
        const canEdit =
          hasRole(access.grants, "editor") &&
          hasRole(
            access.grants,
            "editor",
            committedZonePath(await scopeNodes(trx, tenantId), detail.zone),
          );
        const input =
          token !== undefined && canEdit
            ? await flowImpactInput(
                trx,
                { tenant: tenantId, id: actor(req).id },
                token,
              )
            : undefined;
        return { detail, canEdit, input };
      },
    );
  }
  async function load(
    req: FastifyRequest,
    id: string,
    direction: FlowDirection,
    days: FlowDays,
    token?: string,
    requireEditor = false,
  ) {
    const first = await lookup(req, id);
    if (!first.body) return { status: first.status } as const;
    if (requireEditor && !first.body.canEdit) return { status: 403 } as const;
    const target = first.body.detail.zone;
    const raw = reader
      ? await cachedZoneFlows(
          db,
          [
            "flow-table-access-v1",
            tenantId,
            flowIdentity ?? "",
            target.environmentId,
            target.id,
            target.subnetId,
            target.managedNsgId,
            direction,
            String(days),
          ],
          () => reader.read(target, direction, days),
        )
      : { status: "noAccess" as const };
    // Access, selection and committed Zone placement may change while Logs responds.
    const current = await lookup(req, id, token);
    if (!current.body) return { status: current.status } as const;
    const { detail, canEdit, input } = current.body;
    if (requireEditor && !canEdit) return { status: 403 } as const;
    if (
      target.environmentId !== detail.zone.environmentId ||
      target.subnetId !== detail.zone.subnetId ||
      target.managedNsgId !== detail.zone.managedNsgId ||
      (token !== undefined && !input)
    )
      return { status: 409 } as const;
    if (raw.status !== "ready") return { status: 200, data: raw } as const;
    const data = {
      ...raw,
      rows: raw.rows.map((row) => {
        const decider = matchDecider(detail, direction, row);
        const eligible =
          decider.kind === "default" &&
          [
            "inboundFromVirtualNetwork",
            "outboundToVirtualNetwork",
            "outboundToInternet",
            "egressAllow",
            "denyAll",
            "DenyAllInBound",
            "DenyAllOutBound",
          ].includes(decider.element);
        const ruleKey =
          canEdit &&
          eligible &&
          row.layer === null &&
          (direction === "inbound" ? row.destinationHere : row.sourceHere) &&
          flowTuple(row)
            ? createHash("sha256")
                .update(
                  JSON.stringify([
                    row.source,
                    row.destination,
                    row.sourceHere,
                    row.destinationHere,
                    row.protocol,
                    row.port,
                    row.allowed,
                    row.aclGroup,
                    row.aclRule,
                  ]),
                )
                .digest("hex")
            : undefined;
        return { ...row, decider, ...(ruleKey && { ruleKey }) };
      }),
    } satisfies ZoneFlows;
    return {
      status: 200,
      data,
      target,
      input,
      committed: detail.directions && {
        managedNsgId: detail.zone.managedNsgId,
        ...detail.directions,
      },
    } as const;
  }
  const directions = ["inbound", "outbound"] as const;
  const windows = [1, 7, 30] as const;
  const windowSchema = {
    direction: { enum: directions },
    days: { type: "integer", enum: windows },
  };
  app.get<{
    Params: { id: string };
    Querystring: {
      direction?: FlowDirection;
      days?: FlowDays;
      impactToken?: string;
    };
  }>(
    "/api/zones/:id/flows",
    {
      schema: {
        querystring: {
          type: "object",
          properties: {
            ...windowSchema,
            impactToken: { type: "string" },
          },
        },
      },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const { direction = "inbound", days = 1, impactToken } = req.query;
      const impact = impactToken !== undefined;
      const result = await load(
        req,
        req.params.id,
        direction,
        impact ? 30 : days,
        impactToken,
        impact,
      );
      if (result.status !== 200) return reply.code(result.status).send();
      const data = result.data;
      if (data.status === "busy")
        return reply
          .code(429)
          .header("Retry-After", data.retryAfterSeconds ?? 5)
          .send({ status: "busy" });
      if (data.status === "unavailable") return reply.code(503).send(data);
      if (data.status !== "ready" || !result.input) return data;
      return flowImpact(
        result.input,
        req.params.id,
        direction,
        data,
        result.committed ?? null,
      );
    },
  );
  app.post<{
    Params: { id: string };
    Body: {
      direction: FlowDirection;
      days: FlowDays;
      key: string;
      token: string;
    };
  }>(
    "/api/zones/:id/flows/rules",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["direction", "days", "key", "token"],
          properties: {
            ...windowSchema,
            key: { type: "string", pattern: "^[0-9a-f]{64}$" },
            token: { type: "string" },
          },
        },
      },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const { direction, days, key, token } = req.body;
      const result = await load(
        req,
        req.params.id,
        direction,
        days,
        undefined,
        true,
      );
      if (result.status !== 200) return reply.code(result.status).send();
      if (result.data.status === "busy")
        return reply
          .code(429)
          .header("Retry-After", result.data.retryAfterSeconds ?? 5)
          .send();
      if (result.data.status === "noAccess") return reply.code(403).send();
      if (result.data.status === "unavailable") return reply.code(503).send();
      if (result.data.status !== "ready" || !result.target)
        return reply.code(409).send();
      const flow = result.data.rows.find((row) => row.ruleKey === key);
      if (!flow) return reply.code(409).send();
      const saved = await ruleWorkspace(
        db,
        { ...actor(req), tenant: tenantId },
        {
          verb: "ruleFromFlow",
          token,
          zone: result.target,
          flow,
        },
        options.toolSubnetIds,
      );
      return reply
        .code(saved.status)
        .send("body" in saved ? saved.body : undefined);
    },
  );
}
