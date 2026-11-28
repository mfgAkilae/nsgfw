import { type ResolvePrincipal } from "./api-principal.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { observedNetwork, zoneOverview, type openDatabase } from "@nsgfw/db";
import { hasRole } from "@nsgfw/model/access";

export function inventoryRoutes(
  app: FastifyInstance,
  options:
    { db: ReturnType<typeof openDatabase>; tenantId: string } | undefined,
  session: ResolvePrincipal,
) {
  app.register((router, _opts, done) => {
    const editors = new WeakSet<FastifyRequest>();
    router.addHook("onRequest", async (req, res) => {
      const active = await session(req);
      if (!active || !options) return res.code(401).send();
      if (!active.grants.length) return res.code(403).send();
      if (hasRole(active.grants, "editor")) editors.add(req);
    });
    router.get("/api/zones", async (req, res) => {
      if (!options) return res.code(401).send();
      const environments = await zoneOverview(options.db, options.tenantId);
      if (editors.has(req)) return environments;
      return environments.map((env) => ({
        ...env,
        subnets: env.subnets.filter((s) => s.classification === "zone"),
      }));
    });
    router.get<{ Params: { id: string } }>(
      "/api/environments/:id/inventory",
      async (req, res) => {
        if (!options) return res.code(401).send();
        if (!editors.has(req)) return res.code(403).send();
        if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(req.params.id))
          return res.code(404).send();
        const view = await observedNetwork(
          options.db,
          options.tenantId,
          req.params.id,
        );
        return view ?? res.code(404).send();
      },
    );
    done();
  });
}
