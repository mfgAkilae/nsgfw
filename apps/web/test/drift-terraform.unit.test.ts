import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { expect, it, vi } from "vitest";
import type { DriftReport } from "@nsgfw/model/deployments";
import type * as DeploymentApi from "../src/deployment-api.js";
import { Drift } from "../src/Drift.js";
import { EmergencyDrift } from "../src/EmergencyReview.js";
import { messages } from "../src/messages.js";

const read = vi.hoisted(() => vi.fn());
vi.mock("../src/deployment-api.js", async (original) => ({
  ...(await original<typeof DeploymentApi>()),
  useDeploymentRead: read,
}));

const resourceId = "/subscriptions/sub/networksecuritygroups/web";
function render(
  deploymentMode: "ARM" | "Terraform",
  failed = false,
  emergency = false,
) {
  const report: DriftReport = {
    overwriteMode: "normal",
    unavailable: [],
    resources: [
      {
        environmentId: "env",
        environmentName: "Production",
        resourceId,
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
  read.mockReturnValue({ data: report, failed });
  return renderToStaticMarkup(
    createElement(IntlProvider, {
      locale: "en",
      messages: messages.en,
      timeZone: "UTC",
      children: emergency
        ? createElement(EmergencyDrift, { resourceIds: [resourceId] })
        : createElement(Drift, { report, failed, environment: null }),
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

it("keeps the shown Drift beside the message after a failed poll", () => {
  for (const emergency of [false, true]) {
    const drift = render("ARM", true, emergency);
    expect(drift).toContain(messages.en.driftFailure);
    expect(drift).toContain("hand-allow-rdp");
    expect(render("ARM", false, emergency)).not.toContain('role="alert"');
  }
});
