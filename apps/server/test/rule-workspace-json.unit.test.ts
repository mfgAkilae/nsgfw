import { expect, it } from "vitest";
import { ruleWorkspaceEncoder } from "../src/rule-workspace-json.js";

it("encodes only the projected rows in their current order", () => {
  const encode = ruleWorkspaceEncoder();
  const a = Object.freeze({ id: "a", name: 'Zone "🌍"' });
  const b = Object.freeze({ id: "b", name: "Zone B" });
  const c = Object.freeze({ id: "c", name: "Zone C" });
  const zones: { id: string; name: string }[] = [a, b];
  const body = {
    token: "1",
    zones,
    objects: [b],
    rules: [],
    optional: undefined,
  };
  const verify = () => {
    expect(encode(body)).toEqual(Buffer.from(JSON.stringify(body)));
  };
  verify();
  body.token = "2";
  zones[1] = c;
  verify();
  zones.reverse();
  body.objects = [];
  verify();
});

it("reads mutable children of a shallow-frozen row on every response", () => {
  const encode = ruleWorkspaceEncoder();
  const prefixes = ["10.0.0.0/8"];
  const body = {
    zones: [Object.freeze({ prefixes })],
    objects: [Object.freeze({ id: "a" })],
  };
  expect(encode(body)).toEqual(Buffer.from(JSON.stringify(body)));
  prefixes.push("172.16.0.0/12");
  expect(encode(body)).toEqual(Buffer.from(JSON.stringify(body)));
  expect(encode({ ...body, objects: [] })).toBeUndefined();
});
