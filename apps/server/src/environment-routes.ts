import { environmentCatalog, type AccessActor } from "@nsgfw/db";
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
