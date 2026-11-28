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
