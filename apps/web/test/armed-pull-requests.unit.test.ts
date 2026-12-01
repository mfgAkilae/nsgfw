import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { expect, it } from "vitest";
import {
  ArmedPullRequests,
  type ArmedPullRequest,
} from "../src/RecoveryPanel.js";
import { messages } from "../src/messages.js";

it.each(["en", "de"] as const)(
  "says when the still armed pull requests could not be read in %s",
  (locale) => {
    const render = (pulls: ArmedPullRequest[] | null | undefined) =>
      renderToStaticMarkup(
        createElement(IntlProvider, {
          locale,
          messages: messages[locale],
          children: createElement(ArmedPullRequests, { pulls }),
        }),
      );
    expect(render(null)).toContain(messages[locale].recoveryArmedUnread);
    // A replica before migration 054 omits the list.
    expect(render(undefined)).toBe("");
    expect(render([])).toBe("");
    const armed = render([
      {
        environmentId: "west",
        environmentName: "West",
        number: 2,
        url: "https://github.com/test/terraform/pull/2",
        error: null,
      },
    ]);
    expect(armed).toContain("#2");
    expect(armed).not.toContain(messages[locale].recoveryArmedUnread);
  },
);
