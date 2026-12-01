import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { expect, it } from "vitest";
import type { DriftReport } from "@nsgfw/model/deployments";
import { Drift } from "../src/Drift.js";
import { messages } from "../src/messages.js";

function render(deploymentMode: "ARM" | "Terraform") {
  const report: DriftReport = {
    overwriteMode: "normal",
    unavailable: [],
    resources: [
      {
        environmentId: "env",
        environmentName: "Production",
        resourceId: "/subscriptions/sub/networksecuritygroups/web",
        kind: "nsg",
        deploymentMode,
        canResolve: true,
        zones: ["Web"],
        detectedAt: "2026-11-30T08:00:00Z",
        checkedAt: "2026-11-30T08:05:00Z",
        source: "poll",
        differences: [
          {
            field: "securityRules/hand-allow-rdp",
            deployed: "null",
            azure: JSON.stringify({ access: "allow" }),
          },
        ],
      },
    ],
  };
  return renderToStaticMarkup(
    createElement(IntlProvider, {
      locale: "en",
      messages: messages.en,
      timeZone: "UTC",
      children: createElement(Drift, {
        report,
        failed: false,
        environment: null,
      }),
    }),
  );
}

it("offers Adopt but no ARM Overwrite for Terraform Drift whose root module the reader cannot see", () => {
  const arm = render("ARM");
  expect(arm).toContain(">Overwrite</button>");
  expect(arm).toContain(">Prepare Adopt Change set</button>");
  const terraform = render("Terraform");
  expect(terraform).toContain("hand-allow-rdp");
  expect(terraform).not.toContain(">Overwrite</button>");
  // Adopt reads Azure, never the Data contract file.
  expect(terraform).toContain(">Prepare Adopt Change set</button>");
});
