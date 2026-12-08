import { expect, it } from "vitest";
import { previewAddresses } from "../src/preview-lists.js";

it("shows a Preview row's addresses from its row or from the list the Preview stores once", () => {
  const lists = [[], ["10.0.0.10", "10.0.0.11"]];
  expect(previewAddresses(["10.0.1.0/24"], lists)).toEqual(["10.0.1.0/24"]);
  expect(previewAddresses({ list: 1 }, lists)).toEqual([
    "10.0.0.10",
    "10.0.0.11",
  ]);
  // A Preview stored before issue 238 has no lists.
  expect(previewAddresses(["10.0.0.4"], undefined)).toEqual(["10.0.0.4"]);
});

it("reports a row that names a list the Preview does not hold instead of showing no addresses", () => {
  expect(previewAddresses({ list: 2 }, [[], ["10.0.0.10"]])).toBeUndefined();
  expect(previewAddresses({ list: 0 }, undefined)).toBeUndefined();
});
