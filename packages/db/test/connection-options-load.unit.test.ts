import { afterEach, expect, it, vi } from "vitest";

vi.mock("@azure/identity", () => {
  throw new Error("Password authentication loaded Azure Identity");
});

afterEach(() => vi.unstubAllEnvs());

it("opens password-authenticated connection options without loading Azure Identity", async () => {
  vi.stubEnv("DATABASE_MANAGED_IDENTITY_CLIENT_ID", undefined);
  const { connectionOptions } = await import("../src/connection-options.js");
  const connectionString = "postgresql://local/postgres";
  expect(connectionOptions(connectionString)).toEqual({ connectionString });
});
