import { z } from "zod";

// The same allowlist protects Commit history and the public export. Project
// structured settings field by field, even if a caller supplies extra fields.
export const versionSettingsSchema = z.object({
  approvalLevel: z.enum(["none", "approver", "four-eyes"]),
  accessContact: z.string(),
  tenantId: z.string(),
  publicOrigin: z.string(),
  toolClientId: z.string().nullable(),
  toolSubnetIds: z.array(z.string()),
  internalAddressSpace: z.array(z.string()),
  managementPorts: z.array(
    z.object({ protocol: z.enum(["tcp", "udp"]), port: z.number().int() }),
  ),
  fanOutThreshold: z.number().int(),
  settleSeconds: z.number().int(),
  privateEndpointSettleSeconds: z.number().int(),
  alertChannel: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("email"), address: z.email() }),
      z.object({
        kind: z.literal("webhook"),
        format: z.enum(["teams", "json"]),
        secretName: z.string().regex(/^[a-zA-Z0-9-]{1,127}$/),
      }),
    ])
    .nullable(),
});
