import { ManagedIdentityCredential } from "@azure/identity";
import { afterEach, expect, it, vi } from "vitest";
import { connectionOptions } from "../src/connection-options.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("requests a PostgreSQL token for each new managed-identity connection", async () => {
  vi.stubEnv(
    "DATABASE_MANAGED_IDENTITY_CLIENT_ID",
    "00000000-0000-0000-0000-000000000001",
  );
  const getToken = vi
    .spyOn(ManagedIdentityCredential.prototype, "getToken")
    .mockResolvedValueOnce({ token: "first", expiresOnTimestamp: 0 })
    .mockResolvedValueOnce({ token: "second", expiresOnTimestamp: 1 });
  const options = connectionOptions(
    "postgresql://nsgfw_tool@db.example/postgres",
  );
  expect(options).toMatchObject({
    host: "db.example",
    user: "nsgfw_tool",
    ssl: { rejectUnauthorized: true },
  });
  expect(await options.password?.()).toBe("first");
  expect(await options.password?.()).toBe("second");
  expect(getToken).toHaveBeenCalledWith(
    "https://ossrdbms-aad.database.windows.net/.default",
  );
});

it("preserves the existing connection string for other runtimes", () => {
  vi.stubEnv("DATABASE_MANAGED_IDENTITY_CLIENT_ID", undefined);
  const connectionString = "postgresql://local/postgres";
  expect(connectionOptions(connectionString)).toEqual({ connectionString });
});
