import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { expect, it } from "vitest";
import type {
  DeploymentEnvironment,
  DeploymentStatus,
} from "@nsgfw/model/deployments";
import { DeploymentIndicator } from "../src/Deployments.js";
import { messages } from "../src/messages.js";

const environment = (status: DeploymentStatus): DeploymentEnvironment => ({
  environmentId: "prod",
  environmentName: "Production",
  deploymentMode: "ARM",
  latest: {
    environmentId: "prod",
    environmentName: "Production",
    status,
    version: 1290,
    error: null,
    description: "Open app0042",
    actor: "j.doe",
    committedAt: "2026-12-01T08:00:00Z",
    totalWrites: 14,
    confirmedWrites: 10,
  },
});
const render = (status: DeploymentStatus) =>
  renderToStaticMarkup(
    createElement(IntlProvider, {
      locale: "en",
      messages: messages.en,
      children: createElement(DeploymentIndicator, {
        environments: [environment(status)],
      }),
    }),
  );

// console.md "The Deployments page": red for a failed Deployment, amber for a
// Deployment that runs; "The Deployment view": a Deployment whose remaining
// writes wait for another Environment shows "Waiting for …", not failed, and
// resumes on its own, so it is still in progress.
it.each([
  ["failed", "failed"],
  ["running", "active"],
  ["queued", "active"],
  ["waiting", "active"],
  ["deployed", null],
  ["superseded", null],
] as const)("marks a %s Deployment on the rail as %s", (status, dot) => {
  const html = render(status);
  if (dot === null) expect(html).toBe("");
  else expect(html).toContain('class="deployment-dot ' + dot + '"');
});
