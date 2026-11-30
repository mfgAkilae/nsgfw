import { createHttpHeaders, type HttpClient } from "@azure/core-rest-pipeline";
export function deploymentFixture(subnet: string) {
  type Resource = {
    id: string;
    etag?: string;
    location?: string;
    tags?: Record<string, string>;
    properties: Record<string, unknown>;
  };
  const resources = new Map<string, Resource>([
    [
      subnet,
      {
        id: subnet,
        etag: '"subnet"',
        properties: {
          addressPrefix: "10.26.2.0/24",
          privateEndpointNetworkPolicies: "Enabled",
          routeTable: { id: "routing" },
          provisioningState: "Succeeded",
        },
      },
    ],
  ]);
  const writes: string[] = [],
    reads: string[] = [];
  const history: { method: string; id: string }[] = [];
  const control = {
    retryAfter: 0,
    nsgLimit: 5000,
    visible: false,
    loseResponse: false,
    concurrentRouteChange: false,
    completed: false,
    synchronous: false,
  };
  const transport: HttpClient = {
    sendRequest(request) {
      const url = new URL(request.url);
      if (url.origin !== "https://management.azure.com")
        throw new Error("Unexpected test URL.");
      const id = url.pathname,
        headers = createHttpHeaders({ "retry-after": "0" });
      history.push({ method: request.method, id });
      let status = 200,
        body: unknown;
      if (request.method === "GET") {
        reads.push(id);
        if (id.endsWith("/usages"))
          body = {
            value: [
              {
                name: { value: "NetworkSecurityGroups" },
                currentValue: 0,
                limit: control.nsgLimit,
              },
            ],
          };
        else if (id === "/operations/fixture")
          body = { status: control.completed ? "Succeeded" : "InProgress" };
        else {
          body = resources.get(id);
          if (!body || (!control.visible && id !== subnet)) status = 404;
        }
      } else if (request.method === "PUT" && typeof request.body === "string") {
        if (control.retryAfter) {
          headers.set("retry-after", String(control.retryAfter));
          control.retryAfter = 0;
          return Promise.resolve({
            request,
            status: 429,
            headers,
            bodyAsText: "{}",
          });
        }
        const current = resources.get(id);
        if (control.concurrentRouteChange && id === subnet && current) {
          current.properties.routeTable = { id: "concurrent-route" };
          current.etag = '"newer"';
        }
        if (
          current
            ? !current.etag || request.headers.get("if-match") !== current.etag
            : request.headers.get("if-none-match") !== "*"
        )
          return Promise.resolve({ request, headers, status: 412 });
        writes.push(id);
        const target = JSON.parse(request.body) as Resource;
        target.id = id;
        target.etag = '"fixture"';
        target.properties.provisioningState = "Succeeded";
        resources.set(id, target);
        if (control.loseResponse) {
          control.loseResponse = false;
          throw new Error("Lost PUT response.");
        }
        if (control.synchronous) body = target;
        else {
          status = 202;
          headers.set(
            "azure-asyncoperation",
            "https://management.azure.com/operations/fixture",
          );
        }
      } else if (request.method === "DELETE") {
        const current = resources.get(id);
        if (current && request.headers.get("if-match") !== current.etag)
          return Promise.resolve({ request, headers, status: 412 });
        writes.push(id);
        resources.delete(id);
      } else throw new Error("Unexpected ARM request.");
      return Promise.resolve({
        request,
        status,
        headers,
        bodyAsText: JSON.stringify(body ?? {}),
      });
    },
  };
  return { resources, writes, reads, history, control, transport };
}

// Exercise the production credential, pipeline and parsers against an HTTP
// fixture. Only the resource path and query are forwarded to the loopback host.
export function loopbackReadTransport(port: number): HttpClient {
  return {
    async sendRequest(request) {
      const url = new URL(request.url);
      if (
        url.origin !== "https://management.azure.com" ||
        request.method !== "GET"
      )
        throw new Error("Unexpected provider request.");
      const response = await fetch(
        "http://127.0.0.1:" + String(port) + url.pathname + url.search,
        { redirect: "error" },
      );
      return {
        request,
        status: response.status,
        headers: createHttpHeaders(Object.fromEntries(response.headers)),
        bodyAsText: await response.text(),
      };
    },
  };
}
