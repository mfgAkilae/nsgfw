import { isAbsolute } from "node:path";
import { StartupError } from "./config.js";

export interface EntraConfig {
  tenantId: string;
  clientId: string;
  origin: string;
  accessContact: string;
  credential: { certificatePath: string } | { managedIdentityClientId: string };
}

const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function identifier(value: string | undefined, setting: string) {
  if (!value || !guid.test(value))
    throw new StartupError(`${setting} must be a GUID.`);
  return value.toLowerCase();
}

export function readToolIdentity(
  env: NodeJS.ProcessEnv,
): Omit<EntraConfig, "accessContact" | "origin"> | undefined {
  const {
    ENTRA_TENANT_ID,
    ENTRA_CLIENT_ID,
    ENTRA_CERTIFICATE_PATH,
    ENTRA_MANAGED_IDENTITY_CLIENT_ID,
  } = env;
  if (
    [
      ENTRA_TENANT_ID,
      ENTRA_CLIENT_ID,
      ENTRA_CERTIFICATE_PATH,
      ENTRA_MANAGED_IDENTITY_CLIENT_ID,
    ].every((value) => value === undefined)
  )
    return undefined;

  const tenantId = identifier(ENTRA_TENANT_ID, "ENTRA_TENANT_ID");
  const clientId = identifier(ENTRA_CLIENT_ID, "ENTRA_CLIENT_ID");
  if (
    Boolean(ENTRA_CERTIFICATE_PATH) ===
    Boolean(ENTRA_MANAGED_IDENTITY_CLIENT_ID)
  ) {
    throw new StartupError(
      "Configure exactly one sign-in credential: ENTRA_CERTIFICATE_PATH or ENTRA_MANAGED_IDENTITY_CLIENT_ID.",
    );
  }
  if (ENTRA_CERTIFICATE_PATH && !isAbsolute(ENTRA_CERTIFICATE_PATH)) {
    throw new StartupError(
      "ENTRA_CERTIFICATE_PATH must be an absolute mount path.",
    );
  }
  return {
    tenantId,
    clientId,
    credential: ENTRA_CERTIFICATE_PATH
      ? { certificatePath: ENTRA_CERTIFICATE_PATH }
      : {
          managedIdentityClientId: identifier(
            ENTRA_MANAGED_IDENTITY_CLIENT_ID,
            "ENTRA_MANAGED_IDENTITY_CLIENT_ID",
          ),
        },
  };
}

export function readEntraConfig(
  env: NodeJS.ProcessEnv,
): EntraConfig | undefined {
  const identity = readToolIdentity(env);
  if (!identity) return undefined;
  const url = env.PUBLIC_ORIGIN && URL.parse(env.PUBLIC_ORIGIN);
  if (!url || url.protocol !== "https:" || url.href !== url.origin + "/") {
    throw new StartupError("PUBLIC_ORIGIN must be an HTTPS origin.");
  }
  const accessContact = env.ACCESS_CONTACT?.trim();
  if (!accessContact)
    throw new StartupError("ACCESS_CONTACT is required for sign-in.");
  return { ...identity, origin: url.origin, accessContact };
}
