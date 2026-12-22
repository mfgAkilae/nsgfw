import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { IntlProvider } from "react-intl";
import { expect, it } from "vitest";
import { RecoveryPanel } from "../src/RecoveryPanel.js";
import { messages } from "../src/messages.js";

it.each(["en", "de"] as const)(
  "says what the Handover does in the row of a Terraform Environment only, in %s",
  (locale) => {
    const render = (deploymentMode?: "ARM" | "Terraform") => {
      const client = new QueryClient();
      client.setQueryData(["session"], {
        status: "signed-in",
        role: "InstanceAdmin",
      });
      client.setQueryData(["recovery-workspace", undefined, undefined], {
        summary: null,
        identity: null,
        handovers: [
          {
            id: "west",
            name: "West",
            deploymentMode,
            previous: "old",
            current: "new",
            zones: ["Edge"],
            resources: ["nsg-edge"],
          },
        ],
        armedPullRequests: [],
      });
      return renderToStaticMarkup(
        createElement(QueryClientProvider, {
          client,
          children: createElement(IntlProvider, {
            locale,
            messages: messages[locale],
            children: createElement(RecoveryPanel, { handoversOnly: true }),
          }),
        }),
      );
    };
    const effect = messages[locale].recoveryHandoverTerraform;
    expect(render("Terraform")).toContain(effect);
    expect(render("ARM")).toContain("nsg-edge");
    expect(render("ARM")).not.toContain(effect);
    // A replica before migration 060 omits the Deployment mode.
    expect(render()).not.toContain(effect);
  },
);
