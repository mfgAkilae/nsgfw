import { registerHooks } from "node:module";
import { recoveryProbe } from "./config.mjs";

// Redirect only index.ts's provider dependency. Other callers and the production
// entry point, queue, grants, prechecks and deployment jobs run their real code.
const entry = new URL("../../dist/index.js", import.meta.url);
const facade = new URL("./worker-azure.mjs", import.meta.url);
const hook = registerHooks({
  resolve(specifier, context, next) {
    return next(
      specifier === "@nsgfw/azure" && context.parentURL === entry.href
        ? facade.href
        : specifier,
      context,
    );
  },
});
try {
  const { main } = await import(entry);
  await main(recoveryProbe);
} finally {
  hook.deregister();
}
