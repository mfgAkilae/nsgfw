import { z } from "zod";

export const subscriptionId = z
  .string()
  .regex(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i)
  .toLowerCase();
export const groupId = z
  .string()
  .min(1)
  .max(90)
  .regex(/^[a-z0-9][a-z0-9_().-]*$/i)
  .refine((id) => !id.endsWith("."))
  .toLowerCase();
export const environmentScope = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("managementGroup"), groupId }),
  z.strictObject({
    kind: z.literal("subscriptions"),
    subscriptionIds: z
      .array(subscriptionId)
      .nonempty()
      .refine((ids) => new Set(ids).size === ids.length),
  }),
]);
export const patternDefaults = {
  nsgPattern: "nsg-{vnet}-{subnet}",
  resourceGroupPattern: "{vnetResourceGroup}",
};

// A placeholder represents at least one character. Zone onboarding must validate the final expanded names.
export const environmentInput = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .refine((s) => !/\p{Cc}/u.test(s)),
  scope: environmentScope,
  deploymentMode: z.literal("ARM"),
  flushConnection: z.boolean().optional(),
  nsgPattern: z.string().refine((pattern) => {
    const name = pattern.replace(
      /\{(?:vnet|subnet|vnetResourceGroup|region)\}/g,
      "x",
    );
    return (
      name.length <= 80 &&
      /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9_])?$/i.test(name) &&
      !/\s/.test(name)
    );
  }),
  resourceGroupPattern: z.string().refine((pattern) => {
    const name = pattern.replace(
      /\{(?:vnetResourceGroup|region|subscriptionName)\}/g,
      "x",
    );
    return (
      name.length <= 90 &&
      /^[\p{L}\p{Nd}_.()-]+$/u.test(name) &&
      !name.endsWith(".") &&
      !/\s/.test(name)
    );
  }),
});
export type EnvironmentScope = z.infer<typeof environmentScope>;
export type EnvironmentInput = z.infer<typeof environmentInput>;
export const roleCheck = z.object({
  scope: z.string(),
  role: z.enum(["Reader", "Writer"]),
  missing: z.array(z.string()),
  unverified: z.array(z.string()),
});
export const permissionCheck = z.object({
  checkedAt: z.iso.datetime(),
  inventory: z.enum(["verified", "unreadable", "overlap"]),
  roles: z.array(roleCheck),
});
export type RoleCheck = z.infer<typeof roleCheck>;
export type PermissionCheck = z.infer<typeof permissionCheck>;
export const environmentView = environmentInput.extend({
  id: z.string(),
  subscriptionIds: z.array(subscriptionId),
  check: permissionCheck,
});
export type Environment = z.infer<typeof environmentView>;

export const armWriteTimeoutMs = 15_000;

export type ArmTarget =
  | { kind: "subnet"; nsgId: string | null }
  | {
      kind: "nsg";
      rules: unknown[];
      tags: Record<string, unknown>;
      flushConnection: boolean;
      location: string | null;
    };

export type ArmBaseline = ArmTarget | { kind: "adoptedNsg"; rules: unknown[] };

export interface ArmDeploymentWriteView {
  id: string;
  resourceId: string;
  kind: string;
  status:
    | "pending"
    | "inflight"
    | "confirmed"
    | "failed"
    | "uncertain"
    | "superseded";
  error: string | null;
  attempts: number;
  confirmedAt: string | null;
  dependencies: { id: string; seconds: number }[];
  canRetry: boolean;
}
export interface ArmDeploymentView {
  environmentId: string;
  version: number;
  status:
    "queued" | "running" | "waiting" | "failed" | "deployed" | "superseded";
  error: string | null;
  canRetry: boolean;
  retryQueued: boolean;
  writes: ArmDeploymentWriteView[];
}
