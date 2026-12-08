import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { expect, it } from "vitest";
import type { DeploymentWait } from "@nsgfw/model/deployments";
import { WaitReason } from "../src/Deployments.js";
import { messages } from "../src/messages.js";

it.each(["en", "de"] as const)(
  "shows the blocking error and the dated send deadline in %s",
  (locale) => {
    const wait: DeploymentWait = {
      resourceId: "west-nsg",
      version: 1,
      kind: "settle",
      seconds: 10,
      readyAt: null,
      error: "ARM HTTP 403",
      crossings: [
        {
          sourceZone: "web",
          destinationZone: "api",
          source: "10.0.0.1",
          destination: "10.0.1.1",
          protocol: "tcp",
          destinationPort: 22,
        },
      ],
    };
    const render = (state: DeploymentWait) =>
      renderToStaticMarkup(
        createElement(IntlProvider, {
          locale,
          messages: messages[locale],
          timeZone: "UTC",
          children: createElement(WaitReason, { wait: state }),
        }),
      );
    const failed = render(wait);
    expect(failed).toContain("ARM HTTP 403");
    expect(failed).toContain("V1 · west-nsg");
    expect(failed).toContain("tcp/22");
    const holding = render({
      ...wait,
      resourceId: null,
      version: null,
      error: null,
      crossings: [],
      readyAt: "2026-11-29T00:01:10Z",
    });
    expect(holding).toContain(
      locale === "en" ? "Earliest send" : "Frühester Send-Zeitpunkt",
    );
    expect(holding).toContain("29");
    expect(holding).not.toContain("west-nsg");
  },
);

it.each(["en", "de"] as const)(
  "explains a wait for a network interface that the other Environment confirmed with another target in %s",
  (locale) => {
    const markup = renderToStaticMarkup(
      createElement(IntlProvider, {
        locale,
        messages: messages[locale],
        timeZone: "UTC",
        children: createElement(WaitReason, {
          wait: {
            resourceId: "vm-p1",
            version: 2,
            kind: "succeeded",
            seconds: 0,
            readyAt: null,
            error: null,
            reason: "target",
            crossings: [],
          },
        }),
      }),
    );
    expect(markup).toContain("V2 · vm-p1");
    expect(markup).toContain(
      locale === "en"
        ? "with another target than planned here"
        : "mit einem anderen Target bestätigt als hier geplant",
    );
    expect(markup).not.toContain(
      locale === "en" ? "confirmed readback" : "bestätigten Readback",
    );
  },
);
