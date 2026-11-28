import { randomUUID } from "node:crypto";
import {
  ConfidentialClientApplication,
  ManagedIdentityApplication,
  type AuthenticationResult,
} from "@azure/msal-node";
import { afterEach, expect, it, vi } from "vitest";
import { readEntraConfig, type EntraConfig } from "../src/entra-config.js";
import { entraIdentityProvider } from "../src/identity.js";

const config = {
  tenantId: randomUUID(),
  clientId: randomUUID(),
  origin: "https://console.example.test",
  accessContact: "test@example.test",
  credential: { managedIdentityClientId: randomUUID() },
} satisfies EntraConfig;
const env = {
  ENTRA_TENANT_ID: config.tenantId,
  ENTRA_CLIENT_ID: config.clientId,
  PUBLIC_ORIGIN: config.origin,
  ACCESS_CONTACT: config.accessContact,
  ENTRA_MANAGED_IDENTITY_CLIENT_ID: config.credential.managedIdentityClientId,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("enables only a complete single-tenant HTTPS configuration with exactly one credential", () => {
  expect(readEntraConfig({ PUBLIC_ORIGIN: config.origin })).toBeUndefined();
  expect(readEntraConfig(env)).toEqual(config);
  const certEnv = {
    ...env,
    ENTRA_CERTIFICATE_PATH: "/mount/test.pem",
    ENTRA_MANAGED_IDENTITY_CLIENT_ID: undefined,
  };
  expect(readEntraConfig(certEnv)?.credential).toEqual({
    certificatePath: "/mount/test.pem",
  });
  for (const invalid of [
    { ENTRA_TENANT_ID: "common" },
    { ENTRA_CLIENT_ID: "" },
    { ACCESS_CONTACT: " " },
    { PUBLIC_ORIGIN: "http://console.example.test" },
    { PUBLIC_ORIGIN: config.origin + "/path" },
    { PUBLIC_ORIGIN: "https://user@console.example.test" },
    { ENTRA_CERTIFICATE_PATH: "/mount/test.pem" },
    { ENTRA_MANAGED_IDENTITY_CLIENT_ID: undefined },
    { ENTRA_MANAGED_IDENTITY_CLIENT_ID: "invalid" },
    {
      ENTRA_CERTIFICATE_PATH: "relative.pem",
      ENTRA_MANAGED_IDENTITY_CLIENT_ID: undefined,
    },
  ])
    expect(() => readEntraConfig({ ...env, ...invalid })).toThrow();
});

const request = {
  state: "test-state",
  nonce: "test-nonce",
  redirectUri: config.origin + "/auth/callback",
};
const objectId = randomUUID();
const claims = {
  tid: config.tenantId,
  oid: objectId,
  aud: config.clientId,
  iss: `https://login.microsoftonline.com/${config.tenantId}/v2.0`,
  exp: Math.floor(Date.now() / 1000) + 600,
  nonce: request.nonce,
  name: "Test User",
  roles: ["InstanceAdmin"],
};
const tokenResult: AuthenticationResult = {
  authority: claims.iss,
  uniqueId: objectId,
  tenantId: config.tenantId,
  scopes: [],
  account: null,
  idToken: "synthetic",
  idTokenClaims: claims,
  accessToken: "synthetic",
  fromCache: false,
  expiresOn: null,
  tokenType: "Bearer",
  correlationId: randomUUID(),
};

it("passes PKCE and nonce to MSAL and validates claims from the confidential exchange", async () => {
  const authorize = vi
    .spyOn(ConfidentialClientApplication.prototype, "getAuthCodeUrl")
    .mockResolvedValue("https://identity.example.test/");
  const exchange = vi
    .spyOn(ConfidentialClientApplication.prototype, "acquireTokenByCode")
    .mockResolvedValue(tokenResult);
  const provider = entraIdentityProvider(config);

  await provider.authorizationUrl({
    ...request,
    codeChallenge: "test-challenge",
  });
  expect(authorize).toHaveBeenCalledWith({
    ...request,
    scopes: ["openid", "profile"],
    codeChallenge: "test-challenge",
    codeChallengeMethod: "S256",
    responseMode: "query",
  });
  const redeem = () =>
    provider.redeem({
      ...request,
      code: "test-code",
      codeVerifier: "test-verifier",
    });
  await expect(redeem()).resolves.toEqual({
    tenantId: config.tenantId,
    objectId,
    displayName: claims.name,
    roles: ["InstanceAdmin"],
  });
  expect(exchange).toHaveBeenCalledWith({
    ...request,
    code: "test-code",
    codeVerifier: "test-verifier",
    scopes: ["openid", "profile"],
  });
  const now = Math.floor(Date.now() / 1000);
  for (const value of [
    undefined,
    null,
    "123",
    0,
    -1,
    now - 0.5,
    now + 60,
    Number.NaN,
    Infinity,
  ]) {
    exchange.mockResolvedValueOnce({
      ...tokenResult,
      idTokenClaims: { ...claims, iat: now, auth_time: value as number },
    });
    expect(await redeem()).not.toHaveProperty("authTime");
  }
  for (const value of [now, now - 901]) {
    exchange.mockResolvedValueOnce({
      ...tokenResult,
      idTokenClaims: { ...claims, auth_time: value },
    });
    expect(await redeem()).toHaveProperty("authTime", value);
  }
  for (const invalid of [
    { nonce: "wrong" },
    { nonce: undefined },
    { tid: randomUUID() },
    { aud: randomUUID() },
    { exp: 0 },
    { exp: undefined },
    { nbf: claims.exp + 100 },
    { iss: "https://identity.example.test" },
    { oid: undefined },
  ]) {
    exchange.mockResolvedValueOnce({
      ...tokenResult,
      idTokenClaims: { ...claims, ...invalid },
    });
    await expect(redeem()).rejects.toThrow("Invalid identity claims");
  }
  exchange.mockResolvedValueOnce({
    ...tokenResult,
    idTokenClaims: { ...claims, roles: undefined, name: undefined },
  });
  await expect(redeem()).resolves.toMatchObject({
    roles: [],
    displayName: "Microsoft Entra user",
  });
});

it("builds the MSAL authorization redirect and sends the federated assertion and PKCE verifier in the code exchange", async () => {
  const authority = `https://login.microsoftonline.com/${config.tenantId}`;
  let exchangeBody: URLSearchParams | undefined;
  vi.stubGlobal("fetch", (url: string, options: RequestInit) => {
    if (url === authority + "/v2.0/.well-known/openid-configuration") {
      return Promise.resolve(
        Response.json({
          issuer: claims.iss,
          authorization_endpoint: authority + "/oauth2/v2.0/authorize",
          token_endpoint: authority + "/oauth2/v2.0/token",
          end_session_endpoint: authority + "/oauth2/v2.0/logout",
        }),
      );
    }
    const target = new URL(url);
    if (
      target.origin + target.pathname !== authority + "/oauth2/v2.0/token" ||
      typeof options.body !== "string"
    ) {
      throw new Error(
        `Unexpected MSAL request in offline test: ${target.pathname}.`,
      );
    }
    exchangeBody = new URLSearchParams(options.body);
    return Promise.resolve(
      Response.json(
        { error: "invalid_grant", error_description: "Synthetic code." },
        { status: 400 },
      ),
    );
  });
  const acquire = vi
    .spyOn(ManagedIdentityApplication.prototype, "acquireToken")
    .mockResolvedValue(tokenResult);
  const provider = entraIdentityProvider(config);
  const redirect = new URL(
    await provider.authorizationUrl({
      ...request,
      codeChallenge: "test-challenge",
    }),
  );
  expect(redirect.searchParams.has("prompt")).toBe(false);
  expect(redirect.searchParams.has("max_age")).toBe(false);
  const forced = new URL(
    await provider.authorizationUrl({
      ...request,
      codeChallenge: "test-challenge",
      stepUp: true,
    }),
  );
  expect(forced.searchParams.get("prompt")).toBe("login");
  expect(forced.searchParams.get("max_age")).toBe("900");
  expect(redirect.origin + redirect.pathname).toBe(
    authority + "/oauth2/v2.0/authorize",
  );
  expect(Object.fromEntries(redirect.searchParams)).toMatchObject({
    response_type: "code",
    response_mode: "query",
    client_id: config.clientId,
    redirect_uri: request.redirectUri,
    nonce: request.nonce,
    state: request.state,
    code_challenge: "test-challenge",
    code_challenge_method: "S256",
  });
  await expect(
    provider.redeem({
      ...request,
      code: "test-code",
      codeVerifier: "test-verifier",
    }),
  ).rejects.toThrow("invalid_grant");
  expect(Object.fromEntries(exchangeBody ?? [])).toMatchObject({
    grant_type: "authorization_code",
    client_id: config.clientId,
    code: "test-code",
    code_verifier: "test-verifier",
    client_assertion: tokenResult.accessToken,
    client_assertion_type:
      "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
  });
  expect(acquire).toHaveBeenCalledWith({
    resource: "api://AzureADTokenExchange",
  });
});
