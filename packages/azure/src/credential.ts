import {
  ClientCertificateCredential,
  ManagedIdentityCredential,
  AzureAuthorityHosts,
} from "@azure/identity";

export interface ToolIdentity {
  tenantId: string;
  clientId: string;
  credential: { certificatePath: string } | { managedIdentityClientId: string };
}

export function armCredential({
  tenantId,
  clientId,
  credential,
}: ToolIdentity) {
  return "managedIdentityClientId" in credential
    ? new ManagedIdentityCredential({
        clientId: credential.managedIdentityClientId,
      })
    : new ClientCertificateCredential(
        tenantId,
        clientId,
        { certificatePath: credential.certificatePath },
        { authorityHost: AzureAuthorityHosts.AzurePublicCloud },
      );
}
