import { expect } from "vitest";
import { app, origin, type Cookies } from "./publication-fixture.js";
import type { AlertChannel } from "@nsgfw/db";

export async function configureAlerts(
  cookies: Cookies,
  alertChannel: AlertChannel | null,
) {
  const result = await app.inject({
    method: "PATCH",
    url: "/api/instance/settings",
    headers: { origin },
    cookies,
    payload: { alertChannel },
  });
  expect(result.statusCode, result.body).toBe(204);
}
export async function alertInbox(cookies: Cookies) {
  const result = await app.inject({ url: "/api/me/inbox", cookies });
  expect(result.statusCode, result.body).toBe(200);
  return result.json<
    { id: string; kind: string; resourceId?: string; ruleId?: string }[]
  >();
}
