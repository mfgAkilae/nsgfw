import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { expect, it } from "vitest";
import type { DeploymentDetail } from "@nsgfw/model/deployments";
import { overwriteWrites } from "../src/deployment-api.js";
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

it.each(["en", "de"] as const)(
  "names why a write holds a confirmed member-step boundary in another Environment again in %s",
  (locale) => {
    const barrier = (reason: string, digit: string) => ({
      environmentId: "peer",
      version: 2,
      resourceId: "barrier:" + digit.repeat(32),
      kind: "memberBarrier" as const,
      reason: reason as "drift",
    });
    const html = render(locale, [
      write({
        status: "confirmed",
        waitingWrites: [
          barrier("drift", "1"),
          barrier("write", "2"),
          barrier("handover", "3"),
          barrier("target", "4"),
          // A newer API replica can name a reason this console does not know.
          barrier("future", "5"),
        ],
      }),
    ]);
    const reasons =
      locale === "en"
        ? [
            "held by Drift on this resource",
            "held while a write to this resource is in flight or its outcome uncertain",
            "held until the Handover of this Environment is confirmed",
            "held until this resource is confirmed with the content the boundary waits for",
          ]
        : [
            "gehalten durch Drift an dieser Ressource",
            "gehalten, solange ein Schreibvorgang auf diese Ressource läuft oder sein Ergebnis ungewiss ist",
            "gehalten, bis der Handover dieses Environments bestätigt ist",
            "gehalten, bis diese Ressource mit dem Inhalt bestätigt ist, auf den die Grenze wartet",
          ];
    for (const reason of reasons) expect(html).toContain(" · " + reason);
    expect(html.match(/ · (held|gehalten)/g)).toHaveLength(4);
  },
);

it("shows every write of an Overwrite, and no other write of the Version", () => {
  const writes = [
    write({ id: "overwrite/5/1", error: "ARM HTTP 412", status: "failed" }),
    write({ id: "overwrite/5/barrier-1", kind: "memberBarrier" }),
    write({ id: "overwrite/5" }),
  ];
  const others = [write({}), write({ id: "overwrite/51" })];
  expect(overwriteWrites([...others, ...writes], "overwrite/5")).toEqual(
    writes,
  );
  const html = render("en", writes);
  expect(html).toContain("ARM HTTP 412");
  expect(html).toContain(messages.en.depMemberBarrier);
});
