import {
  ConfidentialClientApplication,
  ResponseMode,
  type IdTokenClaims,
} from "@azure/msal-node";
import { managedIdentityAssertion } from "@nsgfw/azure";
import type { EntraConfig } from "./entra-config.js";
import { graphDirectory, type Directory } from "./directory.js";
import { readSignInCertificate } from "./sign-in-certificate.js";

interface LoginRequest {
  state: string;
  nonce: string;
  redirectUri: string;
}
export interface IdentityProvider {
  directory?: Directory;
  authorizationUrl(
    request: LoginRequest & { codeChallenge: string; stepUp?: boolean },
  ): Promise<string>;
  redeem(
    request: LoginRequest & { code: string; codeVerifier: string },
  ): Promise<{
    tenantId: string;
    objectId: string;
    displayName: string;
    roles: string[];
    authTime?: number;
  }>;
}

// The ID token comes directly from MSAL's confidential code exchange against
// the configured tenant's TLS endpoint. Browser-provided tokens are never used.
function principal(claims: IdTokenClaims, config: EntraConfig, nonce: string) {
  const now = Math.floor(Date.now() / 1000);
  if (
    claims.iss !==
      `https://login.microsoftonline.com/${config.tenantId}/v2.0` ||
    claims.tid !== config.tenantId ||
    claims.aud !== config.clientId ||
    claims.nonce !== nonce ||
    typeof claims.exp !== "number" ||
    claims.exp <= now ||
    (claims.nbf !== undefined &&
      (typeof claims.nbf !== "number" || claims.nbf > now)) ||
    typeof claims.oid !== "string" ||
    !claims.oid
  )
    throw new Error("Invalid identity claims.");
  return {
    tenantId: claims.tid,
    objectId: claims.oid,
    displayName:
      typeof claims.name === "string" && claims.name.trim()
        ? claims.name
        : "Microsoft Entra user",
    ...(typeof claims.auth_time === "number" &&
      Number.isSafeInteger(claims.auth_time) &&
      claims.auth_time > 0 &&
      claims.auth_time <= now && { authTime: claims.auth_time }),
    roles: Array.isArray(claims.roles)
      ? claims.roles.filter((role): role is string => typeof role === "string")
      : [],
  };
}

async function readCertificate(path: string) {
  const { certificate, privateKey } = await readSignInCertificate(path);
  return {
    thumbprintSha256: certificate.fingerprint256.replaceAll(":", ""),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function identityClient(
  config: Pick<EntraConfig, "tenantId" | "clientId" | "credential">,
) {
  const credential =
    "managedIdentityClientId" in config.credential
      ? {
          clientAssertion: managedIdentityAssertion(
            config.credential.managedIdentityClientId,
          ),
        }
      : config.credential;
  // A fresh MSAL client per leg avoids retaining user tokens across requests
  // and lets the next exchange pick up a rotated certificate at the same path.
  return async function client() {
    const auth =
      "certificatePath" in credential
        ? {
            clientCertificate: await readCertificate(
              credential.certificatePath,
            ),
          }
        : credential;
    return new ConfidentialClientApplication({
      auth: {
        ...auth,
        clientId: config.clientId,
        authority: `https://login.microsoftonline.com/${config.tenantId}`,
      },
    });
  };
}

export function graphAppToken(
  config: Pick<EntraConfig, "tenantId" | "clientId" | "credential">,
) {
  const client = identityClient(config);
  return async () => {
    const result = await (
      await client()
    ).acquireTokenByClientCredential({
      scopes: ["https://graph.microsoft.com/.default"],
    });
    if (!result?.accessToken) throw new Error("Graph token unavailable");
    return result.accessToken;
  };
}

export function entraIdentityProvider(config: EntraConfig): IdentityProvider {
  const client = identityClient(config);
  const scopes = ["openid", "profile"];
  return {
    directory: graphDirectory(graphAppToken(config)),
    async authorizationUrl({ stepUp, ...request }) {
      const msal = await client();
      return msal.getAuthCodeUrl({
        ...request,
        scopes,
        ...(stepUp && {
          prompt: "login",
          extraQueryParameters: { max_age: "900" },
        }),
        codeChallengeMethod: "S256",
        responseMode: ResponseMode.QUERY,
      });
    },
    async redeem(request) {
      const msal = await client();
      const result = await msal.acquireTokenByCode({ ...request, scopes });
      return principal(result.idTokenClaims, config, request.nonce);
    },
  };
}
