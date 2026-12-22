import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Admin } from "../src/Admin.js";
import { InstancePanel } from "../src/AdminSettings.js";
import { messages } from "../src/messages.js";
import { PolicySettings } from "../src/PolicySettings.js";
import { RecoveryDifferences } from "../src/RecoveryDifferences.js";
import { SessionRequestError } from "../src/session.js";
import { TerraformContractFiles } from "../src/TerraformContractFiles.js";
import { ZoneRules } from "../src/ZoneRules.js";
import { Zones } from "../src/Zones.js";

const view = "00000000-0000-4000-8000-000000000001";
const settings = {
  egressPosture: "strict",
  extraPrefixes: ["10.20.30.0/24"],
  inheritedDefaults: {
    inboundFromVirtualNetwork: false,
    outboundToVirtualNetwork: false,
    outboundToInternet: false,
  },
};
const instance = {
  settings: {
    accessContact: "network-team",
    settleSeconds: 30,
    privateEndpointSettleSeconds: 60,
    fanOutThreshold: 5,
    managementPorts: [],
    alertChannel: null,
  },
  tenantId: "tenant",
  publicOrigin: "https://nsgfw.example",
  internalAddressSpace: [],
  toolClientId: null,
  toolSubnetIds: [],
};
const screens: [string, unknown[], unknown, ReactElement, string][] = [
  [
    "the Zone overview",
    ["zones", view],
    [
      {
        environmentId: "env",
        environmentName: "Landing zones",
        status: "complete",
        observedAt: null,
        subnets: [],
      },
    ],
    createElement(Zones, { canEdit: true }),
    "Landing zones",
  ],
  [
    "a Zone",
    ["zone-rules", "web", view],
    {
      zone: {
        id: "web",
        name: "Web tier",
        vnetId: "a/b",
        prefixes: [],
        settings,
      },
      environment: "Production",
      version: 1,
      exceptions: { gateway: false, unfilteredEndpoints: false },
      rules: [],
      directions: null,
    },
    createElement(ZoneRules, {
      encodedId: "web",
      activeTab: "rules",
      canEdit: true,
    }),
    "Web tier",
  ],
  [
    "the Zone settings",
    ["policy-settings", "/api/zones/web/settings", view],
    { token: "t1", staged: false, value: settings, committed: settings },
    createElement(PolicySettings, { encodedId: "web", canEdit: true }),
    "10.20.30.0/24",
  ],
  [
    "the Recovery differences",
    ["recovery-differences", "2026-12-21"],
    {
      incomplete: false,
      rows: [
        {
          environmentId: "env",
          environmentName: "Production",
          resourceId: "nsg-web",
          group: "changed",
          revision: "r1",
          database: null,
          azure: null,
          present: true,
          resolved: false,
          handoverPending: false,
          lostRules: false,
          zoneId: null,
          selection: null,
        },
      ],
    },
    createElement(RecoveryDifferences, { since: "2026-12-21", locked: false }),
    "nsg-web",
  ],
  [
    "the Instance settings",
    ["admin-instance"],
    instance,
    createElement(InstancePanel, { fresh: true }),
    "network-team",
  ],
  [
    "the alert deliveries",
    ["admin-alert-deliveries"],
    [
      {
        id: "1",
        kind: "test",
        status: "sent",
        createdAt: "2026-12-21T00:00:00.000Z",
      },
    ],
    createElement(InstancePanel, { fresh: true, alert: true }),
    messages.en.alertTestEvent,
  ],
  [
    "the Setup steps",
    ["admin-setup"],
    {},
    createElement(Admin, {
      page: "#/admin/setup",
      grants: [{ scope: "instance", role: "admin" }],
      fresh: true,
      freshUntil: null,
      reset: 0,
    }),
    messages.en.setupBootstrap,
  ],
  [
    "the Data contract files",
    ["terraform-contract", "env"],
    [{ path: "net/nsgfw.auto.tfvars.json" }],
    createElement(TerraformContractFiles, { environmentId: "env" }),
    "net/nsgfw.auto.tfvars.json",
  ],
];

afterEach(() => vi.restoreAllMocks());

describe.each(screens)("%s", (_name, queryKey, data, element, content) => {
  function render(status: number) {
    vi.spyOn(crypto, "randomUUID").mockReturnValue(view);
    const client = new QueryClient();
    client.setQueryData(["admin-instance"], instance);
    client.setQueryData(queryKey, data);
    client
      .getQueryCache()
      .find({ queryKey })
      ?.setState({ status: "error", error: new SessionRequestError(status) });
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(IntlProvider, {
          locale: "en",
          messages: messages.en,
          timeZone: "UTC",
          children: element,
        }),
      ),
    );
    client.clear();
    return html;
  }
  it("keeps its content beside the message after a failed poll", () => {
    const html = render(503);
    expect(html).toContain('role="alert"');
    expect(html).toContain(content);
  });
  it.each([401, 403])("removes its content after a %i", (status) => {
    const html = render(status);
    expect(html).toContain('role="alert"');
    expect(html).not.toContain(content);
  });
});
