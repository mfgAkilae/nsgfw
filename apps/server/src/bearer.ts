import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { BearerActor } from "@nsgfw/db";

const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const delegatedScope = "access_as_user";

export function entraBearerVerifier(
  tenantId: string,
  clientId: string,
  issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`,
  keys: JWTVerifyGetKey = createRemoteJWKSet(
    new URL(
      `https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`,
    ),
  ),
) {
  return async (token: string): Promise<BearerActor & { name: string }> => {
    const { payload } = await jwtVerify(token, keys, {
      issuer,
      audience: clientId,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "nbf", "iat", "oid", "tid", "azp", "ver"],
    });
    const app = payload.idtyp === "app";
    if (
      payload.aud !== clientId ||
      payload.tid !== tenantId ||
      payload.ver !== "2.0" ||
      typeof payload.oid !== "string" ||
      !guid.test(payload.oid) ||
      typeof payload.azp !== "string" ||
      !guid.test(payload.azp) ||
      typeof payload.iat !== "number" ||
      payload.iat > Date.now() / 1000 ||
      typeof payload.exp !== "number" ||
      (app
        ? payload.scp !== undefined
        : (payload.idtyp !== undefined && payload.idtyp !== "user") ||
          typeof payload.scp !== "string" ||
          !payload.scp.split(" ").includes(delegatedScope))
    )
      throw new Error("Invalid API token");
    const id = payload.oid.toLowerCase();
    return {
      id,
      tenantId,
      name: typeof payload.name === "string" ? payload.name : id,
      instanceAdmin:
        Array.isArray(payload.roles) && payload.roles.includes("InstanceAdmin"),
      kind: app ? "servicePrincipal" : "user",
      expiresAt: payload.exp,
    };
  };
}
