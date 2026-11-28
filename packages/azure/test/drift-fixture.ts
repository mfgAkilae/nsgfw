import { createHttpHeaders, type HttpClient } from "@azure/core-rest-pipeline";
import { deploymentFixture } from "./deployment-fixture.ts";

export function driftFixture(subnet: string) {
  const arm = deploymentFixture(subnet);
  arm.control.visible = true;
  const batches: {
    subscriptions: string[];
    query: string;
    options: { $skipToken?: string };
  }[] = [];
  const flags = { reader: true, graph: true };
  let hits: string[] = [];
  const transport: HttpClient = {
    sendRequest(request) {
      const url = new URL(request.url);
      if (url.origin !== "https://management.azure.com")
        throw new Error("Unexpected test URL.");
      const headers = createHttpHeaders();
      function json(status: number, body: object) {
        return Promise.resolve({
          request,
          status,
          headers,
          bodyAsText: JSON.stringify(body),
        });
      }
      if (request.method === "GET" && url.pathname.endsWith("/permissions"))
        return json(200, {
          value: flags.reader ? [{ actions: ["*"], notActions: [] }] : [],
        });
      if (
        request.method === "POST" &&
        url.pathname === "/providers/Microsoft.ResourceGraph/resources" &&
        typeof request.body === "string"
      ) {
        const query = JSON.parse(request.body) as (typeof batches)[number];
        batches.push(query);
        if (!flags.graph) return json(403, {});
        const offset = Number(query.options.$skipToken ?? "0");
        const data = hits
          .slice(offset, offset + 1)
          .map((target) => ({ target }));
        const more = offset + data.length < hits.length;
        return json(200, {
          data,
          count: data.length,
          totalRecords: hits.length,
          resultTruncated: "false",
          ...(more && { $skipToken: String(offset + data.length) }),
        });
      }
      if (request.method !== "GET") throw new Error("Drift attempted a write.");
      return arm.transport.sendRequest(request);
    },
  };
  return {
    ...arm,
    writer: arm.transport,
    flags,
    batches,
    transport,
    changes: (...ids: string[]) => {
      hits = ids;
    },
  };
}
