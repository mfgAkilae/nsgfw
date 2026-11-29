import { expect, it } from "vitest";
import { hostingArmBases } from "./hosting-profiles.js";

it("reads each hosting profile under its own protected resource group", () => {
  const prefix =
    "https://management.azure.com/subscriptions/sub/resourceGroups/";
  expect(hostingArmBases("sub", "nsgfw-nightly-a", "nsgfw-nightly-b")).toEqual({
    private: prefix + "nsgfw-nightly-a/providers/Microsoft.App",
    public: prefix + "nsgfw-nightly-b/providers/Microsoft.App",
  });
  for (const group of ["nsgfw-nightly-a", "other", "nsgfw-nightly-b/else"]) {
    expect(() => hostingArmBases("sub", "nsgfw-nightly-a", group)).toThrow();
  }
});
