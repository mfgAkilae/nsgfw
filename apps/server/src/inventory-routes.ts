import type { FastifyInstance, FastifyRequest } from "fastify";
import { observedNetwork, zoneOverview, type openDatabase } from "@nsgfw/db";

export function inventoryRoutes(
  app: FastifyInstance,
  options:
    | {
        db: ReturnType<typeof openDatabase>;
        tenantId: string;
        toolSubnetIds?: readonly string[];
      }
    | undefined,
  session: (
    req: FastifyRequest,
  ) => Promise<{ preferences: unknown } | undefined>,
) {
  app.register((router, _opts, done) => {
    router.addHook("onRequest", async (req, res) => {
      const active = await session(req);
      if (!active || !options) return res.code(401).send();
      if (!active.preferences) return res.code(403).send();
    });
    router.get("/api/zones", (_req, res) =>
      options
        ? zoneOverview(options.db, options.tenantId, options.toolSubnetIds)
        : res.code(401).send(),
    );
    router.get<{ Params: { id: string } }>(
      "/api/environments/:id/inventory",
      async (req, res) => {
        if (!options) return res.code(401).send();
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
