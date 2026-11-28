import {
  auditTransaction,
  environmentCatalog,
  lockAccess,
  sessionGrants,
  type AccessActor,
} from "@nsgfw/db";
import { hasRole } from "@nsgfw/model/access";
import { environmentInput } from "@nsgfw/model/environments";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { onboard, type EnvironmentContext } from "./environment-service.js";

export function environmentRoutes(
  app: FastifyInstance,
  context: EnvironmentContext | undefined,
  authorize: (
    req: FastifyRequest,
  ) => Promise<(AccessActor & { name: string }) | 401 | 403>,
) {
  app.register((router, _options, done) => {
    const actors = new WeakMap<
      FastifyRequest,
      AccessActor & { name: string }
    >();
    router.addHook("onRequest", async (req, res) => {
      const actor = await authorize(req);
      if (typeof actor === "number") return res.code(actor).send();
      actors.set(req, actor);
      if (!context) return res.code(503).send();
    });
    router.get("/api/environments", async () => {
      if (!context) throw new Error("Environment access unavailable");
      return (await environmentCatalog(context.db, context.tenantId)).map(
        (row) => row.environment,
      );
    });
    router.put<{ Params: { id: string } }>(
      "/api/environments/:id/flush-connection",
      async (req, res) => {
        if (!context) return res.code(503).send();
        const input = environmentInput
          .pick({ flushConnection: true })
          .required()
          .safeParse(req.body);
        if (
          !input.success ||
          !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(req.params.id)
        )
          return res.code(400).send();
        const actor = actors.get(req);
        if (!actor) return res.code(401).send();
        const status = await auditTransaction(
          context.db,
          async (trx, record) => {
            await lockAccess(trx);
            if (
              !hasRole(
                await sessionGrants(trx, context.tenantId, actor),
                "admin",
                ["instance"],
              )
            )
              return 403;
            const env = await trx
              .selectFrom("environment")
              .select(["id", "name", "flush_connection"])
              .where("id", "=", req.params.id)
              .where("tenant_id", "=", context.tenantId)
              .forUpdate()
              .executeTakeFirst();
            if (!env) return 404;
            if (env.flush_connection !== input.data.flushConnection) {
              await trx
                .updateTable("environment")
                .set({ flush_connection: input.data.flushConnection })
                .where("id", "=", env.id)
                .execute();
              record({
                tenantId: context.tenantId,
                actorId: actor.id,
                actor: actor.name,
                kind: "settings",
                action: "setFlushConnection",
                subject: env.name + " [" + env.id + "]",
                reason: input.data.flushConnection
                  ? "Enable flushConnection"
                  : "Disable flushConnection",
                result: "success",
                scopes: ["environment:" + env.id],
              });
            }
            return 204;
          },
        );
        return res.code(status).send();
      },
    );
    for (const [path, preview] of [
      ["/api/environments", false],
      ["/api/environments/check", true],
    ] as const) {
      router.post(path, async (req, res) => {
        if (!context) return res.code(503).send();
        const input = environmentInput.safeParse(req.body);
        if (!input.success)
          return res.code(400).send({
            code: "invalid",
            fields: input.error.issues.map((issue) => issue.path.join(".")),
          });
        const actor = actors.get(req);
        if (!actor) return res.code(401).send();
        const result = await onboard(context, input.data, preview, actor);
        return res.code(result.status).send(result.body);
      });
    }
    done();
  });
}
