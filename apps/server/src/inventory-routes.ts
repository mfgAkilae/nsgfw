import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  observedNetwork,
  zoneOverview,
  scopedRead,
  type AccessActor,
  type accessSession,
  type openDatabase,
} from "@nsgfw/db";

export function inventoryRoutes(
  app: FastifyInstance,
  options:
    { db: ReturnType<typeof openDatabase>; tenantId: string } | undefined,
  session: (req: FastifyRequest) => ReturnType<typeof accessSession>,
) {
  app.register((router, _opts, done) => {
    const actors = new WeakMap<FastifyRequest, AccessActor>();
    router.addHook("onRequest", async (req, res) => {
      const active = await session(req);
      if (!active || !options) return res.code(401).send();
      if (!active.preferences || !active.objectId) return res.code(403).send();
      actors.set(req, {id: active.objectId, sessionHash: active.sessionHash});
    });
    router.get("/api/zones", async (req, res) => {
      if (!options) return res.code(401).send();
      const result = await scopedRead(options.db, options.tenantId, actors.get(req)!, "viewer", (trx, access) => zoneOverview(trx,options.tenantId,access));
      return res.header("Cache-Control","no-store").code(result.status).send(result.body);
    });
    router.get<{ Params: { id: string } }>(
      "/api/environments/:id/inventory",
      async (req, res) => {
        if (!options) return res.code(401).send();
        if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(req.params.id))
          return res.code(404).send();
        const result = await scopedRead(options.db, options.tenantId, actors.get(req)!, "editor", (trx, access) => observedNetwork(trx,options.tenantId,req.params.id,access));
        return res.header("Cache-Control","no-store").code(result.status).send(result.body);
      },
    );
    done();
  });
}
