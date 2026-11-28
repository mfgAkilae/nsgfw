import { environmentCatalog } from "@nsgfw/db";
import { environmentInput } from "@nsgfw/model/environments";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { onboard, type EnvironmentContext } from "./environment-service.js";

export function environmentRoutes(
  app: FastifyInstance,
  context: EnvironmentContext | undefined,
  authorize: (req: FastifyRequest) => Promise<200 | 401 | 403>,
) {
  app.register((router, _options, done) => {
    router.addHook("onRequest", async (req, res) => {
      const status = await authorize(req);
      if (status !== 200) return res.code(status).send();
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
        const result = await context.db
          .updateTable("environment")
          .set({ flush_connection: input.data.flushConnection })
          .where("id", "=", req.params.id)
          .where("tenant_id", "=", context.tenantId)
          .executeTakeFirst();
        return res.code(result.numUpdatedRows === 1n ? 204 : 404).send();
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
        const result = await onboard(context, input.data, preview);
        return res.code(result.status).send(result.body);
      });
    }
    done();
  });
}
