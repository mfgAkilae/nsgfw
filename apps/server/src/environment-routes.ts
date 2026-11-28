import { auditTransaction, environmentCatalog } from "@nsgfw/db";
import { environmentInput } from "@nsgfw/model/environments";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { onboard, type EnvironmentContext } from "./environment-service.js";

export function environmentRoutes(
  app: FastifyInstance,
  context: EnvironmentContext | undefined,
  authorize: (
    req: FastifyRequest,
  ) => Promise<{ id: string; name: string } | 401 | 403>,
) {
  app.register((router, _options, done) => {
    const actors = new WeakMap<FastifyRequest, { id: string; name: string }>();
    router.addHook("onRequest", async (req, res) => {
      const status = await authorize(req);
      if (typeof status === "number") return res.code(status).send();
      actors.set(req, status);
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
        if (!actor) throw new Error("Missing authenticated Environment actor");
        const found = await auditTransaction(
          context.db,
          async (trx, record) => {
            const env = await trx
              .selectFrom("environment")
              .select(["id", "name", "flush_connection"])
              .where("id", "=", req.params.id)
              .where("tenant_id", "=", context.tenantId)
              .forUpdate()
              .executeTakeFirst();
            if (!env) return false;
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
            return true;
          },
        );
        return res.code(found ? 204 : 404).send();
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
        if (!actor) throw new Error("Missing authenticated Environment actor");
        const result = await onboard(context, input.data, preview, actor);
        return res.code(result.status).send(result.body);
      });
    }
    done();
  });
}
