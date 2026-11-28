import { z } from "zod";
import { toolPathSchema } from "./tool-paths.js";

// History may contain fields introduced by another writer. Project the public
// endpoints before validating the same Tool path contract as a current Commit.
const recordedToolPath = z.object({
  ...toolPathSchema.shape,
  source: z.object(toolPathSchema.shape.source.in.shape),
  destination: z.object(toolPathSchema.shape.destination.in.shape),
});

const emailChannel = { kind: z.literal("email"), address: z.email() };
const webhookChannel = {
  kind: z.literal("webhook"),
  format: z.enum(["teams", "json"]),
  secretName: z.string().regex(/^[a-zA-Z0-9-]{1,127}$/),
};

// The same allowlist protects Commit history and the public export. Project
// structured settings field by field, even if a caller supplies extra fields.
export const versionSettingsSchema = z.object({
  approvalLevel: z.enum(["none", "approver", "four-eyes"]),
  accessContact: z.string(),
  tenantId: z.string(),
  publicOrigin: z.string(),
  toolClientId: z.string().nullable(),
  toolSubnetIds: z.array(z.string()),
  deploymentToolPaths: z.array(recordedToolPath),
  additionalToolPaths: z.array(recordedToolPath),
  internalAddressSpace: z.array(z.string()),
  managementPorts: z.array(
    z.object({ protocol: z.enum(["tcp", "udp"]), port: z.number().int() }),
  ),
  fanOutThreshold: z.number().int(),
  settleSeconds: z.number().int(),
  privateEndpointSettleSeconds: z.number().int(),
  alertChannel: z
    .discriminatedUnion("kind", [
      z.object(emailChannel),
      z.object(webhookChannel),
    ])
    .nullable(),
});

export const instanceSettingsInput = z.strictObject({
  accessContact: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .regex(/^[^\p{Cc}]+$/u),
  settleSeconds: z.int().min(1).max(86400),
  privateEndpointSettleSeconds: z.int().min(1).max(86400),
  managementPorts: z
    .array(
      z.strictObject({
        protocol: z.enum(["tcp", "udp"]),
        port: z.int().min(1).max(65535),
      }),
    )
    .max(256)
    .refine(
      (ports) =>
        new Set(ports.map((p) => p.protocol + "/" + String(p.port))).size ===
        ports.length,
    ),
  fanOutThreshold: z.int().positive().max(2147483647),
  alertChannel: z
    .discriminatedUnion("kind", [
      z.strictObject(emailChannel),
      z.strictObject(webhookChannel),
    ])
    .nullable(),
});
export type InstanceSettings = z.infer<typeof instanceSettingsInput>;
