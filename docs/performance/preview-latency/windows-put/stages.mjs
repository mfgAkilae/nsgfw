import { Server } from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import { Buffer } from "node:buffer";
import { registerHooks } from "node:module";
import { performance } from "node:perf_hooks";
import { isMainThread } from "node:worker_threads";
if (isMainThread && process.argv[1]?.endsWith("/bench/api.mjs")) {
  const traces = new AsyncLocalStorage();
  globalThis.putStage = (name) => {
    const t = traces.getStore();
    if (!t) return;
    t[name] = performance.now();
    t[name + "Cpu"] = Object.values(process.threadCpuUsage()).reduce(
      (a, b) => a + b,
      0,
    );
  };
  const emit = Server.prototype.emit;
  Server.prototype.emit = function (event, ...args) {
    const [req, res] = args;
    if (
      event !== "request" ||
      req.method !== "PUT" ||
      !req.url.startsWith("/api/rules/")
    )
      return emit.call(this, event, ...args);
    const t = { id: req.url.split("/").pop() };
    return traces.run(t, () => {
      globalThis.putStage("receive");
      const end = res.end;
      res.end = function (chunk, ...rest) {
        globalThis.putStage("write");
        t.bytes =
          typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk?.length;
        return end.call(this, chunk, ...rest);
      };
      res.once("finish", () => {
        t.finish = performance.now();
        console.log(JSON.stringify({ putTrace: t }));
      });
      return emit.call(this, event, ...args);
    });
  };
  let first = true;
  const stringify = JSON.stringify;
  JSON.stringify = function (v, ...args) {
    if (!v?.zoneNames || !v?.totalRules)
      return stringify.call(this, v, ...args);
    if (first && !traces.getStore()) {
      first = false;
      console.log(
        stringify({
          fieldBytes: Object.fromEntries(
            Object.entries(v).map(([k, x]) => [
              k,
              Buffer.byteLength(stringify(x)),
            ]),
          ),
        }),
      );
    }
    globalThis.putStage("json");
    const bytes = stringify.call(this, v, ...args);
    globalThis.putStage("jsonDone");
    return bytes;
  };
  registerHooks({
    load(url, ctx, next) {
      const out = next(url, ctx);
      const hooks = url.endsWith("/dist/rule-routes.js")
        ? [
            ["if (!(await acquireRuleWrite())", "admit"],
            ["if (reply.raw.destroyed)", "slot"],
            ["const next = waitingRuleWrites.shift();", "release"],
          ]
        : url.endsWith("/dist/rule-edits.js")
          ? [
              ["const version = set?.base_version ?? head;", "base"],
              ["const layoutBase = {", "layout"],
              ["const catalog = await trx", "catalog"],
              ["const plan = planRuleOperations", "plan"],
              ["const pending = plan.operations;", "planned"],
              ["const publishedScopes = unchangedCatalog", "scope"],
              ["const inventory = publishedScopes ?", "scoped"],
              ["const touched = new Set(pending", "audit"],
              ["rules = replayRules(rules, pending);", "operations"],
              ["const result = await workspace();", "projection"],
              ["return fromFlow\n", "projected"],
            ]
          : [];
      if (!hooks.length) return out;
      let s = out.source.toString().replaceAll("\r\n", "\n");
      for (const [pattern, stage] of hooks) {
        if (s.split(pattern).length !== 2) throw Error("probe marker " + stage);
        s = s.replace(
          pattern,
          'globalThis.putStage("' + stage + '");\n' + pattern,
        );
      }
      return { ...out, source: s };
    },
  });
}
