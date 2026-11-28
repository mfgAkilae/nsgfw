import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { expect, it } from "vitest";
import { VersionDeploymentBadges } from "../src/Deployments.js";
import { messages } from "../src/messages.js";

it.each(["en", "de"] as const)(
  "shows a terminal superseded Version in %s",
  (locale) => {
    const child = createElement(VersionDeploymentBadges, {
      version: 1,
      badges: [
        {
          environmentId: "west",
          environmentName: "West",
          status: "superseded",
        },
      ],
      environments: [],
    });
    const html = renderToStaticMarkup(
      createElement(IntlProvider, {
        locale,
        messages: messages[locale],
        children: child,
      }),
    );
    expect(html).toContain("West · " + messages[locale].depSuperseded);
    expect(html).not.toContain(messages[locale].depPending);
  },
);
