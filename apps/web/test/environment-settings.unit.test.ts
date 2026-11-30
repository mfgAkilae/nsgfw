import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import type { Environment } from "@nsgfw/model/environments";
import { EnvironmentForm } from "../src/AdminSettings.js";
import { messages } from "../src/messages.js";

const environment = (terraform: Environment["terraform"]): Environment => ({
  id: "6f1d1f0e-8f1b-4f62-9e55-8a4f3f1e0d11",
  name: "Landing zones",
  scope: {
    kind: "subscriptions",
    subscriptionIds: ["7c9e6679-7425-40de-944b-e07fc1f90ae7"],
  },
  deploymentMode: "Terraform",
  terraform,
  repositoryAllowsAutoMerge: true,
  nsgPattern: "nsg-{vnet}-{subnet}",
  resourceGroupPattern: "{vnetResourceGroup}",
  subscriptionIds: ["7c9e6679-7425-40de-944b-e07fc1f90ae7"],
  check: {
    checkedAt: new Date(0).toISOString(),
    inventory: "verified",
    roles: [],
  },
});
const repository = {
  baseBranch: "main",
  pathPattern: "{subscriptionId}",
  contractVersion: 1 as const,
  autoMerge: true,
  applyTimeoutMinutes: 120,
};

function render(locale: "en" | "de", env: Environment) {
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(IntlProvider, {
        locale,
        messages: messages[locale],
        children: createElement(EnvironmentForm, { env }),
      }),
    ),
  );
}

it.each(["en", "de"] as const)(
  "names an Azure DevOps organization, project and repository in %s",
  (locale) => {
    const text = messages[locale];
    const html = render(
      locale,
      environment({
        ...repository,
        provider: "AzureDevOps",
        owner: "contoso",
        project: "Network Platform",
        name: "landing zones",
      }),
    );
    expect(html).toContain(text.gitProvider);
    expect(html).toContain(
      '<option value="AzureDevOps" selected="">' + text.azureDevOps,
    );
    for (const [label, value] of [
      [text.azureDevOpsOrganization, "contoso"],
      [text.azureDevOpsProject, "Network Platform"],
      [text.azureDevOpsRepository, "landing zones"],
    ] as const)
      expect(html).toMatch(
        new RegExp(label + '<input required="" name="\\w+" value="' + value),
      );
    expect(html).not.toContain(text.githubOwner);
    expect(html).not.toContain(text.githubAutoMergeUnavailable);
  },
);

it.each(["en", "de"] as const)(
  "keeps the GitHub owner and repository without a project in %s",
  (locale) => {
    const text = messages[locale];
    const html = render(
      locale,
      environment({ ...repository, owner: "contoso", name: "network" }),
    );
    expect(html).toContain('<option value="GitHub" selected="">GitHub');
    expect(html).toContain(text.githubOwner);
    expect(html).toContain(text.terraformRepository);
    expect(html).not.toContain(text.azureDevOpsProject);
    expect(html).not.toContain('name="project"');
  },
);
