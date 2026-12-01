import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { expect, it } from "vitest";
import type { DeploymentDetail } from "@nsgfw/model/deployments";
import { WritePlan } from "../src/Deployments.js";
import { messages } from "../src/messages.js";

type Write = DeploymentDetail["writes"][number];
const write = (changes: Partial<Write>): Write => ({
  id: "nic1:nic-a",
  position: 0,
  resourceId: "nic-a",
  kind: "updateNic",
  status: "pending",
  error: null,
  attempts: 0,
  confirmedAt: null,
  lastError: null,
  canRetry: false,
  dependencies: [],
  ...changes,
});
const render = (locale: "en" | "de", writes: Write[]) =>
  renderToStaticMarkup(
    createElement(IntlProvider, {
      locale,
      messages: messages[locale],
      timeZone: "UTC",
      children: createElement(WritePlan, {
        job: { environmentId: "env", version: 2, writes } as DeploymentDetail,
      }),
    }),
  );

it.each(["en", "de"] as const)(
  "names a write of a kind this console does not know instead of failing in %s",
  (locale) => {
    // A newer API replica can list a write kind added after this console.
    const html = render(locale, [
      write({ kind: "futureWrite" as Write["kind"], resourceId: "future-1" }),
    ]);
    expect(html).toContain("future-1");
    expect(html).toContain(
      locale === "en" ? "Resource write" : "Ressourcen-Schreibvorgang",
    );
  },
);

it.each(["en", "de"] as const)(
  "names a member-step boundary in another Environment that waits for a write by its kind in %s",
  (locale) => {
    const barrier = "barrier:" + "1".repeat(32);
    const html = render(locale, [
      write({
        waitingWrites: [
          {
            environmentId: "peer",
            version: 2,
            resourceId: barrier,
            kind: "memberBarrier",
          },
          { environmentId: "peer", version: 2, resourceId: "nsg-b" },
        ],
      }),
    ]);
    expect(html).not.toContain(barrier);
    expect(html).toContain(
      "V2 · " +
        (locale === "en" ? "Member-step boundary" : "Member-Step-Grenze"),
    );
    expect(html).toContain("V2 · nsg-b");
  },
);
