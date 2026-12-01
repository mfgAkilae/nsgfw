import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { expect, it } from "vitest";
import type { TerraformCommitRootView } from "@nsgfw/model/deployments";
import { TerraformCommitReview } from "../src/TerraformCommit.js";
import { messages } from "../src/messages.js";

it("names the root module in the confirmation of each root whose findings reach Zones outside the reader's", () => {
  const outside = (root: string): TerraformCommitRootView => ({
    environmentId: "env",
    environmentName: "Production",
    root,
    path: null,
    reviewed: "a".repeat(64),
    handEdit: false,
    drift: 0,
    open: true,
    outsideZones: true,
  });
  const html = renderToStaticMarkup(
    createElement(IntlProvider, {
      locale: "en",
      messages: messages.en,
      timeZone: "UTC",
      children: createElement(TerraformCommitReview, {
        roots: [outside("subscriptions/one"), outside("subscriptions/two")],
        failed: false,
        confirmed: [],
        setConfirmed: () => undefined,
      }),
    }),
  );
  expect(html).toContain(
    "I confirm this for the root module subscriptions/one in Production.",
  );
  expect(html).toContain(
    "I confirm this for the root module subscriptions/two in Production.",
  );
});
