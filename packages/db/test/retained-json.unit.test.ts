import { expect, it } from "vitest";
import { withinJsonBudget } from "../src/retained-json.js";

it("charges distinct long own property names independently of their values", () => {
  const entries = Array.from(
    { length: 20 },
    (_, index) => ["x".repeat(4096) + String(index), null] as const,
  );
  const object = Object.fromEntries(entries);
  const cost =
    32 + entries.reduce((sum, [key]) => sum + 32 + 2 * key.length, 0);
  expect(withinJsonBudget(object, { remaining: cost })).toBe(true);
  expect(withinJsonBudget(object, { remaining: cost - 1 })).toBe(false);
});

it("charges repeated property names in each object", () => {
  const name = "repeated".repeat(1024);
  const objects = Array.from({ length: 10 }, () => ({ [name]: true }));
  const cost = 32 + objects.length * (32 + 32 + 2 * name.length);
  expect(withinJsonBudget(objects, { remaining: cost })).toBe(true);
  expect(withinJsonBudget(objects, { remaining: cost - 1 })).toBe(false);
});
