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
        properties: {
          addressPrefix: "10.26.2.0/24",
          privateEndpointNetworkPolicies: "Enabled",
          routeTable: { id: "routing" },
          applicationGatewayIPConfigurations: [{ id: "gateway-config" }],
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
    visible: false,
    loseResponse: false,
    completed: false,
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
        if (id === "/operations/fixture")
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
        status = 202;
        headers.set(
          "azure-asyncoperation",
          "https://management.azure.com/operations/fixture",
        );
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
