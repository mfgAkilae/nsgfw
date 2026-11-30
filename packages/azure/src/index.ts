import { ManagedIdentityApplication } from "@azure/msal-node";
export { armCredential, type ToolIdentity } from "./credential.js";
export * from "./environment-access.js";
export { trafficAnalytics, trafficRuleHits } from "./traffic-analytics.js";
export { recoveryObservation } from "./recovery-observation.js";
export { azureRead } from "./read.js";
export { changedNetworkResources } from "./resource-changes.js";
export { armMemberEvidence } from "./deleted-resources.js";
export {
  readNetworkInventory,
  readRecoveryResources,
} from "./resource-graph.js";
export { readAvnmRules, readSubnetLayers } from "./security-layers.js";
export { requiredActions } from "./actions.js";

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
export * from "./arm-deployment.js";
export * from "./policy-restrictions.js";
export { writerEvidence } from "./writer-evidence.js";
