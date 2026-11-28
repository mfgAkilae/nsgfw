import { execFileSync } from "node:child_process";
import { X509Certificate, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { certificateHealth } from "../src/certificate-health.js";

it("checks the sign-in PEM pair before applying the inclusive 30-day limit", async () => {
  const pem = execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-noenc",
      "-days",
      "40",
      "-subj",
      "/CN=HealthFixture",
      "-keyout",
      "-",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  const cert = new X509Certificate(pem);
  const unrelated = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  }).privateKey;
  const dir = await mkdtemp(join(tmpdir(), "nsgfw-cert-test-"));
  const path = join(dir, "sign-in.pem");
  try {
    const expiresAt = cert.validToDate.toISOString();
    const boundary = cert.validToDate.getTime() - 30 * 24 * 60 * 60 * 1000;
    const now = vi.spyOn(Date, "now").mockReturnValue(boundary);
    await writeFile(path, cert.toString(), { mode: 0o600 });
    await expect(certificateHealth(path)).resolves.toEqual({
      status: "unavailable",
    });
    await writeFile(
      path,
      cert.toString() +
        unrelated.export({ type: "pkcs8", format: "pem" }).toString(),
    );
    await expect(certificateHealth(path)).resolves.toEqual({
      status: "unavailable",
    });
    await writeFile(path, pem);
    await expect(certificateHealth(path)).resolves.toEqual({
      status: "expiring",
      expiresAt,
    });
    now.mockReturnValue(boundary - 1);
    await expect(certificateHealth(path)).resolves.toEqual({
      status: "valid",
      expiresAt,
    });
    now.mockReturnValue(cert.validToDate.getTime());
    await expect(certificateHealth(path)).resolves.toEqual({
      status: "expired",
      expiresAt,
    });
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});
