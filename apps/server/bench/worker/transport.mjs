import assert from "node:assert/strict";

export const credential = {
  async getToken() {
    return {
      token: "offline-fixture",
      expiresOnTimestamp: Date.now() + 3600000,
    };
  },
};

export const transport = {
  async sendRequest(request) {
    const url = new URL(request.url);
    assert.equal(url.origin, "https://management.azure.com");
    const headers = {};
    for (const name of ["if-match", "if-none-match", "content-type"]) {
      const value = request.headers.get(name);
      if (value) headers[name] = value;
    }
    const response = await fetch(
      "http://arm:8080" + url.pathname + url.search,
      {
        method: request.method,
        headers,
        body: request.body,
        redirect: "error",
        signal: request.abortSignal,
      },
    );
    return {
      request,
      status: response.status,
      headers: { get: (name) => response.headers.get(name) ?? undefined },
      bodyAsText: await response.text(),
    };
  },
};
