import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";

const warningMs = 30 * 24 * 60 * 60 * 1000;

export async function certificateHealth(path?: string) {
  if (!path) return { status: "not-configured" } as const;
  try {
    const certificate = new X509Certificate(await readFile(path));
    const expiry = certificate.validToDate;
    const remaining = expiry.getTime() - Date.now();
    return {
      status:
        remaining <= 0
          ? "expired"
          : remaining <= warningMs
            ? "expiring"
            : "valid",
      expiresAt: expiry.toISOString(),
    } as const;
  } catch {
    return { status: "unavailable" } as const;
  }
}
