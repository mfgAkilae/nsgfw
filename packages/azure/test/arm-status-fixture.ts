import { createHttpHeaders, type HttpClient } from "@azure/core-rest-pipeline";

/** A fake ARM that answers a GET on each resource with the status given for
 * it, and 200 with the resource otherwise. */
export function armStatusFixture(statuses: Record<string, number>) {
  const gets: string[] = [];
  const transport: HttpClient = {
    sendRequest(request) {
      const url = new URL(request.url);
      if (
        url.origin !== "https://management.azure.com" ||
        request.method !== "GET"
      )
        throw new Error("Unexpected ARM request.");
      const id = url.pathname.toLowerCase();
      gets.push(id);
      const status = statuses[id] ?? 200;
      return Promise.resolve({
        request,
        status,
        headers: createHttpHeaders(),
        bodyAsText: JSON.stringify(status === 200 ? { id } : { error: {} }),
      });
    },
  };
  return { gets, transport };
}
