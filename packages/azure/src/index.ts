import { ManagedIdentityApplication } from "@azure/msal-node";

export function managedIdentityAssertion(clientId: string) {
  const identity = new ManagedIdentityApplication({
    managedIdentityIdParams: { userAssignedClientId: clientId },
  });
  return async () => {
    const token = await identity.acquireToken({
      resource: "api://AzureADTokenExchange",
    });
    return token.accessToken;
  };
}
export type { ServiceTagAccess } from "./service-tag-access.js";
