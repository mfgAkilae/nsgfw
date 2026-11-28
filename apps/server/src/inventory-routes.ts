import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  observedNetwork,
  zoneOverview,
  type accessSession,
  type AccessActor,
  type openDatabase,
} from "@nsgfw/db";
import { hasRole } from "@nsgfw/model/access";

export function inventoryRoutes(
  app: FastifyInstance,
  options:
    { db: ReturnType<typeof openDatabase>; tenantId: string } | undefined,
  session: (req: FastifyRequest) => ReturnType<typeof accessSession>,
) {
  app.register((router, _opts, done) => {
    const actors = new WeakMap<
      FastifyRequest,
      AccessActor & { canEdit: boolean }
    >();
    router.addHook("onRequest", async (req, res) => {
      const active = await session(req);
      if (!active || !options) return res.code(401).send();
      if (!active.preferences) return res.code(403).send();
      actors.set(req, {
        id: active.objectId,
        sessionHash: active.sessionHash,
        canEdit: hasRole(active.grants, "editor"),
      });
    });
    router.get("/api/zones", async (req, res) => {
      const actor = actors.get(req);
      if (!options || !actor) return res.code(401).send();
      res.header("Cache-Control", "no-store");
      return zoneOverview(options.db, options.tenantId, actor);
    });
    router.get<{ Params: { id: string } }>(
      "/api/environments/:id/inventory",
      async (req, res) => {
        if (!options) return res.code(401).send();
        if (!actors.get(req)?.canEdit) return res.code(403).send();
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
