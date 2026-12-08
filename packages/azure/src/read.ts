import {
  bearerTokenAuthenticationPolicy,
  createDefaultHttpClient,
  createPipelineFromOptions,
  createPipelineRequest,
  redirectPolicyName,
} from "@azure/core-rest-pipeline";
import type { TokenCredential } from "@azure/identity";
import {
  AzureReadDeferred,
  type AzureReadBudget,
} from "@nsgfw/model/inventory";
import { setTimeout as sleep } from "node:timers/promises";

export const arm = "https://management.azure.com";
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Incomplete Azure response.");
  return value as Record<string, unknown>;
}

// Callers store now plus the delay as a PostgreSQL deadline and read it back
// as a JS Date. Like the regional write budget's sentinel, it ends in 9999.
const latestDeadline = Date.UTC(9999, 11, 31);

export function retryDelay(header: string | undefined, attempt: number) {
  const bound = (ms: number) =>
    Math.min(Math.max(0, ms), Math.max(0, latestDeadline - Date.now()));
  if (header && /^\d+$/.test(header)) return bound(Number(header) * 1000);
  if (header && Number.isFinite(Date.parse(header)))
    return bound(Date.parse(header) - Date.now());
  return 250 * 2 ** attempt;
}

export class AzureReadError extends Error {
  constructor(
    readonly status: number,
    /** The ARM error code from the response body. */
    readonly code?: string,
  ) {
    super("Azure read failed.");
  }
}

function armErrorCode(body: string | null | undefined) {
  try {
    const code = record(record(JSON.parse(body ?? "")).error).code;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

export function armPipeline(credential: TokenCredential) {
  const pipeline = createPipelineFromOptions({
    retryOptions: { maxRetries: 0 },
  });
  pipeline.removePolicy({ name: redirectPolicyName });
  pipeline.addPolicy(
    bearerTokenAuthenticationPolicy({
      credential,
      scopes: [arm + "/.default"],
    }),
  );
  return pipeline;
}

export function azureRead(
  credential: TokenCredential,
  budget: AzureReadBudget,
  transport = createDefaultHttpClient(),
) {
  const pipeline = armPipeline(credential);
  return async (url: URL, query?: object) => {
    if (url.origin !== arm || url.username || url.password)
      throw new Error("Invalid ARM URL.");
    const scope = url.pathname
      .toLowerCase()
      .startsWith("/providers/microsoft.resourcegraph/")
      ? "graph"
      : "arm:" +
        (url.pathname.match(/^\/subscriptions\/([^/]+)/i)?.[1]?.toLowerCase() ??
          "management");
    for (let attempt = 0; ; attempt++) {
      const request = createPipelineRequest({
        url: url.href,
        method: query ? "POST" : "GET",
        ...(query && { body: JSON.stringify(query) }),
        abortSignal: AbortSignal.timeout(15000),
      });
      if (query) request.headers.set("content-type", "application/json");
      const result = await budget.run(scope, async () => {
        const response = await pipeline.sendRequest(transport, request);
        const retry = response.status === 429 || response.status === 503;
        const delay = retry
          ? retryDelay(response.headers.get("retry-after"), attempt)
          : 0;
        return { value: { response, retry, delay }, cooldownMs: delay };
      });
      if (
        query &&
        result.response.headers
          .get("x-ms-tenant-subscription-limit-hit")
          ?.toLowerCase() === "true"
      )
        throw new Error("Incomplete tenant subscription scope.");
      if (result.response.status === 200 && result.response.bodyAsText)
        return record(JSON.parse(result.response.bodyAsText));
      if (!result.retry)
        throw new AzureReadError(
          result.response.status,
          armErrorCode(result.response.bodyAsText),
        );
      if (attempt >= 2 || result.delay > 15000)
        throw new AzureReadDeferred("Azure read failed.", result.delay);
      await sleep(result.delay);
    }
  };
}
export type AzureRead = ReturnType<typeof azureRead>;
