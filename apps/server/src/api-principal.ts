import type { AccessActor } from "@nsgfw/db";
import type { AccessGrant } from "@nsgfw/model/access";
import type { FastifyRequest } from "fastify";

export interface ApiPrincipal {
  actor: AccessActor & { name: string };
  grants: AccessGrant[];
}
export type ResolvePrincipal = (
  request: FastifyRequest,
  currentMembership?: boolean,
) => Promise<ApiPrincipal | undefined>;

export const bearerPrincipals = new WeakMap<FastifyRequest, ApiPrincipal>();
export function acceptsOrigin(request: FastifyRequest, origin: string) {
  return bearerPrincipals.has(request) || request.headers.origin === origin;
}

export function browserOnly(path: string, method: string) {
  return (
    path.startsWith("/auth/") ||
    path === "/api/session" ||
    path === "/api/versions/emergency" ||
    path === "/api/versions/:version/emergency-review" ||
    path === "/api/change-sets/:id/previews/:revision/emergency" ||
    path === "/api/preferences" ||
    (path === "/api/instance/recovery" && method === "POST") ||
    path === "/api/access/assignments" ||
    path === "/api/access/approval-level" ||
    (path === "/api/instance/approval" && method === "PUT")
  );
}
