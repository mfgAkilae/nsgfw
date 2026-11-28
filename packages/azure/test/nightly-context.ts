import { ClientAssertionCredential } from "@azure/identity";
import { subscriptionId } from "@nsgfw/model/environments";

export function nightlyContext(env: NodeJS.ProcessEnv) {
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_REPOSITORY !== "mfgAkilae/nsgfw" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    !["schedule", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME ?? "")
  )
    throw new Error("Nightly Azure tests require the protected main workflow.");
  const tenant = subscriptionId.parse(env.AZURE_TENANT_ID);
  const subscription = subscriptionId.parse(env.NSGFW_TEST_SUBSCRIPTION_ID);
  return { tenant, subscription };
}

/** GitHub issues a short-lived assertion to the job with id-token: write. */
export function nightlyCredential(tenant: string, clientId: string) {
  return new ClientAssertionCredential(
    tenant,
    subscriptionId.parse(clientId),
    async () => {
      const endpoint = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
      const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
      if (!endpoint || !requestToken)
        throw new Error("Missing GitHub OIDC request context.");
      const url = new URL(endpoint);
      if (url.protocol !== "https:" || url.username || url.password)
        throw new Error("Invalid GitHub OIDC endpoint.");
      url.searchParams.set("audience", "api://AzureADTokenExchange");
      const response = await fetch(url, {
        headers: { Authorization: "Bearer " + requestToken },
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error("GitHub OIDC exchange failed.");
      const body = (await response.json()) as { value?: unknown };
      if (typeof body.value !== "string" || !body.value)
        throw new Error("Missing GitHub OIDC assertion.");
      return body.value;
    },
  );
}
