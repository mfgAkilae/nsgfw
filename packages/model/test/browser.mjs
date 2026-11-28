// Exercise the published entry point in real Chromium and Node with the same JSON.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { build } from "vite";
import { anyAddress, anyService, validateRuleBase } from "@nsgfw/model";

const [{ output }] = await build({
  configFile: false,
  build: {
    write: false,
    lib: {
      entry: fileURLToPath(import.meta.resolve("@nsgfw/model")),
      formats: ["es"],
    },
  },
});
const bundle = output.find((file) => file.type === "chunk" && file.isEntry);
assert.ok(bundle);

const rule = {
  id: "rule",
  name: "Allow",
  source: [anyAddress.id],
  destination: [anyAddress.id],
  service: [anyService.id],
  action: "allow",
  enabled: true,
  comment: "",
  ticketReference: "",
  owner: { kind: "user", id: "operator" },
};
const base = {
  rules: [rule],
  zones: [],
  addresses: [],
  services: [],
  serviceGroups: [],
};
const inputs = [
  base,
  ...["2001:db8:1::/64", "2001:db8:1::4/64"].map((prefix) => ({
    ...base,
    addresses: [{ kind: "cidr", id: "v6", name: "IPv6 LAN", prefix }],
  })),
  { ...base, rules: [{ ...rule, source: [anyService.id] }] },
  { ...base, internalAddressSpace: ["192.0.2.99/24"] },
];
const expected = inputs.map(validateRuleBase);
assert.deepEqual(
  expected.map((result) => result.ok),
  [true, true, false, false, false],
);

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.route("https://model.test/", (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
  );
  await page.route("https://model.test/model.js", (route) =>
    route.fulfill({ contentType: "text/javascript", body: bundle.code }),
  );
  await page.goto("https://model.test/");
  const observed = await page.evaluate(async (inputs) => {
    const { validateRuleBase } = await import("/model.js");
    return inputs.map(validateRuleBase);
  }, inputs);
  assert.deepEqual(observed, expected);
  console.log(
    `Node and Chromium ${browser.version()} returned identical model results.`,
  );
} finally {
  await browser.close();
}
