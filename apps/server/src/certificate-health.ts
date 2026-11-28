import { readSignInCertificate } from "./sign-in-certificate.js";

const warningMs = 30 * 24 * 60 * 60 * 1000;

export async function certificateHealth(path?: string) {
  if (!path) return { status: "not-configured" } as const;
  try {
    const { certificate } = await readSignInCertificate(path);
    const expiry = certificate.validToDate;
    const now = Date.now();
    if (certificate.validFromDate.getTime() > now)
      return { status: "unavailable" } as const;
    const remaining = expiry.getTime() - now;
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
