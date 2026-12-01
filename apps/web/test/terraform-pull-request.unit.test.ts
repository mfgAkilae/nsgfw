import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { expect, it } from "vitest";
import type { DeploymentDetail } from "@nsgfw/model/deployments";
import { TerraformPullRequest } from "../src/Deployments.js";
import { messages } from "../src/messages.js";

type Pull = NonNullable<DeploymentDetail["terraformPullRequests"]>[number];

const closed: Pull = {
  position: 0,
  number: 2,
  url: "https://github.com/test/terraform/pull/2",
  status: "closed",
  autoMerge: true,
};

it.each(["en", "de"] as const)(
  "labels a pull request merged during Recovery mode apart from a foreign merge in %s",
  (locale) => {
    const render = (pull: Pull) =>
      renderToStaticMarkup(
        createElement(IntlProvider, {
          locale,
          messages: messages[locale],
          children: createElement(TerraformPullRequest, { pull }),
        }),
      );
    const recovery = render({
      ...closed,
      foreignMerge: false,
      recoveryMerge: true,
    });
    expect(recovery).toContain(messages[locale].depPullRecoveryMerge);
    expect(recovery).not.toContain(messages[locale].depPullForeignMerge);
    expect(render({ ...closed, foreignMerge: true })).toContain(
      messages[locale].depPullForeignMerge,
    );
  },
);
