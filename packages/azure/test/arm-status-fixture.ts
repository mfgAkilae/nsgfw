import { createHttpHeaders, type HttpClient } from "@azure/core-rest-pipeline";

/** How the fake ARM answers a GET: a status, or a status with the ARM error
 * code or the resource body. */
export type ArmAnswer =
  number | { status?: number; code?: string; body?: Record<string, unknown> };

/** A fake ARM that answers a GET on each resource as given for it, and 200
 * with the resource otherwise. A 404 carries ARM's ResourceNotFound unless
 * another code, or `code: undefined` for none, is given. */
export function armStatusFixture(answers: Record<string, ArmAnswer>) {
  const byId = new Map(
    Object.entries(answers).map(([id, answer]) => [id.toLowerCase(), answer]),
  );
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
      const answer = byId.get(id) ?? 200;
      const given = typeof answer === "number" ? { status: answer } : answer;
      const status = given.status ?? 200;
      const code =
        "code" in given
          ? given.code
          : status === 404
            ? "ResourceNotFound"
            : undefined;
      const body = "body" in given ? given.body : undefined;
      return Promise.resolve({
        request,
        status,
        headers: createHttpHeaders(),
        bodyAsText: JSON.stringify(
          status === 200
            ? (body ?? { id })
            : { error: code === undefined ? {} : { code } },
        ),
      });
    },
  };
  return { gets, transport };
}
